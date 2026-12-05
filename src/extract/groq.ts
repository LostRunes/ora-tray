// AI promise finder behind the same Extractor interface. It sends the messages (and only
// the messages) to Groq's hosted model (openai/gpt-oss-120b, see src-tauri/src/ai.rs); the API key stays in the OS keychain and the
// request is made by Rust (api.aiChat). Off unless the user saves a key and picks it.

import { api } from "../api";
import type { Candidate, ChatMessage, Extractor } from "./types";
import { firstName, isMe } from "./types";

const SYSTEM = `You find commitments (promises) in chat and email messages.
Include ALL of these, from every participant (group chats too, even if not addressed to the user):
1. Someone commits, in the first person, to a specific action: "I'll send", "will share it", "we'll plan",
   "bhej dunga", "kar dungi", "le lungi". Hinglish counts. A short "will do" that answers a request counts.
2. The user asks someone to do something ("can you...", "please confirm..."): owner "them".
3. Someone asks the user to do something and the user doesn't refuse: owner "me".
   If the user then promises it in a later message, output only the user's promise.
Rules:
- Skip hedges ("I'll try", "maybe", "koshish karunga"), sarcasm (eye-roll emoji, "haan haan sure"),
  suggestions to nobody in particular ("someone should..."), and promises made for a third person ("Rohit will send it").
- Skip promises that the same author cancels later in the messages ("nahi ho payega", "can't make it").
- If a later message moves the date ("Friday nahi, Monday tak"), use the new date.
- Resolve relative dates against the message's own timestamp: "kal" = next day, "parso" = in 2 days,
  "EOD" = 18:00, "tonight"/"aaj raat" = 20:00, a date without a time = 09:00.
Reply with JSON only: {"promises":[{"i":<message index>,"owner":"me"|"them","person":"<other person's first name or empty>",
"action":"<short imperative, e.g. Send the deck to Yash>","due":"YYYY-MM-DDTHH:mm" or null,"quote":"<exact words>","confidence":0..1}]}
"owner":"me" means the user promised it (or was asked and agreed); "them" means the other person owes it to the user.`;

const pad = (n: number) => String(n).padStart(2, "0");
function local(t: number): string {
  const d = new Date(t);
  const wd = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getDay()];
  return `${wd} ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

interface Reply {
  promises?: { i: number; owner: string; person?: string; action?: string; due?: string | null; quote?: string; confidence?: number }[];
}

export const groqExtractor: Extractor = {
  id: "groq",
  label: "AI model (Groq)",
  offline: false,
  async extract(messages: ChatMessage[], me: string[]): Promise<Candidate[]> {
    const out: Candidate[] = [];
    const BATCH = 60;
    const CONTEXT = 6; // the end of the previous batch, so a reply at the start of a batch has its question
    for (let start = 0; start < messages.length; start += BATCH) {
      const from = Math.max(0, start - CONTEXT);
      const batch = messages.slice(from, start + BATCH);
      const firstNew = start - from; // promises found in the context messages were reported last time
      const lines = batch.map((m, i) => ({
        i,
        from: isMe(m.sender, me) ? "ME (the user)" : m.sender,
        to: m.to,
        sent: local(m.sentAt),
        subject: m.subject,
        text: m.text.slice(0, 4000),
      }));
      const raw = await api.aiChat(SYSTEM, JSON.stringify({ messages: lines }));
      let reply: Reply;
      try {
        reply = JSON.parse(raw);
      } catch {
        throw new Error("The AI reply was not valid JSON");
      }
      for (const p of reply.promises ?? []) {
        const msg = batch[p.i];
        if (!msg || p.i < firstNew || !p.action?.trim()) continue;
        // "2026-12-04" alone would be read as UTC midnight: give it the 09:00 local default instead.
        const dueText = p.due && /^\d{4}-\d{2}-\d{2}$/.test(p.due.trim()) ? `${p.due.trim()}T09:00` : p.due;
        const due = dueText ? new Date(dueText).getTime() : NaN;
        out.push({
          ref: msg.ref,
          quote: p.quote?.trim() || msg.text.slice(0, 140),
          title: p.action.trim(),
          direction: p.owner === "me" ? "i_owe" : "owed_to_me",
          person: p.person?.trim() || (isMe(msg.sender, me) ? firstName(msg.to ?? "") : firstName(msg.sender)),
          dueAt: Number.isFinite(due) ? due : null,
          confidence: Math.max(0, Math.min(1, p.confidence ?? 0.7)),
        });
      }
    }
    return out;
  },
};
