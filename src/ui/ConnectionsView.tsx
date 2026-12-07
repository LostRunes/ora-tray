// Connections: Google (Gmail + Calendar) and Telegram (sign in with a phone number, or your own bot
// for people who'd rather not). WhatsApp has no API for personal chats, so it stays an import.

import { useCallback, useEffect, useRef, useState } from "react";
import { api, on } from "../api";
import type { Connections } from "../types";
import { when } from "./format";
import PhoneInput from "./PhoneInput";

export default function ConnectionsView({ notify, onImport }: { notify: (t: string) => void; onImport: () => void }) {
  const [c, setC] = useState<Connections | null>(null);
  const [keyStore, setKeyStore] = useState("the OS keychain");
  const [waiting, setWaiting] = useState(false);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const now = Date.now();
  // Telegram phone sign-in
  const [step, setStep] = useState<"phone" | "code" | "password">("phone");
  const [phone, setPhone] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [hint, setHint] = useState("");
  const [tgBusy, setTgBusy] = useState(false);
  const [apiId, setApiId] = useState("");
  const [apiHash, setApiHash] = useState("");

  const load = useCallback(() => {
    api.connections().then(setC, (e) => notify(String(e)));
  }, [notify]);

  useEffect(() => {
    load();
    api.info().then((i) => setKeyStore(i.keyStore), () => {});
    const offs = [on("connections-changed", load)];
    return () => offs.forEach((f) => f());
  }, [load]);

  const clickedAt = useRef(0);
  const signIn = async () => {
    clickedAt.current = Date.now();
    setWaiting(true);
    try {
      const account = await api.googleSignIn();
      notify(`Connected to Google as ${account}`);
      setWaiting(false);
    } catch (e) {
      // "superseded": a newer sign-in replaced this one and is still waiting; keep the waiting card
      if (!String(e).includes("superseded")) {
        notify(String(e));
        setWaiting(false);
      }
    } finally {
      load();
    }
  };

  // The sign-in waits in the background, so it outlives this screen. Coming back to Connections
  // while one is waiting shows it again (with Cancel), and the card closes when it ends, however
  // it ends.
  useEffect(() => {
    let alive = true;
    const check = () =>
      api.googleLink().then(
        (link) => {
          if (!alive) return;
          // right after a click the link isn't set yet: don't close the card for that
          if (!link && Date.now() - clickedAt.current < 4000) return;
          setWaiting(!!link);
          if (!link) load();
        },
        () => {},
      );
    check();
    if (!waiting) return () => { alive = false; };
    const t = setInterval(check, 2000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [waiting, load]);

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

  const tg = async (work: () => Promise<void>) => {
    setTgBusy(true);
    try {
      await work();
    } catch (e) {
      notify(String(e));
    } finally {
      setTgBusy(false);
      load();
    }
  };
  const signedIn = (account: string) => {
    setStep("phone");
    setCode("");
    setPassword("");
    notify(`Signed in to Telegram as ${account}`);
  };
  const sendCode = () =>
    tg(async () => {
      await api.tguSendCode(phone);
      setCode("");
      setStep("code");
    });
  const enterCode = () =>
    tg(async () => {
      const r = await api.tguCode(code);
      if (r.needsPassword) {
        setHint(r.hint);
        setStep("password");
      } else if (r.account) signedIn(r.account);
    });
  const enterPassword = () =>
    tg(async () => {
      signedIn(await api.tguPassword(password));
    });
  const restart = () => {
    void api.tguCancel();
    setStep("phone");
    setCode("");
    setPassword("");
  };
  const saveAppKey = () =>
    tg(async () => {
      await api.tguSetAppKey(apiId, apiHash);
      setApiId("");
      setApiHash("");
      notify("Telegram sign-in is set up. Now type your phone number.");
    });

  if (!c) return <section className="settings"><h1>Connections</h1></section>;
  const g = c.google;
  const t = c.telegram;
  const ta = c.telegramAccount;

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
          <div className="conn-setup">
            <p className="muted">
              Finish signing in in your browser. Google will ask to let Ora read your mail and add calendar events. This page updates
              by itself.
            </p>
            <p className="muted">
              Wrong account there? Pick <b>Use another account</b> on Google's page, or copy the link and open it in the browser where
              the right account is signed in (on this computer).
            </p>
            <div>
              <button
                className="ghost"
                onClick={async () => {
                  try {
                    const link = await api.googleLink();
                    if (!link) return notify("The sign-in has ended. Click Sign in with Google again.");
                    await navigator.clipboard.writeText(link);
                    notify("Sign-in link copied. Paste it into the other browser's address bar.");
                  } catch (e) {
                    notify(String(e));
                  }
                }}
              >
                Copy sign-in link
              </button>
            </div>
          </div>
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
              {ta.connected
                ? `Signed in as ${ta.account || "your account"}`
                : "Sign in with your phone number, like Telegram Desktop. Ora finds promises in your chats."}
            </small>
          </div>
          <span className="grow" />
          {ta.connected && (
            <button className="ghost danger" disabled={tgBusy} onClick={() => tg(() => api.tguDisconnect())}>
              Sign out
            </button>
          )}
        </div>

        {ta.connected ? (
          <ul className="conn-facts">
            <li>
              <b>Reads</b> new messages in your one-to-one chats, the ones you get and the ones you send, from{" "}
              {ta.since ? new Date(ta.since).toLocaleString() : "when you signed in"} on.
            </li>
            <li className="muted">
              Never reads groups, channels, bots, secret chats or Telegram's login codes, and never sends anything. Ora shows up in
              Telegram under Settings &gt; Devices, where you can also end it.
            </li>
            {ta.error && <li className="err">{ta.error}</li>}
          </ul>
        ) : !ta.configured ? (
          <div className="conn-setup">
            <p className="muted">
              This copy of Ora has no Telegram sign-in set up yet. Whoever builds Ora does this once; after that, everyone just types
              their phone number.
            </p>
            <ol className="steps">
              <li>
                Go to <b>my.telegram.org</b>, log in with your number and open <b>API development tools</b>.
              </li>
              <li>
                Create an app (any name, platform Desktop) and copy its <b>api_id</b> and <b>api_hash</b> here.
              </li>
            </ol>
            <div className="row-input">
              <input placeholder="api_id" inputMode="numeric" value={apiId} onChange={(e) => setApiId(e.target.value)} />
              <input type="password" placeholder="api_hash" value={apiHash} onChange={(e) => setApiHash(e.target.value)} />
              <button disabled={!apiId.trim() || !apiHash.trim() || tgBusy} onClick={saveAppKey}>
                Save
              </button>
            </div>
          </div>
        ) : (
          <div className="conn-setup">
            {ta.error && <p className="err">{ta.error}</p>}
            {step === "phone" && (
              <>
                <div className="row-input">
                  <PhoneInput onChange={setPhone} onEnter={sendCode} />
                  <button disabled={!phone || tgBusy} onClick={sendCode}>
                    {tgBusy ? "Sending…" : "Send code"}
                  </button>
                </div>
                <small className="muted">
                  Ora reads new one-to-one chats on this computer (not groups, channels or bots) and never sends anything. The sign-in
                  is kept in {keyStore}. There's no Ora server.
                </small>
              </>
            )}
            {step === "code" && (
              <>
                <p className="muted">
                  Telegram sent a code to your Telegram app (a message from <b>Telegram</b>), or by SMS if you're not signed in
                  anywhere else. Never share this code with anyone.
                </p>
                <div className="row-input">
                  <input
                    autoFocus
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    placeholder="Code"
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && code.trim() && enterCode()}
                  />
                  <button disabled={!code.trim() || tgBusy} onClick={enterCode}>
                    {tgBusy ? "Signing in…" : "Sign in"}
                  </button>
                </div>
                <small className="muted">
                  <button className="link" onClick={sendCode} disabled={tgBusy}>
                    Send a new code
                  </button>{" "}
                  ·{" "}
                  <button className="link" onClick={restart}>
                    Use a different number
                  </button>
                </small>
              </>
            )}
            {step === "password" && (
              <>
                <p className="muted">
                  Your account has two-step verification. Type your Telegram password{hint ? ` (hint: ${hint})` : ""}.
                </p>
                <div className="row-input">
                  <input
                    autoFocus
                    type="password"
                    placeholder="Telegram password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && password && enterPassword()}
                  />
                  <button disabled={!password || tgBusy} onClick={enterPassword}>
                    {tgBusy ? "Checking…" : "Sign in"}
                  </button>
                </div>
                <small className="muted">
                  <button className="link" onClick={restart}>
                    Start over
                  </button>
                </small>
              </>
            )}
          </div>
        )}

        <details className="conn-more" open={t.connected || undefined}>
          <summary>
            {t.connected ? `Your Telegram bot: @${t.bot}${t.owner ? `, used by ${t.owner}` : ""}` : "Rather not sign in? Use your own bot instead"}
          </summary>
          {t.connected && (
            <div>
              <button className="ghost danger" onClick={() => api.telegramDisconnect().then(load, (e) => notify(String(e)))}>
                Disconnect bot
              </button>
            </div>
          )}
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
        </details>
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
