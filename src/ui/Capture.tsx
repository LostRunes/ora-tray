// The one-line quick capture box. The global hotkey (Ctrl+Shift+Space) shows it over any app.
// Live preview of what will be saved; Enter saves and hides; Esc hides.

import { useEffect, useMemo, useRef, useState } from "react";
import { api, on } from "../api";
import { parseQuickAdd } from "../parse";
import { fullDate } from "./format";
import { PixelIcon } from "./PixelIcon";

export default function Capture() {
  const [text, setText] = useState("");
  const [now, setNow] = useState(Date.now());
  const [state, setState] = useState<"" | "saved" | string>("");
  const input = useRef<HTMLInputElement>(null);
  const saving = useRef(false); // Enter pressed twice (or held) must save once
  const preview = useMemo(() => (text.trim() ? parseQuickAdd(text, now) : null), [text, now]);

  useEffect(() => {
    const open = () => {
      setText("");
      setState("");
      saving.current = false;
      setNow(Date.now());
      setTimeout(() => input.current?.focus(), 30);
    };
    open();
    return on("capture-open", open);
  }, []);

  const save = async () => {
    if (saving.current) return;
    if (!preview?.title) {
      setState(text.trim() ? "Add a few words about what you promised" : "Type a promise first");
      return;
    }
    saving.current = true;
    try {
      await api.save(preview);
      setState("saved");
      setTimeout(() => api.hideWindow(), 450);
    } catch (e) {
      saving.current = false;
      setState(String(e));
    }
  };

  return (
    <div className="capture">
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
          if (e.key === "Escape") api.hideWindow();
        }}
      />
      <div className="capture-preview">
        {state === "saved" ? (
          <span className="ok"><PixelIcon name="check" /> Saved</span>
        ) : state ? (
          <span className="err">{state}</span>
        ) : preview ? (
          <>
            {preview.person && <span className="chip"><PixelIcon name="person" /> {preview.person}</span>}
            <span className={`chip ${preview.dueAt ? "" : "dim"}`}><PixelIcon name="calendar" /> {preview.dueAt ? fullDate(preview.dueAt) : "no due date"}</span>
            {preview.direction === "owed_to_me" && <span className="chip">they owe you</span>}
            <span className="chip text">“{preview.title || "…"}”</span>
          </>
        ) : (
          <span className="muted">Enter to save · Esc to close</span>
        )}
      </div>
    </div>
  );
}
