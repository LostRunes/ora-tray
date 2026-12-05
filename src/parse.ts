// Date and quick-capture parsing. Runs on the device; nothing is sent anywhere.
//
// * parseWhen("send the deck by Friday 5pm", now) -> { at: Fri 17:00 local, rest: "send the deck" }
// * parseQuickAdd("Send the deck to Yash by Friday 5pm") -> title, person "Yash", due Fri 17:00
//
// Hand-written rules, no library. What they get wrong is listed in docs/PARSER_LIMITS.md.

import type { CommitmentInput, Direction } from "./types";

export const DAY = 86_400_000;
const HOUR = 3_600_000;
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const WD_RE = "(sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)(?:day|nesday|rsday|urday|sday)?";

function atTime(dayStart: number, h: number, m = 0): number {
  const d = new Date(dayStart);
  d.setHours(h, m, 0, 0);
  return d.getTime();
}

export function startOfDay(t: number): number {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Calendar-day arithmetic (DST-safe, unlike adding 24h). */
function addDays(dayStart: number, n: number): number {
  const d = new Date(dayStart);
  d.setDate(d.getDate() + n);
  return d.getTime();
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH_RE = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";

function monthIndex(word: string): number {
  return MONTHS.indexOf(word.toLowerCase().slice(0, 3));
}

function weekdayIndex(word: string): number {
  const w = word.toLowerCase().slice(0, 3);
  return WEEKDAYS.findIndex((d) => d.startsWith(w));
}

export interface When {
  at: number | null;
  /** the text with the date/time words removed */
  rest: string;
}

/**
 * Finds a due time in free text, relative to `now` (for imports: the message's own time).
 * Dates without a time: 9 AM; tonight / aaj raat: 8 PM; EOD / today: 6 PM; end of week: Fri 5 PM.
 */
export function parseWhen(text: string, now = Date.now()): When {
  let rest = ` ${text} `;
  let day: number | null = null; // start of the day, local time
  let hour: number | null = null;
  let minute = 0;
  let relative: number | null = null;

  const take = (re: RegExp): RegExpMatchArray | null => {
    const m = rest.match(re);
    if (m) rest = rest.replace(m[0], " ");
    return m;
  };

  // "Friday nahi, Monday tak" / "not Friday, Monday": the first date was rejected, drop it.
  take(new RegExp(`\\b(?:${WD_RE}|kal|aaj|tomorrow|today)\\s+nahi\\b[,;]?`, "i"));
  take(new RegExp(`\\bnot\\s+(?:${WD_RE}|tomorrow|today)\\s*[,;]`, "i"));

  let m: RegExpMatchArray | null;
  if ((m = take(/\b(?:in|within)\s+(\d+|an?|half an)\s*(min(?:ute)?s?|hours?|hrs?|ghante|days?|din|weeks?)\b/i))) {
    const n = m[1].startsWith("half") ? 0.5 : /^an?$/i.test(m[1]) ? 1 : Number(m[1]);
    const unit = m[2].toLowerCase();
    const ms = unit.startsWith("min") ? 60_000 : /^(h|g)/.test(unit) ? HOUR : /^(d)/.test(unit) ? DAY : 7 * DAY;
    relative = now + n * ms;
  }

  // Time of day: 5pm, 5:30 pm, 17:00, at 6, noon, "shaam 5 baje", "5 baje"
  const partOfDay = rest.match(/\b(subah|morning|dopahar|afternoon|shaam|sham|evening|raat|night)\b/i)?.[1]?.toLowerCase();
  if ((m = take(/\b(?:at\s+)?(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)\b/i))) {
    hour = (Number(m[1]) % 12) + (m[3].toLowerCase() === "pm" ? 12 : 0);
    minute = Number(m[2] ?? 0);
  } else if ((m = take(/\b(?:at\s+)?([01]?\d|2[0-3]):([0-5]\d)\b/))) {
    hour = Number(m[1]);
    minute = Number(m[2]);
    // "at 5:30" means 17:30 like "at 5" does; "05:30" and "subah 5:30" stay morning
    const morning = partOfDay && /subah|morning/.test(partOfDay);
    if (!m[1].startsWith("0") && hour >= 1 && hour <= 7 && !morning) hour += 12;
  } else if ((m = take(/\b(?:at\s+)?noon\b/i))) {
    hour = 12;
  } else if (
    (m = take(/\b(?:at\s+)?(\d{1,2})(?:[:.](\d{2}))?\s*baje\b/i)) ||
    (m = take(/\b(?:at|by)\s+(\d{1,2})\b(?![\d:./%]|\s*[A-Za-z%])/i))
  ) {
    const h = Number(m[1]);
    minute = Number(m[2] ?? 0);
    const pm = partOfDay ? /shaam|sham|evening|raat|night|dopahar|afternoon/.test(partOfDay) : h >= 1 && h <= 7;
    hour = pm && h < 12 ? h + 12 : h; // "at 6" / "6 baje" means 6 PM; "subah 6 baje" 6 AM
  }

  const today = startOfDay(now);
  const tod = (fallback: number) => {
    if (hour !== null) return;
    hour = partOfDay
      ? ({ subah: 9, morning: 9, dopahar: 14, afternoon: 14, shaam: 18, sham: 18, evening: 18, raat: 20, night: 20 } as Record<string, number>)[partOfDay]
      : fallback;
  };

  // "12 Dec", "Dec 12th", "on the 15th": this year's date, or next year's / next month's if it has passed.
  let dated: number | null = null;
  const takeDate = (): number | null => {
    const dm = rest.match(new RegExp(`\\b(?:by\\s+|on\\s+|before\\s+)?(?:the\\s+)?(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH_RE}\\b`, "i"));
    const md = rest.match(new RegExp(`\\b(?:by\\s+|on\\s+|before\\s+)?${MONTH_RE}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`, "i"));
    const ord = rest.match(/\b(?:by\s+|on\s+|before\s+)?the\s+(\d{1,2})(?:st|nd|rd|th)\b/i);
    const found = dm ? { m: dm, d: Number(dm[1]), mon: monthIndex(dm[2]) } : md ? { m: md, d: Number(md[2]), mon: monthIndex(md[1]) } : ord ? { m: ord, d: Number(ord[1]), mon: -1 } : null;
    if (!found || found.d < 1 || found.d > 31) return null;
    rest = rest.replace(found.m[0], " ");
    const t = new Date(today);
    if (found.mon >= 0) {
      let cand = new Date(t.getFullYear(), found.mon, found.d).getTime();
      if (cand < today) cand = new Date(t.getFullYear() + 1, found.mon, found.d).getTime();
      return cand;
    }
    let cand = new Date(t.getFullYear(), t.getMonth(), found.d).getTime();
    if (cand < today) cand = new Date(t.getFullYear(), t.getMonth() + 1, found.d).getTime();
    return cand;
  };
  // Weekdays. "sat", "sun" and "wed" are also English words, so in lowercase they need a lead-in
  // ("by sat", "on wed") to count.
  const takeWeekday = (): RegExpMatchArray | null => {
    const re = new RegExp(`\\b(by\\s+|on\\s+|before\\s+|this\\s+|next\\s+|coming\\s+)?${WD_RE}(?:\\s+tak|\\s+ko)?\\b`, "gi");
    for (const wm of rest.matchAll(re)) {
      const bare = !wm[1] && !/\s(?:tak|ko)$/i.test(wm[0]);
      if (bare && /^(?:sat|sun|wed)$/.test(wm[0].trim())) continue; // lowercase, short, no lead-in
      rest = rest.replace(wm[0], " ");
      return wm;
    }
    return null;
  };

  // "EOD" sets the time; the day comes from another word ("tomorrow EOD", "Monday EOD") or is today.
  const eod = take(/\b(?:by\s+|before\s+)?(?:end of (?:the )?day|eod)(?:\s+tak)?\b/i);
  if (eod && hour === null) hour = 18;

  if ((m = take(/\b(?:by\s+|before\s+)?(?:tonight|this evening|aaj raat)(?:\s+tak)?\b/i))) {
    day = today;
    if (hour === null) hour = 20;
  } else if ((m = take(/\b(?:by\s+|before\s+)?(?:today|aaj)(?:\s+tak)?\b/i))) {
    day = today;
    tod(18);
  } else if ((m = take(/\b(?:by\s+|before\s+)?(?:day after tomorrow|parso|parson)(?:\s+tak)?\b/i))) {
    day = addDays(today, 2);
    tod(9);
  } else if ((m = take(/\b(?:by\s+|before\s+)?(?:tomorrow|tmrw|tmr|kal)(?:\s+tak)?\b/i))) {
    // "kal" also means "yesterday"; in a promise it is almost always tomorrow (see PARSER_LIMITS.md)
    day = addDays(today, 1);
    tod(9);
  } else if ((m = take(/\b(?:by\s+|before\s+)?(?:next week|agle hafte|end of (?:the )?week|eow|is hafte)(?:\s+tak)?\b/i))) {
    const isEnd = /end|eow|is hafte/i.test(m[0]);
    const cur = new Date(today).getDay();
    let add = isEnd ? (5 - cur + 7) % 7 : (1 - cur + 7) % 7; // Friday, or next Monday
    if (add === 0 && !isEnd) add = 7;
    tod(isEnd ? 17 : 9);
    if (add === 0 && atTime(today, hour!, minute) <= now) add = 7; // "end of week" said on Friday night
    day = addDays(today, add);
  } else if ((dated = takeDate()) !== null) {
    day = dated;
    tod(9);
  } else if ((m = takeWeekday())) {
    const target = weekdayIndex(m[2]);
    const cur = new Date(today).getDay();
    let add = (target - cur + 7) % 7;
    tod(9);
    // Same weekday as today: today if that time is still ahead, otherwise next week.
    if (add === 0 && atTime(today, hour!, minute) <= now) add = 7;
    if (/^\s*next\s/i.test(m[0]) && add < 7) add += 7; // "next Friday" = the one after this week's
    day = addDays(today, add);
  }

  if (eod && day === null) day = today;
  let at: number | null = relative;
  if (at === null && (day !== null || hour !== null)) {
    at = atTime(day ?? today, hour ?? 9, minute);
    if (day === null && at <= now) at = atTime(addDays(today, 1), hour ?? 9, minute); // "at 6pm" when it's 7pm -> tomorrow
    // "today" / "EOD" / "tonight" said after that hour: still today, but not already overdue
    else if (day === today && at <= now) at = Math.min(now + HOUR, atTime(today, 23, 59));
  }
  // "tomorrow morning", "kal subah": the part of day was used for the time, so drop it from the text
  if (partOfDay && at !== null) rest = rest.replace(new RegExp(`\\b${partOfDay}\\b`, "i"), " ");
  rest = rest.replace(/\s+tak\b/gi, " ");
  return { at, rest: rest.replace(/\s+/g, " ").replace(/\s+([,.!?])/g, "$1").trim() };
}

const NOT_NAMES = new Set(["The", "A", "An", "My", "Our", "Them", "Him", "Her", "Me", "You", "Everyone", "Team", "All", "It", "This", "That"]);
const PERSON_VERBS =
  /\b(?:send|reply to|respond to|call|email|mail|text|message|ping|tell|ask|pay|meet|thank|remind|follow up with|get back to|share with|invite|introduce)\s+([A-Z][a-z]+)\b/;

/** The person a promise is for: "@yash", "call Priya", "... to Yash", "... for Rohit". */
export function guessPerson(text: string): string {
  const at = text.match(/(?:^|\s)@([A-Za-z][\w-]*)/); // "@yash", but not an email address
  if (at) return cap(at[1]);
  const m = text.replace(/^\s*[A-Z]/, (c) => c.toLowerCase()).match(PERSON_VERBS);
  if (m && !NOT_NAMES.has(m[1])) return m[1];
  for (const w of text.matchAll(/\b(?:with|to|for|from)\s+([A-Z][a-z]+)\b/g)) {
    if (!NOT_NAMES.has(w[1]) && weekdayIndex(w[1]) < 0) return w[1];
  }
  return "";
}

export function cap(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

export function tidyTitle(s: string): string {
  let t = s.replace(/(^|\s)@(\w+)/g, "$1$2").replace(/\s+/g, " ").replace(/^[\s,.;:-]+|[\s,.;:!-]+$/g, "");
  t = t.replace(/^(?:also|just|definitely|quickly|then|sure|ok|okay|haan|ha)[,\s]+/i, "");
  // drop words left dangling after the date words were removed ("book the room for")
  let prev = "";
  while (prev !== t) {
    prev = t;
    t = t.replace(/\s+(?:by|on|at|before|for|until|till|this|next|ko|se)$/i, "").replace(/[\s,.;:!-]+$/, "");
  }
  return cap(t);
}

/** Quick capture. "Yash owes me feedback by Friday" is recognised as owed to me. */
export function parseQuickAdd(text: string, now = Date.now()): CommitmentInput {
  const { at, rest } = parseWhen(text, now);
  let direction: Direction = "i_owe";
  let person = "";
  let title = rest;
  const owes = rest.match(/^([A-Z][a-z]+)\s+(?:owes me|will send me|will get me|promised(?: me)?|will)\s+(.*)$/);
  const waiting = rest.match(/^waiting (?:on|for) ([A-Z][a-z]+)\s*(?:for|to)?\s*(.*)$/i);
  if (owes) {
    direction = "owed_to_me";
    person = owes[1];
    title = owes[2] || rest;
  } else if (waiting) {
    direction = "owed_to_me";
    person = cap(waiting[1]);
    title = waiting[2] || rest;
  } else {
    person = guessPerson(rest);
  }
  return {
    title: tidyTitle(title),
    notes: "",
    person,
    source: "manual",
    direction,
    dueAt: at,
    remindAt: reminderFor(at, now),
    sourceRef: "",
  };
}

/** Remind at the due time itself (the brief: "when a promise is due"), never in the past. */
export function reminderFor(dueAt: number | null, now = Date.now()): number | null {
  return dueAt === null ? null : Math.max(now + 60_000, dueAt);
}
