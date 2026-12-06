process.env.TZ = "Asia/Kolkata";

import assert from "node:assert/strict";
import { test } from "node:test";
import { score } from "../../scripts/eval-extractor";
import { extractFromText, ruleExtractor } from "./rules";
import type { ChatMessage } from "./types";

const NOW = new Date(2026, 11, 3, 10, 0).getTime();
const one = (text: string) => extractFromText(text, "whatsapp", NOW);

test("chat: my promise and theirs", () => {
  const f = one("Yash: did you see the deck?\nMe: Not yet! I'll send you the deck tonight\nYash: I'll share feedback by Friday");
  assert.equal(f.length, 2);
  assert.equal(f[0].title, "Send Yash the deck");
  assert.equal(f[0].direction, "i_owe");
  assert.equal(new Date(f[0].dueAt!).getHours(), 20);
  assert.equal(f[1].direction, "owed_to_me");
  assert.equal(f[1].person, "Yash");
});

test("Hinglish promises", () => {
  assert.equal(one("Me: kal tak bhej dungi")[0]?.direction, "i_owe");
  assert.equal(one("Priya: EOD tak review kar dungi")[0]?.direction, "owed_to_me");
  assert.equal(one("Rohit: haan, Monday tak karunga")[0]?.person, "Rohit");
});

test("traps the rules skip", () => {
  for (const s of [
    "Rohit: I'll try to finish it by Wednesday", // hedge
    "Me: Someone should book the room for Friday", // nobody in particular
    "Rohit: haan haan, I'll definitely finish it today 🙄", // sarcasm
    "Priya: Rohit will send the invoice by Thursday", // promised for someone else
    "Rohit: Thursday nahi ho payega", // cancellation
    "Rohit: Monday ko bhejne ki koshish karunga", // Hinglish hedge
    "Yash: I can't make it tomorrow", // negation
    "Me: Thanks for the call today",
    "Me: The meeting went well yesterday",
    "Priya: This challenge will be fun", // English word ending in -enge
  ]) {
    assert.deepEqual(one(s), [], s);
  }
});

test("a request answered by a promise is one item", () => {
  const f = one("Yash: can you send the customer list by tomorrow?\nMe: sure, kal subah bhej dungi");
  assert.equal(f.length, 1);
  assert.equal(f[0].direction, "i_owe");
  const g = one("Me: Priya can you share the pricing numbers by EOD?\nPriya: haan, 6 baje tak share kar dungi");
  assert.equal(g.length, 1);
  assert.equal(g[0].person, "Priya");
  // a later promise about something else does not swallow the request
  const h = one("Me: Yash please confirm the investor list by Monday\nYash: Next week we'll plan the offsite");
  assert.equal(h.length, 2);
});

test("relative dates resolve against the message's own time", async () => {
  const msgs: ChatMessage[] = [{ source: "whatsapp", ref: "x", sender: "Me", sentAt: new Date(2026, 0, 5, 9).getTime(), text: "I'll send it kal" }];
  const [f] = await ruleExtractor.extract(msgs, ["me"]);
  assert.equal(new Date(f.dueAt!).getDate(), 6); // the day after the message, not after today
});

test("test data: rules stay above the measured precision / recall", async () => {
  const r = await score(ruleExtractor, false);
  assert.ok(r.messages >= 40, "brief: at least 40 messages");
  assert.ok(r.recall >= 0.95, `recall ${r.recall}`);
  assert.ok(r.precision >= 0.9, `precision ${r.precision}`);
});

test("ordinary English that is not a promise or request", () => {
  for (const line of [
    "Priya: let me know if anything changes",
    "Priya: I will not be able to make it tomorrow",
    "Priya: I'll send it tomorrow?",
    "Priya: Please find attached the invoice",
    "Priya: Flight lands tomorrow at 6pm",
  ])
    assert.deepEqual(one(line), [], line);
});

test("a leading 'Sure' is not read as someone's name", () => {
  const f = one("Priya: can you send the deck?\nMe: Sure will send it tonight");
  assert.equal(f.length, 1);
  assert.equal(f[0].direction, "i_owe");
  assert.equal(new Date(f[0].dueAt!).getHours(), 20);
});

test("tester findings: doubt, travel, 'tension mat le', 'Yes, will do', 'make sure'", () => {
  for (const line of ["Me: I don't think I'll send it tomorrow", "Me: Not sure if I can send it today", "Me: I'm going to Delhi on Friday"])
    assert.deepEqual(one(line), [], line);
  assert.equal(one("Me: Bhai tension mat le, kal bhej dunga")[0]?.direction, "i_owe");
  assert.equal(one("Me: Yes, will do by EOD")[0]?.direction, "i_owe");
  assert.equal(one("Me: Sure Yash, will send it tomorrow")[0]?.direction, "i_owe");
  assert.equal(one("Yash: Make sure you send it by Monday")[0]?.title, "Send it");
});

test("chat typos: 'I m', 'Im', 'going set' without 'to'", () => {
  const f = one("Yogisha: I m going set the meeting on 8 december 5pm");
  assert.equal(f.length, 1);
  assert.equal(f[0].title, "Set the meeting");
  assert.equal(f[0].direction, "owed_to_me");
  assert.equal(f[0].person, "Yogisha");
  assert.equal(new Date(f[0].dueAt!).getDate(), 8);
  assert.equal(new Date(f[0].dueAt!).getHours(), 17);
  assert.equal(one("Me: Im gonna send the invoice tomorrow").length, 1);
  assert.equal(one("Me: i m going to call the bank friday").length, 1);
  // still not promises
  for (const t of ["Me: I m going home on Friday", "Me: Im going out tonight", "Me: I m going Delhi on Friday", "Me: I'm going through the notes"])
    assert.equal(one(t).length, 0, t);
});
