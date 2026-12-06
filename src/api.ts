// The only bridge between the UI and the Rust core.
// In a plain browser (npm run dev) a small in-memory mock stands in, so the UI can be
// developed and screenshotted without the desktop shell.

import type { Commitment, CommitmentInput, Connections, ImportFile, InboxItem, Info, PairStatus, Person, SyncReport, SyncthingStatus, TgSignIn } from "./types";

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
  importFound: (items: CommitmentInput[]) => call<{ added: number; skipped: number }>("import_found", { items }),
  importedRefs: (refs: string[]) => call<string[]>("imported_refs", { refs }),
  setDone: (id: string, done: boolean) => call<Commitment>("set_done", { id, done }),
  snooze: (id: string, minutes: number) => call<Commitment>("snooze", { id, minutes }),
  remove: (id: string) => call<void>("delete_commitment", { id }),
  deletePerson: (person: string) => call<number>("delete_person", { person }),
  deleteEverything: () => call<number>("delete_everything"),
  pickImport: (kind: "whatsapp" | "email" | "telegram") => call<{ path: string; files: ImportFile[] } | null>("pick_import", { kind }),
  aiAvailable: () => call<boolean>("ai_available"),
  aiSetKey: (key: string) => call<void>("ai_set_key", { key }),
  aiChat: (system: string, user: string) => call<string>("ai_chat", { system, user }),
  info: () => call<Info>("info"),
  setSetting: (key: string, value: string) => call<void>("set_setting", { key, value }),
  setAutostart: (on: boolean) => call<void>("set_autostart", { on }),
  syncNow: () => call<SyncReport>("sync_now"),
  pairInvite: () => call<string>("pair_invite"),
  pairCheckInvite: () => call<PairStatus>("pair_check_invite"),
  pairAccept: () => call<string>("pair_accept"),
  pairCancel: () => call<void>("pair_cancel"),
  pairJoin: (code: string) => call<string>("pair_join", { code }),
  pairCheckJoin: () => call<PairStatus>("pair_check_join"),
  hideWindow: () => call<void>("hide_window"),
  openMain: (view?: string) => call<void>("open_main", { view }),
  openCapture: () => call<void>("open_capture"),
  captureResize: (tall: boolean) => call<void>("capture_resize", { tall }),
  syncthingStatus: () => call<SyncthingStatus>("syncthing_status"),
  syncthingSetup: () => call<string>("syncthing_setup"),
  syncthingAdd: (id: string, name: string) => call<void>("syncthing_add", { id, name }),
  onedriveRelay: () => call<string | null>("onedrive_relay"),
  useOnedriveRelay: () => call<string>("use_onedrive_relay"),
  connections: () => call<Connections>("connections"),
  googleSignIn: () => call<string>("google_sign_in"),
  googleCancel: () => call<void>("google_cancel"),
  googleLink: () => call<string>("google_link"),
  googleImportClient: () => call<string>("google_import_client"),
  googleDisconnect: () => call<void>("google_disconnect"),
  calendarAdd: (id: string) => call<string>("calendar_add", { id }),
  telegramConnect: (token: string) => call<string>("telegram_connect", { token }),
  telegramDisconnect: () => call<void>("telegram_disconnect"),
  tguSendCode: (phone: string) => call<void>("tgu_send_code", { phone }),
  tguCode: (code: string) => call<TgSignIn>("tgu_code", { code }),
  tguPassword: (password: string) => call<string>("tgu_password", { password }),
  tguCancel: () => call<void>("tgu_cancel"),
  tguDisconnect: () => call<void>("tgu_disconnect"),
  tguSetAppKey: (apiId: string, apiHash: string) => call<void>("tgu_set_app_key", { apiId, apiHash }),
  inboxList: () => call<InboxItem[]>("inbox_list"),
  inboxDismiss: (ids: string[]) => call<number>("inbox_dismiss", { ids }),
  notifyFound: (title: string, body: string) => call<void>("notify_found", { title, body }),
};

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

// ------------------------------------------------------------------ browser mock (UI preview only)

