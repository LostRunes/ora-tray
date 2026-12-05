// Telegram Desktop "Export chat history" (JSON) -> ChatMessage[].
//
// Telegram Desktop: a chat's menu > Export chat history, or Settings > Advanced > Export Telegram
// data, with "Machine-readable JSON". The file is result.json:
//   one chat:   { name, type, id, messages: [...] }
//   everything: { chats: { list: [ { name, type, id, messages } ] }, left_chats: {...} }
// A message: { id, type: "message" | "service", date: "2026-12-05T21:15:01", date_unixtime: "1796...",
//              from: "Yash", from_id: "user123", text: "..." | ["plain", { type: "bold", text: "..." }] }

import type { ChatMessage } from "../extract/types";

interface TgChat {
  name?: string;
  id?: number | string;
  messages?: TgMsg[];
}
interface TgMsg {
  id?: number;
  type?: string;
  date?: string;
  date_unixtime?: string;
  from?: string | null;
  text?: string | (string | { text?: string })[];
}

export interface TelegramExport {
  messages: ChatMessage[];
  senders: string[];
  chats: number;
}

function textOf(t: TgMsg["text"]): string {
  if (typeof t === "string") return t;
  if (Array.isArray(t)) return t.map((p) => (typeof p === "string" ? p : p?.text ?? "")).join("");
  return "";
}

function timeOf(m: TgMsg): number {
  const unix = Number(m.date_unixtime);
  if (Number.isFinite(unix) && unix > 0) return unix * 1000;
  const t = m.date ? new Date(m.date).getTime() : NaN; // no zone in the file: local time
  return Number.isFinite(t) ? t : 0;
}

/** Throws a readable error if the file isn't a Telegram JSON export. */
export function parseTelegramExport(raw: string, fileName = "result.json"): TelegramExport {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`${fileName} is not JSON. In Telegram Desktop choose "Machine-readable JSON" when exporting.`);
  }
  const d = data as { messages?: TgMsg[]; chats?: { list?: TgChat[] }; left_chats?: { list?: TgChat[] } };
  const chats: TgChat[] = Array.isArray(d.messages) ? [d as TgChat] : [...(d.chats?.list ?? []), ...(d.left_chats?.list ?? [])];
  if (!chats.some((c) => Array.isArray(c.messages))) {
    throw new Error(`${fileName} doesn't look like a Telegram export (no messages in it).`);
  }
  const messages: ChatMessage[] = [];
  const senders = new Set<string>();
  // Chats stay together, each in time order: the extractor pairs a request with the reply
  // that follows it, so messages from different chats must not interleave.
  for (const c of chats) {
    const chatName = String(c.name ?? "Telegram chat");
    const start = messages.length;
    for (const m of c.messages ?? []) {
      if (m.type !== "message" || !m.from) continue;
      const text = textOf(m.text).trim();
      const sentAt = timeOf(m);
      if (!text || !sentAt) continue;
      senders.add(m.from);
      messages.push({
        source: "telegram",
        ref: `telegram:${c.id ?? chatName}#${m.id ?? messages.length}`,
        sender: m.from,
        sentAt,
        text,
        subject: chatName,
      });
    }
    const part = messages.splice(start).sort((a, b) => a.sentAt - b.sentAt);
    messages.push(...part);
  }
  return { messages, senders: [...senders], chats: chats.length };
}
