// "Ask Ora": plain-language questions answered from the promises on this device.
// Pattern rules, no model; anything they don't understand falls back to full-text search.

import { cap, startOfDay } from "./parse";
import type { Commitment } from "./types";

const DAY = 86_400_000;

export interface Answer {
  text: string;
  items: Commitment[];
  /** true = not understood; the caller searches instead */
  fallback?: boolean;
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function askOra(q: string, items: Commitment[], now = Date.now()): Answer {
  const open = items.filter((c) => c.status === "open" && !c.deleted);
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  let m: RegExpMatchArray | null;

  if ((m = q.match(/what (?:do|did) i (?:owe|promise(?: to)?)\s+([a-z]+)/i))) {
    const r = open.filter((c) => c.direction === "i_owe" && same(c.person, m![1]));
    return { text: r.length ? `You owe ${cap(m[1])} ${count(r.length, "thing", "things")}.` : `You don't owe ${cap(m[1])} anything right now.`, items: r };
  }
  if ((m = q.match(/what (?:does|did) ([a-z]+) owe me|(?:waiting|wait) (?:on|for) ([a-z]+)|what (?:is|has) ([a-z]+) promised/i))) {
    const who = m[1] ?? m[2] ?? m[3];
    const r = open.filter((c) => c.direction === "owed_to_me" && same(c.person, who));
    return { text: r.length ? `${cap(who)} owes you ${count(r.length, "thing", "things")}.` : `${cap(who)} doesn't owe you anything right now.`, items: r };
  }
  if (/overdue|late|missed/i.test(q)) {
    const r = open.filter((c) => c.dueAt !== null && c.dueAt < now);
    return { text: r.length ? `${count(r.length, "thing is", "things are")} overdue.` : "Nothing is overdue.", items: r };
  }
  const span = /today|tonight/i.test(q) ? 1 : /tomorrow/i.test(q) ? 2 : /this week|week/i.test(q) ? 7 : 0;
  if (span) {
    const end = startOfDay(now) + span * DAY;
    const start = /tomorrow/i.test(q) ? startOfDay(now) + DAY : startOfDay(now);
    const r = open.filter((c) => c.dueAt !== null && c.dueAt < end && c.dueAt >= start);
    const label = span === 1 ? "today" : span === 2 ? "tomorrow" : "this week";
    return { text: r.length ? `${count(r.length, "thing is", "things are")} due ${label}.` : `Nothing is due ${label}.`, items: r };
  }
  if (/who (?:do i owe|am i waiting)/i.test(q)) {
    const dir = /waiting/i.test(q) ? "owed_to_me" : "i_owe";
    const r = open.filter((c) => c.direction === dir && c.person);
    const names = [...new Set(r.map((c) => c.person))];
    return { text: names.length ? names.join(", ") : "Nobody.", items: r };
  }
  return { text: "", items: [], fallback: true };
}
