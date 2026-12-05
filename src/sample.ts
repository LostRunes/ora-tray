// Sample promises (Settings > Sample data), so every part of the UI has something to show:
// overdue, today, this week, later, no date, waiting on others, done, from WhatsApp, email and
// quick capture, with notes and Hinglish. Each is tagged `sample#…` so it can be removed again.

import { api } from "./api";
import type { CommitmentInput, Direction, Source } from "./types";

const H = 3_600_000;
const D = 24 * H;

interface Sample {
  title: string;
  person: string;
  source: Source;
  direction: Direction;
  /** due time relative to now (ms), or null */
  due: number | null;
  notes?: string;
  done?: boolean;
}

const SAMPLES: Sample[] = [
  { title: "Send the investor deck to Yash", person: "Yash", source: "whatsapp", direction: "i_owe", due: -5 * H, notes: "“I'll send you the deck tonight” (Launch squad chat)" },
  { title: "Review Priya's pricing page", person: "Priya", source: "manual", direction: "i_owe", due: -2 * D },
  { title: "Share the budget numbers", person: "Rohit", source: "email", direction: "owed_to_me", due: -1 * D, notes: "“Will share the numbers by Monday” (Re: Q1 budget)" },
  { title: "Book the meeting room for the demo", person: "Neha", source: "manual", direction: "i_owe", due: 2 * H },
  { title: "Call the CA about advance tax", person: "", source: "manual", direction: "i_owe", due: 5 * H },
  { title: "Kal standup le lungi", person: "Priya", source: "whatsapp", direction: "owed_to_me", due: 20 * H, notes: "“kal ka standup main le lungi” (Launch squad chat)" },
  { title: "Send the signed SOW", person: "Neha", source: "email", direction: "owed_to_me", due: 26 * H, notes: "“Could you share the updated SOW by tomorrow EOD” (Contract draft)" },
  { title: "Make the venue shortlist", person: "Yash", source: "whatsapp", direction: "i_owe", due: 3 * D },
  { title: "Pay the domain renewal", person: "", source: "manual", direction: "i_owe", due: 4 * D },
  { title: "Deliver the 5 laptops", person: "Arjun", source: "email", direction: "owed_to_me", due: 5 * D, notes: "“We will deliver the 5 laptops by next Monday” (Laptop order)" },
  { title: "Plan the offsite in Goa", person: "Yash", source: "whatsapp", direction: "i_owe", due: 12 * D },
  { title: "Write the launch blog post", person: "", source: "manual", direction: "i_owe", due: 20 * D },
  { title: "Return Arjun's charger", person: "Arjun", source: "manual", direction: "i_owe", due: null },
  { title: "Intro to the design agency", person: "Rohit", source: "whatsapp", direction: "owed_to_me", due: null, notes: "“haan, intro kar dunga” (Launch squad chat)" },
  { title: "Send the meeting notes", person: "Priya", source: "email", direction: "i_owe", due: -3 * D, done: true },
  { title: "Fix the typo on the landing page", person: "Neha", source: "manual", direction: "i_owe", due: -1 * D, done: true },
  { title: "Share the Figma link", person: "Yash", source: "whatsapp", direction: "owed_to_me", due: -2 * D, done: true },
];

const TAG = "sample#";

export async function loadSampleData(): Promise<number> {
  const now = Date.now();
  const inputs: CommitmentInput[] = SAMPLES.map((s, i) => {
    const dueAt = s.due === null ? null : Math.round((now + s.due) / H) * H;
    return {
      title: s.title,
      notes: s.notes ?? "",
      person: s.person,
      source: s.source,
      direction: s.direction,
      dueAt,
      // future ones get a reminder at the due time; past ones don't fire a burst of toasts
      remindAt: dueAt !== null && dueAt > now ? dueAt : null,
      sourceRef: `${TAG}${i}`,
    };
  });
  const r = await api.importFound(inputs);
  const all = await api.list("all");
  for (const c of all) {
    const i = c.sourceRef.startsWith(TAG) ? Number(c.sourceRef.slice(TAG.length)) : -1;
    if (SAMPLES[i]?.done && c.status !== "done") await api.setDone(c.id, true);
  }
  return r.added;
}

export async function removeSampleData(): Promise<number> {
  const all = await api.list("all");
  const mine = all.filter((c) => c.sourceRef.startsWith(TAG));
  for (const c of mine) await api.remove(c.id);
  return mine.length;
}

export async function hasSampleData(): Promise<boolean> {
  return (await api.list("all")).some((c) => c.sourceRef.startsWith(TAG));
}
