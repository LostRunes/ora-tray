// The full window (tray menu > Open Ora, or opening Ora from the Start menu). Created on demand and
// destroyed on close so its WebView2 renderer exits. Layout and screens are the original Ora
// prototype's: Today (stats, quick add, groups), Commitments, People, Ask Ora, Import, Settings.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, isTauri, on } from "../api";
import { askOra } from "../ask";
import { EXTRACTORS, toInput } from "../extract";
import { extractFromText } from "../extract/rules";
import { parseQuickAdd, reminderFor, startOfDay } from "../parse";
import type { Commitment, Person, Source, SyncReport } from "../types";
import { fullDate, when } from "./format";
import ConnectionsView from "./ConnectionsView";
import HelpView from "./HelpView";
import FoundInbox from "./Inbox";
import ImportView from "./ImportView";
import { PixelIcon } from "./PixelIcon";
import { Editor } from "./Row";
import SettingsView from "./SettingsView";

export type View = "today" | "all" | "people" | "ask" | "connections" | "import" | "settings" | "help";

const DAY = 86_400_000;

const SOURCE: Record<Source, { label: string; mark: string; color: string }> = {
  manual: { label: "Added by you", mark: "", color: "#8b8aa3" },
  whatsapp: { label: "WhatsApp", mark: "W", color: "#25d366" },
  email: { label: "Email", mark: "M", color: "#ea4335" },
  telegram: { label: "Telegram", mark: "T", color: "#229ed9" },
};

