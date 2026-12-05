// The tray panel: open promises sorted by due date, grouped Overdue / Today / Upcoming / No date.
// Opened by clicking the tray icon; hides itself when it loses focus or on Esc.

import { useCallback, useEffect, useRef, useState } from "react";
import { api, on } from "../api";
import type { Commitment } from "../types";
import { group } from "./format";
import { Row, type RowActions } from "./Row";
import { PixelIcon } from "./PixelIcon";
import { notifyNew } from "../inbox";

export default function Panel() {
  const [items, setItems] = useState<Commitment[] | null>(null);
  const [now, setNow] = useState(Date.now());
  const [msg, setMsg] = useState("");

  const refresh = useCallback(async () => {
    setItems(await api.list("open"));
    setNow(Date.now());
  }, []);

  useEffect(() => {
    refresh();
    const offs = [
      on("data-changed", refresh),
      on("panel-open", refresh),
      // The panel's webview is always loaded (the main window is not), so it is the one that
      // checks new Gmail / Telegram messages and raises "Ora found a promise".
      on<string[]>("inbox-new", (ids) => void notifyNew(ids).catch(() => {})),
    ];
    const esc = (e: KeyboardEvent) => e.key === "Escape" && api.hideWindow();
    window.addEventListener("keydown", esc);
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => {
      offs.forEach((f) => f());
      window.removeEventListener("keydown", esc);
      clearInterval(t);
    };
  }, [refresh]);

  const flashTimer = useRef<ReturnType<typeof setTimeout>>();
  const flash = (t: string) => {
    setMsg(t);
    clearTimeout(flashTimer.current); // a second action restarts the timer instead of cutting it short
    flashTimer.current = setTimeout(() => setMsg(""), 2500);
  };
  useEffect(() => () => clearTimeout(flashTimer.current), []);
  const actions: RowActions = {
    toggle: (c) => api.setDone(c.id, true).then(() => flash(`Done: ${c.title}`), (e) => flash(String(e))),
    snooze: (c) => api.snooze(c.id, 60).then(() => flash("I'll remind you in an hour"), (e) => flash(String(e))),
  };

  const g = group(items ?? [], now);
  const total = items?.length ?? 0;
  const sections: [string, Commitment[], string][] = [
    ["Overdue", g.overdue, "late"],
    ["Today", g.today, "soon"],
    ["Upcoming", g.upcoming, ""],
    ["No date", g.someday, ""],
  ];

  return (
    <div className="panel">
      <header className="panel-head" data-tauri-drag-region>
        <span className="ring" />
        <b>Ora</b>
        <span className="muted">{items === null ? "" : total ? `${total} open` : "all clear"}</span>
        <span className="grow" />
        <button className="ghost sm" title="Open the full app" onClick={() => api.openMain()}>
          Open
        </button>
      </header>

      <div className="panel-body">
        {items !== null && total === 0 && (
          <div className="empty-state">
            <div className="big"><PixelIcon name="check" scale={5} /></div>
            <p>No open promises.</p>
            <p className="muted small">Press Ctrl+Shift+Space anywhere to capture one, or import a chat.</p>
          </div>
        )}
        {sections.map(([title, list, tone]) =>
          list.length ? (
            <section key={title}>
              <h3 className={tone}>
                {title} <span className="muted">{list.length}</span>
              </h3>
              <ul className="list">
                {list.map((c) => (
                  <Row key={c.id} c={c} now={now} actions={actions} compact />
                ))}
              </ul>
            </section>
          ) : null,
        )}
      </div>

      <footer className="panel-foot">
        {msg ? (
          <span className="flash">{msg}</span>
        ) : (
          <>
            <button className="sm" onClick={() => api.openCapture()}>
              + Capture <kbd>Ctrl+Shift+Space</kbd>
            </button>
            <button className="ghost sm" onClick={() => api.openMain("import")}>
              Import…
            </button>
          </>
        )}
      </footer>
    </div>
  );
}
