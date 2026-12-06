// Messages that arrived from Gmail or the Telegram bot, turned into suggested promises.
//
// Rust only queues the raw messages (encrypted, in the `inbox` table). This file runs the same
// on-device Extractor as the import screen on them. Messages with nothing in them are dropped from
// the queue right away; the rest wait on the Today screen until each suggestion is added or skipped.

import { api } from "./api";
import { toInput, type Candidate, type ChatMessage } from "./extract";
import { firstName } from "./extract/types";
import { extractWithRules } from "./extract/rules";
import type { CommitmentInput, InboxItem } from "./types";

export interface Suggestion {
  item: InboxItem;
  /** "Srushti's email", "your Telegram message" */
  where: string;
  candidates: { c: Candidate; input: CommitmentInput }[];
}

/** InboxItem -> the message shape every Extractor understands, plus who "me" is in it. */
export function toChatMessage(item: InboxItem): { msg: ChatMessage; me: string[]; label: string; where: string } {
  const b = item.body;
  if (item.source === "gmail") {
    const from = b.from ?? "";
    const to = (b.to ?? "").split(",")[0].trim();
    const other = firstName(b.fromMe ? to : from);
    return {
      msg: { source: "email", ref: item.id, sender: from, to: b.to, sentAt: b.sentAt, text: b.text, subject: b.subject },
      // the user is the sender of their own mail, else the (first) recipient
      me: [b.fromMe ? from : to],
      label: `Gmail: ${b.subject || "(no subject)"}`,
      where: b.fromMe ? `your email to ${other || "someone"}` : `${other || "an"}'s email`,
    };
  }
  const sender = b.sender ?? "";
  if (b.account) {
    // the user's own account: a one-to-one chat with `chat` ("" = Saved Messages)
    const chat = b.chat ?? "";
    return {
      msg: { source: "telegram", ref: item.id, sender, sentAt: b.sentAt, text: b.text },
      me: [b.me ?? ""],
      label: chat ? `Telegram chat with ${chat}` : "Telegram, Saved Messages",
      where: !chat ? "your Saved Messages" : b.fromMe ? `your Telegram message to ${firstName(chat)}` : `${firstName(chat)}'s Telegram message`,
    };
  }
  return {
    msg: { source: "telegram", ref: item.id, sender, sentAt: b.sentAt, text: b.text },
    me: [b.me ?? ""],
    label: b.fromMe ? "Telegram note" : `Telegram, from ${sender}`,
    where: b.fromMe ? "your Telegram message" : `${firstName(sender) || "a"}'s Telegram message`,
  };
}

/** The earlier messages that came with an item, as ChatMessages the extractor reads but never
 * reports on (their refs end in "#c<n>"). */
export function contextOf(item: InboxItem, me: string[]): ChatMessage[] {
  const source = item.source === "gmail" ? "email" : "telegram";
  return (item.body.context ?? []).map((c, i) => ({
    source,
    ref: `${item.id}#c${i}`,
    sender: c.fromMe ? me[0] ?? "" : c.sender,
    sentAt: c.sentAt,
    text: c.text,
  }));
}

/** Promises in one queued message, read together with the messages before it. */
export function findIn(item: InboxItem): { found: Candidate[]; where: string; label: string } {
  const { msg, me, label, where } = toChatMessage(item);
  const found = extractWithRules([...contextOf(item, me), msg], me).filter((c) => c.ref === item.id);
  return { found, where, label };
}

/** Finds promises in every queued message. Drops messages that have none (or only ones already added). */
export async function loadSuggestions(): Promise<Suggestion[]> {
  const items = await api.inboxList();
  const out: Suggestion[] = [];
  const empty: string[] = [];
  for (const item of items) {
    let found: Candidate[] = [];
    let where = "";
    let label = "";
    try {
      ({ found, where, label } = findIn(item));
    } catch {
      found = [];
    }
    const source = item.source === "gmail" ? "email" : "telegram";
    let candidates = found.map((c) => {
      const input = toInput(c, source, label);
      // my own mail with no name in it: the promise is to whoever it went to
      if (!input.person && item.source === "gmail" && item.body.fromMe) input.person = firstName((item.body.to ?? "").split(",")[0]);
      // my own Telegram message in a chat: the promise is to the person I'm chatting with
      if (!input.person && item.body.account && item.body.fromMe && item.body.chat) input.person = firstName(item.body.chat);
      return { c, input };
    });
    if (candidates.length) {
      const known = new Set(await api.importedRefs(candidates.map((x) => x.input.sourceRef)));
      candidates = candidates.filter((x) => !known.has(x.input.sourceRef));
    }
    if (candidates.length) out.push({ item, where, candidates });
    else empty.push(item.id);
  }
  if (empty.length) await api.inboxDismiss(empty);
  return out;
}

/** Tray panel: new messages arrived. Notify about the ones that contain promises. */
export async function notifyNew(ids: string[]): Promise<void> {
  if (!ids.length) return;
  const fresh = (await loadSuggestions()).filter((s) => ids.includes(s.item.id));
  const n = fresh.reduce((k, s) => k + s.candidates.length, 0);
  if (!n) return;
  const first = fresh[0];
  const title = n === 1 ? "Ora found a promise" : `Ora found ${n} promises`;
  const more = n > 1 ? ` and ${n - 1} more` : "";
  await api.notifyFound(title, `${first.candidates[0].input.title} (in ${first.where})${more}. Open Ora to add it.`);
}
