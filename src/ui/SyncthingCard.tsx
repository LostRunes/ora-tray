// Settings > Your devices: set up Syncthing as the relay (for people whose cloud storage is full),
// show this computer's ID, connect the other computer, accept its request.

import { useCallback, useEffect, useState } from "react";
import { api } from "../api";
import type { SyncthingStatus } from "../types";

export default function SyncthingCard({ notify, onChanged }: { notify: (t: string) => void; onChanged: () => void }) {
  const [s, setS] = useState<SyncthingStatus | null>(null);
  const [busy, setBusy] = useState("");
  const [other, setOther] = useState("");
  const [name, setName] = useState("");

  const load = useCallback(() => {
    api.syncthingStatus().then(setS, () => setS(null));
  }, []);

  useEffect(() => {
    load();
    // while this screen is open: pick up "a computer wants to connect" and connection changes
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [load]);

  const run = async (label: string, work: () => Promise<void>) => {
    setBusy(label);
    try {
      await work();
    } catch (e) {
      notify(String(e));
    } finally {
      setBusy("");
      load();
    }
  };

  const setup = () =>
    run("setup", async () => {
      await api.syncthingSetup();
      onChanged();
      notify("Syncthing is set up, and its folder is now Ora's relay folder.");
    });

  const add = (id: string, n: string) =>
    run(id, async () => {
      await api.syncthingAdd(id, n);
      setOther("");
      setName("");
      notify("Connected. Syncthing may take a minute to find the other computer.");
    });

  const ready = !!s?.running && !!s.folder;

  return (
    <div className="setting syncthing">
      <div className="grow">
        <b>No cloud storage? Use Syncthing</b>
        <small>
          Free and open source. It copies the relay folder straight from this computer to your other one, across any network,
          with no OneDrive or Google Drive space needed. Ora's files in it stay encrypted.
        </small>

        {!ready ? (
          <div className="inline">
            <button disabled={!!busy} onClick={setup}>
              {busy === "setup" ? "Setting up… (installing can take a minute)" : s?.installed ? "Set up Syncthing" : "Install and set up Syncthing"}
            </button>
          </div>
        ) : (
          <div className="st-body">
            <div className="st-row">
              <span className="muted">This computer's ID</span>
              <code className="st-id">{s!.myId}</code>
              <button
                className="ghost sm"
                onClick={() => navigator.clipboard.writeText(s!.myId).then(() => notify("ID copied"), (e) => notify(String(e)))}
              >
                Copy
              </button>
            </div>
            <small className="muted">Shared folder: {s!.folder} (Ora's relay folder)</small>

            {s!.pending.map((d) => (
              <div className="st-row st-pending" key={d.id}>
                <span>
                  <b>{d.name || "A computer"}</b> wants to connect <code>{d.id.slice(0, 7)}…</code>
                </span>
                <button disabled={!!busy} onClick={() => add(d.id, d.name)}>
                  {busy === d.id ? "Accepting…" : "Accept"}
                </button>
              </div>
            ))}

            {s!.devices.map((d) => (
              <div className="st-row" key={d.id}>
                <span className={`dot ${d.connected ? "on" : ""}`} />
                <span>
                  {d.name || "Other computer"} <code>{d.id.slice(0, 7)}…</code>
                </span>
                <span className="muted">{d.connected ? "connected" : "not connected right now"}</span>
              </div>
            ))}

            <small className="muted">
              On your other computer: set up Syncthing in Ora the same way, then paste <b>this</b> computer's ID below there. This
              computer then shows "wants to connect": click Accept. After that, pair the two Ora apps below.
            </small>
            <div className="inline">
              <input placeholder="Other computer's Syncthing ID" value={other} onChange={(e) => setOther(e.target.value)} />
              <input className="st-name" placeholder="Name (optional)" value={name} onChange={(e) => setName(e.target.value)} />
              <button className="ghost sm" disabled={!other.trim() || !!busy} onClick={() => add(other, name)}>
                Connect
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
