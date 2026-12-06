import SyncthingCard from "./SyncthingCard";
import { useCallback, useEffect, useState } from "react";
import { api } from "../api";
import type { Info, PairStatus } from "../types";
import { THEMES, applyTheme, currentTheme } from "../theme";
import { hasSampleData, loadSampleData, removeSampleData } from "../sample";

export default function SettingsView({ notify }: { notify: (t: string) => void }) {
  const [info, setInfo] = useState<Info | null>(null);
  const [relay, setRelay] = useState("");
  const [onedrive, setOnedrive] = useState<string | null>(null);
  useEffect(() => {
    api.onedriveRelay().then(setOnedrive, () => setOnedrive(null));
  }, []);
  const [aiKey, setAiKey] = useState("");
  const [armed, setArmed] = useState(false);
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
  const relayDirty = relay.trim() !== (s.relay_dir ?? "").trim();
  /** Saves a typed relay folder. Runs on Enter, when the box loses focus and before pairing,
   *  so a pasted path can't be left unsaved (pairing would then use the old folder). */
  const saveRelay = async (quiet = false) => {
    if (!relayDirty) return;
    try {
      await api.setSetting("relay_dir", relay.trim());
      if (!quiet) notify(relay.trim() ? `Relay folder saved: ${relay.trim()}` : "Relay folder reset to the default");
      await load();
    } catch (e) {
      notify(String(e));
    }
  };

  const syncNow = async () => {
    try {
      const r = await api.syncNow();
      notify(
        `Sent ${r.pushed}, received ${r.pulled} (${r.applied} changed) from ${r.peers.length} device(s)` +
          (r.undecryptable ? `. ${r.undecryptable} change(s) from an unpaired device were ignored.` : ""),
      );
    } catch (e) {
      notify(String(e));
    }
  };

  const wipe = async () => {
    // Two clicks instead of window.confirm, which some desktop webviews don't show.
    if (!armed) {
      setArmed(true);
      setTimeout(() => setArmed(false), 4000);
      return;
    }
    setArmed(false);
    const n = await api.deleteEverything();
    notify(`Deleted ${n} promises and compacted the database.`);
  };

  return (
    <section className="settings">
      <h1>Settings</h1>

      <h3>Appearance</h3>
      <ThemePicker />

      <h3>Your devices</h3>
      <p className="muted small">
        Changes are encrypted on this device (XChaCha20-Poly1305) before they leave it. The relay folder only ever holds
        ciphertext: it can be a USB stick, a NAS, or a Syncthing / OneDrive folder. Conflicts merge per field by a hybrid
        logical clock; a delete always wins. Details in DESIGN.md.
      </p>
      <SyncthingCard notify={notify} onChanged={load} />
      <Pairing notify={notify} onPaired={load} relayDir={info.relayDir} beforePair={() => saveRelay(true)} />
      <div className="setting">
        <div>
          <b>Automatic sync</b>
          <small>Every 30 seconds while Ora runs. Turned on automatically after pairing.</small>
        </div>
        <div className="row-btns">
          <button
            className={s.sync_enabled === "1" ? "" : "ghost"}
            onClick={async () => {
              await api.setSetting("sync_enabled", s.sync_enabled === "1" ? "0" : "1");
              load();
            }}
          >
            {s.sync_enabled === "1" ? "On" : "Off"}
          </button>
          <button className="ghost" onClick={syncNow}>
            Sync now
          </button>
        </div>
      </div>
      <div className="setting">
        <div className="grow">
          <b>Relay folder</b>
          <small>
            All your devices must point at the same folder. Any folder that a sync service keeps the same on your computers
            works: OneDrive, Google Drive, Dropbox, a USB stick. If your cloud storage is full, use Syncthing above.
          </small>
          {onedrive && relay !== onedrive && (
            <div className="inline">
              <button
                className="ghost sm"
                onClick={async () => {
                  try {
                    const dir = await api.useOnedriveRelay();
                    setRelay(dir);
                    notify(`Relay folder: ${dir}. Use the same on your other computer.`);
                    load();
                  } catch (e) {
                    notify(String(e));
                  }
                }}
              >
                Use my OneDrive ({onedrive})
              </button>
            </div>
          )}
          <div className="inline">
            <input
              value={relay}
              placeholder={info.relayDir}
              onChange={(e) => setRelay(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && saveRelay()}
              onBlur={() => saveRelay()}
            />
            <button className={relayDirty ? "sm" : "ghost sm"} disabled={!relayDirty} onClick={() => saveRelay()}>
              {relayDirty ? "Save" : "Saved"}
            </button>
          </div>
          <small className="muted">
            In use: <code>{info.relayDir}</code>
          </small>
        </div>
      </div>

      <h3>AI extractor (optional)</h3>
      <div className="setting">
        <div className="grow">
          <b>Groq API key</b>
          <small>
            {info.aiAvailable
              ? `Saved in ${info.keyStore}. The import screen can use ${info.aiModel}; messages are sent to Groq only when you pick it.`
              : `Lets the import screen use ${info.aiModel || "a hosted model"} instead of the on-device rules. Stored in ${info.keyStore}, never in a file.`}
          </small>
          <div className="inline">
            <input type="password" value={aiKey} placeholder={info.aiAvailable ? "••••••••  (saved)" : "gsk_…"} onChange={(e) => setAiKey(e.target.value)} />
            <button
              className="ghost sm"
              onClick={async () => {
                try {
                  await api.aiSetKey(aiKey);
                  setAiKey("");
                  notify(aiKey.trim() ? "Key saved in the OS keychain" : "Key removed");
                  load();
                } catch (e) {
                  notify(String(e));
                }
              }}
            >
              {aiKey.trim() || !info.aiAvailable ? "Save" : "Remove"}
            </button>
          </div>
        </div>
      </div>

      <h3>General</h3>
      <div className="setting">
        <div>
          <b>Open at login</b>
          <small>Starts in the tray so reminders always fire.</small>
        </div>
        <button
          className={info.autostart ? "" : "ghost"}
          onClick={async () => {
            await api.setAutostart(!info.autostart).catch((e) => notify(String(e)));
            load();
          }}
        >
          {info.autostart ? "On" : "Off"}
        </button>
      </div>
      <div className="setting">
        <div>
          <b>Quick capture</b>
          <small>{info.hotkey ? `${info.hotkey} from any app.` : "The hotkey belongs to the default profile only."}</small>
        </div>
      </div>
      <div className="setting">
        <div>
          <b>Next reminder</b>
          <small>{info.nextReminderAt ? new Date(info.nextReminderAt).toLocaleString() : "None scheduled"}</small>
        </div>
      </div>

      <SampleData />

      <h3>Privacy</h3>
      <div className="setting">
        <div>
          <b>Encrypted at rest</b>
          <small>
            SQLCipher (AES-256) database in <code>{info.dataDir}</code>. Its key is in {info.keyStore} (service <code>ora-tray</code>),
            never in a file. Device <code>{info.deviceId}</code>, profile <code>{info.profile}</code>.
          </small>
        </div>
      </div>
      <div className="setting">
        <div>
          <b>Delete everything</b>
          <small>Removes all promises here and on paired devices.</small>
        </div>
        <button className="danger" onClick={wipe}>
          {armed ? "Click again to delete" : "Delete everything"}
        </button>
      </div>
    </section>
  );
}

function Pairing({
  notify, onPaired, relayDir, beforePair,
}: {
  notify: (t: string) => void; onPaired: () => void; relayDir: string; beforePair: () => Promise<void>;
}) {
  const [mode, setMode] = useState<"idle" | "invite" | "join">("idle");
  const [code, setCode] = useState("");
  const [typed, setTyped] = useState("");
  const [words, setWords] = useState("");
  const [status, setStatus] = useState<PairStatus | null>(null);

  // Poll the relay while a pairing is in progress (only while this screen is open).
  useEffect(() => {
    if (mode === "idle" || (mode === "join" && !words)) return;
    let busy = false; // a slow relay must not stack up overlapping checks
    const t = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        const st = mode === "invite" ? await api.pairCheckInvite() : await api.pairCheckJoin();
        setStatus(st);
        if (st.state === "paired") {
          notify("Paired. This device now syncs with the other one.");
          reset();
          onPaired();
        } else if (st.state === "expired" || st.state === "none") {
          if (st.message) notify(st.message);
          reset();
        }
      } catch (e) {
        notify(String(e));
      } finally {
        busy = false;
      }
    }, 1500);
    return () => clearInterval(t);
  }, [mode, words]); // eslint-disable-line react-hooks/exhaustive-deps

  const reset = () => {
    setMode("idle");
    setCode("");
    setTyped("");
    setWords("");
    setStatus(null);
  };
  const cancel = async () => {
    await api.pairCancel();
    reset();
  };

  if (mode === "idle") {
    return (
      <div className="setting">
        <div>
          <b>Pair another device</b>
          <small>One device shows a code, the other types it, both check six words, done. The code works once, for 10 minutes.</small>
        </div>
        <div className="row-btns">
          <button
            onClick={async () => {
              await beforePair();
              setCode(await api.pairInvite());
              setMode("invite");
            }}
          >
            Show a code
          </button>
          <button className="ghost" onClick={async () => { await beforePair(); setMode("join"); }}>
            Enter a code
          </button>
        </div>
      </div>
    );
  }

  if (mode === "invite") {
    return (
      <div className="setting pairing">
        <div className="grow">
          {status?.state === "confirm" ? (
            <>
              <b>Device {status.device} wants to join</b>
              <small>Does the other screen show exactly these words?</small>
              <div className="words">{status.safetyWords}</div>
              <div className="inline">
                <button
                  onClick={async () => {
                    try {
                      const dev = await api.pairAccept();
                      notify(`Paired with ${dev}. Sync is on.`);
                      reset();
                      onPaired();
                    } catch (e) {
                      notify(String(e));
                    }
                  }}
                >
                  They match: pair
                </button>
                <button className="ghost danger" onClick={cancel}>
                  They don't match
                </button>
              </div>
            </>
          ) : (
            <>
              <b>Type this code on the other device</b>
              <code className="code" onClick={() => navigator.clipboard?.writeText(code)} title="Click to copy">
                {code}
              </code>
              <small>
                Waiting for the other device… {status?.message ? `(${status.message})` : ""}
              </small>
              <small>
                Both devices must use the same relay folder. This one uses <code>{relayDir}</code>
              </small>
              <div className="inline">
                <button className="ghost sm" onClick={() => navigator.clipboard?.writeText(code).then(() => notify("Copied"))}>
                  Copy
                </button>
                <button className="ghost sm" onClick={cancel}>
                  Cancel
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="setting pairing">
      <div className="grow">
        {words ? (
          <>
            <b>Check these words on the other device</b>
            <div className="words">{words}</div>
            <small>If they match there, confirm on that device. Waiting…</small>
            <small>
              Not showing on the other device? Both must use the same relay folder. This one uses <code>{relayDir}</code>
            </small>
            <div className="inline">
              <button className="ghost sm" onClick={cancel}>
                Cancel
              </button>
            </div>
          </>
        ) : (
          <>
            <b>Enter the code shown on your other device</b>
            <div className="inline">
              <input value={typed} placeholder="ORA1-…" onChange={(e) => setTyped(e.target.value)} autoFocus />
              <button
                className="sm"
                disabled={!typed.trim()}
                onClick={async () => {
                  try {
                    setWords(await api.pairJoin(typed));
                  } catch (e) {
                    notify(String(e));
                  }
                }}
              >
                Join
              </button>
              <button className="ghost sm" onClick={cancel}>
                Cancel
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function ThemePicker() {
  const [cur, setCur] = useState(currentTheme);
  return (
    <div className="themes">
      {THEMES.map((t) => (
        <button
          key={t.id}
          className={"theme-opt" + (cur === t.id ? " on" : "")}
          onClick={() => {
            applyTheme(t.id);
            setCur(t.id);
          }}
        >
          <div className="sw">
            {t.colors.map((c) => (
              <i key={c} style={{ background: c }} />
            ))}
          </div>
          <span>{t.name}</span>
        </button>
      ))}
    </div>
  );
}

function SampleData() {
  const [has, setHas] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const check = useCallback(() => {
    hasSampleData().then(setHas, () => setHas(false));
  }, []);
  useEffect(check, [check]);
  const run = async (f: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await f();
    } finally {
      setBusy(false);
      check();
    }
  };
  return (
    <>
      <h3>Sample data</h3>
      <div className="setting">
        <div>
          <b>Example commitments</b>
          <small>Adds about 17 made-up promises (overdue, today, this week, owed to you, WhatsApp, email, Hinglish) so you can see every part of the app. Remove them in one click.</small>
        </div>
        {has ? (
          <button className="ghost" disabled={busy} onClick={() => run(removeSampleData)}>Remove</button>
        ) : (
          <button disabled={busy || has === null} onClick={() => run(loadSampleData)}>Load</button>
        )}
      </div>
    </>
  );
}
