// Import a WhatsApp export (.txt) or a folder of .eml files:
// pick -> parse into messages -> "which one is you?" -> run an Extractor -> approve -> save.
// This screen only knows the Extractor interface, not how any extractor works.

import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { EXTRACTORS, toInput, type Candidate, type ChatMessage } from "../extract";
import { parseEmlFiles } from "../importers/eml";
import { parseTelegramExport } from "../importers/telegram";
import { parseWhatsApp, type DateOrder } from "../importers/whatsapp";
import type { ImportFile } from "../types";
import { fullDate } from "./format";
import { PixelIcon } from "./PixelIcon";

type Kind = "whatsapp" | "email" | "telegram";
interface Loaded {
  kind: Kind;
  path: string;
  files: ImportFile[];
}
interface Row extends Candidate {
  keep: boolean;
  already: boolean;
}

export default function ImportView({ notify, meNames }: { notify: (t: string) => void; meNames: string[] }) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [order, setOrder] = useState<DateOrder | null>(null);
  const [me, setMe] = useState<string[]>([]);
  const [extractorId, setExtractorId] = useState("rules");
  const [aiOk, setAiOk] = useState(false);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [busy, setBusy] = useState("");

  useEffect(() => {
    api.aiAvailable().then(setAiOk).catch(() => setAiOk(false));
  }, []);

  const parsed = useMemo(() => {
    if (!loaded) return null;
    if (loaded.kind === "whatsapp") {
      const f = loaded.files[0];
      const chat = parseWhatsApp(f.text, f.name, order ?? undefined);
      return { messages: chat.messages, senders: chat.senders, order: chat.order, note: `${chat.skipped} system/media lines skipped` };
    }
    if (loaded.kind === "telegram") {
      const f = loaded.files[0];
      try {
        const tg = parseTelegramExport(f.text, f.name);
        return { messages: tg.messages, senders: tg.senders, order: null, note: tg.chats > 1 ? `${tg.chats} chats` : "" };
      } catch (e) {
        return { messages: [], senders: [], order: null, note: e instanceof Error ? e.message : String(e) };
      }
    }
    const { messages, failed } = parseEmlFiles(loaded.files);
    const senders = [...new Set(messages.map((m) => m.sender))];
    return { messages, senders, order: null, note: failed.length ? `${failed.length} file(s) not readable: ${failed.join(", ")}` : "" };
  }, [loaded, order]);

  // Pre-select "me" from earlier imports.
  useEffect(() => {
    if (!parsed) return;
    const known = parsed.senders.filter((s) => meNames.some((n) => n.toLowerCase() === s.toLowerCase()));
    setMe(known);
    setRows(null);
  }, [parsed, meNames]);

  const pick = async (kind: Kind) => {
    try {
      const r = await api.pickImport(kind);
      if (!r) return;
      setLoaded({ kind, ...r });
      setOrder(null);
      setRows(null);
    } catch (e) {
      notify(String(e));
    }
  };

  const find = async (messages: ChatMessage[]) => {
    const ex = EXTRACTORS.find((x) => x.id === extractorId)!;
    setBusy(`${ex.label} is reading ${messages.length} messages…`);
    try {
      await api.setSetting("me_names", [...new Set([...meNames, ...me])].join("\n"));
      const found = await ex.extract(messages, me);
      const refs = found.map((c) => toInput(c, loaded!.kind, "").sourceRef);
      const already = new Set(await api.importedRefs(refs));
      setRows(found.map((c, i) => ({ ...c, already: already.has(refs[i]), keep: !already.has(refs[i]) && c.confidence >= 0.6 })));
    } catch (e) {
      notify(String(e));
    }
    setBusy("");
  };

  const add = async () => {
    if (!rows || !loaded) return;
    const label = loaded.kind === "email" ? "email" : loaded.kind === "telegram" ? "Telegram export" : loaded.files[0].name;
    const items = rows.filter((r) => r.keep).map((r) => toInput(r, loaded.kind, label));
    try {
      const r = await api.importFound(items);
      notify(`Added ${r.added} promise${r.added === 1 ? "" : "s"}${r.skipped ? ` (${r.skipped} already imported)` : ""}`);
      setRows(rows.map((x) => (x.keep ? { ...x, keep: false, already: true } : x)));
    } catch (e) {
      notify(String(e));
    }
  };

  const byRef = useMemo(() => new Map(parsed?.messages.map((m) => [m.ref, m]) ?? []), [parsed]);

  return (
    <section>
      <h1>Import</h1>
      <p className="muted">
        Ora reads the file on this computer, finds lines that look like promises and lets you approve each one. Nothing is
        uploaded unless you pick the AI extractor.
      </p>
      <div className="row-btns">
        <button onClick={() => pick("whatsapp")}>WhatsApp chat (.txt)…</button>
        <button onClick={() => pick("email")}>Folder of emails (.eml)…</button>
        <button onClick={() => pick("telegram")}>Telegram export (result.json)…</button>
      </div>

      {loaded && parsed && (
        <div className="card-box">
          <div>
            <b>{loaded.kind === "email" ? `${loaded.files.length} .eml files` : loaded.files[0].name}</b>{" "}
            <span className="muted small">{loaded.path}</span>
          </div>
          <div className="muted small">
            {parsed.messages.length} messages from {parsed.senders.length} people
            {parsed.messages.length ? `, ${fullDate(parsed.messages[0].sentAt)} to ${fullDate(parsed.messages[parsed.messages.length - 1].sentAt)}` : ""}
            {parsed.note ? `. ${parsed.note}` : ""}
          </div>
          {parsed.order && (
            <label className="inline small">
              Dates are
              <select value={parsed.order} onChange={(e) => setOrder(e.target.value as DateOrder)} style={{ width: "auto" }}>
                <option value="dmy">day/month (India, UK)</option>
                <option value="mdy">month/day (US)</option>
              </select>
            </label>
          )}
          <div>
            <b className="small">Which of these is you?</b>
            <div className="chips">
              {parsed.senders.map((s) => (
                <label key={s} className={`chip btn ${me.includes(s) ? "on" : ""}`}>
                  <input
                    type="checkbox"
                    checked={me.includes(s)}
                    onChange={() => setMe(me.includes(s) ? me.filter((x) => x !== s) : [...me, s])}
                  />
                  {s}
                </label>
              ))}
            </div>
          </div>
          <div className="inline">
            <select value={extractorId} onChange={(e) => setExtractorId(e.target.value)} style={{ width: "auto" }}>
              {EXTRACTORS.map((x) => (
                <option key={x.id} value={x.id} disabled={!x.offline && !aiOk}>
                  {x.label}
                  {x.offline ? " (offline)" : aiOk ? " (sends messages to Groq)" : " (add a key in Settings)"}
                </option>
              ))}
            </select>
            <button disabled={!me.length || !!busy} onClick={() => find(parsed.messages)}>
              Find promises
            </button>
            {!me.length && <span className="muted small">Pick yourself first, so Ora knows who promised what.</span>}
          </div>
        </div>
      )}

      {busy && <p className="muted">{busy}</p>}

      {rows && (
        <>
          <h3>
            {rows.length ? `Found ${rows.length}. Approve the ones that are real promises.` : "No promises found."}
          </h3>
          <ul className="found">
            {rows.map((r, i) => {
              const src = byRef.get(r.ref);
              return (
                <li key={`${r.ref}-${i}`} className={r.already ? "already" : ""}>
                  <label>
                    <input
                      type="checkbox"
                      checked={r.keep}
                      disabled={r.already}
                      onChange={() => setRows(rows.map((x, j) => (j === i ? { ...x, keep: !x.keep } : x)))}
                    />
                    <div>
                      <b>{r.title}</b>
                      <small>
                        {r.direction === "i_owe" ? "you" : r.person || "someone"} <PixelIcon name="arrow" scale={1} /> {r.direction === "i_owe" ? r.person || "someone" : "you"}
                        {r.dueAt ? ` · due ${fullDate(r.dueAt)}` : " · no date"}
                        {` · ${Math.round(r.confidence * 100)}%`}
                        {r.already ? " · already imported" : ""}
                      </small>
                      <q>{r.quote}</q>
                      {src && (
                        <small className="muted">
                          {src.sender}, {fullDate(src.sentAt)}
                        </small>
                      )}
                    </div>
                  </label>
                </li>
              );
            })}
          </ul>
          <div className="dialog-acts">
            <button onClick={add} disabled={!rows.some((r) => r.keep)}>
              Add {rows.filter((r) => r.keep).length}
            </button>
          </div>
        </>
      )}
    </section>
  );
}
