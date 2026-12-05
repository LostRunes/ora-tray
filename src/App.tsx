import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, isTauri, on, type ClaudeItem } from "./api";
import { askOra, extractCommitments, extractFromEmail, parseQuickAdd, type Found, type Mail } from "./parse";
import type { Commitment, CommitmentInput, Connection, Info, Person, Source, SyncReport } from "./types";

type View = "today" | "all" | "people" | "ask" | "connections" | "settings";

const SOURCE: Record<Source, { label: string; mark: string; color: string }> = {
  manual: { label: "Added by you", mark: "✎", color: "#8b8aa3" },
  gmail: { label: "Gmail", mark: "M", color: "#ea4335" },
  whatsapp: { label: "WhatsApp", mark: "W", color: "#25d366" },
  outlook: { label: "Outlook", mark: "O", color: "#0a64d6" },
  slack: { label: "Slack", mark: "S", color: "#a259ff" },
  calendar: { label: "Calendar", mark: "C", color: "#4285f4" },
  ring: { label: "Ora ring", mark: "◯", color: "#ff8a65" },
};

/** Who reads new email: a headless Claude agent (default) or the on-device rules. */
export const getReader = (): "claude" | "rules" => {
  try { return localStorage.getItem("ora-reader") === "rules" ? "rules" : "claude"; } catch { return "claude"; }
};
const pad = (n: number) => String(n).padStart(2, "0");
function nowLocal(d = new Date()) {
  const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return `${days[d.getDay()]} ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())} (${tz})`;
}
function fromClaude(mail: Mail, items: ClaudeItem[], now = Date.now()): Found[] {
  return items
    .filter((i) => i.title.trim())
    .map((i) => {
      const t = i.due ? new Date(i.due).getTime() : NaN;
      const dueAt = Number.isFinite(t) ? t : null;
      return {
        title: i.title.trim(),
        notes: `Email "${mail.subject}" ${mail.fromMe ? "to" : "from"} ${mail.fromMe ? mail.toEmail : mail.fromEmail}: ${i.quote} (read by Claude)`,
        person: i.person || (mail.fromMe ? mail.toName : mail.fromName).split(" ")[0] || "",
        source: "gmail" as Source,
        direction: i.direction,
        dueAt,
        remindAt: dueAt === null ? null : Math.max(now + 60_000, dueAt - 60 * 60_000),
        quote: i.quote,
      };
    });
}

export const THEMES: { id: string; name: string; colors: string[] }[] = [
  { id: "system", name: "System", colors: ["#f6f5fb", "#7c5cff", "#ff8a65", "#121119"] },
  { id: "glow", name: "Glow", colors: ["#B8D8E6", "#CBB7E6", "#F4A7C4", "#FCD7A1", "#F6F2E8"] },
  { id: "starlight", name: "Starlight", colors: ["#6C4AB6", "#E98BCB", "#171B4A", "#F7F4FF", "#C9C6D9"] },
  { id: "celestial", name: "Celestial Night", colors: ["#0A1026", "#142B52", "#254A7A", "#D4B06A", "#F8F6EE"] },
  { id: "lotus", name: "Lotus Pond", colors: ["#0A3323", "#839958", "#F7F4D5", "#D3968C", "#105666"] },
];
export function applyTheme(id: string) {
  if (id === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = id;
  try { localStorage.setItem("ora-theme", id); } catch { /* ignore */ }
}
applyTheme((() => { try { return localStorage.getItem("ora-theme") || "system"; } catch { return "system"; } })());

function ReaderPicker() {
  const [cur, setCur] = useState(getReader());
  const [ok, setOk] = useState<boolean | null>(null);
  useEffect(() => { api.claudeAvailable().then(setOk).catch(() => setOk(false)); }, []);
  const pick = (v: "claude" | "rules") => { try { localStorage.setItem("ora-reader", v); } catch { /* ignore */ } setCur(v); };
  return (
    <div className="setting">
      <div>
        <b>Who reads new email</b>
        <small>
          {cur === "claude"
            ? "A headless Claude agent (your Claude subscription) reads each new email with no tools and returns only the commitments. If Claude is unavailable, the on-device rules take over."
            : "On-device rules only: nothing leaves this computer."}
          {ok === false && cur === "claude" ? " Claude Code was not found on this computer." : ""}
        </small>
      </div>
      <div className="row-btns">
        <button className={cur === "claude" ? "" : "ghost"} onClick={() => pick("claude")}>Claude</button>
        <button className={cur === "rules" ? "" : "ghost"} onClick={() => pick("rules")}>On-device</button>
      </div>
    </div>
  );
}

function ThemePicker() {
  const [cur, setCur] = useState(() => { try { return localStorage.getItem("ora-theme") || "system"; } catch { return "system"; } });
  return (
    <div className="themes">
      {THEMES.map((t) => (
        <button key={t.id} className={"theme-opt" + (cur === t.id ? " on" : "")} onClick={() => { applyTheme(t.id); setCur(t.id); }}>
          <div className="sw">{t.colors.map((c) => <i key={c} style={{ background: c }} />)}</div>
          <span>{t.name}</span>
        </button>
      ))}
    </div>
  );
}

const DAY = 86_400_000;
const sod = (t: number) => new Date(new Date(t).setHours(0, 0, 0, 0)).getTime();
const time = (t: number) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

function when(t: number | null, now = Date.now()): { text: string; tone: "late" | "soon" | "" } {
  if (t === null) return { text: "", tone: "" };
  const d = Math.round((sod(t) - sod(now)) / DAY);
  if (t < now) {
    const h = Math.round((now - t) / 3_600_000);
    return { text: h < 24 ? `Overdue · ${Math.max(h, 1)}h` : `Overdue · ${Math.round(h / 24)}d`, tone: "late" };
  }
  if (d === 0) return { text: `Today ${time(t)}`, tone: "soon" };
  if (d === 1) return { text: `Tomorrow ${time(t)}`, tone: "soon" };
  if (d < 7) return { text: new Date(t).toLocaleDateString([], { weekday: "short" }) + " " + time(t), tone: "" };
  return { text: new Date(t).toLocaleDateString([], { day: "numeric", month: "short" }), tone: "" };
}

function toLocalInput(t: number | null) {
  if (t === null) return "";
  const d = new Date(t);
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 16);
}

