export type Direction = "i_owe" | "owed_to_me";
export type Source = "manual" | "whatsapp" | "email" | "telegram";

export interface Commitment {
  id: string;
  title: string;
  notes: string;
  person: string;
  source: Source;
  direction: Direction;
  dueAt: number | null;
  remindAt: number | null;
  status: "open" | "done";
  doneAt: number | null;
  createdAt: number;
  updatedAt: number;
  sourceRef: string;
  hlc: string;
  deleted: boolean;
}

export interface CommitmentInput {
  id?: string;
  title: string;
  notes: string;
  person: string;
  source: Source;
  direction: Direction;
  dueAt: number | null;
  remindAt: number | null;
  sourceRef: string;
}

export interface Person {
  name: string;
  iOwe: number;
  owedToMe: number;
}

export interface Info {
  deviceId: string;
  profile: string;
  keyStore: string;
  dataDir: string;
  relayDir: string;
  settings: [string, string][];
  autostart: boolean;
  nextReminderAt: number | null;
  aiAvailable: boolean;
  aiModel: string;
  hotkey: string;
}

export interface SyncReport {
  pushed: number;
  pulled: number;
  applied: number;
  undecryptable: number;
  peers: string[];
}

export interface PairStatus {
  state: "none" | "waiting" | "confirm" | "paired" | "expired" | "error";
  device: string;
  safetyWords: string;
  message: string;
}

export interface Connections {
  google: {
    configured: boolean;
    builtIn: boolean;
    connected: boolean;
    account: string;
    since: number | null;
    lastCheck: number | null;
    error: string;
  };
  telegram: { connected: boolean; bot: string; owner: string; claim: string; error: string };
  /** The user's own Telegram account, signed in with a phone number. */
  telegramAccount: { configured: boolean; builtIn: boolean; connected: boolean; account: string; since: number | null; error: string };
}

export interface SyncthingDevice {
  id: string;
  name: string;
  connected: boolean;
}
/** Syncthing carrying the relay folder laptop to laptop (no cloud storage). */
export interface SyncthingStatus {
  installed: boolean;
  running: boolean;
  myId: string;
  folder: string;
  devices: SyncthingDevice[];
  pending: SyncthingDevice[];
}

export interface TgSignIn {
  account: string | null;
  needsPassword: boolean;
  hint: string;
}

/** A Gmail message or a message sent to the Telegram bot, waiting to be checked for promises. */
export interface InboxItem {
  id: string;
  source: "gmail" | "telegram";
  at: number;
  body: InboxBody;
}
/** Gmail fills from/to/subject; Telegram fills sender/me (and chat/account for the phone sign-in). */
export interface InboxBody {
  id: string;
  text: string;
  sentAt: number;
  fromMe: boolean;
  from?: string;
  to?: string;
  subject?: string;
  sender?: string;
  me?: string;
  /** Telegram account: the other person in the one-to-one chat ("" = Saved Messages). */
  chat?: string;
  account?: boolean;
  /** Earlier messages of the same conversation (oldest first), read only as context. */
  context?: { sender: string; fromMe: boolean; text: string; sentAt: number }[];
}

export interface ImportFile {
  name: string;
  text: string;
}
