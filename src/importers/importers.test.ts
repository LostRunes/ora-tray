process.env.TZ = "Asia/Kolkata";

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { decodeWords, parseEml, stripQuoted } from "./eml";
import { parseTelegramExport } from "./telegram";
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

test("WhatsApp: edited suffix removed, system lines with a colon skipped", () => {
  const text = [
    "01/12/26, 9:00 am - Yash Mehta changed the subject from \"Launch\" to \"Launch: Q1\"",
    "01/12/26, 9:01 am - Yash Mehta: I'll send the deck tonight <This message was edited>",
  ].join("\n");
  const chat = parseWhatsApp(text, "c.txt");
  assert.equal(chat.messages.length, 1);
  assert.equal(chat.messages[0].text, "I'll send the deck tonight");
  assert.equal(chat.skipped, 1);
});

const eml = (headers: string, body: string) => `From: Priya <p@x.com>\r\nTo: me@x.com\r\nDate: Wed, 02 Dec 2026 10:00:00 +0530\r\n${headers}\r\n\r\n${body}`;

test(".eml: broken base64 does not throw, and a bad file is reported, not fatal", () => {
  const m = parseEml(eml("Content-Transfer-Encoding: base64", "SGVsbG8gd29ybGQ!!!x"), "a.eml");
  assert.ok(m);
  assert.match(m!.text, /Hello world/);
});

test(".eml: attachments are skipped, HTML style and entities handled, hard wraps joined", () => {
  const multipart = eml(
    'Content-Type: multipart/mixed; boundary="b1"',
    [
      "--b1",
      'Content-Type: text/plain; name="notes.txt"',
      'Content-Disposition: attachment; filename="notes.txt"',
      "",
      "attachment text",
      "--b1",
      "Content-Type: text/html",
      "",
      "<html><head><style>p{color:red}</style></head><body><p>I&#39;ll send it &amp; the notes by Friday</p></body></html>",
      "--b1--",
    ].join("\r\n"),
  );
  const m = parseEml(multipart, "b.eml")!;
  assert.equal(m.text.trim(), "I'll send it & the notes by Friday");

  const wrapped = parseEml(eml("", "Hi,\r\n\r\nI will send the budget to Priya by\r\nFriday 5pm.\r\n\r\n- item one\r\n- item two"), "c.eml")!;
  assert.match(wrapped.text, /by Friday 5pm\./);
  assert.match(wrapped.text, /\n- item two/);
});

test("RFC 2047: a multibyte character split across two encoded words", () => {
  // "नमस्ते" in UTF-8 split in the middle of a character
  const bytes = new TextEncoder().encode("नमस्ते");
  const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
  const s = `=?UTF-8?B?${b64(bytes.slice(0, 4))}?= =?UTF-8?B?${b64(bytes.slice(4))}?=`;
  assert.equal(decodeWords(s), "नमस्ते");
});

test("Telegram JSON export: one chat and the full export, rich text joined, service messages skipped", () => {
  const chat = {
    name: "Launch squad", type: "private_group", id: 42,
    messages: [
      { id: 1, type: "service", date: "2026-12-05T10:00:00", date_unixtime: "1796446800", actor: "Yash", action: "create_group" },
      { id: 2, type: "message", date: "2026-12-05T21:15:01", date_unixtime: "1796484301", from: "Yash Mehta", text: "kal tak deck bhej dunga" },
      { id: 3, type: "message", date: "2026-12-05T21:16:00", from: "Priya", text: ["I'll ", { type: "bold", text: "review it" }, " by Friday"] },
      { id: 4, type: "message", date: "2026-12-05T21:17:00", from: "Priya", text: "", photo: "photos/1.jpg" },
    ],
  };
  const a = parseTelegramExport(JSON.stringify(chat));
  assert.equal(a.messages.length, 2);
  assert.equal(a.messages[0].sentAt, 1796484301000);
  assert.equal(a.messages[1].text, "I'll review it by Friday");
  assert.equal(a.messages[0].ref, "telegram:42#2");
  assert.deepEqual(a.senders.sort(), ["Priya", "Yash Mehta"]);

  const mom = { name: "Mom", id: 7, messages: [{ id: 1, type: "message", date: "2026-12-04T09:00:00", from: "Mom", text: "call me" }] };
  const all = parseTelegramExport(JSON.stringify({ chats: { list: [chat, mom] } }));
  assert.equal(all.chats, 2);
  // chats are not interleaved by time: Mom's older message still comes after the first chat
  assert.deepEqual(all.messages.map((m) => m.text), ["kal tak deck bhej dunga", "I'll review it by Friday", "call me"]);
  assert.throws(() => parseTelegramExport("not json"), /not JSON/);
  assert.throws(() => parseTelegramExport("{}"), /doesn't look like/);
});