function highlight(text: string, q: string) {
  const words = q.toLowerCase().split(/\W+/).filter(Boolean);
  if (!words.length) return text;
  const re = new RegExp(`\\b(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "ig");
  const parts = text.split(re);
  return parts.map((p, i) => (i % 2 ? <mark key={i}>{p}</mark> : p));
}

// ------------------------------------------------------------------ app

export default function App() {
  const [view, setView] = useState<View>("today");
  const [items, setItems] = useState<Commitment[]>([]);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Commitment[] | null>(null);
  const [editing, setEditing] = useState<Commitment | null>(null);
  const [importing, setImporting] = useState<Source | null>(null);
  const [suggestions, setSuggestions] = useState<{ mail: Mail; found: Found[] }[]>([]);
  const [reviewing, setReviewing] = useState<{ mail: Mail; found: Found[] } | null>(null);
  const [toast, setToast] = useState<{ text: string; item?: Commitment } | null>(null);
  const [syncState, setSyncState] = useState<string>("");
  const [now, setNow] = useState(Date.now());
  const searchRef = useRef<HTMLInputElement>(null);
  const quickRef = useRef<HTMLInputElement>(null);

  const refresh = useCallback(async () => {
    setItems(await api.list("all"));
    setNow(Date.now());
  }, []);

  useEffect(() => {
    refresh();
    const offs = [
      on("data-changed", refresh),
      on<Commitment>("reminder-due", (c) => setToast({ text: c.title, item: c })),
      on("quick-add", () => {
        setView("today");
        setTimeout(() => quickRef.current?.focus(), 50);
      }),
      on<SyncReport>("sync-status", (r) => setSyncState(r.peers.length ? `Synced with ${r.peers.length} device${r.peers.length > 1 ? "s" : ""}` : "Sync on, no other devices yet")),
      on<string>("sync-error", (e) => setSyncState(`Sync error: ${e}`)),
      on<Mail>("gmail-message", async (mail) => {
        // Each new email is read by a headless Claude agent (no tools, one email, JSON only),
        // or by the on-device rules if that's chosen or Claude is unavailable.
        let found: Found[];
        let by = "on-device rules";
        if (getReader() === "claude") {
          setSyncState(`Claude is reading "${mail.subject.slice(0, 40)}"…`);
          try {
            found = fromClaude(mail, (await api.claudeExtract(mail, nowLocal())).items);
            by = "Claude";
            setSyncState("");
          } catch (e) {
            found = extractFromEmail(mail);
            setSyncState(`Claude unavailable, used on-device rules (${String(e).slice(0, 80)})`);
          }
        } else {
          found = extractFromEmail(mail);
        }
        if (!found.length) return;
        setSuggestions((s) => [...s, { mail, found }]);
        const who = mail.fromMe ? `your email to ${mail.toName || mail.toEmail}` : `${mail.fromName}'s email`;
        api.notify(`Ora found ${found.length === 1 ? "a commitment" : `${found.length} commitments`}`, `${found[0].title} (in ${who}, read by ${by}). Open Ora to approve.`);
      }),
      on<string>("gmail-error", (e) => setSyncState(`Gmail: ${e}`)),
    ];
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => {
      offs.forEach((f) => f());
      clearInterval(t);
    };
  }, [refresh]);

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
        setImporting(null);
      }
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, []);

  const notify = (text: string) => setToast({ text });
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
    remove: (c) => run(api.remove(c.id), "Deleted on this device and on synced devices"),
    calendar: (c) => run(api.calendarAdd(c.id), `Added "${c.title}" to your Google Calendar`),
  };

  const open = items.filter((c) => c.status === "open");
  const counts = {
    overdue: open.filter((c) => c.dueAt !== null && c.dueAt < now).length,
    today: open.filter((c) => c.dueAt !== null && c.dueAt >= now && sod(c.dueAt) === sod(now)).length,
    iOwe: open.filter((c) => c.direction === "i_owe").length,
    owed: open.filter((c) => c.direction === "owed_to_me").length,
  };

  return (
    <div className="app">
      <aside className="side">
        <div className="brand">
          <span className="ring" />
          <b>ora</b>
          <small>prototype</small>
        </div>
        <nav>
          {(
            [
              ["today", "Today", counts.overdue + counts.today || ""],
              ["all", "Commitments", open.length || ""],
              ["people", "People", ""],
              ["ask", "Ask Ora", ""],
              ["connections", "Connections", ""],
              ["settings", "Settings", ""],
            ] as [View, string, number | ""][]
          ).map(([v, label, n]) => (
            <button key={v} className={view === v && !results ? "on" : ""} onClick={() => { setView(v); setQuery(""); }}>
              {label}
              {n !== "" && <span className="count">{n}</span>}
            </button>
          ))}
        </nav>
        <div className="side-foot">
          <div>🔒 Stored only on this device</div>
          {syncState && <div className="muted">{syncState}</div>}
          {!isTauri && <div className="muted">Browser preview (mock data)</div>}
        </div>
      </aside>

      <main>
        <header className="top">
          <input
            ref={searchRef}
            className="search"
            placeholder="Search everything…   Ctrl+K"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <button className="ghost" onClick={() => setImporting("whatsapp")}>Paste a chat or email</button>
        </header>

        {suggestions.length > 0 && (
          <div className="suggest">
            <span className="bell">✨</span>
            <div className="grow">
              <b>Ora found {suggestions.reduce((n, x) => n + x.found.length, 0)} commitment(s) in new email</b>
              <small>
                {suggestions.map((x) => (x.mail.fromMe ? `to ${x.mail.toName || x.mail.toEmail}` : `from ${x.mail.fromName}`) + `: “${x.mail.subject}”`).join(" · ")}
              </small>
            </div>
            <button onClick={() => setReviewing(suggestions[0])}>Review</button>
            <button className="ghost sm" onClick={() => setSuggestions([])}>Dismiss</button>
          </div>
        )}

        {results ? (
          <section>
            <h2>
              {results.length} result{results.length === 1 ? "" : "s"} for “{query}”
            </h2>
            <List items={results} now={now} actions={actions} q={query} empty="No matches. Search looks at titles, notes and people." />
          </section>
        ) : view === "today" ? (
          <Today items={items} now={now} counts={counts} actions={actions} quickRef={quickRef} notify={notify} />
        ) : view === "all" ? (
          <AllView items={items} now={now} actions={actions} />
        ) : view === "people" ? (
          <PeopleView items={items} now={now} actions={actions} notify={notify} />
        ) : view === "ask" ? (
          <AskView items={items} now={now} actions={actions} />
        ) : view === "connections" ? (
          <ConnectionsView onImport={setImporting} notify={notify} />
        ) : (
          <SettingsView notify={notify} onSync={setSyncState} />
        )}
      </main>

      {editing && <Editor item={editing} onClose={() => setEditing(null)} notify={notify} />}
      {importing && <ImportDialog source={importing} onClose={() => setImporting(null)} notify={notify} />}
      {reviewing && (
        <ImportDialog
          source="gmail"
          initial={reviewing}
          onClose={() => {
            setSuggestions((s) => s.filter((x) => x !== reviewing));
            setReviewing(null);
          }}
          notify={notify}
        />
      )}
      <ChoiceHost />
      {toast && <Toast toast={toast} onClose={() => setToast(null)} actions={actions} />}
    </div>
  );
}

