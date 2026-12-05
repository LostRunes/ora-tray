export type Direction = "i_owe" | "owed_to_me";
export type Source = "manual" | "whatsapp" | "email";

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

export interface ImportFile {
  name: string;
  text: string;
}