function highlight(text: string, q: string) {
  const words = q.toLowerCase().split(/\W+/).filter(Boolean);
  if (!words.length) return text;
  const re = new RegExp(`\\b(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "ig");
  return text.split(re).map((p, i) => (i % 2 ? <mark key={i}>{p}</mark> : p));
}

interface RowActions {
  toggle: (c: Commitment) => void;
  snooze: (c: Commitment, minutes: number) => void;
  edit: (c: Commitment) => void;
  remove: (c: Commitment) => void;
  /** set only while Google is connected */
  calendar?: (c: Commitment) => void;
}

// ------------------------------------------------------------------ app

export default function MainApp({ initial }: { initial: View }) {
  const [view, setView] = useState<View>(initial);
  const [items, setItems] = useState<Commitment[]>([]);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Commitment[] | null>(null);
  const [editing, setEditing] = useState<Commitment | null>(null);
  const [pasting, setPasting] = useState(false);
  const [toast, setToast] = useState<{ text: string; item?: Commitment } | null>(null);
  const [syncState, setSyncState] = useState("");
  const [meNames, setMeNames] = useState<string[]>([]);
  const [newHere, setNewHere] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [google, setGoogle] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const quickRef = useRef<HTMLInputElement>(null);

  const loadConnections = useCallback(() => {
    api.connections().then((c) => setGoogle(c.google.connected), () => setGoogle(false));
  }, []);

  const refresh = useCallback(async () => {
    setItems(await api.list("all"));
    setNow(Date.now());
  }, []);

  useEffect(() => {
    refresh();
    api.info().then((i) => {
      const s = Object.fromEntries(i.settings);
      setMeNames((s.me_names ?? "").split("\n").filter(Boolean));
      setNewHere(s.guide_seen !== "1");
    });
    const offs = [
      on("data-changed", refresh),
      on<Commitment>("reminder-due", (c) => setToast({ text: c.title, item: c })),
      on<string>("main-view", (v) => {
        setView(v === "list" ? "today" : (v as View));
        setQuery("");
      }),
      on<SyncReport>("sync-status", (r) => setSyncState(r.peers.length ? `Synced with ${r.peers.length} device${r.peers.length > 1 ? "s" : ""}` : "Sync on, no other devices yet")),
      on<string>("sync-error", (e) => setSyncState(`Sync error: ${e}`)),
      on("connections-changed", loadConnections),
    ];
    loadConnections();
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => {
      offs.forEach((f) => f());
      clearInterval(t);
    };
  }, [refresh, loadConnections]);

  // search as you type (FTS5 in Rust), debounced
  useEffect(() => {
    if (!query.trim()) {
      setResults(null);
      return;
    }
    const t = setTimeout(() => api.search(query).then(setResults), 120);
    return () => clearTimeout(t);
  }, [query, items]);

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        searchRef.current?.focus();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "n") {
        e.preventDefault();
        setView("today");
        setTimeout(() => quickRef.current?.focus(), 0);
      } else if (e.key === "Escape") {
        setQuery("");
        setEditing(null);
        setPasting(false);
      }
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, []);

  const notify = useCallback((text: string) => setToast({ text }), []);
  const run = async (p: Promise<unknown>, ok?: string) => {
    try {
      await p;
      if (ok) notify(ok);
    } catch (err) {
      notify(String(err));
    }
  };

  const actions: RowActions = {
    toggle: (c) => run(api.setDone(c.id, c.status !== "done"), c.status === "done" ? undefined : "Marked done"),
    snooze: (c, m) => run(api.snooze(c.id, m), `Reminder moved ${m >= 600 ? "to tomorrow" : `by ${m >= 60 ? m / 60 + "h" : m + " min"}`}`),
    edit: (c) => setEditing(c),
    remove: async (c) => {
      const ok = await choose({
        title: "Delete this promise?",
        body: `“${c.title}” is deleted here and on your paired devices.`,
        buttons: [["cancel", "Cancel", "ghost"], ["yes", "Delete", "danger"]],
      });
      if (ok === "yes") run(api.remove(c.id), "Deleted on this device and on synced devices");
    },
    calendar: google ? (c) => run(api.calendarAdd(c.id), `Added “${c.title}” to your Google Calendar`) : undefined,
  };

  const open = items.filter((c) => c.status === "open");
  const counts = {
    overdue: open.filter((c) => c.dueAt !== null && c.dueAt < now).length,
    today: open.filter((c) => c.dueAt !== null && c.dueAt >= now && startOfDay(c.dueAt) === startOfDay(now)).length,
    iOwe: open.filter((c) => c.direction === "i_owe").length,
    owed: open.filter((c) => c.direction === "owed_to_me").length,
  };

  return (
    <div className="app">
      <aside className="side">
        <div className="brand">
          <span className="ring" />
          <b>ora</b>
          <small>tray</small>
        </div>
        <nav>
          {(
            [
              ["today", "Today", counts.overdue + counts.today || ""],
              ["all", "Commitments", open.length || ""],
              ["people", "People", ""],
              ["ask", "Ask Ora", ""],
              ["connections", "Connections", ""],
              ["import", "Import", ""],
              ["settings", "Settings", ""],
              ["help", "How to use", ""],
            ] as [View, string, number | ""][]
          ).map(([v, label, n]) => (
            <button
              key={v}
              className={view === v && !results ? "on" : ""}
              onClick={() => {
                setView(v);
                setQuery("");
              }}
            >
              {label}
              {n !== "" && <span className="count">{n}</span>}
            </button>
          ))}
        </nav>
        <div className="side-foot">
          <div className="with-icon">
            <PixelIcon name="lock" scale={1.5} /> Encrypted on this device
          </div>
          {syncState && <div className="muted">{syncState}</div>}
          {!isTauri && <div className="muted">Browser preview (mock data)</div>}
        </div>
      </aside>

      <main>
        <header className="top">
          <input ref={searchRef} className="search" placeholder="Search everything…   Ctrl+K" value={query} onChange={(e) => setQuery(e.target.value)} />
          <button className="ghost" onClick={() => setPasting(true)}>
            Paste a chat or email
          </button>
          <button onClick={() => api.openCapture()}>+ Capture</button>
        </header>

        {results ? (
          <section>
            <h2>
              {results.length} result{results.length === 1 ? "" : "s"} for “{query}”
            </h2>
            <List items={results} now={now} actions={actions} q={query} empty="No matches. Search looks at titles, notes and people." />
          </section>
        ) : view === "today" ? (
          <Today
            items={items} now={now} counts={counts} actions={actions} quickRef={quickRef} notify={notify}
            newHere={newHere}
            dismissGuide={() => { setNewHere(false); api.setSetting("guide_seen", "1").catch(() => {}); }}
            openGuide={() => setView("help")}
          />
        ) : view === "all" ? (
          <AllView items={items} now={now} actions={actions} />
        ) : view === "people" ? (
          <PeopleView items={items} now={now} actions={actions} notify={notify} />
        ) : view === "ask" ? (
          <AskView items={items} now={now} actions={actions} />
        ) : view === "connections" ? (
          <ConnectionsView notify={notify} onImport={() => setView("import")} />
        ) : view === "help" ? (
          <HelpView go={setView} />
        ) : view === "import" ? (
          <ImportView notify={notify} meNames={meNames} />
        ) : (
          <SettingsView notify={notify} />
        )}
      </main>

      {editing && <Editor item={editing} onClose={() => setEditing(null)} notify={notify} />}
      {pasting && <PasteDialog onClose={() => setPasting(false)} notify={notify} />}
      <ChoiceHost />
      {toast && <Toast toast={toast} onClose={() => setToast(null)} actions={actions} />}
    </div>
  );
}

// ------------------------------------------------------------------ list + row

function List({ items, now, actions, q = "", empty }: { items: Commitment[]; now: number; actions: RowActions; q?: string; empty: string }) {
  if (!items.length) return empty ? <p className="empty">{empty}</p> : null;
  return (
    <ul className="list">
      {items.map((c) => (
        <MainRow key={c.id} c={c} now={now} actions={actions} q={q} />
      ))}
    </ul>
  );
}

function MainRow({ c, now, actions, q }: { c: Commitment; now: number; actions: RowActions; q: string }) {
  const [menu, setMenu] = useState(false);
  const due = when(c.dueAt, now);
  const src = SOURCE[c.source] ?? SOURCE.manual;
  const tomorrow9 = startOfDay(now) + DAY + 9 * 3_600_000;
  return (
    <li className={`row ${c.status}`}>
      <button className="check" title={c.status === "done" ? "Mark open" : "Mark done"} onClick={() => actions.toggle(c)}>
        {c.status === "done" ? <PixelIcon name="check" scale={1.5} /> : null}
      </button>
      <div className="body" onDoubleClick={() => actions.edit(c)}>
        <div className="title">{highlight(c.title, q)}</div>
        <div className="meta">
          <span className="src" style={{ color: src.color }} title={src.label}>
            {src.mark ? src.mark : <PixelIcon name="pencil" scale={1} />} {src.label}
          </span>
          {c.person && (
            <span className={`who ${c.direction}`}>
              {c.direction === "i_owe" ? "for " : "from "}
              {highlight(c.person, q)}
            </span>
          )}
          {c.notes && <span className="notes">{highlight(c.notes, q)}</span>}
        </div>
      </div>
      {due.text && <span className={`due ${due.tone}`}>{due.text}</span>}
      {c.remindAt && c.status === "open" && c.remindAt > now && (
        <span className="bell" title={`Reminder ${when(c.remindAt, now).text}`}>
          <PixelIcon name="bell" scale={1.5} />
        </span>
      )}
      <div className="acts">
        <button className="ghost sm" title="More" onClick={() => setMenu(!menu)}>
          <PixelIcon name="dots" scale={1.5} />
        </button>
        {menu && (
          <div className="menu" onMouseLeave={() => setMenu(false)}>
            <button onClick={() => { actions.snooze(c, 60); setMenu(false); }}>Remind me in 1 hour</button>
            <button onClick={() => { actions.snooze(c, Math.max(1, Math.round((tomorrow9 - now) / 60_000))); setMenu(false); }}>Remind me tomorrow 9 AM</button>
            {actions.calendar && (
              <button
                disabled={c.dueAt === null}
                title={c.dueAt === null ? "Give it a due date first" : ""}
                onClick={() => { actions.calendar!(c); setMenu(false); }}
              >
                Add to Google Calendar
              </button>
            )}
            <button onClick={() => { actions.edit(c); setMenu(false); }}>Edit…</button>
            <button className="danger" onClick={() => { actions.remove(c); setMenu(false); }}>Delete</button>
          </div>
        )}
      </div>
    </li>
  );
}

// ------------------------------------------------------------------ today

function Today({
  items, now, counts, actions, quickRef, notify, newHere, dismissGuide, openGuide,
}: {
  items: Commitment[]; now: number; counts: Record<string, number>; actions: RowActions;
  quickRef: React.RefObject<HTMLInputElement>; notify: (t: string) => void;
  newHere: boolean; dismissGuide: () => void; openGuide: () => void;
}) {
  const [text, setText] = useState("");
  const saving = useRef(false);
  const preview = useMemo(() => (text.trim() ? parseQuickAdd(text, now) : null), [text, now]);
  const open = items.filter((c) => c.status === "open");
  const endToday = startOfDay(now) + DAY;
  const mine = open.filter((c) => c.direction === "i_owe");
  const overdue = open.filter((c) => c.dueAt !== null && c.dueAt < now);
  const today = mine.filter((c) => c.dueAt !== null && c.dueAt >= now && c.dueAt < endToday);
  const week = mine.filter((c) => c.dueAt !== null && c.dueAt >= endToday && c.dueAt < endToday + 6 * DAY);
  const waiting = open.filter((c) => c.direction === "owed_to_me" && !(c.dueAt !== null && c.dueAt < now));
  const later = mine.filter((c) => c.dueAt === null || c.dueAt >= endToday + 6 * DAY);
  const hour = new Date(now).getHours();

  const add = async () => {
    if (!preview || !preview.title || saving.current) return;
    saving.current = true;
    try {
      await api.save(preview);
      setText("");
      notify(preview.remindAt ? `Added. I'll remind you ${when(preview.remindAt, now).text.toLowerCase()}.` : "Added");
    } catch (e) {
      notify(String(e));
    } finally {
      saving.current = false;
    }
  };

  return (
    <section>
      <h1>Good {hour < 12 ? "morning" : hour < 17 ? "afternoon" : "evening"}</h1>
      {newHere && (
        <div className="welcome">
          <div className="grow">
            <b>New to Ora?</b>
            <small>A 2-minute guide: what Ora does, how to add promises, reminders, and using it on your other computers.</small>
          </div>
          <button onClick={() => { dismissGuide(); openGuide(); }}>Read the guide</button>
          <button className="ghost sm" title="Hide" onClick={dismissGuide}>
            <PixelIcon name="close" scale={1.5} />
          </button>
        </div>
      )}
      <div className="stats">
        <Stat n={counts.overdue} label="Overdue" tone="late" />
        <Stat n={counts.today} label="Due today" tone="soon" />
        <Stat n={counts.iOwe} label="You owe" />
        <Stat n={counts.owed} label="Owed to you" />
      </div>

      <div className="quick">
        <input
          ref={quickRef}
          placeholder="What did you say you'd do?  e.g. “Send Yash the deck by Friday 6pm”  ·  Ctrl+N"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && add()}
        />
        <button onClick={add} disabled={!preview?.title}>
          Add
        </button>
        {preview && (
          <div className="chips">
            <span className="chip">“{preview.title || "…"}”</span>
            {preview.person && (
              <span className="chip">
                <PixelIcon name="person" scale={1.5} /> {preview.direction === "i_owe" ? "for" : "from"} {preview.person}
              </span>
            )}
            {preview.dueAt && (
              <span className="chip">
                <PixelIcon name="calendar" scale={1.5} /> due {when(preview.dueAt, now).text}
              </span>
            )}
            {preview.remindAt && (
              <span className="chip">
                <PixelIcon name="bell" scale={1.5} /> {when(preview.remindAt, now).text}
              </span>
            )}
            {preview.direction === "owed_to_me" && <span className="chip">waiting on them</span>}
          </div>
        )}
      </div>

      <FoundInbox now={now} notify={notify} />

      <Group title="Overdue" items={overdue} now={now} actions={actions} />
      <Group title="Today" items={today} now={now} actions={actions} />
      <Group title="Next 7 days" items={week} now={now} actions={actions} />
      <Group title="Waiting on others" items={waiting} now={now} actions={actions} />
      <Group title="Later" items={later} now={now} actions={actions} />
      {!open.length && (
        <p className="empty">You're all caught up. Add a promise above, import a chat, or load sample data in Settings. New here? See How to use.</p>
      )}
    </section>
  );
}