// ------------------------------------------------------------------ list + row

interface RowActions {
  toggle: (c: Commitment) => void;
  snooze: (c: Commitment, minutes: number) => void;
  edit: (c: Commitment) => void;
  remove: (c: Commitment) => void;
  calendar: (c: Commitment) => void;
}

function List({ items, now, actions, q = "", empty }: { items: Commitment[]; now: number; actions: RowActions; q?: string; empty: string }) {
  if (!items.length) return <p className="empty">{empty}</p>;
  return (
    <ul className="list">
      {items.map((c) => (
        <Row key={c.id} c={c} now={now} actions={actions} q={q} />
      ))}
    </ul>
  );
}

function Row({ c, now, actions, q }: { c: Commitment; now: number; actions: RowActions; q: string }) {
  const [menu, setMenu] = useState(false);
  const due = when(c.dueAt, now);
  const src = SOURCE[c.source] ?? SOURCE.manual;
  const tomorrow9 = sod(now) + DAY + 9 * 3_600_000;
  return (
    <li className={`row ${c.status}`}>
      <button className="check" title={c.status === "done" ? "Mark open" : "Mark done"} onClick={() => actions.toggle(c)}>
        {c.status === "done" ? "✓" : ""}
      </button>
      <div className="body" onDoubleClick={() => actions.edit(c)}>
        <div className="title">{highlight(c.title, q)}</div>
        <div className="meta">
          <span className="src" style={{ color: src.color }} title={src.label}>
            {src.mark} {src.label}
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
      {c.remindAt && c.status === "open" && c.remindAt > now && <span className="bell" title={`Reminder ${when(c.remindAt, now).text}`}>🔔</span>}
      <div className="acts">
        <button className="ghost sm" onClick={() => setMenu(!menu)}>⋯</button>
        {menu && (
          <div className="menu" onMouseLeave={() => setMenu(false)}>
            <button onClick={() => { actions.snooze(c, 60); setMenu(false); }}>Remind me in 1 hour</button>
            <button onClick={() => { actions.snooze(c, Math.max(1, Math.round((tomorrow9 - now) / 60_000))); setMenu(false); }}>Remind me tomorrow 9 AM</button>
            <button onClick={() => { actions.edit(c); setMenu(false); }}>Edit…</button>
            <button disabled={c.dueAt === null} title={c.dueAt === null ? "Give it a due date first" : ""} onClick={() => { actions.calendar(c); setMenu(false); }}>📅 Add to Google Calendar</button>
            <button className="danger" onClick={() => { actions.remove(c); setMenu(false); }}>Delete</button>
          </div>
        )}
      </div>
    </li>
  );
}

