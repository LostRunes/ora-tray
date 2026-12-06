# Ora Tray: encryption, pairing, sync and conflicts

This is the design of the part the assignment calls "the hard part". Code: `src-tauri/src/db.rs` (store and merge),
`sync.rs` (sync and pairing), `keychain.rs` (keys). Tests sit next to the code (`cargo test`).

## 1. Goals and non-goals

- All data stays on the user's devices, encrypted at rest. **No Ora server**: nothing to breach, nothing to run.
- Devices sync through a **dumb relay** that only ever holds ciphertext. Here the relay is a folder, so any
  transport that can move files works: a shared folder, a USB stick, Syncthing, OneDrive, Dropbox.
- Works offline. Edits made offline on two devices merge without asking the user. **With every connection off
  (the default), Ora makes no network requests at all**; Gmail, Telegram and the Groq extractor are opt-in, and
  each starts only once its secret is in the keychain (§9).
- Non-goals for this version: real-time sync, more than a handful of devices, key rotation, revoking a device
  (see §8).

## 2. Keys and where each lives

| Key | Size | Created | Stored | Used for |
|---|---|---|---|---|
| **DB key** | 32 random bytes | first start, per profile | OS keychain: service `ora-tray`, account `db-key-<profile>` | SQLCipher `PRAGMA key = "x'…'"` (raw key, so SQLCipher's password KDF is skipped) |
| **Sync key** | 32 random bytes | first start; replaced by the group's key when this device joins a group | OS keychain: `sync-key-<profile>` | XChaCha20-Poly1305 for every blob on the relay |
| **Pairing key pair** | X25519 | when "Show a code" / "Enter a code" is pressed | **memory only**, gone after pairing or 10 minutes | deriving the one-time key that carries the sync key across |
| Groq API key (optional) | text | user pastes it in Settings | OS keychain: `groq-api-key` | the optional AI extractor; never sent to the webview |
| Google refresh token (optional) | text | "Sign in with Google" | OS keychain: `google-<profile>` | Gmail read-only + Calendar events; revoked at Google on Disconnect; never sent to the webview |
| Google OAuth client (optional) | id + secret | built in at compile time, or the user picks Google Cloud's JSON | OS keychain: `google-oauth-client` (when not built in) | identifies the app to Google; for desktop apps the secret is not confidential, PKCE protects the flow |
| Telegram account session (optional) | home data centre + 256-byte MTProto auth key, JSON | phone sign-in (number, code, cloud password) | OS keychain: `telegram-user-<profile>`; the rest of the session (own user, known one-to-one chats, update position) in the SQLCipher settings | Telegram MTProto; full account access, so never in a file, log or the webview. Sign out calls `auth.logOut` |
| Telegram app key (optional) | api_id + api_hash | my.telegram.org, once per build | built in (`ORA_TG_API_ID/HASH`) or OS keychain: `telegram-api` | identifies the app to Telegram, not a user secret on its own |
| Telegram bot token (optional) | text | user pastes it from @BotFather | OS keychain: `telegram-bot-<profile>` | Bot API long polling; never sent to the webview, and removed from network error text (it is part of the Bot API URL) |

The OS keychain is Windows Credential Manager, the macOS Keychain, or the Secret Service (GNOME Keyring or KWallet) on
Linux, through the `keyring` crate. **There is no file fallback.** If the keychain can't be used, Ora shows an
error and quits instead of writing a key next to the database (the prototype this grew from did that, and it
was removed).

## 3. Encryption at rest

- The database is **SQLCipher** (bundled, OpenSSL built from source): every 4 KB page is AES-256-CBC
  encrypted with an HMAC-SHA512 per page. The file header is random, not `SQLite format 3`.
- `secure_delete = ON`, so deleted rows are overwritten inside the file, and the WAL is encrypted the same way.
- A wrong key fails on the first read (`SELECT count(*) FROM sqlite_master`), and the app reports it as an error.
- Test `database_file_is_encrypted_and_needs_the_key`: writes a promise, checks the file has no SQLite header and
  no plaintext ("Yash"), and that a different key can't open it.
- What this protects against: someone who copies `ora.db` (backup, stolen disk, another user account without
  your login) sees random bytes. What it doesn't: malware running as you, which can ask the keychain for the key just like
  Ora does. That is the normal limit of keychain-based encryption.

## 4. Sync

### 4.1 Data model
Every promise row has a global `id` (UUID) and three **field groups**, each with its own hybrid logical clock (HLC):

| Group | Fields | Clock |
|---|---|---|
| content | title, notes, person, source, direction, due_at, source_ref | `hlc_content` |
| status | status (open/done), done_at | `hlc_status` |
| reminder | remind_at (snooze) | `hlc_remind` |
| deleted | tombstone flag | (sticky, see §5) |

HLC = `<13-digit wall ms>-<4-digit counter>-<device id>`. String order = causal order: a device's clock never goes
backwards, and when it sees a remote clock it moves past it (`Hlc::observe`), so its next edit sorts after
everything it has seen, **even if its wall clock is wrong** (test `a_slow_clock_still_orders_edits_after_what_it_has_seen`
uses a clock 10 minutes slow). The device id breaks exact ties, so every device picks the same winner.

### 4.2 Outbox and blobs
Each local write stamps the changed groups with a new HLC and puts the full row (JSON) in an `outbox` table
in the same transaction. The outbox keeps **one row per promise**: a newer version replaces an unsent older one,
so it stays small while sync is off, and after a delete only the tombstone waits there, not the deleted text.
A sync round has three steps, and the database lock is held only for the first and last, so a slow network
folder never freezes the app:

1. **Plan** (locked): read the outbox and the per-device cursors.
2. **Transfer** (no lock): every outbox row becomes one file `relay/<my-device-id>/<hlc>.<seq>.ora`, written to a
   `.tmp` name and renamed (so readers never see half a file). Then, for each other device folder, read the files
   whose names sort after that device's cursor **minus 24 hours**, and decrypt them. The look-back is there
   because OneDrive, Dropbox or Syncthing may deliver a newer file before an older one; re-reading is harmless
   because merging is idempotent.
3. **Apply** (locked): clear the pushed outbox rows, merge each row (§5), move the cursors forward.

A file that can't be read yet (a cloud placeholder, a locked file), is larger than 256 KB, doesn't decrypt or
doesn't parse is **counted and skipped**; it never stops the round or blocks the files after it. Row ids
from the relay must look like UUIDs, because they end up in notification arguments.

Blob format: `"ORA1" | 24-byte random nonce | XChaCha20-Poly1305(sync key, row JSON, AAD = author device id)`.
- XChaCha20's 192-bit random nonces make nonce reuse a non-issue without any counter state.
- The AAD binds each blob to the folder it came from: a blob copied into another device's folder fails to decrypt.
- Tampering with any byte fails authentication (test `seal_open_roundtrip_and_tamper`).
- A blob that doesn't decrypt (a device that isn't in the group, or old data from before pairing) is **counted and
  never applied**. Joining a group resets the cursors, so everything is read again with the new key.