function Stat({ n, label, tone = "" }: { n: number; label: string; tone?: string }) {
  return (
    <div className={`stat ${n ? tone : ""}`}>
      <b>{n}</b>
      <span>{label}</span>
    </div>
  );
}

function Group({ title, items, now, actions }: { title: string; items: Commitment[]; now: number; actions: RowActions }) {
  if (!items.length) return null;
  return (
    <>
      <h3>
        {title} <span className="muted">{items.length}</span>
      </h3>
      <List items={items} now={now} actions={actions} empty="" />
    </>
  );
}

// ------------------------------------------------------------------ all

function AllView({ items, now, actions }: { items: Commitment[]; now: number; actions: RowActions }) {
  const [tab, setTab] = useState<"open" | "done">("open");
  const [dir, setDir] = useState<"any" | "i_owe" | "owed_to_me">("any");
  const shown = items.filter((c) => c.status === tab && (dir === "any" || c.direction === dir));
  return (
    <section>
      <h1>Commitments</h1>
      <div className="tabs">
        <button className={tab === "open" ? "on" : ""} onClick={() => setTab("open")}>Open</button>
        <button className={tab === "done" ? "on" : ""} onClick={() => setTab("done")}>Done</button>
        <span className="sep" />
        <button className={dir === "any" ? "on" : ""} onClick={() => setDir("any")}>All</button>
        <button className={dir === "i_owe" ? "on" : ""} onClick={() => setDir("i_owe")}>I owe</button>
        <button className={dir === "owed_to_me" ? "on" : ""} onClick={() => setDir("owed_to_me")}>Owed to me</button>
      </div>
      <List items={shown} now={now} actions={actions} empty={tab === "done" ? "Nothing finished yet." : "Nothing open."} />
    </section>
  );
}

