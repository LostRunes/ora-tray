// Run with: npm test
import assert from "node:assert/strict";
import { askOra, extractCommitments, extractFromEmail, parseQuickAdd, parseWhen } from "./parse";
import type { Commitment } from "./types";

// Thursday 3 Dec 2026, 10:00 local time
const NOW = new Date(2026, 11, 3, 10, 0).getTime();
const d = (t: number | null) => (t === null ? null : new Date(t));

let n = 0;
function test(name: string, fn: () => void) {
  fn();
  n++;
  console.log("ok -", name);
}

test("weekday + time", () => {
  const w = parseWhen("send the deck by Friday 6pm", NOW);
  assert.equal(d(w.at)!.getDay(), 5);
  assert.equal(d(w.at)!.getHours(), 18);
  assert.equal(w.rest, "send the deck");
});
test("tonight / tomorrow / relative", () => {
  assert.equal(d(parseWhen("call mom tonight", NOW).at)!.getHours(), 20);
  assert.equal(d(parseWhen("tomorrow", NOW).at)!.getDate(), 4);
  assert.equal(parseWhen("review it in 2 hours", NOW).at, NOW + 2 * 3_600_000);
  assert.equal(parseWhen("no date here", NOW).at, null);
});
test("a time that already passed today moves to tomorrow", () => {
  assert.equal(d(parseWhen("at 9am", NOW).at)!.getDate(), 4);
});
test("quick add finds person and direction", () => {
  const a = parseQuickAdd("Send Yash the deck by Friday 6pm", NOW);
  assert.equal(a.title, "Send Yash the deck");
  assert.equal(a.person, "Yash");
  assert.equal(a.direction, "i_owe");
  const b = parseQuickAdd("Srushti owes me the signed contract", NOW);
  assert.equal(b.direction, "owed_to_me");
  assert.equal(b.person, "Srushti");
  assert.equal(b.title, "The signed contract");
});
test("extractor: chat", () => {
  const f = extractCommitments(
    "Yash: did you see the deck?\nMe: Not yet! I'll send you the deck tonight\nYash: I'll share feedback by Friday",
    "whatsapp",
    NOW,
  );
  assert.equal(f.length, 2);
  assert.equal(f[0].title, "Send Yash the deck");
  assert.equal(f[0].direction, "i_owe");
  assert.equal(f[1].direction, "owed_to_me");
  assert.equal(f[1].person, "Yash");
});
test("extractor: email greeting names the person", () => {
  const f = extractCommitments("Hi Srushti,\n\nI'll send the revised proposal by tomorrow 5pm.\n\nBest", "gmail", NOW);
  assert.equal(f.length, 1);
  assert.equal(f[0].person, "Srushti");
  assert.equal(d(f[0].dueAt)!.getHours(), 17);
});
test("ask ora", () => {
  const base = {
    notes: "", source: "manual", remindAt: null, status: "open", doneAt: null, createdAt: 0, updatedAt: 0, hlc: "", deleted: false,
  } as const;
  const items: Commitment[] = [
    { ...base, id: "1", title: "Reply", person: "Srushti", direction: "i_owe", dueAt: NOW + 3_600_000 },
    { ...base, id: "2", title: "Contract", person: "Srushti", direction: "owed_to_me", dueAt: NOW - 86_400_000 },
  ];
  assert.equal(askOra("What do I owe srushti?", items, NOW).items.length, 1);
  assert.equal(askOra("what does Srushti owe me", items, NOW).items[0].id, "2");
  assert.equal(askOra("what's overdue", items, NOW).items.length, 1);
  assert.equal(askOra("what's due today", items, NOW).items.length, 1);
  assert.ok(askOra("pricing page", items, NOW).fallback);
});
test("title cleanup", () => {
  const f = extractCommitments("Me: Great, I will also book the meeting room for Monday 11am", "slack", NOW);
  assert.equal(f[0].title, "Book the meeting room");
});
test("real email: they promise / I promise", () => {
  const base = { id: "x", toName: "Asha Verma", toEmail: "asha@example.com", fromEmail: "karan@example.com", fromName: "Karan Mehta", subject: "Next steps", fromMe: false };
  const theirs = extractFromEmail({ ...base, body: "Hi Asha,\nGreat chatting today. I\'ll send you the offer letter by Friday.\nBest,\nKaran" }, NOW);
  assert.equal(theirs.length, 1);
  assert.equal(theirs[0].direction, "owed_to_me");
  assert.equal(theirs[0].person, "Karan");
  assert.equal(theirs[0].title, "Send me the offer letter");
  const mine = extractFromEmail({ ...base, fromMe: true, fromName: "Asha", toName: "Karan Mehta", toEmail: "karan@example.com", body: "Hi Karan, I'm gonna share the tray demo video tomorrow evening." }, NOW);
  assert.equal(mine[0].direction, "i_owe");
  assert.equal(mine[0].person, "Karan");
  assert.equal(d(mine[0].dueAt)!.getHours(), 18);
});
test("requests with a deadline (asked by me / asked of me)", () => {
  const base = { id: "x", fromName: "Asha Verma", fromEmail: "asha@example.com", toName: "Random", toEmail: "random@example.com", subject: "Fill the review report", fromMe: true };
  for (const body of ["Full the review report by 7pm today", "Please fill the review report by 7pm today", "Can you fill the review report by 7pm today?"]) {
    const f = extractFromEmail({ ...base, body }, NOW);
    assert.equal(f.length, 1, body);
    assert.equal(f[0].direction, "owed_to_me");
    assert.equal(f[0].person, "Random");
    assert.equal(d(f[0].dueAt)!.getHours(), 19);
  }
  const asked = extractFromEmail({ ...base, fromMe: false, fromName: "Karan Mehta", toName: "Asha", subject: "Demo", body: "Hi Asha, please send your demo video by Friday." }, NOW);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].direction, "i_owe");
  assert.equal(asked[0].title, "Send my demo video");
  // a request answered by a promise stays one item; chit-chat with a date is not a task
  assert.equal(extractCommitments("Yash: can you send the deck by tomorrow?\nMe: sure, I'll send it tonight", "whatsapp", NOW).length, 1);
  assert.equal(extractCommitments("Me: Thanks for the call today", "whatsapp", NOW).length, 0);
  assert.equal(extractCommitments("Me: The meeting went well yesterday", "whatsapp", NOW).length, 0);
});
console.log(`\n${n} passed`);
