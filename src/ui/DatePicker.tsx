// A small month calendar: pick one due date, or a range (from / until). Used by the quick capture
// box when the user clicks the date chip instead of typing "by Friday".

import { useState } from "react";

export interface Picked {
  /** Range start (midnight), or null for a single date. */
  start: number | null;
  /** The due time: the single date, or the last day of the range, at `time`. */
  at: number;
}

const WEEKDAYS = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];

const midnight = (t: number) => {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};
const withTime = (day: number, hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number);
  const d = new Date(day);
  d.setHours(h || 0, m || 0, 0, 0);
  return d.getTime();
};
const addDays = (t: number, n: number) => {
  const d = new Date(t);
  d.setDate(d.getDate() + n);
  return d.getTime();
};
const hhmm = (t: number) => {
  const d = new Date(t);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

/** Days shown for a month: Monday-first weeks, padded with the neighbouring months. */
export function monthGrid(year: number, month: number): number[] {
  const first = new Date(year, month, 1).getTime();
  const lead = (new Date(first).getDay() + 6) % 7;
  const start = addDays(first, -lead);
  const days = new Date(year, month + 1, 0).getDate();
  const weeks = Math.ceil((lead + days) / 7);
  return Array.from({ length: weeks * 7 }, (_, i) => addDays(start, i));
}

export default function DatePicker({
  value,
  now,
  onPick,
  onClear,
  onDone,
}: {
  value: Picked | null;
  now: number;
  onPick: (p: Picked) => void;
  onClear: () => void;
  onDone: () => void;
}) {
  const today = midnight(now);
  const [range, setRange] = useState(value?.start != null);
  const [time, setTime] = useState(value ? hhmm(value.at) : "09:00");
  const shownAt = value?.start ?? value?.at ?? now;
  const [ym, setYm] = useState({ y: new Date(shownAt).getFullYear(), m: new Date(shownAt).getMonth() });
  // range: the first click waits here for the second
  const [anchor, setAnchor] = useState<number | null>(null);
  const [hover, setHover] = useState<number | null>(null);

  const end = value ? midnight(value.at) : null;
  const start = value?.start ?? end;
  const lo = anchor !== null && hover !== null ? Math.min(anchor, hover) : anchor ?? start;
  const hi = anchor !== null && hover !== null ? Math.max(anchor, hover) : anchor ?? end;

  const click = (day: number) => {
    if (!range) {
      onPick({ start: null, at: withTime(day, time) });
      return;
    }
    if (anchor === null) {
      setAnchor(day);
      onPick({ start: null, at: withTime(day, time) });
      return;
    }
    const [a, b] = anchor <= day ? [anchor, day] : [day, anchor];
    setAnchor(null);
    onPick({ start: a === b ? null : a, at: withTime(b, time) });
  };

  const setMode = (r: boolean) => {
    setRange(r);
    setAnchor(null);
    if (!r && value?.start != null) onPick({ start: null, at: value.at });
  };

  const changeTime = (t: string) => {
    setTime(t);
    if (value) onPick({ start: value.start, at: withTime(midnight(value.at), t) });
  };

  const quick: [string, number][] = [
    ["Today", today],
    ["Tomorrow", addDays(today, 1)],
    ["Friday", addDays(today, (5 - new Date(today).getDay() + 7) % 7 || 7)],
    ["Next week", addDays(today, ((1 - new Date(today).getDay() + 7) % 7) || 7)],
  ];

  const month = new Date(ym.y, ym.m, 1).toLocaleDateString(undefined, { month: "long", year: "numeric" });
  const step = (n: number) => setYm(({ y, m }) => ({ y: m + n < 0 ? y - 1 : m + n > 11 ? y + 1 : y, m: (m + n + 12) % 12 }));

  return (
    <div className="datepick" onMouseLeave={() => setHover(null)}>
      <div className="dp-cal">
        <div className="dp-head">
          <button type="button" className="ghost" aria-label="Previous month" onClick={() => step(-1)}>
            ‹
          </button>
          <b>{month}</b>
          <button type="button" className="ghost" aria-label="Next month" onClick={() => step(1)}>
            ›
          </button>
        </div>
        <div className="dp-grid">
          {WEEKDAYS.map((w) => (
            <span key={w} className="dp-wd">
              {w}
            </span>
          ))}
          {monthGrid(ym.y, ym.m).map((day) => {
            const d = new Date(day);
            const inRange = lo !== null && hi !== null && day >= lo && day <= hi;
            const cls = [
              "dp-day",
              d.getMonth() !== ym.m ? "out" : "",
              day === today ? "today" : "",
              day < today ? "past" : "",
              inRange ? "in" : "",
              day === lo ? "lo" : "",
              day === hi ? "hi" : "",
            ].join(" ");
            return (
              <button type="button" key={day} className={cls} onClick={() => click(day)} onMouseEnter={() => setHover(day)}>
                {d.getDate()}
              </button>
            );
          })}
        </div>
      </div>
      <div className="dp-side">
        <div className="dp-mode" role="group" aria-label="Date or range">
          <button type="button" className={!range ? "on" : "ghost"} onClick={() => setMode(false)}>
            One day
          </button>
          <button type="button" className={range ? "on" : "ghost"} onClick={() => setMode(true)}>
            Range
          </button>
        </div>
        <small className="muted">{range ? (anchor !== null ? "Now click the last day" : "Click the first day, then the last") : "Click a day"}</small>
        <div className="dp-quick">
          {quick.map(([label, day]) => (
            <button type="button" key={label} className="ghost" onClick={() => onPick({ start: null, at: withTime(day, time) })}>
              {label}
            </button>
          ))}
        </div>
        <label className="dp-time">
          Due at <input type="time" value={time} onChange={(e) => changeTime(e.target.value)} />
        </label>
        <span className="grow" />
        <div className="dp-actions">
          <button type="button" className="ghost" onClick={onClear}>
            Clear
          </button>
          <button type="button" onClick={onDone}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