Automatic sync runs every 30 s while sync is on. That is the only periodic work Ora does (§7).

## 5. Conflicts

Merging is a pure function of the two rows, so devices that have seen the same set of changes end up identical,
whatever order the changes arrived in. Rules, each with a test in `db.rs`:

| Situation | Rule | Test |
|---|---|---|
| Same field group edited on two devices | higher HLC wins (last writer wins, per group) | `concurrent_edits_converge_both_ways`, `later_edit_wins_and_stale_copies_are_ignored` |
| "Done" on one device, text edited on the other | different groups, **both survive**: the promise is done *and* has the new text | `done_and_a_concurrent_text_edit_both_survive` |
| Deleted on one device, edited on the other | **delete wins**, even if the edit's clock is later; a tombstone never comes back | `delete_beats_a_concurrent_edit` |
| Snoozed on both | later HLC's reminder time wins | `snoozes_merge_by_latest_clock` |
| A device's clock is wrong | HLC still orders edits after what that device has seen | `a_slow_clock_still_orders_edits_after_what_it_has_seen` |
| Offline edits on both, then sync in any order | identical rows on both devices | `offline_edits_on_both_devices_converge_after_sync` (through the real relay) |

Why per-group and not per-row: with whole-row last-writer-wins (the prototype), ticking "done" on the laptop
and fixing a typo on the phone loses one of the two. Why not a full CRDT: promise fields are short and
independent, so per-group registers give the same result with much less code to explain.

