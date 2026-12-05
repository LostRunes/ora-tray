// The one interface between "messages" and "promises".
//
// Importers (WhatsApp .txt, .eml folder) turn files into ChatMessage[]. An Extractor turns
// ChatMessage[] into Candidate[]. The import screen shows candidates for approval and turns
// approved ones into promises. Nothing else in the app knows how promises are found, so
// the rule-based extractor can be swapped for an AI model (see groq.ts) without touching
// importers, storage or UI.

import type { Direction } from "../types";

export interface ChatMessage {
  source: "whatsapp" | "email" | "telegram";
  /** Stable id of the message, e.g. "chat.txt#L42" or an email Message-ID. Used to skip re-imports. */
  ref: string;
  /** Display name or address of the author, as written in the file. */
  sender: string;
  /** Recipient(s), for emails. */
  to?: string;
  /** When the message was sent (ms). Relative dates ("kal", "by Friday") resolve against this. */
  sentAt: number;
  text: string;
  /** Email subject, if any. */
  subject?: string;
}

export interface Candidate {
  /** ChatMessage.ref of the message it came from */
  ref: string;
  /** The words in the message that make it a promise */
  quote: string;
  /** Short action, e.g. "Send the deck to Yash" */
  title: string;
  /** i_owe: I promised it. owed_to_me: someone promised it to me (or I asked them for it). */
  direction: Direction;
  /** The other person */
  person: string;
  dueAt: number | null;
  /** 0..1. The import screen pre-ticks candidates at 0.6 or more. */
  confidence: number;
}

export interface Extractor {
  id: string;
  label: string;
  /** false if messages leave the device */
  offline: boolean;
  /** `me`: the names / addresses that are the user in these messages (case-insensitive). */
  extract(messages: ChatMessage[], me: string[]): Promise<Candidate[]>;
}

export function isMe(sender: string, me: string[]): boolean {
  const s = sender.trim().toLowerCase();
  return me.some((m) => {
    const x = m.trim().toLowerCase();
    return x !== "" && (s === x || s.includes(`<${x}>`) || s.startsWith(`${x} <`));
  });
}

/** "Priya Sharma <priya@example.com>" -> "Priya"; "rohit.k@example.com" -> "Rohit". */
export function firstName(nameOrAddress: string): string {
  const s = nameOrAddress.trim().replace(/^"|"$/g, "");
  const name = s.replace(/<[^>]*>/, "").trim().replace(/^"|"$/g, "");
  const base = name || s.replace(/[<>]/g, "").split("@")[0];
  const first = base.split(/[\s._@-]+/).filter(Boolean)[0] ?? "";
  return first ? first[0].toUpperCase() + first.slice(1).toLowerCase() : "";
}
