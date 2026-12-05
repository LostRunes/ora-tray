// Every way Ora can find promises. The import screen lists these; adding a new one (say a
// local Ollama model) means writing one object that implements Extractor and adding it here.

import { groqExtractor } from "./groq";
import { ruleExtractor } from "./rules";
import type { Candidate, Extractor } from "./types";
import type { CommitmentInput } from "../types";
import { reminderFor } from "../parse";

export const EXTRACTORS: Extractor[] = [ruleExtractor, groqExtractor];

export type { Candidate, ChatMessage, Extractor } from "./types";

/** Approved candidate -> what the store saves. The only place this mapping lives. */
export function toInput(c: Candidate, source: "whatsapp" | "email", fileLabel: string): CommitmentInput {
  return {
    title: c.title,
    notes: `“${c.quote}” (${fileLabel})`,
    person: c.person,
    source,
    direction: c.direction,
    dueAt: c.dueAt,
    // Already overdue at import time: it shows as overdue in the panel, but no toast storm.
    remindAt: c.dueAt !== null && c.dueAt > Date.now() ? reminderFor(c.dueAt) : null,
    sourceRef: `${c.ref}|${c.title.toLowerCase()}`,
  };
}