const H = 3_600_000;
const now0 = Date.now();
let seq = 0;
function mk(p: Partial<Commitment> & { title: string }): Commitment {
  return {
    id: `m${++seq}`, notes: "", person: "", source: "manual", direction: "i_owe", dueAt: null, remindAt: null,
    status: "open", doneAt: null, createdAt: now0 - seq * 1000, updatedAt: now0, sourceRef: "", hlc: "", deleted: false, ...p,
  };
}
const db: Commitment[] = [
  mk({ title: "Send the deck to Yash", person: "Yash", dueAt: now0 + 6 * H }),
  mk({ title: "Review Priya's PR", person: "Priya", source: "whatsapp", dueAt: now0 - 3 * H }),
  mk({ title: "Budget numbers", person: "Rohit", direction: "owed_to_me", source: "email", dueAt: now0 + 30 * H }),
  mk({ title: "Renew the domain" }),
];
// Two messages waiting for approval, so the preview shows the "Found in your messages" card.
let mockInbox: InboxItem[] = [
  {
    id: "gmail:demo1", source: "gmail", at: now0 - 20 * 60_000,
    body: { id: "demo1", from: "Srushti Rao <srushti@example.com>", to: "me@example.com", subject: "Re: proposal", text: "Thanks! I'll send the signed contract by Thursday.", sentAt: now0 - 25 * 60_000, fromMe: false },
  },
  {
    id: "tg:1:9", source: "telegram", at: now0 - 5 * 60_000,
    body: { id: "tg:1:9", sender: "Yash Mehta", fromMe: false, text: "haan kal tak venue list bhej dunga", sentAt: now0 - 6 * 60_000, me: "Me" },
  },
];
// Browser preview of the phone sign-in: any number works, code 12345, password "pass" if the code is 22222.
let mockTg = { connected: false, account: "", since: null as number | null };
const changedEvent = () => window.dispatchEvent(new CustomEvent("ora:data-changed"));

function mock(cmd: string, a: Record<string, any>): unknown {
  const live = db.filter((c) => !c.deleted);
  const find = (id: string) => db.find((c) => c.id === id)!;
  switch (cmd) {
    case "list_commitments":
      return live
        .filter((c) => a.status === "all" || c.status === a.status)
        .sort((x, y) => Number(x.status === "done") - Number(y.status === "done") || (x.dueAt ?? 9e15) - (y.dueAt ?? 9e15));
    case "search":
      return live.filter((c) => `${c.title} ${c.person}`.toLowerCase().includes(String(a.q).toLowerCase()));
    case "people":
      return [...new Set(live.map((c) => c.person).filter(Boolean))].map((name) => ({ name, iOwe: 1, owedToMe: 0 }));
    case "save_commitment":
      db.push(mk(a.input));
      changedEvent();
      return db[db.length - 1];
    case "import_found":
      (a.items as CommitmentInput[]).forEach((i) => db.push(mk(i)));
      changedEvent();
      return { added: a.items.length, skipped: 0 };
    case "imported_refs":
      return [];
    case "set_done":
      Object.assign(find(a.id), { status: a.done ? "done" : "open", doneAt: a.done ? Date.now() : null });
      changedEvent();
      return find(a.id);
    case "snooze":
      find(a.id).remindAt = Date.now() + a.minutes * 60_000;
      changedEvent();
      return find(a.id);
    case "delete_commitment":
      find(a.id).deleted = true;
      changedEvent();
      return;
    case "info":
      return {
        deviceId: "browser1", profile: "browser", keyStore: "none (browser preview)", dataDir: "(memory)", relayDir: "(none)",
        settings: [], autostart: false, nextReminderAt: null, aiAvailable: false, aiModel: "", hotkey: "Ctrl+Shift+Space",
      } satisfies Info;
    case "ai_available":
      return false;
    case "connections":
      return {
        google: { configured: false, builtIn: false, connected: false, account: "", since: null, lastCheck: null, error: "" },
        telegram: { connected: false, bot: "", owner: "", claim: "", error: "" },
        telegramAccount: { configured: true, builtIn: true, error: "", ...mockTg },
      } satisfies Connections;
    case "tgu_send_code":
      if (String(a.phone).replace(/\D/g, "").length < 7) throw "Type your full number with the country code, like +91 98765 43210.";
      return;
    case "tgu_code":
      if (a.code === "22222") return { account: null, needsPassword: true, hint: "dog's name" };
      if (a.code !== "12345") throw "That code is wrong. Check the latest message from Telegram.";
      mockTg = { connected: true, account: "Smriti (@demo)", since: Date.now() };
      return { account: mockTg.account, needsPassword: false, hint: "" };
    case "tgu_password":
      if (a.password !== "pass") throw "That password is wrong.";
      mockTg = { connected: true, account: "Smriti (@demo)", since: Date.now() };
      return mockTg.account;
    case "tgu_disconnect":
      mockTg = { connected: false, account: "", since: null };
      return;
    case "tgu_cancel":
      return;
    case "onedrive_relay":
      return "C:\\Users\\you\\OneDrive\\OraRelay";
    case "syncthing_status":
      return { installed: false, running: false, myId: "", folder: "", devices: [], pending: [] } satisfies SyncthingStatus;
    case "inbox_list":
      return mockInbox;
    case "inbox_dismiss": {
      const before = mockInbox.length;
      mockInbox = mockInbox.filter((i) => !(a.ids as string[]).includes(i.id));
      window.dispatchEvent(new CustomEvent("ora:inbox-changed"));
      return before - mockInbox.length;
    }
    case "notify_found":
    case "google_cancel":
      return;
    case "hide_window":
    case "open_main":
    case "open_capture":
    case "capture_resize":
    case "set_setting":
    case "pair_cancel":
      return;
  }
  throw `${cmd} needs the desktop app`;
}
