import { DAY, startOfDay } from "../parse";
import type { Commitment } from "../types";

const time = (t: number) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

export type Tone = "late" | "soon" | "";

/** "Overdue · 3h", "Today 6:00 PM", "Tomorrow 9:00 AM", "Fri 5:00 PM", "12 Dec". */
export function when(t: number | null, now = Date.now()): { text: string; tone: Tone } {
  if (t === null) return { text: "", tone: "" };
  const days = Math.round((startOfDay(t) - startOfDay(now)) / DAY);
  if (t < now) {
    const h = Math.round((now - t) / 3_600_000);
    return { text: h < 24 ? `Overdue · ${Math.max(h, 1)}h` : `Overdue · ${Math.round(h / 24)}d`, tone: "late" };
  }
  if (days === 0) return { text: `Today ${time(t)}`, tone: "soon" };
  if (days === 1) return { text: `Tomorrow ${time(t)}`, tone: "soon" };
  if (days < 7) return { text: `${new Date(t).toLocaleDateString([], { weekday: "short" })} ${time(t)}`, tone: "" };
  return { text: new Date(t).toLocaleDateString([], { day: "numeric", month: "short" }) + ` ${time(t)}`, tone: "" };
}

/** Full local date for previews: "Fri 11 Dec, 5:00 PM". */
export function fullDate(t: number): string {
  return new Date(t).toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
}

export interface Groups {
  overdue: Commitment[];
  today: Commitment[];
  upcoming: Commitment[];
  someday: Commitment[];
}

/** Open promises (already sorted by due date by the store) split for the panel. */
export function group(items: Commitment[], now = Date.now()): Groups {
  const endToday = startOfDay(now) + DAY;
  const open = items.filter((c) => c.status === "open");
  return {
    overdue: open.filter((c) => c.dueAt !== null && c.dueAt < now),
    today: open.filter((c) => c.dueAt !== null && c.dueAt >= now && c.dueAt < endToday),
    upcoming: open.filter((c) => c.dueAt !== null && c.dueAt >= endToday),
    someday: open.filter((c) => c.dueAt === null),
  };
}

export function toLocalInput(t: number | null): string {
  if (t === null) return "";
  const d = new Date(t);
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 16);
}
