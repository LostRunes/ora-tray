// The only bridge between the UI and the Rust core.
// In a plain browser (npm run dev) a small in-memory mock stands in, so the UI can be
// developed and screenshotted without the desktop shell (same trick as Tinker Fox).

import type { Commitment, CommitmentInput, Connection, Info, Person, SyncReport } from "./types";

export const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (isTauri) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<T>(cmd, args);
  }
  return mock(cmd, args ?? {}) as T;
}

export const api = {
  list: (status: "open" | "done" | "all") => call<Commitment[]>("list_commitments", { status }),
  search: (q: string) => call<Commitment[]>("search", { q }),
  people: () => call<Person[]>("people"),
  save: (input: CommitmentInput) => call<Commitment>("save_commitment", { input }),
  importFound: (items: CommitmentInput[]) => call<number>("import_found", { items }),
  setDone: (id: string, done: boolean) => call<Commitment>("set_done", { id, done }),
  snooze: (id: string, minutes: number) => call<Commitment>("snooze", { id, minutes }),
  remove: (id: string) => call<void>("delete_commitment", { id }),
  deletePerson: (person: string) => call<number>("delete_person", { person }),
  deleteEverything: () => call<number>("delete_everything"),
  connections: () => call<Connection[]>("connections"),
  setConnection: (source: string, connState: string, deleteData: boolean) =>
    call<number>("set_connection", { source, connState, deleteData }),
  info: () => call<Info>("info"),
  setSetting: (key: string, value: string) => call<void>("set_setting", { key, value }),
  setAutostart: (on: boolean) => call<void>("set_autostart", { on }),
  pairingCode: () => call<string>("pairing_code"),
  pairWith: (code: string) => call<void>("pair_with", { code }),
  syncNow: () => call<SyncReport>("sync_now"),
  gmailConnect: (tokenPath: string) => call<string>("gmail_connect", { tokenPath }),
  gmailDisconnect: () => call<void>("gmail_disconnect"),
  notify: (title: string, body: string) => call<void>("notify", { title, body }),
  claudeExtract: (mail: unknown, nowLocal: string) => call<{ items: ClaudeItem[] }>("claude_extract", { mail, nowLocal }),
  claudeAvailable: () => call<boolean>("claude_available"),
  calendarAdd: (id: string) => call<string>("calendar_add", { id }),
};

export interface ClaudeItem {
  title: string;
  direction: "i_owe" | "owed_to_me";
  person: string;
  due: string | null;
  quote: string;
}

/** Subscribe to a Rust event. Returns an unsubscribe function (call it in useEffect cleanup). */
export function on<T>(event: string, cb: (payload: T) => void): () => void {
  if (!isTauri) {
    const h = (e: Event) => cb((e as CustomEvent<T>).detail);
    window.addEventListener(`ora:${event}`, h);
    return () => window.removeEventListener(`ora:${event}`, h);
  }
  let un: (() => void) | undefined;
  let cancelled = false;
  import("@tauri-apps/api/event").then(({ listen }) =>
    listen<T>(event, (e) => cb(e.payload)).then((u) => {
      if (cancelled) u();
      else un = u;
    }),
  );
  return () => {
    cancelled = true;
    un?.();
  };
}

// ------------------------------------------------------------------ browser mock

const H = 3_600_000;
const now0 = Date.now();
let seq = 0;
function mk(p: Partial<Commitment> & { title: string }): Commitment {
  return {
    id: `m${++seq}`, notes: "", person: "", source: "manual", direction: "i_owe", dueAt: null, remindAt: null,
    status: "open", doneAt: null, createdAt: now0 - seq * 1000, updatedAt: now0, hlc: "", deleted: false, ...p,
  };
}
const db: Commitment[] = [
  mk({ title: "Reply to Srushti about the proposal", notes: "She asked for the revised pricing by tomorrow.", person: "Srushti", source: "gmail", dueAt: now0 + 20 * H, remindAt: now0 + 2 * 60_000 }),
  mk({ title: "Send Yash the deck", notes: "\"Will send the deck tonight\" on WhatsApp.", person: "Yash", source: "whatsapp", dueAt: now0 + 6 * H, remindAt: now0 + 5 * H }),
  mk({ title: "Book dinner for Friday", notes: "Said out loud during the walk with Riya.", person: "Riya", source: "ring", dueAt: now0 + 50 * H }),
  mk({ title: "Signed contract from Srushti", notes: "She said she'd sign and send it this week.", person: "Srushti", source: "gmail", direction: "owed_to_me", dueAt: now0 + 72 * H }),
  mk({ title: "Feedback on the onboarding flow", notes: "Yash promised notes after the demo.", person: "Yash", source: "whatsapp", direction: "owed_to_me", dueAt: now0 - 20 * H }),
  mk({ title: "Renew the domain", dueAt: now0 + 9 * 24 * H }),
];
const conns: Connection[] = [
  { source: "gmail", label: "Gmail", state: "active", itemCount: 0 },
  { source: "whatsapp", label: "WhatsApp", state: "active", itemCount: 0 },
  { source: "ring", label: "Ora ring", state: "active", itemCount: 0 },
  { source: "calendar", label: "Google Calendar", state: "paused", itemCount: 0 },
  { source: "outlook", label: "Outlook", state: "off", itemCount: 0 },
  { source: "slack", label: "Slack", state: "off", itemCount: 0 },
];
const settings: Record<string, string> = { device_id: "browser1" };

