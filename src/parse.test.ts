// npm test. Dates are checked in India time so the results don't depend on the machine.
process.env.TZ = "Asia/Kolkata";

import assert from "node:assert/strict";
import { test } from "node:test";
import { parseQuickAdd, parseWhen } from "./parse";

// Thursday 3 Dec 2026, 10:00 local time
const NOW = new Date(2026, 11, 3, 10, 0).getTime();
const at = (text: string, now = NOW) => {
  const t = parseWhen(text, now).at;
  return t === null ? null : new Date(t);
};
const ymdh = (d: Date | null) => (d ? `${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}` : null);

test("the brief's example: Send the deck to Yash by Friday 5pm", () => {
  const q = parseQuickAdd("Send the deck to Yash by Friday 5pm", NOW);
  assert.equal(q.title, "Send the deck to Yash");
  assert.equal(q.person, "Yash");
  assert.equal(ymdh(new Date(q.dueAt!)), "12/4 17:00"); // this Friday, 17:00 local
  assert.equal(q.direction, "i_owe");
});

test("English relative dates", () => {
  assert.equal(ymdh(at("call mom tonight")), "12/3 20:00");
  assert.equal(ymdh(at("tomorrow")), "12/4 9:00");
  assert.equal(ymdh(at("by EOD")), "12/3 18:00");
  assert.equal(ymdh(at("by tomorrow EOD")), "12/4 18:00");
  assert.equal(ymdh(at("Monday EOD")), "12/7 18:00");
  assert.equal(ymdh(at("end of week")), "12/4 17:00");
  assert.equal(parseWhen("review it in 2 hours", NOW).at, NOW + 2 * 3_600_000);
  assert.equal(at("no date here"), null);
});

test("a time that already passed today moves to tomorrow", () => {
  assert.equal(ymdh(at("at 9am")), "12/4 9:00");
  assert.equal(ymdh(at("at 6")), "12/3 18:00"); // a bare small hour means PM
});

test("same weekday: today if still ahead, else next week", () => {
  assert.equal(ymdh(at("by Thursday 5pm")), "12/3 17:00");
  assert.equal(ymdh(at("by Thursday 9am")), "12/10 9:00");
  assert.equal(ymdh(at("next Friday")), "12/11 9:00"); // documented choice: the one after this week's
});

test("Hinglish dates", () => {
  assert.equal(ymdh(at("kal tak bhej dunga")), "12/4 9:00");
  assert.equal(ymdh(at("kal subah")), "12/4 9:00");
  assert.equal(ymdh(at("kal shaam 5 baje")), "12/4 17:00");
  assert.equal(ymdh(at("parso tak")), "12/5 9:00");
  assert.equal(ymdh(at("aaj raat")), "12/3 20:00");
  assert.equal(ymdh(at("EOD tak")), "12/3 18:00");
  assert.equal(ymdh(at("6 baje tak")), "12/3 18:00");
  assert.equal(ymdh(at("Monday tak")), "12/7 9:00");
  assert.equal(ymdh(at("Friday nahi, Monday tak bhej dunga")), "12/7 9:00"); // moved date
  assert.equal(parseWhen("kal subah tak bhej dungi", NOW).rest, "bhej dungi");
});

test("quick add: owed to me, waiting on, no person", () => {
  const b = parseQuickAdd("Srushti owes me the signed contract", NOW);
  assert.equal(b.direction, "owed_to_me");
  assert.equal(b.person, "Srushti");
  assert.equal(b.title, "The signed contract");
  const w = parseQuickAdd("waiting on Rohit for the invoice by Monday", NOW);
  assert.equal(w.direction, "owed_to_me");
  assert.equal(w.person, "Rohit");
  assert.equal(parseQuickAdd("Renew the domain", NOW).person, "");
  assert.equal(parseQuickAdd("Renew the domain", NOW).dueAt, null);
});

test("reminder is at the due time, never in the past", () => {
  const q = parseQuickAdd("call Priya at 4pm", NOW);
  assert.equal(q.remindAt, q.dueAt);
  assert.equal(q.person, "Priya");
});

test("review fixes: 'at 5:30', 'by 5', calendar dates, lowercase sat/sun, past 'today'", () => {
  assert.equal(ymdh(at("call Priya at 5:30")), "12/3 17:30");
  assert.equal(ymdh(at("standup 09:30 tomorrow")), "12/4 9:30");
  assert.equal(ymdh(at("subah 5:30 gym")), "12/4 5:30");
  assert.equal(ymdh(at("send it by 5")), "12/3 17:00");
  assert.equal(at("invite by 5 people"), null);
  assert.equal(ymdh(at("Book tickets for Dec 12 at 5pm")), "12/12 17:00");
  assert.equal(ymdh(at("Pay rent on 1 Jan")), "1/1 9:00");
  assert.equal(ymdh(at("submit by the 15th")), "12/15 9:00");
  assert.equal(ymdh(at("renew it by the 2nd")), "1/2 9:00");
  assert.equal(parseWhen("Book tickets for Dec 12 at 5pm", NOW).rest, "Book tickets for");
  assert.equal(at("we sat down and talked"), null);
  assert.equal(at("the sun was out"), null);
  assert.equal(ymdh(at("by sat")), "12/5 9:00");
  assert.equal(ymdh(at("Sat")), "12/5 9:00");
  const evening = new Date(2026, 11, 3, 19, 0).getTime();
  assert.equal(ymdh(at("finish it today", evening)), "12/3 20:00");
  const fridayNight = new Date(2026, 11, 4, 20, 0).getTime();
  assert.equal(ymdh(at("end of week", fridayNight)), "12/11 17:00");
});

test("tester findings: night hours, p.m., ghante mein, real calendar dates, links, possessive weekdays", () => {
  assert.equal(ymdh(at("tonight at 11")), "12/3 23:00");
  assert.equal(ymdh(at("tonight at 1am")), "12/4 1:00");
  assert.equal(ymdh(at("raat 1 baje")), "12/4 1:00");
  assert.equal(ymdh(at("by 5 p.m.")), "12/3 17:00");
  assert.equal(ymdh(at("2 ghante mein")), "12/3 12:00");
  assert.equal(ymdh(at("do din mein")), "12/5 10:00");
  assert.equal(ymdh(at("on the 31st", new Date(2026, 10, 5, 10).getTime())), "12/31 9:00");
  assert.equal(at("31 Feb"), null);
  assert.equal(at("pick the 2nd option please"), null);
  assert.equal(at("see https://x.com/monday-review"), null);
  assert.equal(parseWhen("see https://x.com/monday-review", NOW).rest, "see https://x.com/monday-review");
  assert.equal(ymdh(at("I saw Monday's deck, send by friday")), "12/4 9:00");
  assert.equal(parseQuickAdd("Talk to Mr. Sharma tomorrow", NOW).person, "Sharma");
});
