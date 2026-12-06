// The one-line quick capture box. The global hotkey (Ctrl+Shift+Space) shows it over any app.
// Live preview of what will be saved; Enter saves and hides; Esc hides.
// The due date comes from the text ("by Friday 5pm") or from the calendar behind the date chip
// (one day or a range); a date picked there wins over one in the text.

import { useEffect, useMemo, useRef, useState } from "react";
import { api, on } from "../api";
import { parseQuickAdd } from "../parse";
import { fullDate } from "./format";
import { PixelIcon } from "./PixelIcon";
import DatePicker, { type Picked } from "./DatePicker";

const shortDay = (t: number) => new Date(t).toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });

/** "Between Mon 8 Dec and Wed 10 Dec" for a range, so the window is kept with the promise. */
export function rangeNote(p: Picked): string {
  return p.start == null ? "" : `Between ${shortDay(p.start)} and ${shortDay(p.at)}`;
}

export default function Capture() {
  const [text, setText] = useState("");
  const [now, setNow] = useState(Date.now());
  const [state, setState] = useState<"" | "saved" | string>("");
  const [picked, setPicked] = useState<Picked | null>(null);
  const [calendar, setCalendar] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const saving = useRef(false); // Enter pressed twice (or held) must save once
  const parsed = useMemo(() => (text.trim() ? parseQuickAdd(text, now) : null), [text, now]);
  const dueAt = picked?.at ?? parsed?.dueAt ?? null;

  const showCalendar = (open: boolean) => {
    setCalendar(open);
    void api.captureResize(open).catch(() => {});
    if (!open) setTimeout(() => input.current?.focus(), 30);
  };

  useEffect(() => {
    const open = () => {
      setText("");
      setState("");
      setPicked(null);
      setCalendar(false);
      void api.captureResize(false).catch(() => {});
      saving.current = false;
      setNow(Date.now());
      setTimeout(() => input.current?.focus(), 30);
    };
    open();
    return on("capture-open", open);
  }, []);

  const save = async () => {
    if (saving.current) return;
    if (!parsed?.title) {
      setState(text.trim() ? "Add a few words about what you promised" : "Type a promise first");
      return;
    }
    saving.current = true;
    try {
      const note = picked ? rangeNote(picked) : "";
      await api.save({ ...parsed, dueAt, notes: [parsed.notes, note].filter(Boolean).join("\n") });
      setState("saved");
      setTimeout(() => api.hideWindow(), 450);
    } catch (e) {
      saving.current = false;
      setState(String(e));
    }
  };

  const dateLabel = picked?.start != null ? `${shortDay(picked.start)} – ${fullDate(picked.at)}` : dueAt ? fullDate(dueAt) : "pick a due date";

  return (
    <div className={`capture ${calendar ? "tall" : ""}`}>
      <input
        ref={input}
        value={text}
        placeholder="What did you promise?  e.g. Send the deck to Yash by Friday 5pm"
        spellCheck={false}
        onChange={(e) => {
          setText(e.target.value);
          setNow(Date.now());
          setState("");
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing && !e.repeat) save();
          if (e.key === "Escape") {
            if (calendar) showCalendar(false);
            else api.hideWindow();
          }
        }}
      />
      <div className="capture-preview">
        {state === "saved" ? (
          <span className="ok"><PixelIcon name="check" /> Saved</span>
        ) : state ? (
          <span className="err">{state}</span>
        ) : (
          <>
            {parsed?.person && <span className="chip"><PixelIcon name="person" /> {parsed.person}</span>}
            <button
              type="button"
              className={`chip date-chip ${dueAt ? "" : "dim"} ${calendar ? "on" : ""}`}
              title="Pick a date or a range"
              aria-expanded={calendar}
              onClick={() => showCalendar(!calendar)}
            >
              <PixelIcon name="calendar" /> {dateLabel}
            </button>
            {picked && (
              <button type="button" className="chip dim" title={parsed?.dueAt ? "Use the date in the text" : "No due date"} onClick={() => setPicked(null)}>
                ×
              </button>
            )}
            {parsed?.direction === "owed_to_me" && <span className="chip">they owe you</span>}
            {parsed ? <span className="chip text">“{parsed.title || "…"}”</span> : <span className="muted">Enter to save · Esc to close</span>}
          </>
        )}
      </div>
      {calendar && (
        <DatePicker
          value={picked ?? (parsed?.dueAt ? { start: null, at: parsed.dueAt } : null)}
          now={now}
          onPick={setPicked}
          onClear={() => {
            setPicked(null);
            showCalendar(false);
          }}
          onDone={() => showCalendar(false)}
        />
      )}
    </div>
  );
}