function emitChanged() {
  window.dispatchEvent(new CustomEvent("ora:data-changed"));
}

function mock(cmd: string, a: Record<string, any>): unknown {
  const live = db.filter((c) => !c.deleted);
  const find = (id: string) => db.find((c) => c.id === id)!;
  switch (cmd) {
    case "list_commitments":
      return live
        .filter((c) => a.status === "all" || c.status === a.status)
        .sort((x, y) => Number(x.status === "done") - Number(y.status === "done") || (x.dueAt ?? 9e15) - (y.dueAt ?? 9e15));
    case "search": {
      const words = String(a.q).toLowerCase().split(/\W+/).filter(Boolean);
      return live.filter((c) => words.every((w) => `${c.title} ${c.notes} ${c.person}`.toLowerCase().split(/\W+/).some((t) => t.startsWith(w))));
    }
    case "people": {
      const m = new Map<string, Person>();
      for (const c of live.filter((c) => c.person)) {
        const p = m.get(c.person.toLowerCase()) ?? { name: c.person, iOwe: 0, owedToMe: 0 };
        if (c.status === "open") c.direction === "i_owe" ? p.iOwe++ : p.owedToMe++;
        m.set(c.person.toLowerCase(), p);
      }
      return [...m.values()];
    }
    case "save_commitment": {
      const i = a.input as CommitmentInput;
      const ex = i.id ? find(i.id) : undefined;
      if (ex) Object.assign(ex, i, { updatedAt: Date.now() });
      else db.push(mk(i));
      emitChanged();
      return ex ?? db[db.length - 1];
    }
    case "import_found":
      for (const i of a.items as CommitmentInput[]) {
        const st = conns.find((c) => c.source === i.source)?.state;
        if (i.source !== "manual" && st !== "active") throw `${i.source} is ${st}. Turn it on in Connections first.`;
      }
      (a.items as CommitmentInput[]).forEach((i) => db.push(mk(i)));
      emitChanged();
      return a.items.length;
    case "set_done":
      Object.assign(find(a.id), { status: a.done ? "done" : "open", doneAt: a.done ? Date.now() : null });
      emitChanged();
      return find(a.id);
    case "snooze":
      find(a.id).remindAt = Date.now() + a.minutes * 60_000;
      emitChanged();
      return find(a.id);
    case "delete_commitment":
      Object.assign(find(a.id), { deleted: true, title: "", notes: "", person: "" });
      emitChanged();
      return;
    case "delete_person": {
      const r = live.filter((c) => c.person.toLowerCase() === String(a.person).toLowerCase());
      r.forEach((c) => Object.assign(c, { deleted: true }));
      emitChanged();
      return r.length;
    }
    case "delete_everything":
      live.forEach((c) => (c.deleted = true));
      emitChanged();
      return live.length;
    case "connections":
      return conns.map((c) => ({ ...c, itemCount: live.filter((x) => x.source === c.source).length }));
    case "set_connection": {
      const c = conns.find((c) => c.source === a.source)!;
      c.state = a.connState;
      let n = 0;
      if (a.deleteData) live.filter((x) => x.source === a.source).forEach((x) => { x.deleted = true; n++; });
      emitChanged();
      return n;
    }
    case "info":
      return {
        deviceId: "browser1", profile: "browser", keyStore: "none (browser preview)", dataDir: "(memory)",
        relayDir: "(none)", settings: Object.entries(settings), autostart: false,
        nextReminderAt: live.filter((c) => c.status === "open" && c.remindAt).map((c) => c.remindAt!).sort()[0] ?? null,
      } satisfies Info;
    case "set_setting":
      settings[a.key] = a.value;
      return;
    case "set_autostart":
      return;
    case "pairing_code":
      return "ORA-browser-preview-has-no-key";
    case "pair_with":
      throw "Pairing needs the desktop app.";
    case "sync_now":
      throw "Sync needs the desktop app.";
    case "gmail_connect":
      throw "Gmail needs the desktop app.";
    case "gmail_disconnect":
      return;
    case "notify":
      return;
    case "claude_available":
      return false;
    case "claude_extract":
      throw "Claude needs the desktop app.";
    case "calendar_add":
      throw "Google Calendar needs the desktop app.";
  }
  throw `unknown command ${cmd}`;
}