// ------------------------------------------------------------------ people

function PeopleView({ items, now, actions, notify }: { items: Commitment[]; now: number; actions: RowActions; notify: (t: string) => void }) {
  const [people, setPeople] = useState<Person[]>([]);
  const [sel, setSel] = useState<string | null>(null);
  useEffect(() => {
    api.people().then(setPeople);
  }, [items]);
  const theirs = sel ? items.filter((c) => c.person.toLowerCase() === sel.toLowerCase()) : [];
  const forget = async () => {
    if (!sel) return;
    const ok = await choose({
      title: `Delete everything about ${sel}?`,
      body: "Every commitment that mentions them is deleted here and on your paired devices.",
      buttons: [["cancel", "Cancel", "ghost"], ["yes", "Delete", "danger"]],
    });
    if (ok !== "yes") return;
    const n = await api.deletePerson(sel);
    notify(`Deleted ${n} item${n === 1 ? "" : "s"} about ${sel}`);
    setSel(null);
  };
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
                {p.iOwe ? `you owe ${p.iOwe}` : ""}
                {p.iOwe && p.owedToMe ? " · " : ""}
                {p.owedToMe ? `owes you ${p.owedToMe}` : ""}
                {!p.iOwe && !p.owedToMe ? "all settled" : ""}
              </small>
            </li>
          ))}
        </ul>
        {!people.length && <p className="empty">People appear here when commitments mention them.</p>}
      </div>
      <div className="col wide">
        {sel ? (
          <>
            <div className="row-head">
              <h2>{sel}</h2>
              <button className="danger ghost" onClick={forget}>
                Delete everything about {sel}
              </button>
            </div>
            <List items={theirs} now={now} actions={actions} empty="Nothing here." />
          </>
        ) : (
          <p className="empty">Pick a person to see what you owe each other.</p>
        )}
      </div>
    </section>
  );
}

