# Ora Tray: project overview

A one-place summary of what was built, how, and why, with the measured results and the future scope.
The README is the user guide, [DESIGN.md](../DESIGN.md) is the security design, and
[PARSER_LIMITS.md](PARSER_LIMITS.md) lists every known parser mistake. This document ties them together.

**Repository:** https://github.com/LostRunes/ora-tray

**Download (Windows, Linux, macOS):** https://github.com/LostRunes/ora-tray/releases/latest

### Submission checklist

| Asked for | Where it is |
|---|---|
| Git repository with a README | [README.md](../README.md) in the repository root |
| How to build and run | README → *Build and run* (Node, Rust, Perl; `npm install`, `npm run desktop`, `npm run desktop:build`) |
| Architecture in one diagram | README → *Architecture* (one diagram of the webview, the Rust core, the database, the keychain and the relay folder); also §2 below |
| Sync and encryption design | README → *Encryption and sync*, and [DESIGN.md](../DESIGN.md) (threat model, keys, pairing protocol, merge rules); §3 and §7 below |
| What is unfinished or broken | README → *Known gaps and limitations*; §10 below; parser mistakes in [PARSER_LIMITS.md](PARSER_LIMITS.md) |
| Installers or build steps for both platforms | [Latest GitHub release](https://github.com/LostRunes/ora-tray/releases/latest) (v0.1.1): Windows `.exe` and `.msi`, Linux `.deb` and `.AppImage`, macOS `.dmg`, all with Google and Telegram sign-in built in. Build steps for each OS in README → *Installers* |
| Screen recording, 5 minutes or less | Sent separately |
| Own test chat and emails, 40+ messages, with Hinglish | `testdata/`: a 43-line WhatsApp group chat export (English and Hinglish) and 9 `.eml` emails (one in Hinglish), 46 messages as the extractor reads them, with 24 hand-labelled promises in `testdata/expected.json`; scored in §5 |

Contents:
1. [What Ora Tray is](#1-what-ora-tray-is)
2. [Architecture at a glance](#2-architecture-at-a-glance)
3. [Feature by feature: what, how, why](#3-feature-by-feature-what-how-why)
4. [Finding promises: the algorithm](#4-finding-promises-the-algorithm)
5. [Evaluation: precision, recall, F1](#5-evaluation-precision-recall-f1)
6. [Memory and CPU](#6-memory-and-cpu)
7. [Security and privacy](#7-security-and-privacy)
8. [Tests](#8-tests)
9. [Decisions and trade-offs](#9-decisions-and-trade-offs)
10. [Known gaps](#10-known-gaps)
11. [Future scope](#11-future-scope)
12. [Frequently asked questions](#12-frequently-asked-questions)

---

## 1. What Ora Tray is

A tray app that remembers the promises you make and the ones made to you, keeps them encrypted on your own
devices, and reminds you before they are due.

- **Stack:** Tauri 2 (Rust back end) + React/TypeScript (Vite). Runs on Windows; CI also builds Linux and
  macOS installers.
- **Offline first:** with every connection off (the default) it makes no network requests at all.
- **No Ora server:** sync, Gmail and Telegram all run from the user's device.

## 2. Architecture at a glance

```
 Windows / macOS / Linux
 ┌──────────────────────────────────────────────────────────────────────────────┐
 │ React (3 windows: tray panel, quick capture, main window)                    │
 │   parse.ts       date + person parser ("by Friday 5pm", "kal tak")           │
 │   extract/       Extractor interface ── rules.ts (on device)                 │
 │                                      └─ groq.ts  (AI, optional)              │
 │   importers/     WhatsApp .txt, .eml folder, Telegram export                 │
 │   inbox.ts       live messages -> extractor -> "Found in your messages"      │
 ├──────────────────────────── Tauri commands / events ─────────────────────────┤
 │ Rust                                                                         │
 │   db.rs        SQLCipher store, search, clocks, merge rules, inbox queue     │
 │   sync.rs      encrypted change files in a relay folder, pairing             │
 │   keychain.rs  every secret in the OS keychain, nothing in files             │
 │   notify.rs    reminders with Done / Snooze buttons                          │
 │   google.rs    Gmail (read only) + Calendar, OAuth with PKCE                 │
 │   tguser.rs    Telegram account (phone sign-in, MTProto)                     │
 │   telegram.rs  Telegram bot (fallback)                                       │
 └──────────────────────────────────────────────────────────────────────────────┘
```

## 3. Feature by feature: what, how, why

| Feature | How it works | Why this way |
|---|---|---|
| **Quick capture** (Ctrl+Shift+Space) | A small always-on-top box. Typing "Send the deck to Yash by Friday 5pm" shows a live preview: person, due date, title. The calendar chip opens a picker for **one day or a range**, with quick picks and a time. | Capturing must take 3 seconds or it won't be used. Typing a date and picking one both work; a picked date wins. A range is due on its last day and is kept in the notes. |
| **Tray panel** | Today / upcoming / overdue at a glance, one click to mark done. | The tray is where a "second brain" lives without taking a window. |
| **Reminders** | Native notifications with **Done** and **Snooze 1 hour** buttons, handled in Rust (no window opens). | Acting from the notification is the fastest path. |
| **Import** | WhatsApp chat export (.txt), a folder of emails (.eml), Telegram export (result.json). Every found promise is shown for approval first. | Works for any chat app, with no account access at all. |
| **Gmail + Google Calendar** | "Sign in with Google" (OAuth 2.0, PKCE, loopback redirect). Gmail is polled every 30 s for new mail; promises found wait for approval. "Add to Google Calendar" makes a 30-minute event with a popup. | Read-only scope, nothing sent or changed in Gmail. The refresh token lives only in the keychain. |
| **Telegram, phone sign-in** | The user types their number (with a country picker and flags), the code Telegram sends, and their 2FA password if set. Ora reads new one-to-one chats in both directions. | Telegram officially allows third-party clients (that is what the my.telegram.org app key is for). No bot to set up, so it works for non-technical users. |
| **Telegram bot (fallback)** | For people who would rather not sign in: forward messages to your own bot. A 6-digit claim code stops strangers from taking the bot over. | Gives an option that needs no account access. |
| **Context for live messages** | A new Telegram message goes to the extractor with the chat's previous 4 messages (last 2 days); a Gmail reply with the message it quotes. | "Sure, will do by Friday" alone means nothing; next to "can you send the deck to the client?" it becomes **Send the deck to the client, due Friday**. |
| **Catch-up on start** | Rereads up to 25 recent Telegram chats (3 days back at most) so nothing is lost while Ora was closed. Already-seen messages are skipped. | A tray app is not always running. |
| **Encrypted storage** | SQLCipher (AES-256) database; the key is random and lives only in the OS keychain. | If the keychain is unavailable, Ora refuses to start rather than write a key file. |
| **Sync and pairing** | See below. | No cloud database, no Ora server. |
| **Search and "Ask Ora"** | Full-text search and simple questions ("what do I owe Yash?") over your own data, on device. | Useful without any AI. |
| **How to use guide** | A plain-language guide inside the app (sidebar, or tray menu → *How to use Ora*); a banner on Today points new users to it. Buttons in it jump to the screen being described. | Most users are not technical; the app has to explain itself. |
| **Themes, pixel icons** | Several themes, a "Reverse Lotus" design, pixel-style icons; the tray icon stays smooth. | It is used every day, so it should feel good. |

### Sync and pairing: how two laptops share promises without a server

- Each device writes every change as a small **encrypted file** into a **relay folder**, and reads the other
  devices' files from it every 30 seconds.
- The relay folder can be anything that keeps a folder in step between computers: **OneDrive, Google Drive,
  Dropbox, Syncthing, or a USB stick**. So it works between laptops on different networks; the sync service
  only ever carries ciphertext.
- **Recommended: Syncthing** (free, open source, laptop to laptop, no cloud storage needed, works across
  networks), because most people's OneDrive is full. **Built into Ora:** Settings → *Install and set up
  Syncthing* installs it (winget, no admin), starts it, creates `C:\OraRelay` and makes it the relay; then the
  other computer pastes this one's ID and this one clicks **Accept**. Ora drives Syncthing through its local
  API (127.0.0.1) only. `Ora-sync-setup.cmd` does the same from a script. Syncthing's own memory (~120 MB) is
  separate from Ora's.
- **Pairing:** device A shows a code (`ORA1-<public key>-<6 digits>`); you type it on device B. Both derive a
  one-time key (X25519 + HKDF, salted with the digits), both screens show **six safety words**, you confirm they
  match, and A sends the shared sync key encrypted with the one-time key. The code itself never goes into the
  relay folder.
- **Conflicts:** each promise has three field groups (content, status, reminder), each with its own clock.
  Merging is last-writer-wins *per group*, so "marked done on laptop A" and "typo fixed on laptop B" both
  survive. Deletes always win.
- **Two relay options in Settings:** *Use my OneDrive* (one click, when there is space) or Syncthing (when
  there isn't). The relay folder box saves on Enter or when you leave it, and shows the folder *in use*; the
  pairing screens show it too, so two devices on different folders are easy to spot. Two profiles on one
  laptop share the same default folder and pair with no setup.
- **Tested:** pairing and sync by hand between two profiles on one laptop through the OneDrive folder
  (7 Dec 2026), plus automated sync and pairing tests through a real folder, and Syncthing's setup against the
  real Syncthing. **Not yet tested:** two physical laptops (it should behave the same, since OneDrive and
  Syncthing just copy files).

## 4. Finding promises: the algorithm

Ora finds promises with **hand-written rules that run on the device** (`src/extract/rules.ts`), not a model.
The same code is used for live Gmail/Telegram messages, imports and pasted text. It sits behind one
`Extractor` interface, so the AI extractor (`groq.ts`) plugs into the same place.

For each message:

1. **Split into sentences**, and note whether the user sent it.
2. **Promise patterns.**
   - English: "I'll…", "I will…", "let me…", "I'm going to…", and chat-style "will send it" with no "I".
   - Hinglish: a known verb followed by a future ending: "bhej **dunga**", "kar **dungi**", "dekh **lunga**",
     "share kar **denge**". The verb must be on a known list, so "chall**enge**" doesn't match.
3. **Reject look-alikes:**

   | Kind | Examples |
   |---|---|
   | Hedges | "I'll *try*", "*maybe*", "*shayad*", "*koshish*" |
   | Refusals | "*won't*", "*can't*", "*nahi*" (but "Thursday nahi, Monday tak" moves the date, it doesn't cancel) |
   | Doubt | "I *don't think* I'll…" |
   | Questions | "I'll send it tomorrow?" |
   | Sarcasm | 🙄, "yeah right", "haan haan" |
   | Someone else's promise | "Rohit will send it", "woh bhej dega" |
   | Not a promise | "I'll let you know", "I'm going to Delhi" |

4. **Requests**, if there is no promise: "can you…", "please…", "kar dena", "bhej do", or an instruction with a
   real deadline ("update the meeting notes by 7 December"). A request the user makes means the other person
   owes it; a request made of the user means the user owes it.
5. **Date and person.** The date parser reads "by Friday 5pm", "kal tak", "EOD", "7 December", "in 2 hours",
   relative to the message's own time. The person comes from a name at the start ("Priya, can you…"),
   "send **to Yash**", or whoever the user was talking to.
6. **Across the conversation:**
   - A request answered by a promise within 3 messages is one item, not two.
   - A bare reply ("will do by Friday") takes the wording, and if it has none, the date, of the request it
     answers.
   - Duplicates are removed; each result gets a confidence score.
7. **The user approves.** Nothing is added without a click.

## 5. Evaluation: precision, recall, F1

### Test data

- `testdata/whatsapp_chat.txt`: a 43-line WhatsApp group export (four people, Android format) in mixed
  English and Hinglish, with media lines, a deleted message, multi-line messages, hedges, sarcasm, a moved date
  and a cancellation.
- `testdata/emails/`: 9 emails: plain and multipart, base64 and quoted-printable, an encoded subject, a reply
  with quoted history, a forward, a Hinglish email, a newsletter and one with no promise.
- `testdata/expected.json`: hand labels for the **24 real promises** in **46 messages** (direction, person, due
  day). Everything not labelled is a trap that must *not* be found: "I'll try", "someone should", sarcasm, a
  promise made for someone else, a cancellation, a forwarded promise, a newsletter.
- All synthetic, written for this project.

### How it is scored

`npm run eval` runs an extractor over the test data and matches each result to a label from the same message
with the same direction.

- **Precision** = found promises that are real / all found promises.
- **Recall** = real promises found / all real promises.
- **F1** = the balance of the two: 2 × P × R / (P + R).
- Also: due day right, person right, and time for all 46 messages.

### Results

| Extractor | Precision | Recall | F1 | Due day right | Person right | Time (46 messages) |
|---|---|---|---|---|---|---|
| **On-device rules** | **96%** (24/25) | **100%** (24/24) | **98%** | 21/22 | 24/24 | ~50 ms |
| AI model (Groq, `openai/gpt-oss-120b`) | 94% (16/17) | 67% (16/24) | 78% | 13/15 | 12/16 | 13.9 s |

**The rules' mistakes:**
- One false positive: a maintenance newsletter, "We will be performing maintenance on Saturday night".
- One wrong due date: "We will deliver the laptops by next Monday", sent on a Wednesday, read as the Monday
  after next. "Next Monday" is ambiguous in English; see [PARSER_LIMITS.md](PARSER_LIMITS.md).

**The AI model:** careful (rarely invents a promise) but misses requests ("could you share…"), short Hinglish
promises ("kal ka standup main le lungi"), and often leaves the person empty in group chats. Its prompt went
through two versions (recall 50% → 67%), at temperature 0.

### How to read these numbers

- The same person wrote the test data and the rules, and tuned the rules on it. **On real chats the rules
  will score lower.** The AI row is a closer estimate of quality on unseen messages.
- 46 messages is small. A real benchmark needs hundreds of messages written by other people.
- Since then: live messages are read with their chat context (section 3). The score above is unchanged by
  that; new tests cover the reply-with-context cases.

## 6. Memory and CPU

Measured on the installed release build with `scripts/measure.ps1`: every 5 s for 2 minutes, summing
`ora-tray.exe` and **every WebView2 process it owns**. Windows 11, Ryzen 7 8840HS, 32 GB. Medians.

| State | Private memory | Working set | CPU (whole machine) |
|---|---|---|---|
| Idle, panel closed, empty | 110 MB | 345 MB | 0.0 % |
| Idle, panel closed, 100 promises | 129 MB | 375 MB | 0.0 % |
| **Idle, real profile, Telegram signed in and listening** | **123 MB** | 378 MB | **0.0 %** |
| Before the WebView2 tuning | 187 MB | 442 MB | 0.0 % |

![Task Manager: Ora Tray at 0% CPU and 139.1 MB](images/task-manager.png)

Windows Task Manager on the development laptop, 7 Dec 2026, Ora running in the tray with Telegram signed in: **Ora Tray (8 processes) 0% CPU, 139.1 MB memory**, next to Telegram Desktop itself (82.4 MB). Task Manager's figure is a little higher than the private memory in the table because it counts memory differently, and it may include Ora's main window; it is the number a user sees, and it is well under the 200 MB budget.

- **Private memory** is the fair number (budget: 200 MB). Working set also counts pages shared with Edge.
- **Why it is low:** no window is open by default; the main window is destroyed on close; panel and capture
  share one renderer and skip the GPU (that removed a ~70 MB GPU process); the Rust side sleeps.
- The Telegram connection, flag font and calendar together cost about 13 MB at most.
- **Syncthing is separate and not counted** (it only runs if the user picks it as the relay): about 119 MB
  private of its own. The measurement script leaves it out of Ora's total and prints it on its own line.
- **Both relay options stay:** with room in OneDrive, Settings → *Use my OneDrive* is one click; without, Syncthing.
- **No AI model runs on the laptop.** The extractor is rules; the optional AI runs at Groq only when the user
  chooses it on the Import screen. (A local model would cost far more; see future scope.)

## 7. Security and privacy

- **Keys:** database key, sync key, Google refresh token, Telegram session, bot token and Groq key are all in
  the OS keychain only (Windows Credential Manager / macOS Keychain / Secret Service). Never in files, logs or
  the webview.
- **At rest:** SQLCipher AES-256. A test checks the file has no SQLite header, no plaintext, and won't open with
  another key.
- **On the wire (sync):** each change is `XChaCha20-Poly1305(sync key, row)`, authenticated with the author
  device id.
- **Telegram:** Ora never reads Telegram's login-code chat, groups, channels or bots, and never sends anything.
  If the session is ended from another device, Ora notices and forgets it.
- **Google:** read-only Gmail; Calendar events only on a click. Published (unverified) app: users see Google's
  "unverified app" warning, max 100 users until verified. Policy in [PRIVACY.md](../PRIVACY.md), including
  Google's Limited Use statement.
- **Network errors** never include the bot token (it is part of the Bot API URL, so errors are rebuilt without
  it; tested).

## 8. Tests

- `npm test`: **33 TypeScript tests**: date parser, extractor, importers, inbox context, phone numbers,
  calendar grid, and an end-to-end score threshold.
- `cargo test`: **37 Rust tests**: encryption, every merge rule, clock skew, sync through a real folder,
  pairing (including wrong codes), inbox queue, database migration, Gmail quote reading, Telegram session
  storage, plus live checks (`--ignored`) that Ora reaches Telegram's servers and that Telegram accepts the app key built into the installers.
- `npm run eval`: the extractor score above.
- CI (GitHub Actions): tests and eval on Ubuntu; Windows and Linux installers on every push; macOS on request.
  All three platforms built green.

## 9. Decisions and trade-offs

| Decision | Why | Cost |
|---|---|---|
| Rules, not a model, by default | Instant (ms), offline, private, explainable, no RAM | Misses unusual wording; English and Hinglish only |
| One `Extractor` interface | The AI or a local model can replace the rules without touching the rest | None |
| A relay *folder* instead of a sync server | No server to run or trust; any file sync works | Sync speed depends on the folder service |
| Per-field-group merge | Edits to different parts of a promise don't overwrite each other | Slightly more complex than whole-row last-writer-wins |
| Secrets only in the keychain | Stealing the files is not enough | Ora can't run where there is no keychain |
| Telegram phone sign-in as the main path | Works for anyone, no bot setup | Full account access, so the session gets the same protection as the database key |
| WhatsApp by export/import only | WhatsApp has no allowed way to read personal chats (see future scope) | Not live |
| Google published unverified | Anyone can sign in now, no 7-day re-login | Warning screen, 100-user cap |

## 10. Known gaps

- Rules miss unusual wording ("consider it done", "you'll have it Monday") and other languages.
- "Next Monday" is read as the Monday after the coming one; numeric dates (15/12) are not parsed.
- Live messages always use the rules, never the AI.
- Telegram reads one-to-one chats only, from sign-in on.
- Linux and macOS installers are built in CI but not tested by hand; installers are unsigned.
- Sync between two physical laptops has not been tested by hand (two profiles on one laptop have).
- Google sign-in shows the unverified-app warning; capped at 100 users.

## 11. Future scope

### WhatsApp live, like Telegram

**Evaluated; WhatsApp stays as import until WhatsApp offers an official way.**

- **Telegram supports it, WhatsApp does not yet.** Telegram officially supports third-party clients with an app
  key. WhatsApp's official API is the **Business API**, which uses a separate business number and does not
  cover personal chats.
- **Protecting users' accounts.** Unofficial libraries (Baileys, whatsmeow) can link as a "linked device", but
  WhatsApp's Terms of Service don't permit it for personal accounts, so Ora does not put users' numbers at risk.
- **Keeping Ora light:** those libraries are not Rust, so they would also mean bundling a Node or Go helper.
- **Ready when WhatsApp is:** the live-message pipeline (context, extractor, approval) is shared with Gmail
  and Telegram, so an official WhatsApp API would plug into it directly.

### Smarter promise finding (towards an AI pipeline)

Much of the groundwork exists: extraction into structured fields (owner, counterparty, action, due, quote,
confidence), relative dates resolved against the message time, a labelled test set with hard cases, a
one-command evaluation, and a hosted-model extractor behind the same interface. Next steps:

1. **A bigger, independent dataset:** 150+ messages across WhatsApp (group and one-to-one, Hinglish), an email
   thread and a call transcript, labelled by a written guide, ideally by someone other than the rule author.
2. **Closing promises:** notice when a later message shows a promise was kept ("sent!", "done bro", an
   attachment, "call ho gaya"), including in a different app (promised on WhatsApp, closed by email), and
   handle cancelled or moved promises.
3. **Compare a small local model with a hosted one:** precision, recall, F1, median latency per message and
   cost per 1,000 messages, plus an error analysis.
4. **Combine:** rules first (fast, free), a model only for messages the rules are unsure about.

**Memory cost of a local model**, and how to keep Ora light:

- A small model on the laptop CPU (≤3B parameters, via Ollama or llama.cpp) needs roughly **1–2.5 GB of RAM**
  while loaded (about 1 GB for 1B, about 2–2.5 GB for 3B), and a burst of CPU per message (a fraction of a
  second to a few seconds), against ~1 ms per message for the rules.
- So it should **not live inside Ora Tray**. It belongs in a separate evaluation project, or, if Ora ever used
  one, it would be loaded only during an import and unloaded right after, so idle memory stays at ~120 MB.

### Other next steps

- **Google verification** (homepage, privacy policy on a verified domain, and for Gmail a yearly third-party
  security assessment) to remove the warning and the 100-user cap.
- **Group chats** on Telegram, with a stricter "is this addressed to me?" rule.
- **Ask when unsure** about "next Monday": show both dates in the preview.
- **Signed installers** (Windows code signing, macOS notarisation).
- **Push instead of polling** for Gmail (Gmail watch + Pub/Sub needs a server, so it conflicts with "no Ora
  server"; polling every 30 s is the trade-off).

## 12. Frequently asked questions

- **"Why not just use an LLM?"** Speed (ms vs seconds), privacy (nothing leaves the device), cost (free), and it
  is explainable. The interface allows swapping in a model, and the eval compares both.
- **"How will the 98% F1 hold up on real chats?"** It will be lower: the rules were tuned on this data set.
  The hosted model's 78% is a closer estimate for unseen messages, and the eval tooling is ready for a larger,
  independent data set (section 11).
- **"How does sync work without a server?"** Encrypted change files in a folder that any sync service carries;
  pairing by a typed code and six safety words (section 3).
- **"What if two devices edit the same promise?"** Per-field-group merge with hybrid logical clocks; deletes win.
- **"Where are the keys?"** Only in the OS keychain. No keychain, no start.
- **"Can it read WhatsApp live?"** Through import today; live as soon as WhatsApp offers an official way for personal accounts (section 11).
- **"What does it cost to run?"** ~120 MB private memory, 0 % CPU idle.
