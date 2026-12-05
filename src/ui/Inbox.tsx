// "Found in your messages": promises Ora found in new Gmail / Telegram messages, waiting for the
// user to add or skip them. Shown at the top of Today.

import { useCallback, useEffect, useState } from "react";
import { api, on } from "../api";
import { loadSuggestions, type Suggestion } from "../inbox";
import { when } from "./format";

function ago(t: number, now: number): string {
  const m = Math.max(0, Math.round((now - t) / 60_000));
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  if (m < 24 * 60) return `${Math.round(m / 60)}h ago`;
  return new Date(t).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

export default function FoundInbox({ now, notify }: { now: number; notify: (t: string) => void }) {
  const [list, setList] = useState<Suggestion[]>([]);

  const load = useCallback(() => {
    loadSuggestions().then(setList, () => setList([]));
  }, []);

  useEffect(() => {
    load();
    const offs = [on("inbox-new", load), on("inbox-changed", load), on("data-changed", load)];
    return () => offs.forEach((f) => f());
  }, [load]);

  // Removes one suggestion; a message with nothing left in it leaves the inbox.
  const drop = async (s: Suggestion, ref: string | null) => {
    const left = ref === null ? [] : s.candidates.filter((x) => x.input.sourceRef !== ref);
    setList((l) => l.map((x) => (x.item.id === s.item.id ? { ...x, candidates: left } : x)).filter((x) => x.candidates.length));
    if (!left.length) await api.inboxDismiss([s.item.id]);
  };

  const add = async (s: Suggestion, refs: string[]) => {
    const inputs = s.candidates.filter((x) => refs.includes(x.input.sourceRef)).map((x) => x.input);
    try {
      const r = await api.importFound(inputs);
      notify(r.added === 1 ? `Added “${inputs[0].title}”` : `Added ${r.added}`);
      if (refs.length === s.candidates.length) await drop(s, null);
      else for (const ref of refs) await drop(s, ref);
    } catch (e) {
      notify(String(e));
    }
  };

  if (!list.length) return null;
  const total = list.reduce((n, s) => n + s.candidates.length, 0);
  return (
    <div className="inbox">
      <h3>
        Found in your messages <span className="muted">{total}</span>
      </h3>
      {list.map((s) => (
        <div key={s.item.id} className="inbox-msg">
          <div className="inbox-head">
            <span className={`src-pill ${s.item.source}`}>{s.item.source === "gmail" ? "Gmail" : "Telegram"}</span>
            <span>
              In {s.where}
              {s.item.source === "gmail" && s.item.body.subject ? <span className="muted"> · {s.item.body.subject}</span> : null}
            </span>
            <span className="muted">{ago(s.item.body.sentAt, now)}</span>
            <span className="grow" />
            {s.candidates.length > 1 && (
              <button className="sm" onClick={() => add(s, s.candidates.map((x) => x.input.sourceRef))}>
                Add all
              </button>
            )}
            <button className="ghost sm" onClick={() => drop(s, null)}>
              Skip
            </button>
          </div>
          <ul className="found">
            {s.candidates.map(({ c, input }) => (
              <li key={input.sourceRef}>
                <div className="found-row">
                  <div>
                    <b>{input.title}</b>
                    <small>
                      {input.direction === "i_owe" ? "You promised" : "They promised"}
                      {input.person ? ` · ${input.direction === "i_owe" ? "for" : "from"} ${input.person}` : ""}
                      {input.dueAt ? ` · due ${when(input.dueAt, now).text}` : " · no date"}
                    </small>
                    <q>{c.quote}</q>
                  </div>
                  <button className="sm" onClick={() => add(s, [input.sourceRef])}>
                    Add
                  </button>
                  <button className="ghost sm" onClick={() => drop(s, input.sourceRef)}>
                    Not a promise
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