// ------------------------------------------------------------------ ask

function AskView({ items, now, actions }: { items: Commitment[]; now: number; actions: RowActions }) {
  const [q, setQ] = useState("");
  const [ans, setAns] = useState<{ q: string; text: string; items: Commitment[] } | null>(null);
  const ask = async (question: string) => {
    const a = askOra(question, items, now);
    if (a.fallback) {
      const found = await api.search(question.replace(/\b(what|did|do|i|about|the|is|are|my|me|any|anything)\b/gi, " "));
      setAns({ q: question, text: found.length ? `Here's what I found for “${question}”.` : "I couldn't find anything about that.", items: found });
    } else setAns({ q: question, ...a });
  };
  const people = [...new Set(items.filter((c) => c.person && c.status === "open").map((c) => c.person))].slice(0, 2);
  const suggestions = [
    ...(people[0] ? [`What do I owe ${people[0]}?`] : []),
    ...(people[1] ? [`What does ${people[1]} owe me?`] : []),
    "What's due today?",
    "What's overdue?",
    "What's due this week?",
    "Who am I waiting on?",
  ];
  return (
    <section>
      <h1>Ask Ora</h1>
      <p className="muted">Answers come from the data on this device. Nothing leaves your computer.</p>
      <div className="quick">
        <input autoFocus placeholder="What do I owe Priya?" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === "Enter" && q.trim() && ask(q)} />
        <button onClick={() => q.trim() && ask(q)}>Ask</button>
      </div>
      <div className="chips">
        {suggestions.map((s) => (
          <button key={s} className="chip btn" onClick={() => { setQ(s); ask(s); }}>
            {s}
          </button>
        ))}
      </div>
      {ans && (
        <div className="answer">
          <div className="bubble">{ans.text}</div>
          <List items={ans.items} now={now} actions={actions} empty="" />
        </div>
      )}
    </section>
  );
}

