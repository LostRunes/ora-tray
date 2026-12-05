process.env.TZ = "Asia/Kolkata";

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { decodeWords, parseEml, stripQuoted } from "./eml";
import { guessOrder, parseWhatsApp } from "./whatsapp";

test("WhatsApp Android export: messages, continuation lines, system and media lines skipped", () => {
  const text = readFileSync("testdata/whatsapp_chat.txt", "utf8");
  const chat = parseWhatsApp(text, "chat.txt");
  assert.equal(chat.order, "dmy");
  assert.ok(chat.messages.length >= 35);
  assert.deepEqual(chat.senders.sort(), ["Ananya Rao", "Priya Shah", "Rohit Verma", "Yash Mehta"]);
  assert.ok(!chat.messages.some((m) => /Media omitted|message was deleted/.test(m.text)));
  const multi = chat.messages.find((m) => m.text.startsWith("Reminder for everyone"))!;
  assert.match(multi.text, /venue shortlist/);
  const first = chat.messages[0];
  assert.equal(new Date(first.sentAt).toString().slice(0, 21), "Tue Dec 01 2026 09:05");
  assert.equal(first.ref, "chat.txt#L3");
});

test("WhatsApp iOS export and US date order", () => {
  const ios = "[12/25/26, 9:15:01 PM] Sam: I'll send it tomorrow\n[12/25/26, 9:16:00 PM] Me: ok";
  assert.equal(guessOrder(ios), "mdy");
  const chat = parseWhatsApp(ios, "ios.txt");
  assert.equal(chat.messages.length, 2);
  assert.equal(new Date(chat.messages[0].sentAt).toString().slice(0, 21), "Fri Dec 25 2026 21:15");
  // 24-hour Android variant with a narrow no-break space
  const a = parseWhatsApp("05/12/2026, 21:15 - Yash: kal bhej dunga", "a.txt");
  assert.equal(new Date(a.messages[0].sentAt).getHours(), 21);
});

test(".eml: headers, base64 + RFC 2047 subject, quoted-printable multipart", () => {
  const b64 = parseEml(readFileSync("testdata/emails/04-checklist-hinglish.eml", "utf8"), "04.eml")!;
  assert.equal(b64.subject, "Launch checklist ✅");
  assert.match(b64.text, /parso tak schedule kar dungi/);
  assert.equal(b64.ref, "checklist@example.com");
  const qp = parseEml(readFileSync("testdata/emails/03-laptop-order.eml", "utf8"), "03.eml")!;
  assert.match(qp.text, /Invoice will follow/); // soft line break joined
  assert.ok(!qp.text.includes("<p>"), "text/plain part preferred over HTML");
  assert.equal(decodeWords("=?UTF-8?Q?caf=C3=A9_time?="), "café time");
});

test(".eml: quoted history and signatures are not read twice", () => {
  const reply = parseEml(readFileSync("testdata/emails/02-re-contract-draft.eml", "utf8"), "02.eml")!;
  assert.ok(!reply.text.includes("signed contract"), "quoted reply stripped");
  assert.equal(reply.subject, "Contract draft");
  const fwd = parseEml(readFileSync("testdata/emails/06-fwd-deposit.eml", "utf8"), "06.eml")!;
  assert.ok(!fwd.text.includes("deposit tomorrow"), "forwarded original stripped");
  const sig = parseEml(readFileSync("testdata/emails/05-investor-update.eml", "utf8"), "05.eml")!;
  assert.ok(!sig.text.includes("Launch squad"), "signature stripped");
  assert.equal(stripQuoted("Hi\n> old\nOn Mon, X\n<x@y> wrote:\n> older"), "Hi");
});
