// The full window ("Open Ora"): all promises with search, people, import and settings.
// Created on demand and destroyed when closed, so it costs nothing while Ora sits in the tray.

import { useCallback, useEffect, useState } from "react";
import { api, isTauri, on } from "../api";
import type { Commitment, Person, SyncReport } from "../types";
import ImportView from "./ImportView";
import { Editor, Row, type RowActions } from "./Row";
import SettingsView from "./SettingsView";
import { PixelIcon } from "./PixelIcon";
import ringIcon from "../../src-tauri/icons/tray.png";

export type View = "list" | "people" | "import" | "settings";
const VIEWS: [View, string][] = [
  ["list", "Promises"],
  ["people", "People"],
  ["import", "Import"],
  ["settings", "Settings"],
];

export default function MainApp({ initial }: { initial: View }) {
  const [view, setView] = useState<View>(initial);
  const [items, setItems] = useState<Commitment[]>([]);
  const [tab, setTab] = useState<"open" | "done">("open");
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Commitment[] | null>(null);
  const [editing, setEditing] = useState<Commitment | null>(null);
  const [toast, setToast] = useState("");
  const [syncLine, setSyncLine] = useState("");
  const [meNames, setMeNames] = useState<string[]>([]);
  const [now, setNow] = useState(Date.now());

  const refresh = useCallback(async () => {
    setItems(await api.list("all"));
    setNow(Date.now());
  }, []);

  useEffect(() => {
    refresh();
    api.info().then((i) => setMeNames((Object.fromEntries(i.settings).me_names ?? "").split("\n").filter(Boolean)));
    const offs = [
      on("data-changed", refresh),
      on<View>("main-view", (v) => setView(v)),
      on<SyncReport>("sync-status", (r) => setSyncLine(r.peers.length ? `Synced with ${r.peers.length} device${r.peers.length > 1 ? "s" : ""}` : "")),
      on<string>("sync-error", (e) => setSyncLine(`Sync: ${e}`)),
    ];
    const tick = setInterval(() => setNow(Date.now()), 60_000); // "due in 5 min" stays true while open
    return () => {
      offs.forEach((f) => f());
      clearInterval(tick);
    };
  }, [refresh]);

  useEffect(() => {
    if (!query.trim()) return setResults(null);
    const t = setTimeout(() => api.search(query).then(setResults), 120);
    return () => clearTimeout(t);
  }, [query, items]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(""), 4000);
    return () => clearTimeout(t);
  }, [toast]);

  const run = (p: Promise<unknown>, ok?: string) => p.then(() => ok && setToast(ok), (e) => setToast(String(e)));
  const actions: RowActions = {
    toggle: (c) => run(api.setDone(c.id, c.status !== "done"), c.status === "done" ? undefined : "Marked done"),
    snooze: (c) => run(api.snooze(c.id, 60), "I'll remind you in an hour"),
    edit: setEditing,
    remove: (c) => run(api.remove(c.id), "Deleted here and on paired devices"),
  };

  const shown = results ?? items.filter((c) => c.status === tab);
  const openCount = items.filter((c) => c.status === "open").length;

  return (
    <div className="app">
      <aside className="side">
        <div className="brand">
          <img className="ring-px" src={ringIcon} alt="" />
          <b>ora</b>
          <small>tray</small>
        </div>
        <nav>
          {VIEWS.map(([v, label]) => (
            <button key={v} className={view === v ? "on" : ""} onClick={() => setView(v)}>
              {label}
              {v === "list" && openCount ? <span className="count">{openCount}</span> : null}
            </button>
          ))}
        </nav>
        <div className="side-foot">
          <div className="with-icon"><PixelIcon name="lock" scale={1.5} /> Encrypted on this device</div>
          {syncLine && <div className="muted">{syncLine}</div>}
          {!isTauri && <div className="muted">Browser preview (mock data)</div>}
        </div>
      </aside>

      <main>
        {view === "list" && (
          <section>
            <header className="top">
              <input className="search" placeholder="Search promises, people, notes…" value={query} onChange={(e) => setQuery(e.target.value)} />
              <button onClick={() => api.openCapture()}>+ Capture</button>
            </header>
            {!results && (
              <div className="tabs">
                <button className={tab === "open" ? "on" : ""} onClick={() => setTab("open")}>
                  Open
                </button>
                <button className={tab === "done" ? "on" : ""} onClick={() => setTab("done")}>
                  Done
                </button>
              </div>
            )}
            {shown.length ? (
              <ul className="list">
                {shown.map((c) => (
                  <Row key={c.id} c={c} now={now} actions={actions} />
                ))}
              </ul>
            ) : (
              <p className="empty">{results ? "No matches." : tab === "done" ? "Nothing finished yet." : "Nothing open. Capture one with Ctrl+Shift+Space."}</p>
            )}
          </section>
        )}
        {view === "people" && <PeopleView items={items} now={now} actions={actions} notify={setToast} />}
        {view === "import" && <ImportView notify={setToast} meNames={meNames} />}
        {view === "settings" && <SettingsView notify={setToast} />}
      </main>

      {editing && <Editor item={editing} onClose={() => setEditing(null)} notify={setToast} />}
      {toast && (
        <div className="toast" onClick={() => setToast("")}>
          {toast}
        </div>
      )}
    </div>
  );
}

function PeopleView({ items, now, actions, notify }: { items: Commitment[]; now: number; actions: RowActions; notify: (t: string) => void }) {
  const [people, setPeople] = useState<Person[]>([]);
  const [sel, setSel] = useState<string | null>(null);
  useEffect(() => {
    api.people().then(setPeople);
  }, [items]);
  const theirs = sel ? items.filter((c) => c.person.toLowerCase() === sel.toLowerCase()) : [];
  return (
    <section className="split">
      <div className="col">
        <h1>People</h1>
        <ul className="people">
          {people.map((p) => (
            <li key={p.name} className={sel === p.name ? "on" : ""} onClick={() => setSel(p.name)}>
              <span className="avatar">{p.name[0]}</span>
              <b>{p.name}</b>
              <small>
                {[p.iOwe ? `you owe ${p.iOwe}` : "", p.owedToMe ? `owes you ${p.owedToMe}` : ""].filter(Boolean).join(" · ") || "all settled"}
              </small>
            </li>
          ))}
        </ul>
        {!people.length && <p className="empty">People appear here when promises mention them.</p>}
      </div>
      <div className="col wide">
        {sel ? (
          <>
            <div className="row-head">
              <h2>{sel}</h2>
              <button
                className="ghost danger sm"
                onClick={async () => {
                  if (!window.confirm(`Delete all ${theirs.length} promise${theirs.length === 1 ? "" : "s"} about ${sel}, on every synced device? This can't be undone.`)) return;
                  const n = await api.deletePerson(sel);
                  notify(`Deleted ${n} promise${n === 1 ? "" : "s"} about ${sel}`);
                  setSel(null);
                }}
              >
                Delete everything about {sel}
              </button>
            </div>
            <ul className="list">
              {theirs.map((c) => (
                <Row key={c.id} c={c} now={now} actions={actions} />
              ))}
            </ul>
          </>
        ) : (
          <p className="empty">Pick a person to see what you owe each other.</p>
        )}
      </div>
    </section>
  );
}