// ------------------------------------------------------------------ today

function Today({
  items, now, counts, actions, quickRef, notify,
}: {
  items: Commitment[]; now: number; counts: Record<string, number>; actions: RowActions;
  quickRef: React.RefObject<HTMLInputElement>; notify: (t: string) => void;
}) {
  const [text, setText] = useState("");
  const preview = useMemo(() => (text.trim() ? parseQuickAdd(text, now) : null), [text, now]);
  const open = items.filter((c) => c.status === "open");
  const endToday = sod(now) + DAY;
  const mine = open.filter((c) => c.direction === "i_owe");
  const overdue = open.filter((c) => c.dueAt !== null && c.dueAt < now);
  const today = mine.filter((c) => c.dueAt !== null && c.dueAt >= now && c.dueAt < endToday);
  const week = mine.filter((c) => c.dueAt !== null && c.dueAt >= endToday && c.dueAt < endToday + 6 * DAY);
  const waiting = open.filter((c) => c.direction === "owed_to_me" && !(c.dueAt !== null && c.dueAt < now));
  const later = mine.filter((c) => c.dueAt === null || c.dueAt >= endToday + 6 * DAY);
  const hour = new Date(now).getHours();

  const add = async () => {
    if (!preview || !preview.title) return;
    try {
      await api.save(preview);
      setText("");
      notify(preview.dueAt ? `Added. I'll remind you ${when(preview.remindAt, now).text.toLowerCase()}.` : "Added");
    } catch (e) {
      notify(String(e));
    }
  };

  return (
    <section>
      <h1>Good {hour < 12 ? "morning" : hour < 17 ? "afternoon" : "evening"}</h1>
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
          onKeyDown={(e) => e.key === "Enter" && add()}
        />
        <button onClick={add} disabled={!preview?.title}>Add</button>
        {preview && (
          <div className="chips">
            <span className="chip">“{preview.title || "…"}”</span>
            {preview.person && <span className="chip">{preview.direction === "i_owe" ? "for" : "from"} {preview.person}</span>}
            {preview.dueAt && <span className="chip">due {when(preview.dueAt, now).text}</span>}
            {preview.remindAt && <span className="chip">🔔 {when(preview.remindAt, now).text}</span>}
            {preview.direction === "owed_to_me" && <span className="chip">waiting on them</span>}
          </div>
        )}
      </div>

      <Group title="Overdue" items={overdue} now={now} actions={actions} />
      <Group title="Today" items={today} now={now} actions={actions} />
      <Group title="Next 7 days" items={week} now={now} actions={actions} />
      <Group title="Waiting on others" items={waiting} now={now} actions={actions} />
      <Group title="Later" items={later} now={now} actions={actions} />
      {!open.length && <p className="empty">You're all caught up. 🎉</p>}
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
              <button className="danger ghost" onClick={forget}>Delete everything about {sel}</button>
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
        <input
          autoFocus
          placeholder="What do I owe Srushti?"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && q.trim() && ask(q)}
        />
        <button onClick={() => q.trim() && ask(q)}>Ask</button>
      </div>
      <div className="chips">
        {suggestions.map((s) => (
          <button key={s} className="chip btn" onClick={() => { setQ(s); ask(s); }}>{s}</button>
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

// ------------------------------------------------------------------ connections

function ConnectionsView({ onImport, notify }: { onImport: (s: Source) => void; notify: (t: string) => void }) {
  const [conns, setConns] = useState<Connection[]>([]);
  const load = useCallback(() => api.connections().then(setConns), []);
  useEffect(() => {
    load();
    return on("data-changed", load);
  }, [load]);
  const set = async (c: Connection, state: Connection["state"]) => {
    let del = false;
    if (state === "off") {
      const r = await choose({
        title: `Remove ${c.label} access?`,
        body: c.itemCount
          ? `Ora will stop reading ${c.label}. What about the ${c.itemCount} item(s) it already found there?`
          : `Ora will stop reading ${c.label}.`,
        buttons: c.itemCount
          ? [["cancel", "Cancel", "ghost"], ["keep", "Keep them", "ghost"], ["delete", "Delete them", "danger"]]
          : [["cancel", "Cancel", "ghost"], ["keep", "Remove access", "danger"]],
      });
      if (r === "cancel" || r === null) return;
      del = r === "delete";
    }
    try {
      const n = await api.setConnection(c.source, state, del);
      notify(state === "active" ? `${c.label} is on` : state === "paused" ? `${c.label} paused. Ora won't read it until you resume.` : `${c.label} access removed${n ? `, ${n} item(s) deleted` : ""}`);
      load();
    } catch (e) {
      notify(String(e));
    }
  };
  return (
    <section>
      <h1>Connections</h1>
      <p className="muted">You choose which apps Ora can read. Pause any time, or remove access and its data.</p>
      <div className="cards">
        {conns.map((c) => {
          const s = SOURCE[c.source];
          return (
            <div key={c.source} className={`card ${c.state}`}>
              <div className="card-head">
                <span className="logo" style={{ background: s.color }}>{s.mark}</span>
                <div>
                  <b>{c.label}</b>
                  <small className={`pill ${c.state}`}>{c.state === "active" ? "Reading" : c.state === "paused" ? "Paused" : "Not connected"}</small>
                </div>
              </div>
              <small className="muted">{c.itemCount} item{c.itemCount === 1 ? "" : "s"} found</small>
              <div className="card-acts">
                {c.state === "active" && <button className="ghost sm" onClick={() => set(c, "paused")}>Pause</button>}
                {c.state === "paused" && <button className="sm" onClick={() => set(c, "active")}>Resume</button>}
                {c.state === "off" && <button className="sm" onClick={() => set(c, "active")}>Connect</button>}
                {c.state !== "off" && <button className="ghost sm danger" onClick={() => set(c, "off")}>Remove access</button>}
                {c.state === "active" && c.source !== "ring" && c.source !== "calendar" && (
                  <button className="ghost sm" onClick={() => onImport(c.source)}>Paste text</button>
                )}
              </div>
            </div>
          );
        })}
      </div>
      <GmailLive notify={notify} />
      <p className="muted small">
        Prototype note: other connectors would sign in with OAuth (PKCE, tokens in the OS keychain) and fetch new messages in
        the background. Here you paste a chat or email and the on-device extractor finds the promises.
      </p>
    </section>
  );
}

// ------------------------------------------------------------------ import dialog

const SAMPLES: Partial<Record<Source, string>> = {
  whatsapp: `Yash: Hey, did you get a chance to look at the investor deck?
Me: Not yet! I'll send you the deck tonight
Yash: Perfect. I'll share feedback on the pricing page by Friday
Me: Great, I will also book the meeting room for Monday 11am`,
  gmail: `Hi Srushti,

Thanks for the call today. I'll send the revised proposal by tomorrow 5pm, and I will loop in Arjun on the contract.

Best,
Me`,
  slack: `Arjun: can someone review my PR?
Me: sure, I'll review it in 2 hours`,
  outlook: `Hi Neha,

Let me check the budget numbers and get back to you by end of day.

Thanks`,
};

function ImportDialog({
  source, onClose, notify, initial,
}: { source: Source; onClose: () => void; notify: (t: string) => void; initial?: { mail: Mail; found: Found[] } }) {
  const [src, setSrc] = useState<Source>(source);
  const [text, setText] = useState(initial ? `Subject: ${initial.mail.subject}

${initial.mail.body}` : "");
  const [found, setFound] = useState<(Found & { keep: boolean })[] | null>(initial ? initial.found.map((f) => ({ ...f, keep: true })) : null);
  const find = () => setFound(extractCommitments(text, src).map((f) => ({ ...f, keep: true })));
  const add = async () => {
    const keep = (found ?? []).filter((f) => f.keep).map(({ quote: _q, keep: _k, ...rest }) => rest);
    try {
      const n = await api.importFound(keep);
      notify(`Added ${n} commitment${n === 1 ? "" : "s"}`);
      onClose();
    } catch (e) {
      notify(String(e));
    }
  };
  return (
    <div className="scrim" onClick={onClose}>
      <div className="dialog" onClick={(e) => e.stopPropagation()}>
        <h2>{initial ? `New email ${initial.mail.fromMe ? "to" : "from"} ${initial.mail.fromMe ? initial.mail.toName || initial.mail.toEmail : initial.mail.fromName}` : "Find commitments in a chat or email"}</h2>
        {!initial && <div className="tabs">
          {(["whatsapp", "gmail", "slack", "outlook"] as Source[]).map((s) => (
            <button key={s} className={src === s ? "on" : ""} onClick={() => { setSrc(s); setFound(null); }}>{SOURCE[s].label}</button>
          ))}
          <span className="sep" />
          {SAMPLES[src] && <button className="ghost sm" onClick={() => { setText(SAMPLES[src]!); setFound(null); }}>Use a sample</button>}
        </div>}
        <textarea
          rows={8}
          placeholder={src === "whatsapp" || src === "slack" ? "Yash: can you send the deck?\nMe: sure, I'll send it tonight" : "Paste an email you wrote…"}
          value={text}
          onChange={(e) => { setText(e.target.value); setFound(null); }}
        />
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
                        {f.direction === "i_owe" ? `you → ${f.person || "someone"}` : `${f.person} → you`}
                        {f.dueAt ? ` · due ${when(f.dueAt).text}` : ""}
                      </small>
                      <q>{f.quote}</q>
                    </div>
                  </label>
                </li>
              ))}
            </ul>
            <div className="dialog-acts">
              <button className="ghost" onClick={onClose}>Cancel</button>
              <button onClick={add} disabled={!found.some((f) => f.keep)}>Add {found.filter((f) => f.keep).length}</button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ editor

function Editor({ item, onClose, notify }: { item: Commitment; onClose: () => void; notify: (t: string) => void }) {
  const [f, setF] = useState<CommitmentInput>({ ...item });
  const save = async () => {
    try {
      await api.save({ ...f, id: item.id });
      onClose();
    } catch (e) {
      notify(String(e));
    }
  };
  const dt = (v: string) => (v ? new Date(v).getTime() : null);
  return (
    <div className="scrim" onClick={onClose}>
      <div className="dialog" onClick={(e) => e.stopPropagation()}>
        <h2>Edit commitment</h2>
        <label>Title<input value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} autoFocus /></label>
        <div className="grid2">
          <label>Person<input value={f.person} onChange={(e) => setF({ ...f, person: e.target.value })} /></label>
          <label>
            Direction
            <select value={f.direction} onChange={(e) => setF({ ...f, direction: e.target.value as CommitmentInput["direction"] })}>
              <option value="i_owe">I owe them</option>
              <option value="owed_to_me">They owe me</option>
            </select>
          </label>
          <label>Due<input type="datetime-local" value={toLocalInput(f.dueAt)} onChange={(e) => setF({ ...f, dueAt: dt(e.target.value) })} /></label>
          <label>Remind me<input type="datetime-local" value={toLocalInput(f.remindAt)} onChange={(e) => setF({ ...f, remindAt: dt(e.target.value) })} /></label>
        </div>
        <label>Notes<textarea rows={3} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} /></label>
        <div className="dialog-acts">
          <button className="ghost" onClick={onClose}>Cancel</button>
          <button onClick={save}>Save</button>
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ settings

function SettingsView({ notify, onSync }: { notify: (t: string) => void; onSync: (s: string) => void }) {
  const [info, setInfo] = useState<Info | null>(null);
  const [code, setCode] = useState<string | null>(null);
  const [pairInput, setPairInput] = useState("");
  const [relay, setRelay] = useState("");
  const load = useCallback(async () => {
    const i = await api.info();
    setInfo(i);
    setRelay(Object.fromEntries(i.settings).relay_dir ?? "");
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  if (!info) return null;
  const s = Object.fromEntries(info.settings);
  const toggle = async (key: string) => {
    await api.setSetting(key, s[key] === "1" ? "0" : "1");
    load();
  };
  const syncNow = async () => {
    try {
      const r = await api.syncNow();
      const msg = `Sent ${r.pushed}, received ${r.pulled} (${r.applied} new) from ${r.peers.length} device(s)${r.undecryptable ? `. ${r.undecryptable} blob(s) couldn't be decrypted: pair the devices first` : ""}`;
      notify(msg);
      onSync(msg);
    } catch (e) {
      notify(String(e));
    }
  };
  const wipe = async () => {
    const r = await choose({
      title: "Delete everything?",
      body: "This deletes every commitment on this device and on your paired devices. It can't be undone.",
      typeToConfirm: "DELETE",
      buttons: [["cancel", "Cancel", "ghost"], ["yes", "Delete everything", "danger"]],
    });
    if (r !== "yes") return;
    const n = await api.deleteEverything();
    notify(`Deleted ${n} items. The database was compacted so nothing is left on disk.`);
  };
  return (
    <section className="settings">
      <h1>Settings</h1>

      <h3>Appearance</h3>
      <ThemePicker />

      <h3>Inbox reading</h3>
      <ReaderPicker />

      <h3>General</h3>
      <div className="setting">
        <div>
          <b>Open at login</b>
          <small>Starts hidden in the tray so reminders always fire.</small>
        </div>
        <button className={info.autostart ? "" : "ghost"} onClick={async () => { await api.setAutostart(!info.autostart).catch((e) => notify(String(e))); load(); }}>
          {info.autostart ? "On" : "Off"}
        </button>
      </div>
      <div className="setting">
        <div>
          <b>Quick add from anywhere</b>
          <small>Ctrl+Shift+Space opens Ora with the quick-add box. Closing the window keeps Ora in the tray.</small>
        </div>
      </div>
      <div className="setting">
        <div>
          <b>Next reminder</b>
          <small>{info.nextReminderAt ? new Date(info.nextReminderAt).toLocaleString() : "None scheduled"}</small>
        </div>
      </div>

      <h3>Sync between your devices</h3>
      <p className="muted small">
        Changes are encrypted on this device (XChaCha20-Poly1305) before they leave it. The relay only stores ciphertext.
        Devices that share the pairing code can read each other's changes; conflicts resolve by the latest edit (hybrid logical clock).
      </p>
      <div className="setting">
        <div>
          <b>Automatic sync</b>
          <small>Every 30 seconds while Ora is running.</small>
        </div>
        <button className={s.sync_enabled === "1" ? "" : "ghost"} onClick={() => toggle("sync_enabled")}>{s.sync_enabled === "1" ? "On" : "Off"}</button>
      </div>
      <div className="setting">
        <div>
          <b>This device</b>
          <small>
            id <code>{info.deviceId}</code> · profile <code>{info.profile}</code> · sync key stored in {info.keyStore}
          </small>
        </div>
        <button onClick={syncNow}>Sync now</button>
      </div>
      <div className="setting">
        <div className="grow">
          <b>Relay folder</b>
          <small>Demo relay: a shared folder. In production this is Ora's server, which only ever sees encrypted blobs.</small>
          <div className="inline">
            <input value={relay} placeholder={info.relayDir} onChange={(e) => setRelay(e.target.value)} />
            <button className="ghost sm" onClick={async () => { await api.setSetting("relay_dir", relay); notify("Relay folder saved"); load(); }}>Save</button>
          </div>
        </div>
      </div>
      <div className="setting">
        <div className="grow">
          <b>Pair another device</b>
          <small>Show this code on one device and enter it on the other. Anyone with the code can read your synced data.</small>
          {code ? <code className="code">{code}</code> : null}
          <div className="inline">
            <button className="ghost sm" onClick={async () => setCode(code ? null : await api.pairingCode())}>{code ? "Hide code" : "Show my code"}</button>
            <input value={pairInput} placeholder="ORA-…" onChange={(e) => setPairInput(e.target.value)} />
            <button className="sm" onClick={async () => { try { await api.pairWith(pairInput); setPairInput(""); notify("Paired. This device now uses the shared sync key."); } catch (e) { notify(String(e)); } }}>Pair</button>
          </div>
        </div>
      </div>

      <h3>Privacy</h3>
      <div className="setting">
        <div>
          <b>Where your data lives</b>
          <small><code>{info.dataDir}</code> (SQLite, write-ahead log, secure delete on)</small>
        </div>
      </div>
      <div className="setting">
        <div>
          <b>Delete everything</b>
          <small>Removes all commitments here and on paired devices.</small>
        </div>
        <button className="danger" onClick={wipe}>Delete everything</button>
      </div>
    </section>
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
      {toast.item && <span className="bell">🔔</span>}
      <span className="grow">{toast.text}</span>
      {toast.item && (
        <>
          <button className="sm" onClick={() => { actions.toggle(toast.item!); onClose(); }}>Done</button>
          <button className="ghost sm" onClick={() => { actions.snooze(toast.item!, 60); onClose(); }}>1 hour</button>
        </>
      )}
      <button className="ghost sm" onClick={onClose}>✕</button>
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
function choose(c: Choice): Promise<string | null> {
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

// ------------------------------------------------------------------ real Gmail

function GmailLive({ notify }: { notify: (t: string) => void }) {
  const [info, setInfo] = useState<Info | null>(null);
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api.info().then(setInfo), []);
  useEffect(() => {
    load();
    const t = setInterval(load, 10_000); // shows connector errors as they happen
    return () => clearInterval(t);
  }, [load]);
  const s = Object.fromEntries(info?.settings ?? []);
  const connect = async () => {
    setBusy(true);
    try {
      const me = await api.gmailConnect(path);
      notify(`Reading ${me}. New emails from now on will be checked for promises every 20 seconds.`);
      load();
    } catch (e) {
      notify(String(e));
    }
    setBusy(false);
  };
  return (
    <div className="setting live">
      <div className="grow">
        <b>Live Gmail (real inbox)</b>
        {s.gmail_account ? (
          <small>
            Connected to <code>{s.gmail_account}</code>. Checking new mail (received and sent) every 20 s since{" "}
            {new Date(Number(s.gmail_since) * 1000).toLocaleTimeString()}. Pause Gmail above to stop reading.
          </small>
        ) : null}
        {s.gmail_error ? <small className="err">⚠ {s.gmail_error}</small> : null}
        {s.gmail_account ? null : (
          <>
            <small>Connect with an OAuth token file (client id + refresh token). Ora only reads mail that arrives after you connect, and never sends or changes anything.</small>
            <div className="inline">
              <input value={path} placeholder="C:\path\to\token.json" onChange={(e) => setPath(e.target.value)} />
              <button className="sm" disabled={!path.trim() || busy} onClick={connect}>{busy ? "Connecting…" : "Connect"}</button>
            </div>
          </>
        )}
      </div>
      {(s.gmail_account || s.gmail_token_path) && (
        <button className="ghost sm danger" onClick={async () => { await api.gmailDisconnect(); load(); notify("Live Gmail disconnected"); }}>Disconnect</button>
      )}
    </div>
  );
}
