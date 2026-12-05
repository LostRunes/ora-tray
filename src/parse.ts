// Natural-language helpers. All of this runs on the device; nothing is sent anywhere.
//
// * parseQuickAdd: "Send Yash the deck by Friday 6pm"  ->  title, person, due time
// * extractCommitments: finds promises in a pasted chat or email (rule-based demo
//   of the connector "extractor"; production would use an on-device or paid
//   no-training model, with the user approving each item)
// * askOra: answers "What do I owe Srushti?" style questions from local data

import type { Commitment, CommitmentInput, Direction, Source } from "./types";

const DAY = 86_400_000;
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const WD_RE = "(sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)(?:day|nesday|rsday|urday|sday)?";

function atTime(base: Date, h: number, m = 0): number {
  const d = new Date(base);
  d.setHours(h, m, 0, 0);
  return d.getTime();
}

function startOfDay(t: number): number {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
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

/** Finds a due time in free text. Dates without a time default to 9 AM (tonight = 8 PM). */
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

  let m: RegExpMatchArray | null;
  if ((m = take(/\bin\s+(\d+|an?|half an)\s*(min(?:ute)?s?|hours?|hrs?|days?|weeks?)\b/i))) {
    const n = m[1].startsWith("half") ? 0.5 : /^an?$/i.test(m[1]) ? 1 : Number(m[1]);
    const unit = m[2].toLowerCase();
    const ms = unit.startsWith("min") ? 60_000 : unit.startsWith("h") ? 3_600_000 : unit.startsWith("d") ? DAY : 7 * DAY;
    relative = now + n * ms;
  }

  // time of day: 6pm, 6:30 pm, 18:00, at 6, noon
  if ((m = take(/\b(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i))) {
    hour = (Number(m[1]) % 12) + (m[3].toLowerCase() === "pm" ? 12 : 0);
    minute = Number(m[2] ?? 0);
  } else if ((m = take(/\b(?:at\s+)?([01]?\d|2[0-3]):([0-5]\d)\b/))) {
    hour = Number(m[1]);
    minute = Number(m[2]);
  } else if ((m = take(/\b(?:at\s+)?noon\b/i))) {
    hour = 12;
  } else if ((m = take(/\bat\s+(\d{1,2})\b/i))) {
    const h = Number(m[1]);
    hour = h >= 1 && h <= 7 ? h + 12 : h; // "at 6" means 6 PM
  }

  const today = startOfDay(now);
  if ((m = take(/\b(?:by\s+|before\s+)?(tonight|this evening)\b/i))) {
    day = today;
    if (hour === null) hour = 20;
  } else if ((m = take(/\b(?:by\s+|before\s+)?(?:end of (?:the )?day|eod|today)\b/i))) {
    day = today;
    if (hour === null) hour = m[0].toLowerCase().includes("today") ? 18 : 18;
  } else if ((m = take(/\b(?:by\s+|before\s+)?(?:tomorrow|tmrw|tmr)(?:\s+(morning|evening|night))?\b/i))) {
    day = today + DAY;
    if (hour === null) hour = m[1] ? ({ morning: 9, evening: 18, night: 20 } as Record<string, number>)[m[1].toLowerCase()] : 9;
  } else if ((m = take(/\b(?:by\s+|before\s+)?(?:next week|end of (?:the )?week|eow)\b/i))) {
    const d = new Date(today);
    const isEnd = /end|eow/i.test(m[0]);
    const target = isEnd ? 5 : 1; // Friday or Monday
    let add = (target - d.getDay() + 7) % 7;
    if (add === 0 || !isEnd) add = add === 0 ? 7 : add;
    day = today + add * DAY;
    if (hour === null) hour = isEnd ? 17 : 9;
  } else if ((m = take(new RegExp(`\\b(?:by\\s+|on\\s+|before\\s+|this\\s+|next\\s+)?${WD_RE}\\b`, "i")))) {
    const target = weekdayIndex(m[1]);
    const cur = new Date(today).getDay();
    let add = (target - cur + 7) % 7;
    if (add === 0) add = 7;
    if (/^\s*next\s/i.test(m[0]) && add < 7) add += 7;
    day = today + add * DAY;
    if (hour === null) hour = 9;
  }

  let at: number | null = relative;
  if (at === null && (day !== null || hour !== null)) {
    const base = new Date(day ?? today);
    at = atTime(base, hour ?? 9, minute);
    if (day === null && at <= now) at += DAY; // "at 6pm" when it's already 7pm -> tomorrow
  }
  return { at, rest: rest.replace(/\s+/g, " ").replace(/\s+([,.!?])/g, "$1").trim() };
}

const PERSON_VERBS =
  /\b(?:send|reply to|respond to|call|email|mail|text|message|ping|tell|ask|pay|meet|thank|remind|follow up with|get back to|share with|invite|introduce)\s+([A-Z][a-z]+)\b/;

export function guessPerson(text: string): string {
  const at = text.match(/@([A-Za-z][\w-]*)/);
  if (at) return cap(at[1]);
  const m = text.replace(/^\s*[A-Z]/, (c) => c.toLowerCase()).match(PERSON_VERBS);
  if (m && !["The", "A", "An", "My", "Our", "Them", "Him", "Her"].includes(m[1])) return m[1];
  const w = text.match(/\b(?:with|to|for|from)\s+([A-Z][a-z]+)\b/);
  if (w && !WEEKDAYS.includes(w[1].toLowerCase()) && !["Monday", "The"].includes(w[1])) return w[1];
  return "";
}

function cap(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

function tidyTitle(s: string): string {
  let t = s.replace(/@(\w+)/g, "$1").replace(/\s+/g, " ").replace(/^[\s,.;:-]+|[\s,.;:!-]+$/g, "");
  t = t.replace(/^(?:also|just|definitely|quickly|then)\s+/i, "");
  // drop prepositions left dangling after the date words were removed ("book the room for")
  let prev = "";
  while (prev !== t) {
    prev = t;
    t = t.replace(/\s+(?:by|on|at|before|for|until|this|next)$/i, "").replace(/[\s,.;:!-]+$/, "");
  }
  return cap(t);
}

/** Quick-add bar. "Yash owes me feedback by Friday" is recognised as owed to me. */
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
    remindAt: at === null ? null : Math.max(now + 60_000, at - 30 * 60_000),
  };
}