Why delete wins: deleting something is a privacy action ("forget everything about Rohit"). Bringing deleted text
back because another device edited it offline would be the worse surprise. Tombstones keep only the id and the
clocks; text, person and dates are wiped.

The `notified` flag (has this device already shown the reminder?) is local and never synced, so each device
reminds once.

## 6. Pairing

The prototype's pairing code *was* the sync key. Anyone who saw the code could read everything, forever. Now:

```
 Device A (in the group)                         relay folder                      Device B (joining)
 ───────────────────────                         ────────────                      ──────────────────
 a, A = X25519 keypair (memory only)
 c   = 6 random digits
 shows  ORA1-<A>-<c>   ── user types it on B (out of band: the screen, not the relay) ──►
                                                                                    b, B = X25519 keypair
                                                                                    kek = HKDF-SHA256(ikm  = X25519(b, A),
                                                                                                      salt = c,
                                                                                                      info = "ora-tray pair v1" | A | B)
                                                 _pairing/<id>.req  ◄──────────────  { device, B, HMAC(kek, B | device) }
 reads req, computes the same kek,                                                  shows safety words W = words(SHA-256(A | B))
 checks the HMAC (wrong code = rejected, counted)
 shows safety words W
 user compares W on both screens and presses "They match"
 sends seal(kek, sync key)  ────────────────────► _pairing/<id>.resp  ─────────────► opens it with kek, stores the sync key
                                                                                    in the keychain, re-sends its own data
                                                                                    encrypted with it, turns sync on
```

`id = first 8 bytes of SHA-256(A)` names the files, so A's public key never appears on the relay.

What each piece stops:
- **Someone who can read the relay** (a cloud folder provider, say) never sees A's key, the code or the sync key.
  Without A and c they can't compute `kek`, so the response is useless to them.
- **Someone who can also write to the relay** and tries to get the key by posting their own request: they don't
  know A or c, so their HMAC fails. A accepts at most 5 bad requests and one invite lasts 10 minutes. Even
  with c guessed they would still need A, which only exists on A's screen.
- **A man in the middle who learned the code** (shoulder-surfing) and swaps B's request for their own: the safety
  words then differ (they depend on both public keys), and the user doesn't confirm on A. The words are six
  words from a 64-word list (36 bits), so finding a key pair that happens to give the same words would take
  about 2^36 X25519 operations, far longer than the 10 minutes an invite lives.
- **Junk on the relay**: a `.resp` that doesn't decrypt is deleted and B keeps waiting for the real one.
- Forward secrecy for the pairing itself: the X25519 keys are ephemeral and never stored.

The 6 digits are not the security on their own. They stop blind attempts, and they make the derived key depend on
something that never touched the relay.

**Groups of more than two:** any device already in the group can invite the next one, because it holds the group's
sync key and hands it over the same way.

## 7. Idle cost (why the CPU stays near 0)

- One background thread sleeps on a channel until the **next reminder time** or the next sync (every 30 s, only
  when sync is on), and never longer than 60 s: a channel timeout doesn't count time the computer was asleep,
  so a longer sleep would make reminders late after a laptop wakes up. Any data change wakes it to re-plan.
- The panel and capture windows are created hidden at start and reused. The full window is created on demand and
  **destroyed** when closed, so its WebView2 renderer process exits.
