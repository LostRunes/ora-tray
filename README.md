# Ora Tray

A small desktop app that keeps track of what you promised and what others promised you. It lives in the
system tray, catches promises from a one-line box or from an exported WhatsApp chat or email folder, and
reminds you with a native notification you can act on. Everything stays on your devices, encrypted, and
syncs between them end to end.

Built for the Project Ora **Desktop Developer Intern** assignment. Stack: **Tauri 2 (Rust) + React/TypeScript**,
SQLCipher for storage, the OS keychain for keys.

- [What it does](#what-it-does)
- [Build and run](#build-and-run)
- [Architecture](#architecture)
- [Encryption and sync](#encryption-and-sync) (full design: [DESIGN.md](DESIGN.md))
- [Finding promises: one interface, two extractors](#finding-promises-one-interface-two-extractors)
- [What the parser gets wrong](docs/PARSER_LIMITS.md)
- [Connections: Gmail, Google Calendar, Telegram](#connections-gmail-google-calendar-telegram)
- [Memory and CPU, measured](#memory-and-cpu-measured)
- [Test data and results](#test-data-and-results)
- [Known gaps and limitations](#known-gaps-and-limitations)

## What it does

| Brief | Where |
|---|---|
| Tray app, no window by default; click the icon for a small panel of open promises sorted by due date | Started at login (autostart, `--hidden`): tray only, no window. Left-click the tray icon: the panel opens next to it and hides when it loses focus. Right-click for the menu. Opening Ora from the Start menu or desktop shows the main window instead, so a manual launch visibly opens |
| Global hotkey opens a one-line capture box | **Ctrl+Shift+Space** anywhere. Live preview of person and due date; Enter saves, Esc closes |
| "Send the deck to Yash by Friday 5pm" → person Yash, due this Friday 17:00 | `src/parse.ts`, test `the brief's example` in `src/parse.test.ts`. What it gets wrong: [docs/PARSER_LIMITS.md](docs/PARSER_LIMITS.md) |
| Import a WhatsApp `.txt` or a folder of `.eml` files, rule-based, behind an interface an AI model can replace | Tray menu → *Import chat or emails…*. Review every candidate before saving. `src/extract/` |
| SQLite encrypted at rest, key in the OS keychain, never in a file | SQLCipher (`src-tauri/src/db.rs`), keys in Windows Credential Manager / macOS Keychain / Secret Service (`keychain.rs`). No file fallback |
| Native notifications with **Done** and **Snooze 1 hour** that work from the notification | `src-tauri/src/notify.rs`: WinRT toast buttons on Windows, notify-rust actions on Linux/macOS |
| Idle memory < 200 MB, CPU near 0 | [Measured below](#memory-and-cpu-measured) |
| Pairing, encrypted sync, conflict handling | Settings → *Devices*. [DESIGN.md](DESIGN.md) §4 to §6, tests in `db.rs` and `sync.rs` |
| Installers for Windows + Linux/macOS | `npm run desktop:build` locally (Windows: NSIS `.exe` + `.msi`); GitHub Actions builds Linux (`.deb`, `.AppImage`) and macOS (`.dmg`), all three green, see [below](#installers) |
| ≥ 40 test messages including Hinglish | `testdata/`: 43-line WhatsApp group chat + 9 emails, 24 hand-labelled promises |

Other things it does: live **Gmail** and **Telegram** (sign in with your phone number, or your own bot) that feed new messages to the same extractor,
**Add to Google Calendar**, Telegram chat-export import ([Connections](#connections-gmail-google-calendar-telegram)),
full-text search, a People view with "delete everything about this person"
(synced as deletions), "delete everything" (wipes the database and VACUUMs), start at login, and an
optional AI extractor (Groq).
For people new to it there is a plain-language **How to use** guide inside the app (sidebar, or tray menu → *How to use Ora*; a banner on Today points to it until dismissed): `src/ui/HelpView.tsx`.

## Build and run

Prerequisites: Node 20+, Rust stable, and the [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/)
for your OS (on Windows: WebView2, which Windows 11 already has, and the MSVC build tools).
SQLCipher and OpenSSL are compiled from source by `rusqlite`'s `bundled-sqlcipher-vendored-openssl`
feature, which needs **Perl** on the build machine (Windows: [Strawberry Perl](https://strawberryperl.com/);
macOS and Linux already have it). The first build takes a while because of that.

```sh
npm install
npm run desktop            # dev: Vite + the Rust app with hot reload
npm run desktop:build      # release build + installers in src-tauri/target/release/bundle/
npm test                   # TypeScript tests: date parser, extractor, importers
npm run eval               # extractor precision/recall on testdata/
cd src-tauri && cargo test # Rust tests: encryption, merge rules, sync, pairing
npm run dev                # UI only, in a browser, with mock data (no Rust)
```

Linux also needs a Secret Service (GNOME Keyring or KWallet) running, because the keys live there.

**Try sync on one machine.** Two profiles keep separate databases and keys:

```powershell
# second "device" next to the normal one (PowerShell)
$env:ORA_PROFILE = "device2"; & "$env:LOCALAPPDATA\Ora Tray\ora-tray.exe"
```

1. Both profiles use the same default relay folder, so there is nothing to set. If you change it, change it on
   both (Settings → *Relay folder*; it saves on Enter or when you leave the box, and *In use* shows the folder
   pairing will use).
2. On the first: **Show a code**. On the second: **Enter a code**, type it.
3. Both screens show six safety words. If they match, press **They match** on the first.
4. Edits now appear on the other device within 30 seconds (or press *Sync now* in the tray menu).

**Sync two laptops, with no cloud storage: Syncthing.** Ora's relay is just a folder, so anything that keeps a
folder the same on two computers works. When OneDrive or Google Drive is full (or you'd rather not use them),
[Syncthing](https://syncthing.net) is the best fit: free, open source, copies files laptop to laptop with no
cloud storage, and works across different networks (it uses public relays when it can't connect directly,
which only ever carry encrypted data; Ora's files are encrypted again on top). Ora's files are tiny (about 1 KB
per change).

**Both work.** With room in OneDrive (or Google Drive, Dropbox), just point the relay folder there: Settings → Relay
folder → **Use my OneDrive** (one click, `<OneDrive>\OraRelay`) or any folder. With no cloud space, use Syncthing:

**In the app (easiest):** Settings → Your devices → **No cloud storage? Use Syncthing** → *Install and set up
Syncthing*. Ora installs it (Windows, through winget, no admin rights; on macOS/Linux it tells you the one
command), starts it hidden, creates the shared folder `C:\OraRelay` (`~/OraRelay` elsewhere) and makes it the
relay folder. It then shows this computer's Syncthing ID with a Copy button. On the other computer do the same
and paste the first computer's ID into *Connect*; the first computer then shows "**… wants to connect** —
Accept". After that, pair the two Ora apps as usual. Ora talks to Syncthing only through its local API on
127.0.0.1, and starts it whenever Ora starts. Syncthing is a separate program and uses its own memory (about
120 MB across its two processes here), not counted in Ora's numbers below.

**Or with a script:** `Ora-sync-setup.cmd` (in the repo root) does the same from a terminal:

1. **Laptop 1:** double-click `Ora-sync-setup.cmd`. It installs Syncthing with winget if needed, starts it in the
   background and at every sign-in, creates and shares `C:\OraRelay`, and shows this laptop's Syncthing ID
   (also copied to the clipboard).
2. **Laptop 2:** run `Ora-sync-setup.cmd <laptop 1's ID>`. It does the same and connects to laptop 1, then
   shows laptop 2's ID.
3. **Laptop 1 again:** run `Ora-sync-setup.cmd <laptop 2's ID>` (or accept the "new device" prompt on
   Syncthing's page, http://127.0.0.1:8384).
4. **In Ora on both:** Settings → relay folder → `C:\OraRelay`, then pair as above.

The script is safe to run again. Without winget, install Syncthing from syncthing.net and run the script.

`--seed-demo=100` fills an empty profile with 100 sample promises (used for the measurements).
`--remind-in=20` adds one promise whose reminder fires 20 seconds after start, to try the notification buttons.

### Installers

**Download:** the [latest GitHub release](https://github.com/LostRunes/ora-tray/releases/latest) (v0.1.1) has the Windows `.exe` and `.msi`, the Linux `.deb` and
`.AppImage`, and the macOS `.dmg` (Apple Silicon). Google and Telegram sign-in are built into all of them:
users just click *Sign in with Google*, or type their phone number and the code Telegram sends.

To build them yourself:

| OS | How | Output |
|---|---|---|
| Windows 10/11 | `npm run desktop:build` (built and tested here) | `bundle/nsis/Ora Tray_0.1.1_x64-setup.exe`, `bundle/msi/Ora Tray_0.1.1_x64_en-US.msi` |
| Linux | `npm run desktop:build` on Ubuntu 22.04+ (`libwebkit2gtk-4.1-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`, `libssl-dev`) or the CI workflow | `.deb`, `.AppImage` |
| macOS | `npm run desktop:build` on a Mac, or the CI workflow | `.dmg` (unsigned: right-click → Open the first time) |

`.github/workflows/build.yml` runs the tests and the extractor score on Ubuntu, then builds the installers on GitHub Actions and attaches them to the run: Windows and Linux on every push, macOS on tags or when started by hand. All three built green in [this run](https://github.com/LostRunes/ora-tray/actions/runs/47584172264) (`ora-tray-Windows`, `ora-tray-Linux` with the `.deb` and `.AppImage`, `ora-tray-macOS` with the `.dmg`). Pushing a `v*` tag also attaches them to a GitHub release. The Google and Telegram app keys come from repository secrets (`ORA_GOOGLE_CLIENT_ID`, `ORA_GOOGLE_CLIENT_SECRET`, `ORA_TG_API_ID`, `ORA_TG_API_HASH`), never from files in the repository.

## Architecture

```
 ┌──────────────────────────── WebView (React + TypeScript) ─────────────────────────────┐
 │  Panel (#panel)        Capture (#capture)        Main window (#list/#import/#settings)  │
 │  open promises         one-line box + preview    import review, people, pairing         │
 │                                                                                        │
 │  parse.ts  date + person parser        extract/  Extractor interface                   │
 │  importers/ WhatsApp .txt, .eml        ├─ rules.ts   on-device regex rules (default)    │
 │                                        └─ groq.ts    AI model, optional ───────┐       │
 └───────────────────────────────▲─────────────────────────────────────────────────│─────┘
                     invoke() commands │ events (data-changed, sync-status)          │ prompt only
 ┌───────────────────────────────▼─────────────── Rust (Tauri 2) ─────────────────▼──────┐
 │ lib.rs   tray icon + menu, global hotkey, windows, commands, scheduler thread          │
 │ db.rs    SQLCipher store, FTS5 search, HLC clocks, merge rules, outbox    ai.rs ──► Groq│
 │ sync.rs  seal/open blobs, sync round, pairing (X25519 + HKDF)          (key never leaves│
 │ notify.rs  WinRT toasts with buttons / notify-rust                      Rust)           │
 │ keychain.rs  OS keychain: db key, sync key, Groq key, Google + Telegram sign-ins        │
 │ connect.rs + google.rs + tguser.rs + telegram.rs  Gmail, Calendar, Telegram ──► inbox     │
 └──────┬─────────────────────────┬──────────────────────────┬─────────────────────────────┘
        │                         │                          │
   ora.db (SQLCipher,        OS keychain               relay folder (ciphertext only)
   AES-256 pages)            (Credential Manager,      <relay>/<device-id>/<hlc>.<seq>.ora
                              Keychain, Secret Service) <relay>/_pairing/<id>.req|.resp
```

- **Three windows, one bundle.** The panel and capture box are created hidden at start and reused, so they
  open instantly. The main window is created only when needed and **destroyed** on close, which ends its
  renderer process; that matters for idle memory.
- **The scheduler** is one Rust thread that sleeps on a channel until the next reminder or the next sync,
  at most a minute at a time (so reminders are on time after the laptop sleeps). No timers in the webview.
- **Notifications are Rust.** A click on *Done* or *Snooze 1 hour* calls straight into the store; no window opens.

## Encryption and sync

Short version; the full design with the threat model is in **[DESIGN.md](DESIGN.md)**.

- **At rest**: SQLCipher, 32-byte random key per profile, stored only in the OS keychain. If the keychain is
  unavailable the app shows an error and quits instead of writing a key file. A test checks that the file has
  no SQLite header, no plaintext, and can't be opened with another key.
- **On the wire**: each change is one blob `ORA1 | nonce | XChaCha20-Poly1305(sync key, row JSON, AAD = author
  device id)`. The relay is a folder, so any file transport works and only ever holds ciphertext.
- **Pairing**: device A shows `ORA1-<X25519 public key>-<6 digits>`. B types it, both derive a one-time key with
  X25519 + HKDF (salted with the digits), B proves it knows the code with an HMAC, both screens show six
  safety words derived from both public keys, and after the user confirms on A, A sends the group sync key
  encrypted with the one-time key. The code never touches the relay; the pairing keys never touch the disk.
- **Conflicts**: every row has three field groups (content, status, reminder), each with its own hybrid logical
  clock. Merge is last-writer-wins *per group*, so "done on the laptop" and "typo fixed on the other device"
  both survive. Deletes are tombstones and always win (privacy). Each rule has a test (DESIGN.md §5).

## Finding promises: one interface, two extractors

```ts
// src/extract/types.ts
interface Extractor {
  id: string; label: string; offline: boolean;
  extract(messages: ChatMessage[], me: string[]): Promise<Candidate[]>;
}
```

The importers turn a WhatsApp export or `.eml` files into `ChatMessage[]`; an extractor turns those into
`Candidate[]` (title, person, direction, due date, quote, confidence); the import screen shows them for review.
Two implementations are registered in `src/extract/index.ts`:

- **On-device rules** (default, `rules.ts`): English + Hinglish regexes for first-person promises ("I'll send",
  "bhej dungi"), requests ("can you…", "kar dena"), hedges, sarcasm, negation, moved dates ("Friday nahi,
  Monday tak") and request/answer pairs.
- **AI model** (`groq.ts`, optional): the same messages to Groq's `openai/gpt-oss-120b` with a JSON-only
  prompt. Off until the user pastes a Groq key in Settings; the key is stored in the keychain and the request is
  made from Rust, so the webview never sees it. The import screen says that messages will leave the device.

Adding a local model (Ollama, say) is one more object implementing `Extractor`.

## Connections: Gmail, Google Calendar, Telegram

Main window → **Connections**. Everything is opt-in, runs on this device (there is no Ora server) and asks
before adding anything. **With all connections off (the default), Ora makes no network requests.** What each
connection sends and receives, and the threats it adds: [DESIGN.md §9](DESIGN.md#9-optional-connections-gmail-google-calendar-telegram-groq).

```
Gmail (every 30 s) ─┐                                    ┌─ Extractor (same as import) ─┐
                    ├─► inbox table (SQLCipher) ─► panel ┤                              ├─► "Found in your messages"
Telegram ───────────┘   one row per new message          └─ notification if it found one┘    on Today: Add / Not a promise
(account: pushed; bot: long polling)
```

- **Google: "Sign in with Google".** OAuth 2.0 for desktop apps: PKCE plus a loopback redirect to
  `127.0.0.1:<random port>`. The browser shows Google's own consent page; Ora never sees the password. It asks for
  `gmail.readonly` and `calendar.events`. The refresh token is kept only in the OS keychain, and Disconnect
  revokes it at Google. Ora reads mail received or sent **after** you connect (not promotions or social), strips
  quoted replies, and queues each message once. **Add to Google Calendar** (in a promise's ⋯ menu) creates a
  30-minute event at the due time with a popup 30 minutes before.
- **Telegram: sign in with your phone number** (the main way, nothing to set up). The user types their number,
  then the code Telegram sends to their Telegram app (or by SMS), and their cloud password if they have two-step
  verification, the same as signing in to Telegram Desktop. Ora is then one of the account's devices (it shows
  under Telegram Settings → Devices) and talks MTProto to Telegram directly through the
  [grammers](https://github.com/Lonami/grammers) library. It reads **new messages in one-to-one chats, both
  ways** (so it also catches what *you* promised), from the moment of sign-in. It skips groups, channels, bots and
  Telegram's service account (which sends login codes), can't see secret chats (they never leave the phone), and
  never sends anything. The session key (full account access) is kept only in the OS keychain; the rest of the
  session (who you are, known chats, update position) is in the encrypted database. Messages that arrive while
  Ora is closed are fetched when it starts. Sign out ends the session at Telegram too.
- **Telegram: your own bot** (for people who'd rather not sign in). The user makes a bot with @BotFather (2 minutes; the steps are in the app) and pastes
  its token. Ora long-polls the Bot API from this device, then shows a 6-digit code (and a `t.me/<bot>?start=<code>`
  link); only whoever sends that code becomes the bot's user, so a stranger who finds the bot first can't take it
  over. Anyone else gets "This is someone's private Ora bot." Network errors never include the token (it is in
  the Bot API URL, so errors are rebuilt without it; tested). Forward a message to the bot (the original
  author is kept, so "Yash: kal tak bhej dunga" becomes *Yash owes you*), or type one yourself. A bot only sees
  what you send it.
- **Telegram export.** Import → *Telegram export (result.json)*: Telegram Desktop → Export chat history →
  "Machine-readable JSON". It handles one chat or the full export.
- **WhatsApp** has no API for personal chats, so it stays an import.

### Connecting Telegram (once, by whoever builds Ora)

Phone sign-in needs an app key, made once (users don't each make one):

1. Log in at [my.telegram.org](https://my.telegram.org) → **API development tools** → create an app (any name,
   platform Desktop).
2. Either build with `ORA_TG_API_ID` and `ORA_TG_API_HASH` set (or as repo secrets of the same names for CI),
   or paste the two values into Connections → Telegram in a self-built copy (they go to the OS keychain).

### Connecting Google (once, by whoever builds Ora)

Each app needs one OAuth client; users don't each make one.

1. In [Google Cloud console](https://console.cloud.google.com/), create a project, then enable the **Gmail API**
   and the **Google Calendar API**.
2. Set up **OAuth consent screen** → External. Add the scopes `gmail.readonly` and `calendar.events`, and add
   your testers' Google addresses as **test users**.
3. Go to **Credentials** → Create credentials → OAuth client ID → **Desktop app**, and download the JSON.
4. Either build it in, with `ORA_GOOGLE_CLIENT_ID` and `ORA_GOOGLE_CLIENT_SECRET` set when running
   `npx tauri build` (for desktop clients Google does not treat the secret as confidential; PKCE protects the
   flow), or, in a self-built copy, use Connections → *Choose Google client file…*, which saves it in the keychain.

**Who can sign in.** `gmail.readonly` is a *restricted* scope. Ora's Google app is published (In production)
but **not verified**, because verification takes months and, for Gmail, a yearly third-party security
assessment. So:

- Any Google account can sign in, but Google first shows **"Google hasn't verified this app"**. Click
  **Advanced** → **Go to Ora Tray (unsafe)** to continue, then allow the two permissions.
- Google allows at most **100 users** in total until the app is verified.
- Ora works fully without Google; paste or import covers email too.

What Ora does with Google data: [PRIVACY.md](PRIVACY.md).

## Memory and CPU, measured

Measured on the installed release build (NSIS), Windows 11, AMD Ryzen 7 8840HS, 32 GB RAM, WebView2 158.
`scripts/measure.ps1` samples every 5 s for 2 minutes and sums `ora-tray.exe` **and every WebView2 process it
owns** (browser, renderer, utility, crashpad). Numbers are medians.

| State | Private memory | Working set | CPU (whole machine) | Processes |
|---|---|---|---|---|
| Idle, panel closed, empty | **110 MB** | 345 MB | **0.0 %** | 7 |
| Idle, panel closed, 100 promises (`--seed-demo=100`) | **129 MB** | 375 MB | **0.0 %** | 7 |
| Idle, panel closed, real profile with Telegram signed in (listener connected) | **123 MB** | 378 MB | **0.0 %** | 7 |
| Same build before the WebView2 flags below | 187 MB | 442 MB | 0.0 % | 8 |

![Task Manager: Ora Tray at 0% CPU and 139.1 MB](docs/images/task-manager.png)

Windows Task Manager on the development laptop, 7 Dec 2026, Ora running in the tray with Telegram signed in: **Ora Tray (8 processes) 0% CPU, 139.1 MB memory**, next to Telegram Desktop itself (82.4 MB). Task Manager's figure is a little higher than the private memory in the table because it counts memory differently, and it may include Ora's main window; it is the number a user sees, and it is well under the 200 MB budget.

- **Syncthing is not counted**, even when Ora starts it: it is a separate program that carries the relay folder
  (only if the user picks it). The script prints it on its own line; measured here: about **119 MB** private, 2 processes.
- **Private memory** is what only this app uses; it is the number to compare with the 200 MB budget.
  **Working set** also counts pages shared with every other WebView2/Edge process on the machine, so it
  over-states the cost (it is shown for honesty, not hidden).
- **Why it is low:** no window is open by default; the full window is created on demand and destroyed on close
  (its renderer exits); the panel and capture box share one renderer (`--renderer-process-limit=1`) and draw
  without the GPU (`--disable-gpu`, which removed a ~70 MB GPU process; these are small static pages);
  React does nothing while hidden; the Rust side is one thread asleep on a channel.
- **CPU** is 0.0 % at every sample: the scheduler thread wakes at most once a minute (to stay on time after
  sleep), and with sync on, once every 30 s for a folder scan.
- **Not measured:** sync switched on (a 30 s relay scan), and the panel held open for the whole 2 minutes
  (opening it needs a real click that keeps focus). The panel's list is rendered even while hidden, so the
  100-promise row includes the cost of drawing it.
- Linux/macOS use the system WebKit instead of WebView2; their numbers will differ and were not measured.

Reproduce: start Ora, then `powershell -ExecutionPolicy Bypass -File scripts\measure.ps1 -Label idle`
(or `scripts/measure.sh` on Linux/macOS).

## Test data and results

`testdata/whatsapp_chat.txt` is a 43-line WhatsApp group export ("Launch squad", four people, Android format)
in mixed English and Hinglish, with media lines, a deleted message, multi-line messages, hedges, sarcasm, a
moved date and a cancellation. `testdata/emails/` has 9 `.eml` files: plain and multipart, base64 and
quoted-printable, an RFC 2047 subject, a reply with quoted history, a forward, a Hinglish email, a newsletter,
and one with no promise at all. `testdata/expected.json` labels the 24 real promises (direction, person,
due day). All of it is synthetic and written by me.

`npm run eval` scores an extractor against those labels:

| Extractor | Precision | Recall | F1 | Due day right | Person right | Time (46 messages) |
|---|---|---|---|---|---|---|
| On-device rules | 96% (24/25) | 100% (24/24) | 98% | 21/22 | 24/24 | 42 ms |
| AI model (Groq, `openai/gpt-oss-120b`) | 94% (16/17) | 67% (16/24) | 78% | 13/15 | 12/16 | 13.9 s |

The one rules false positive is a maintenance newsletter ("We will be performing maintenance on Saturday"),
and the one wrong due date is "by next Monday" (see the parser limits). The AI model is careful: it
rarely invents a promise, but it misses requests ("could you share…"), short Hinglish promises ("kal ka
standup main le lungi") and often leaves the person empty in a group chat. Its prompt went through two
versions (recall 50% → 67%); it is run at temperature 0, but results can still vary a little between runs.

**Read the rules row with care:** I wrote the test data *and* the rules, and fixed the rules until they did well
on it. On real chats they will do worse. The AI row is the more honest guess of real-world quality.
Every known mistake is listed in [docs/PARSER_LIMITS.md](docs/PARSER_LIMITS.md).

Tests: `npm test` (33 TypeScript tests: parser, extractor, importers, including an end-to-end score
threshold) and `cargo test` (37 Rust tests: encryption, every merge rule, clock skew, sync through a
real relay folder, pairing including wrong codes).

## Known gaps and limitations

- **Sync between two physical laptops was not tested by hand.** Pairing and sync were tested between two
  profiles on one laptop through a OneDrive folder, and by automated tests through a real folder.
- **Sync transport is a folder.** No LAN discovery or hosted relay; the blob format would not change for either.
- **No key rotation and no way to remove a paired device.** A device keeps the group key once paired.
- **The relay is never compacted**; blobs accumulate. Fine for months of personal use, not forever.
- **Windows toast buttons need the app running.** Done/Snooze are handled by the running process. If Ora
  was quit, clicking a button in Action Center does not mark the item (it would need a COM activator or a
  protocol handler, not built).
- **Parser limits** are real and listed in [docs/PARSER_LIMITS.md](docs/PARSER_LIMITS.md): "next Friday" is
  ambiguous, numeric dates and ranges are not parsed, lowercase names are missed, time zones ignored.
- **Rule extractor numbers are tuned to my own test data** (see above).
- **Linux and macOS builds are made in CI and were not tested by hand**; the tray, notifications with
  actions and the keychain behave differently per desktop environment (e.g. GNOME needs the AppIndicator
  extension for tray icons, and notification buttons depend on the notification daemon).
- **Installers are unsigned.** Windows SmartScreen and macOS Gatekeeper will warn.
- **Gmail is not verified by Google**, so sign-in shows Google's "unverified app" warning and is limited to 100
  users ([above](#connecting-google-once-by-whoever-builds-ora)). Gmail is polled every 30 s while Ora runs, not pushed.
- **Telegram phone sign-in reads one-to-one chats only**, each new message together with the chat's previous 4
  (from the last 2 days) as context; a Gmail reply is read with the message it quotes,
  and starts from the moment of sign-in (on start it rereads up to 25 recent chats, at most 3 days back, to catch
  what arrived while Ora was closed). The bot fallback sees only what you forward to it.
- **New messages are checked by the on-device rules only**, not the optional AI extractor.
- **The full main window is a plain React page**, not designed beyond being usable.

## Credits

Tauri, rusqlite + SQLCipher, RustCrypto (`chacha20poly1305`, `hkdf`, `hmac`, `sha2`), `x25519-dalek`, `keyring`,
`tauri-winrt-notification`, `notify-rust`, `grammers` (Telegram MTProto), `libphonenumber-js`, React, Vite.
Country flags: [Twemoji](https://github.com/twitter/twemoji) (CC-BY 4.0), bundled through
`country-flag-emoji-polyfill` because Windows has no flag emoji.