// ------------------------------------------------------------------ extractor

const PROMISE =
  /\b(?:i['’]?ll make sure to|i['’]ll|i will|we['’]ll|we will|i can|let me|i'?m going to|im going to|i am going to|i'?m gonna|im gonna|i shall|i promise to|i commit to|sure,? i'?ll)\s+(.+)/i;
const ME = /^(me|you|i)$/i;
// Requests: "can you / please / make sure you ..." or an instruction that carries a deadline
// ("Fill the review report by 7pm today"). Asked by me => I'm waiting on them; asked of me => I owe it.
const REQUEST =
  /^(?:(?:hey|hi|hello|dear|ok|okay|so|and|also)(?: [A-Za-z]+)?[,\s]+)?(?:(?:can|could|would|will) (?:you|u)(?: please)?|please|pls|plz|kindly|make sure (?:you |to )?|(?:you )?(?:need|have) to|(?:i )?need you to|remember to|don'?t forget to)\s+(.+)/i;
const DEADLINE = /\b(?:by|before|until|till|no later than|eod|end of (?:the )?day|asap|today|tonight|tomorrow)\b/i;
const NOT_A_TASK = /^(?:i|we|it|this|that|these|those|there|here|thanks|thank|hope|hi|hello|dear|great|good|sorry|regards|best|the meeting|our|my|your)\b/i;

export interface Found extends CommitmentInput {
  quote: string;
}

/**
 * Finds promises in pasted text.
 * Chats look like "Yash: can you send the deck?" / "Me: sure, I'll send it tonight".
 * Emails are treated as written by me; the greeting ("Hi Srushti,") names the person.
 */
export function extractCommitments(text: string, source: Source, now = Date.now(), counterpartHint = ""): Found[] {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const speakers = new Set<string>();
  const parsed = lines.map((l) => {
    const m = l.match(/^(?:\[[^\]]*\]\s*)?([A-Za-z][\w .'-]{0,24}?):\s+(.*)$/);
    if (m && !/^(subject|from|to|cc|re|date)$/i.test(m[1])) {
      speakers.add(m[1].trim());
      return { who: m[1].trim(), say: m[2] };
    }
    return { who: "Me", say: l };
  });
  const others = [...speakers].filter((s) => !ME.test(s));
  const greeting = text.match(/^\s*(?:hi|hey|hello|dear)\s+([A-Z][a-z]+)/im);
  const counterpart = counterpartHint || others[0] || (greeting ? greeting[1] : "");

  const out: Found[] = [];
  const requests: Found[] = [];
  for (const { who, say } of parsed) {
    for (const sentence of say.split(/(?<=[.!?])\s+/)) {
      const m = sentence.match(PROMISE);
      if (!m) {
        const r = findRequest(sentence, who, counterpart, source, now);
        if (r) requests.push(r);
        continue;
      }
      const mine = ME.test(who);
      const person = mine ? counterpart : who;
      let body = m[1].replace(/[.!?]+$/, "");
      if (/^(do|do it|do that|try)$/i.test(body.trim())) continue;
      const { at, rest } = parseWhen(body, now);
      body = rest;
      if (mine && person) body = body.replace(/\b(you|u)\b/i, person);
      if (!mine) body = body.replace(/\b(you|u)\b/i, "me");
      const title = tidyTitle(body);
      if (title.length < 3) continue;
      out.push({
        title,
        notes: `"${sentence.trim()}" (${who})`,
        person,
        source,
        direction: mine ? "i_owe" : "owed_to_me",
        dueAt: at,
        remindAt: at === null ? null : Math.max(now + 60_000, at - 60 * 60_000),
        quote: sentence.trim(),
      });
    }
  }
  // Requests I made always count (I'm waiting on them). Requests made of me only count when
  // nobody promised anything in the text, so "Yash: can you…" + "Me: sure, I'll…" stays one item.
  const promised = out.length > 0;
  for (const r of requests) {
    if (r.direction === "i_owe" && promised) continue;
    out.push(r);
  }
  // the email subject often repeats the body: keep one item per title
  const seen = new Set<string>();
  return out.filter((f) => {
    const k = f.title.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function findRequest(sentence: string, who: string, counterpart: string, source: Source, now: number): Found | null {
  const s = sentence.trim().replace(/[.!?]+$/, "");
  let body: string;
  const m = s.match(REQUEST);
  if (m) body = m[1];
  else if (DEADLINE.test(s) && !NOT_A_TASK.test(s) && /^[A-Za-z]/.test(s) && s.split(/\s+/).length >= 3) body = s;
  else return null;
  const { at, rest } = parseWhen(body, now);
  if (!m && at === null) return null; // a bare instruction needs a real date/time to count
  const mine = ME.test(who);
  const person = mine ? counterpart : who;
  let text = rest;
  if (!mine) text = text.replace(/\b(you|u)\b/i, "me").replace(/\byour\b/i, "my");
  const title = tidyTitle(text);
  if (title.length < 3) return null;
  return {
    title,
    notes: `"${sentence.trim()}" (${who})`,
    person,
    source,
    direction: mine ? "owed_to_me" : "i_owe",
    dueAt: at,
    remindAt: at === null ? null : Math.max(now + 60_000, at - 60 * 60_000),
    quote: sentence.trim(),
  };
}

// ------------------------------------------------------------------ Ask Ora

export interface Answer {
  text: string;
  items: Commitment[];
  /** true when no rule matched and the caller should fall back to full-text search */
  fallback?: boolean;
}

function list(n: number, one: string, many: string) {
  return n === 1 ? `1 ${one}` : `${n} ${many}`;
}

export function askOra(q: string, items: Commitment[], now = Date.now()): Answer {
  const open = items.filter((c) => c.status === "open" && !c.deleted);
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  let m: RegExpMatchArray | null;

  if ((m = q.match(/what (?:do|did) i (?:owe|promise(?: to)?)\s+([a-z]+)/i))) {
    const r = open.filter((c) => c.direction === "i_owe" && same(c.person, m![1]));
    return { text: r.length ? `You owe ${cap(m[1])} ${list(r.length, "thing", "things")}.` : `You don't owe ${cap(m[1])} anything right now.`, items: r };
  }
  if ((m = q.match(/what (?:does|did) ([a-z]+) owe me|(?:waiting|wait) (?:on|for) ([a-z]+)|what (?:is|has) ([a-z]+) promised/i))) {
    const who = m[1] ?? m[2] ?? m[3];
    const r = open.filter((c) => c.direction === "owed_to_me" && same(c.person, who));
    return { text: r.length ? `${cap(who)} owes you ${list(r.length, "thing", "things")}.` : `${cap(who)} doesn't owe you anything right now.`, items: r };
  }
  if (/overdue|late|missed/i.test(q)) {
    const r = open.filter((c) => c.dueAt !== null && c.dueAt < now);
    return { text: r.length ? `${list(r.length, "thing is", "things are")} overdue.` : "Nothing is overdue.", items: r };
  }
  const window = /today|tonight/i.test(q) ? 1 : /tomorrow/i.test(q) ? 2 : /this week|week/i.test(q) ? 7 : 0;
  if (window) {
    const end = startOfDay(now) + window * DAY;
    const start = /tomorrow/i.test(q) ? startOfDay(now) + DAY : startOfDay(now);
    const r = open.filter((c) => c.dueAt !== null && c.dueAt < end && c.dueAt >= start);
    const label = window === 1 ? "today" : window === 2 ? "tomorrow" : "this week";
    return { text: r.length ? `${list(r.length, "thing is", "things are")} due ${label}.` : `Nothing is due ${label}.`, items: r };
  }
  if (/who (?:do i owe|am i waiting)/i.test(q)) {
    const dir = /waiting/i.test(q) ? "owed_to_me" : "i_owe";
    const r = open.filter((c) => c.direction === dir && c.person);
    const names = [...new Set(r.map((c) => c.person))];
    return { text: names.length ? names.join(", ") : "Nobody.", items: r };
  }
  return { text: "", items: [], fallback: true };
}

// ------------------------------------------------------------------ real email (Gmail connector)

export interface Mail {
  id: string;
  fromName: string;
  fromEmail: string;
  toName: string;
  toEmail: string;
  subject: string;
  body: string;
  fromMe: boolean;
}

function firstName(name: string): string {
  const n = name.trim().split(/[\s.@_]+/)[0] ?? "";
  return cap(n.toLowerCase());
}

/**
 * Promises in an email. If I sent it, I owe the recipient; if they sent it, they owe me.
 * Signature lines and the quoted thread are already removed by the Rust side.
 */
export function extractFromEmail(m: Mail, now = Date.now()): Found[] {
  const person = firstName(m.fromMe ? m.toName || m.toEmail : m.fromName || m.fromEmail);
  const text = `${m.subject}.\n${m.body}`;
  const speaker = m.fromMe ? "Me" : person || "Them";
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^(thanks|best|regards|cheers|sent from)/i.test(l))
    .map((l) => `${speaker}: ${l.replace(/^[A-Za-z][\w .'-]{0,24}?:\s+/, "")}`)
    .join("\n");
  return extractCommitments(lines, "gmail", now, person).map((f) => ({
    ...f,
    person: f.person || person,
    notes: `Email "${m.subject}" ${m.fromMe ? "to" : "from"} ${m.fromMe ? m.toEmail : m.fromEmail}: ${f.quote}`,
  }));
}