- The UI does no work while hidden: React re-renders only on `data-changed` events, plus one 60-second "now" tick in the panel.
- Pairing status is polled every 1.5 s, but only while the pairing screen is open.

## 8. Limits (also in the README's gaps list)

- **No key rotation and no device removal.** A device that was paired keeps the group key. Revoking needs a new
  group key wrapped for each remaining device. It's designed for (the sync key is already separate from
  the pairing keys) but not built.
- **The relay grows forever.** Blobs are never compacted, and old blobs still hold old versions (readable
  by anyone with the group key). A real relay would keep a snapshot per device plus the
  newest changes.
- **Relay = folder only.** A LAN transport (mDNS discovery + TCP, same blobs) or a small HTTPS blob store would be
  the next step. The blob format and the merge don't change.
- **Clock skew of hours** still orders edits correctly once devices have seen each other's changes, but two
  *concurrent* edits are decided by wall time, so a device whose clock is hours fast wins those ties.
- **Metadata is visible on the relay**: device ids, how many changes, when, and blob sizes. Contents are not.
- **The person and promise text are visible to the OS** while the app runs (webview memory, notifications).

## 9. Optional connections (Gmail, Google Calendar, Telegram, Groq)

All opt-in, all from this device (still no Ora server). What leaves the device, and to whom:

| Connection | Talks to | What it sends | What it receives |
|---|---|---|---|
| Gmail | `gmail.googleapis.com`, `oauth2.googleapis.com` | the access token | new messages (inbox + sent, after the connect time, not promotions/social), read-only |
| Google Calendar | `www.googleapis.com/calendar` | one event per click on *Add to Google Calendar*: title, person, notes, due time | the event link |
| Telegram account | Telegram's MTProto data centres | the session's encrypted requests (sign-in, `getState`/`getDifference`, a one-time list of up to 200 recent chats) | new messages and updates for the account; Ora keeps only one-to-one chats with people |
| Telegram bot | `api.telegram.org` | the bot token (in the URL, as the Bot API requires), short replies to the owner ("Got it") | messages sent or forwarded to the bot |
| Groq | `api.groq.com` | the messages being imported, only when the user picks the AI extractor | candidate promises |

- **Sign-in.** Google uses OAuth 2.0 for installed apps: PKCE (S256) plus a loopback redirect to
  `127.0.0.1:<random port>`, a random `state` checked before the code is used, one sign-in at a time, and a
  5-minute timeout or Cancel. The browser shows Google's own page, so Ora never sees the password.
- **Where messages wait.** New messages go into the `inbox` table in the SQLCipher database (local only, never
  synced), and are deleted once the user adds or skips what was found. A `seen` table (ids only, 60 days) stops
  one message from being queued twice.
- **Telegram account sign-in.** The number, code and password go straight to Telegram (MTProto, encrypted to
  Telegram's servers); Ora keeps none of them, only the resulting session. Messages from Telegram's service
  account (777000, which sends login codes) are never queued. Telegram signing the session out (from another
  device's Settings → Devices) is detected: Ora forgets the session and says why.
- **Telegram ownership.** A bot can be messaged by anyone who finds its username. After Connect, Ora shows a
  6-digit code (and a `t.me/<bot>?start=<code>` link); only the account that sends that code becomes the owner,
  and messages from anyone else are answered with "This is someone's private Ora bot" and dropped.
- **Threats these add.** Google and Telegram can read the message content they deliver (they already hold it).
  A stolen refresh token, Telegram session or bot token reads new mail or messages until it is revoked (the
  Telegram session reads the whole account, which is why it gets the same protection as the database key); both are only in the
  OS keychain, so stealing them takes the same access as stealing the database key. Gmail access is limited to
  read-only by scope; Ora asks for no permission to send or delete.
- **Limits.** Gmail is polled every 30 s while Ora runs (no push). `gmail.readonly` is a restricted scope, so an
  unverified app allows only listed test users and re-asks every 7 days. The Telegram account sign-in reads
  one-to-one chats only, from sign-in on; a bot sees only what is sent to it.

