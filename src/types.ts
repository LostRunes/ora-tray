export type Direction = "i_owe" | "owed_to_me";
export type Source = "manual" | "gmail" | "whatsapp" | "outlook" | "slack" | "calendar" | "ring";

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
}

export interface Connection {
  source: Source;
  label: string;
  state: "active" | "paused" | "off";
  itemCount: number;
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
}

export interface SyncReport {
  pushed: number;
  pulled: number;
  applied: number;
  undecryptable: number;
  peers: string[];
}