// ------------------------------------------------------------------ paste dialog

const SAMPLES: Record<"whatsapp" | "email", string> = {
  whatsapp: `Yash: Hey, did you get a chance to look at the investor deck?
Me: Not yet! I'll send you the deck tonight
Yash: Perfect. I'll share feedback on the pricing page by Friday
Priya: kal ka standup main le lungi
Me: Great, I will also book the meeting room for Monday 11am`,
  email: `Me: Hi Neha, thanks for the call today. I'll send the revised proposal by tomorrow 5pm.
Neha: Sounds good. I will loop in Arjun on the contract by Wednesday.`,
};

/** The prototype's quick paste box: lines like "Name: text", run through the on-device rules. */
function PasteDialog({ onClose, notify }: { onClose: () => void; notify: (t: string) => void }) {
  const [src, setSrc] = useState<"whatsapp" | "email">("whatsapp");
  const [text, setText] = useState("");
  const [found, setFound] = useState<(ReturnType<typeof extractFromText>[number] & { keep: boolean })[] | null>(null);
  const find = () => setFound(extractFromText(text, src).map((f) => ({ ...f, keep: f.confidence >= 0.6 })));
  const add = async () => {
    const keep = (found ?? []).filter((f) => f.keep).map((f) => toInput(f, src, "pasted"));
    try {
      const r = await api.importFound(keep.map((k) => ({ ...k, remindAt: k.dueAt !== null && k.dueAt > Date.now() ? reminderFor(k.dueAt) : null })));
      notify(`Added ${r.added} commitment${r.added === 1 ? "" : "s"}${r.skipped ? ` (${r.skipped} already there)` : ""}`);
      onClose();
    } catch (e) {
      notify(String(e));
    }
  };
  return (
    <div className="scrim" onClick={onClose}>
      <div className="dialog" onClick={(e) => e.stopPropagation()}>
        <h2>Find commitments in a chat or email</h2>
        <div className="tabs">
          {(["whatsapp", "email"] as const).map((s) => (
            <button key={s} className={src === s ? "on" : ""} onClick={() => { setSrc(s); setFound(null); }}>
              {SOURCE[s].label}
            </button>
          ))}
          <span className="sep" />
          <button className="ghost sm" onClick={() => { setText(SAMPLES[src]); setFound(null); }}>
            Use a sample
          </button>
        </div>
        <textarea
          rows={8}
          placeholder={"One message per line, “Name: text”. Your own lines start with “Me:”.\nYash: can you send the deck?\nMe: sure, I'll send it tonight"}
          value={text}
          onChange={(e) => { setText(e.target.value); setFound(null); }}
        />
        <small className="muted">Read by the {EXTRACTORS[0].label.toLowerCase()}. For a full WhatsApp export or a folder of .eml files, use Import.</small>
        {found === null ? (
          <div className="dialog-acts">
            <button className="ghost" onClick={onClose}>Cancel</button>
            <button onClick={find} disabled={!text.trim()}>Find commitments</button>
          </div>
        ) : (
          <>
            <h3>{found.length ? "Approve what Ora found" : "No promises found in that text."}</h3>
            <ul className="found">
              {found.map((f, i) => (
                <li key={i}>
                  <label>
                    <input type="checkbox" checked={f.keep} onChange={() => setFound(found.map((x, j) => (j === i ? { ...x, keep: !x.keep } : x)))} />
                    <div>
                      <b>{f.title}</b>
                      <small>
                        {f.direction === "i_owe" ? "you" : f.person || "someone"} <PixelIcon name="arrow" scale={1} />{" "}
                        {f.direction === "i_owe" ? f.person || "someone" : "you"}
                        {f.dueAt ? ` · due ${fullDate(f.dueAt)}` : ""}
                      </small>
                      <q>{f.quote}</q>
                    </div>
                  </label>
                </li>
              ))}
            </ul>
            <div className="dialog-acts">
              <button className="ghost" onClick={onClose}>Cancel</button>
              <button onClick={add} disabled={!found.some((f) => f.keep)}>
                Add {found.filter((f) => f.keep).length}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ toast

function Toast({ toast, onClose, actions }: { toast: { text: string; item?: Commitment }; onClose: () => void; actions: RowActions }) {
  useEffect(() => {
    const t = setTimeout(onClose, toast.item ? 20_000 : 4_000);
    return () => clearTimeout(t);
  }, [toast, onClose]);
  return (
    <div className={`toast ${toast.item ? "reminder" : ""}`}>
      {toast.item && (
        <span className="bell">
          <PixelIcon name="bell" scale={2} />
        </span>
      )}
      <span className="grow">{toast.text}</span>
      {toast.item && (
        <>
          <button className="sm" onClick={() => { actions.toggle(toast.item!); onClose(); }}>Done</button>
          <button className="ghost sm" onClick={() => { actions.snooze(toast.item!, 60); onClose(); }}>1 hour</button>
        </>
      )}
      <button className="ghost sm" title="Close" onClick={onClose}>
        <PixelIcon name="close" scale={1.5} />
      </button>
    </div>
  );
}

// ------------------------------------------------------------------ in-app confirm dialog

interface Choice {
  title: string;
  body: string;
  buttons: [string, string, string][]; // [value, label, className]
  typeToConfirm?: string;
}
let showChoice: ((c: Choice, done: (v: string | null) => void) => void) | null = null;

/** Promise-based confirm dialog (window.confirm isn't available in every desktop webview). */
export function choose(c: Choice): Promise<string | null> {
  return new Promise((resolve) => (showChoice ? showChoice(c, resolve) : resolve(null)));
}

function ChoiceHost() {
  const [state, setState] = useState<{ c: Choice; done: (v: string | null) => void } | null>(null);
  const [typed, setTyped] = useState("");
  useEffect(() => {
    showChoice = (c, done) => {
      setTyped("");
      setState({ c, done });
    };
    return () => {
      showChoice = null;
    };
  }, []);
  if (!state) return null;
  const finish = (v: string | null) => {
    state.done(v);
    setState(null);
  };
  const locked = !!state.c.typeToConfirm && typed !== state.c.typeToConfirm;
  return (
    <div className="scrim" onClick={() => finish(null)}>
      <div className="dialog small" onClick={(e) => e.stopPropagation()}>
        <h2>{state.c.title}</h2>
        <p>{state.c.body}</p>
        {state.c.typeToConfirm && (
          <label>
            Type {state.c.typeToConfirm} to confirm
            <input autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} />
          </label>
        )}
        <div className="dialog-acts">
          {state.c.buttons.map(([v, label, cls]) => (
            <button key={v} className={cls} disabled={v !== "cancel" && locked} onClick={() => finish(v)}>
              {label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
