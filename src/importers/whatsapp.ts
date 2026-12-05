// WhatsApp "Export chat" (.txt, without media) -> ChatMessage[].
//
// Android: 05/12/26, 9:15 pm - Yash: text
// iOS:     [05/12/26, 9:15:01 PM] Yash: text
// Lines that don't start with a timestamp continue the previous message. System lines
// ("Messages and calls are end-to-end encrypted", "X added Y") and media placeholders are skipped.

import type { ChatMessage } from "../extract/types";

export type DateOrder = "dmy" | "mdy";

// [1]=a [2]=b [3]=year [4]=hour [5]=min [6]=sec [7]=am/pm [8]=rest
const LINE =
  /^‎?\[?(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?[\s  ]*([ap]\.?\s?m\.?)?\]?\s*(?:-\s+)?(.*)$/i;
// System lines that can still contain ": " (e.g. a new group subject "Plan: Q4").
const SYSTEM =
  /^(?:.{0,60}?\b(?:changed the (?:subject|group|description|icon|settings)|changed this group|created group|added|removed|left|joined|pinned a message|security code|is now an admin|turned (?:on|off) disappearing)\b)|^Messages and calls are end-to-end encrypted/i;
const EDITED = /\s*<This message was edited>\s*$/i;
const SKIP = /^(?:<media omitted>|<attached:.*>|image omitted|video omitted|audio omitted|sticker omitted|gif omitted|document omitted|this message was deleted|you deleted this message|null|<this message was edited>|missed (?:voice|video) call|(?:voice|video) call|waiting for this message)\.?$/i;

export interface WhatsAppChat {
  messages: ChatMessage[];
  senders: string[];
  order: DateOrder;
  skipped: number;
}

/** Which number comes first in the dates: a value over 12 decides it; India's default is day first. */
export function guessOrder(text: string): DateOrder {
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(LINE);
    if (!m) continue;
    if (Number(m[1]) > 12) return "dmy";
    if (Number(m[2]) > 12) return "mdy";
  }
  return "dmy";
}

export function parseWhatsApp(text: string, fileName: string, order: DateOrder = guessOrder(text)): WhatsAppChat {
  const messages: ChatMessage[] = [];
  const senders = new Set<string>();
  let skipped = 0;
  let current: ChatMessage | null = null;
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  lines.forEach((line, i) => {
    const m = line.match(LINE);
    if (!m) {
      if (current && line.trim()) current.text += `\n${line.trim()}`;
      return;
    }
    current = null;
    const body = m[8];
    const colon = body.indexOf(": ");
    if (colon <= 0 || colon > 40) {
      skipped++; // system line: no "Name: " part
      return;
    }
    const sender = body.slice(0, colon).replace(/^‎/, "").trim();
    const rawSaid = body.slice(colon + 2);
    // iOS writes group events as "<group name>: ‎Yash added you" (the text starts with U+200E)
    if (SYSTEM.test(sender) || (rawSaid.startsWith("‎") && SYSTEM.test(rawSaid.slice(1)))) {
      skipped++;
      return;
    }
    const said = body.slice(colon + 2).replace(/‎/g, "").replace(EDITED, "").trim();
    if (!said || SKIP.test(said)) {
      skipped++;
      return;
    }
    const [day, month] = order === "dmy" ? [Number(m[1]), Number(m[2])] : [Number(m[2]), Number(m[1])];
    let year = Number(m[3]);
    if (year < 100) year += 2000;
    let hour = Number(m[4]);
    const ampm = m[7]?.toLowerCase().replace(/[.\s]/g, "");
    if (ampm === "pm" && hour < 12) hour += 12;
    if (ampm === "am" && hour === 12) hour = 0;
    const sentAt = new Date(year, month - 1, day, hour, Number(m[5]), Number(m[6] ?? 0)).getTime();
    senders.add(sender);
    current = { source: "whatsapp", ref: `${fileName}#L${i + 1}`, sender, sentAt, text: said };
    messages.push(current);
  });
  return { messages, senders: [...senders], order, skipped };
}
