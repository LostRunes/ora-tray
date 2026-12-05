// Connections: Google (Gmail + Calendar) and a Telegram bot. WhatsApp has no API for personal
// chats, so it stays an import.

import { useCallback, useEffect, useState } from "react";
import { api, on } from "../api";
import type { Connections } from "../types";
import { when } from "./format";

export default function ConnectionsView({ notify, onImport }: { notify: (t: string) => void; onImport: () => void }) {
  const [c, setC] = useState<Connections | null>(null);
  const [keyStore, setKeyStore] = useState("the OS keychain");
  const [waiting, setWaiting] = useState(false);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const now = Date.now();

  const load = useCallback(() => {
    api.connections().then(setC, (e) => notify(String(e)));
  }, [notify]);

  useEffect(() => {
    load();
    api.info().then((i) => setKeyStore(i.keyStore), () => {});
    const offs = [on("connections-changed", load)];
    return () => offs.forEach((f) => f());
  }, [load]);

  const signIn = async () => {
    setWaiting(true);
    try {
      const account = await api.googleSignIn();
      notify(`Connected to Google as ${account}`);
    } catch (e) {
      notify(String(e));
    } finally {
      setWaiting(false);
      load();
    }
  };

  const importClient = async () => {
    try {
      const msg = await api.googleImportClient();
      if (msg) notify(msg);
    } catch (e) {
      notify(String(e));
    }
    load();
  };

  const connectTelegram = async () => {
    setBusy(true);
    try {
      const bot = await api.telegramConnect(token);
      setToken("");
      notify(`Connected to @${bot}. One last step: link it with the code below.`);
    } catch (e) {
      notify(String(e));
    } finally {
      setBusy(false);
      load();
    }
  };

  if (!c) return <section className="settings"><h1>Connections</h1></section>;
  const g = c.google;
  const t = c.telegram;

  return (
    <section className="settings connections">
      <h1>Connections</h1>
      <p className="muted">
        Ora reads only what you connect, on this device, and asks before adding anything. Sign-ins are kept in {keyStore}, never in a
        file, and messages wait in the encrypted database until you add or skip what Ora found.
      </p>

      {/* ---------------- Google */}
      <div className="conn">
        <div className="conn-head">
          <span className="src-pill gmail">G</span>
          <div>
            <b>Gmail and Google Calendar</b>
            <small>
              {g.connected
                ? `Connected as ${g.account || "your Google account"}`
                : "Ora finds promises in new mail and can put them on your calendar."}
            </small>
          </div>
          <span className="grow" />
          {g.connected ? (
            <button className="ghost danger" onClick={() => api.googleDisconnect().then(load, (e) => notify(String(e)))}>
              Disconnect
            </button>
          ) : waiting ? (
            <button className="ghost" onClick={() => api.googleCancel()}>
              Cancel
            </button>
          ) : (
            <button disabled={!g.configured} onClick={signIn}>
              Sign in with Google
            </button>
          )}
        </div>

        {g.connected ? (
          <ul className="conn-facts">
            <li>
              <b>Gmail</b> checked every 30 seconds while Ora runs, for mail received or sent after{" "}
              {g.since ? new Date(g.since).toLocaleString() : "you connected"} (not promotions or social).
              {g.lastCheck ? <span className="muted"> Last checked {when(g.lastCheck, now).text.toLowerCase()}.</span> : null}
            </li>
            <li>
              <b>Google Calendar</b>: on any promise with a date, use <kbd>⋯</kbd> &gt; Add to Google Calendar.
            </li>
            <li className="muted">Read-only for mail: Ora never sends, deletes or changes anything in Gmail.</li>
            {g.error && <li className="err">{g.error}</li>}
          </ul>
        ) : waiting ? (
          <p className="muted">
            Finish signing in in your browser. Google will ask to let Ora read your mail and add calendar events. This page updates by
            itself.
          </p>
        ) : g.configured ? (
          <p className="muted">
            Opens Google's sign-in page in your browser. Ora asks for two things: read your Gmail (read only) and add events to your
            calendar. You can remove access at any time here or at myaccount.google.com/permissions.
          </p>
        ) : (
          <div className="conn-setup">
            <p className="muted">
              This copy of Ora has no Google sign-in set up yet. Whoever builds Ora creates it once in Google Cloud (README, “Connecting
              Google”); after that, everyone just clicks Sign in with Google.
            </p>
            <p className="muted">
              Built it yourself? Pick the OAuth client JSON you downloaded from Google Cloud (Desktop app), or a token file that already
              has a refresh token.
            </p>
            <div>
              <button className="ghost" onClick={importClient}>
                Choose Google client file…
              </button>
            </div>
          </div>
        )}
      </div>

      {/* ---------------- Telegram */}
      <div className="conn">
        <div className="conn-head">
          <span className="src-pill telegram">T</span>
          <div>
            <b>Telegram</b>
            <small>
              {t.connected
                ? `Connected to @${t.bot}${t.owner ? `, used by ${t.owner}` : ""}`
                : "Forward messages to your own Ora bot and Ora finds the promises in them."}
            </small>
          </div>
          <span className="grow" />
          {t.connected && (
            <button className="ghost danger" onClick={() => api.telegramDisconnect().then(load, (e) => notify(String(e)))}>
              Disconnect
            </button>
          )}
        </div>

        {t.connected ? (
          <ul className="conn-facts">
            {!t.owner && t.claim && (
              <li>
                <b>Last step:</b> open <code>t.me/{t.bot}?start={t.claim}</code> and press <b>Start</b>, or send the bot this code:{" "}
                <b className="claim">{t.claim}</b>. Only the person who sends this code can use the bot, so a stranger who finds it can't
                take it over.
              </li>
            )}
            <li>
              Forward any message to <b>@{t.bot}</b> (long-press a message &gt; Forward), or type one yourself like “Send the deck to
              Yash by Friday 5pm”.
            </li>
            <li className="muted">
              A bot only sees what you send it, not your other chats. For old chats, use Import &gt; Telegram export.
            </li>
            {t.error && <li className="err">{t.error}</li>}
          </ul>
        ) : (
          <>
            <ol className="steps">
              <li>
                In Telegram, open <b>@BotFather</b>, send <code>/newbot</code> and pick any name.
              </li>
              <li>
                Copy the token it gives you (it looks like <code>123456789:AAH…</code>) and paste it here.
              </li>
              <li>
                Ora then shows a 6-digit code. Send it to your bot to link it; only you can use it after that.
              </li>
            </ol>
            <div className="row-input">
              <input
                type="password"
                placeholder="Bot token from @BotFather"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && token.trim() && connectTelegram()}
              />
              <button disabled={!token.trim() || busy} onClick={connectTelegram}>
                {busy ? "Checking…" : "Connect"}
              </button>
            </div>
            <small className="muted">The token is saved in {keyStore}. There's no Ora server: this computer talks to Telegram directly.</small>
          </>
        )}
      </div>

      {/* ---------------- WhatsApp */}
      <div className="conn">
        <div className="conn-head">
          <span className="src-pill whatsapp">W</span>
          <div>
            <b>WhatsApp</b>
            <small>WhatsApp has no way for apps to read personal chats, so it works by import: export a chat and drop it in.</small>
          </div>
          <span className="grow" />
          <button className="ghost" onClick={onImport}>
            Import a chat…
          </button>
        </div>
      </div>
    </section>
  );
}
