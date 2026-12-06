process.env.TZ = "Asia/Kolkata";

import assert from "node:assert/strict";
import { test } from "node:test";
import { extractWithRules } from "./extract/rules";
import { findIn, toChatMessage } from "./inbox";
import type { InboxItem } from "./types";

const sent = new Date("2026-12-07T10:00:00+05:30").getTime(); // a Monday

test("inbox: a Gmail reply and a forwarded Hinglish Telegram message become candidates", () => {
  const mail: InboxItem = {
    id: "gmail:1", source: "gmail", at: sent,
    body: { id: "1", from: "Srushti Rao <srushti@example.com>", to: "Me <me@example.com>", subject: "Re: proposal", text: "Thanks! I'll send the signed contract by Thursday.", sentAt: sent, fromMe: false },
  };
  const m = toChatMessage(mail);
  assert.equal(m.where, "Srushti's email");
  const [c] = extractWithRules([m.msg], m.me);
  assert.equal(c.direction, "owed_to_me");
  assert.equal(c.person, "Srushti");
  assert.equal(new Date(c.dueAt!).getDay(), 4);

  const tg: InboxItem = {
    id: "tg:1:9", source: "telegram", at: sent,
    body: { id: "tg:1:9", sender: "Yash Mehta", fromMe: false, text: "haan kal tak venue list bhej dunga", sentAt: sent, me: "Smita" },
  };
  const t = toChatMessage(tg);
  const [d] = extractWithRules([t.msg], t.me);
  assert.equal(d.direction, "owed_to_me");
  assert.equal(d.person, "Yash");

  // something the user typed to their own bot is their promise
  const mine: InboxItem = { ...tg, id: "tg:1:10", body: { ...tg.body, sender: "Smita", fromMe: true, text: "I'll send Priya the notes by Friday" } };
  const n = toChatMessage(mine);
  const [e] = extractWithRules([n.msg], n.me);
  assert.equal(e.direction, "i_owe");
  assert.equal(e.person, "Priya");
});

test("inbox: messages from the signed-in Telegram account, both ways", () => {
  const theirs: InboxItem = {
    id: "tgu:42:7", source: "telegram", at: sent,
    body: { id: "tgu:42:7", sender: "Yash Mehta", chat: "Yash Mehta", account: true, fromMe: false, text: "I'll share the venue list tomorrow", sentAt: sent, me: "Smita Rao" },
  };
  const t = toChatMessage(theirs);
  assert.equal(t.where, "Yash's Telegram message");
  assert.equal(t.label, "Telegram chat with Yash Mehta");
  const [a] = extractWithRules([t.msg], t.me);
  assert.equal(a.direction, "owed_to_me");
  assert.equal(a.person, "Yash");

  const mine: InboxItem = { ...theirs, id: "tgu:42:8", body: { ...theirs.body, sender: "Smita Rao", fromMe: true, text: "I'll send the deck by Friday 5pm" } };
  const m = toChatMessage(mine);
  assert.equal(m.where, "your Telegram message to Yash");
  const [b] = extractWithRules([m.msg], m.me);
  assert.equal(b.direction, "i_owe");
  assert.equal(new Date(b.dueAt!).getDay(), 5);
});

test("inbox: a short reply is read with the message it answers", () => {
  // Telegram: Yash asked, I said "sure, will do by friday"
  const reply: InboxItem = {
    id: "tgu:42:9", source: "telegram", at: sent,
    body: {
      id: "tgu:42:9", sender: "Smita Rao", chat: "Yash Mehta", account: true, fromMe: true, text: "sure, will do by friday", sentAt: sent, me: "Smita Rao",
      context: [{ sender: "Yash Mehta", fromMe: false, text: "can you send the deck to the client?", sentAt: sent - 60_000 }],
    },
  };
  const { found } = findIn(reply);
  assert.equal(found.length, 1); // the request itself is context, not a second item
  assert.equal(found[0].title, "Send the deck to the client");
  assert.equal(found[0].direction, "i_owe");
  assert.equal(found[0].person, "Yash");
  assert.equal(new Date(found[0].dueAt!).getDay(), 5);

  // without the context it is just "Will do"
  const alone = findIn({ ...reply, body: { ...reply.body, context: undefined } });
  assert.equal(alone.found[0].title, "Will do");

  // Gmail: the quoted message comes along the same way
  const mail: InboxItem = {
    id: "gmail:7", source: "gmail", at: sent,
    body: {
      id: "7", from: "Srushti Rao <srushti@example.com>", to: "Me <me@example.com>", subject: "Re: contract", text: "Yes, will do by Thursday.", sentAt: sent, fromMe: false,
      context: [{ sender: "Me", fromMe: true, text: "Could you send the signed contract?", sentAt: sent - 1 }],
    },
  };
  const m = findIn(mail).found;
  assert.equal(m.length, 1);
  assert.equal(m[0].title, "Send the signed contract");
  assert.equal(m[0].person, "Srushti");
  assert.equal(m[0].direction, "owed_to_me");
});
