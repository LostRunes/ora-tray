# Ora desktop: prototype

A working prototype of a desktop app for Ora, the "second brain" that tracks what you said you'd do.
Built with **Tauri 2 + Rust + React/TypeScript** to answer the interview question "If you were to build Ora desktop, how would you?"

It is local-first: everything is stored in SQLite on the computer, and sync between devices is end-to-end encrypted.

> Prototype, not a product. The connectors (Gmail, WhatsApp, ring) are simulated with "paste a chat or email".
> The sync relay is a shared folder that stands in for a server. See "What's simulated" below.

## Run it

```powershell
npm install
npm run desktop          # tauri dev: Vite on :1420 + the Rust app
npm run desktop:build    # release build + installers in src-tauri/target/release/bundle/
npm test                 # TypeScript tests (parser, extractor, Ask Ora)
cd src-tauri; cargo test # Rust tests (DB, search, HLC, sync, encryption)
npm run dev              # UI only in a browser, with mock data
```

**Demo two-device sync on one machine** (PowerShell):

```powershell
$env:ORA_PROFILE = "phone"; .\src-tauri\target\release\ora-desktop.exe
```

1. Open Settings on both windows.
2. Copy the pairing code from the main window ("Show my code") and paste it into the "phone" window, then click **Pair**.
3. Turn **Automatic sync** on in both windows, or press **Sync now**.
4. Edits made in one window show up in the other.

## Features

| Area | What it does |
|---|---|
| Today | Overdue / due today / you owe / owed to you, grouped list |
| Quick add | Natural language: "Send Yash the deck by Friday 6pm" gives the title, the person, a due date and a reminder 30 min before. Ctrl+N, or **Ctrl+Shift+Space from anywhere** |
| Search | As-you-type full-text search (SQLite FTS5, prefix matching, bm25 ranking), Ctrl+K |
| Ask Ora | "What do I owe Srushti?", "What's overdue?", "Who am I waiting on?"; falls back to search |
| People | Per-person balance; **delete everything about a person** |
| Connections | Gmail / WhatsApp / ring / Calendar / Outlook / Slack: connect, **pause**, **remove access** (keep or delete its data). Paused sources are refused in Rust, not just hidden in the UI |
| Paste a chat or email | On-device extractor finds promises ("I'll send you the deck tonight"); you approve each one |
| Reminders | Background thread fires OS notifications plus an in-app banner (Done / 1 hour); snooze |
| Tray | Click to show or hide; menu: Open, Quick add, Pause all connections, Sync now, Quit. Closing the window keeps Ora in the tray |
| System | Single instance, launch at login (starts hidden), global shortcut |
| Sync | Outbox, then each change is encrypted (XChaCha20-Poly1305) and written to the relay; pulling decrypts and merges by HLC, last writer wins; deletes sync as tombstones |
| Privacy | Sync key in the OS keychain (Windows Credential Manager / macOS Keychain); `secure_delete`; delete-everything ends with `VACUUM`; strict CSP; the webview gets only `core:default` |

## Layout

```
src/                     React + TypeScript UI
  App.tsx                all screens and dialogs
  api.ts                 the only bridge to Rust (invoke + events); browser mock
  parse.ts               quick-add parser, promise extractor, Ask Ora (on-device)
  parse.test.ts          8 tests
src-tauri/
  src/lib.rs             Tauri commands, tray, global shortcut, autostart, reminder + sync thread
  src/db.rs              SQLite schema + migrations, FTS5, HLC, outbox, last-writer-wins merge, 5 tests
  src/sync.rs            encryption, pairing code, keychain, relay push/pull, 2 tests
  capabilities/default.json   webview permissions (core only)
  tauri.conf.json        window, CSP, bundle (NSIS + MSI)
```

## What's simulated, and what production would do

| Prototype | Production |
|---|---|
| Paste text into the extractor | OAuth (PKCE) connectors with tokens in the keychain, background fetch, incremental cursors |
| Rule-based extractor | On-device small model (or a paid, no-training LLM API with user consent) with a confidence score; the user still approves |
| Shared folder relay | HTTPS relay storing encrypted blobs per device, plus push to wake devices |
| Pairing code = the shared key | X25519 key exchange over a QR code; per-device keys, key rotation, revoking a device |
| Whole-row last-writer-wins | Per-field merge or CRDT for notes; op-log compaction |
| Unsigned build | Authenticode / MSIX signing on Windows; Developer ID + notarization on macOS; Tauri updater with signed update manifests; CI on GitHub Actions (Windows + macOS runners) |
