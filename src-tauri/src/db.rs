//! Local store: an SQLCipher database is the source of truth on this device.
//!
//! * Encrypted at rest: every page is AES-256 encrypted by SQLCipher. The raw 32-byte key
//!   comes from the OS keychain (see keychain.rs) and is passed as `PRAGMA key = "x'..'"`.
//! * WAL mode, `secure_delete` so deleted text is overwritten inside the (encrypted) file.
//! * Schema versioned with `PRAGMA user_version` (forward-only migrations).
//! * Full-text search with a contentless FTS5 table we maintain ourselves.
//! * Sync: every local write is stamped with a hybrid logical clock (HLC) and appended to
//!   an outbox. Each row has three field groups (content, status, reminder), each with its
//!   own HLC, and merging is last-writer-wins *per group*. Deletes are sticky tombstones.
//!   See DESIGN.md for the conflict rules.

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

// ---------------------------------------------------------------- HLC

/// Hybrid logical clock: wall-clock milliseconds + a counter + the device id.
/// Formatted so plain string comparison gives the order: `0001733400000000-0000-ab12cd34`.
#[derive(Debug, Clone)]
pub struct Hlc {
    last_ms: i64,
    counter: u32,
    device: String,
}

impl Hlc {
    pub fn new(device: &str) -> Self {
        Self { last_ms: 0, counter: 0, device: device.to_string() }
    }

    pub fn format(ms: i64, counter: u32, device: &str) -> String {
        format!("{:013}-{:04}-{}", ms, counter.min(9999), device)
    }

    pub fn parse(s: &str) -> Option<(i64, u32)> {
        let mut it = s.splitn(3, '-');
        let ms = it.next()?.parse().ok()?;
        let c = it.next()?.parse().ok()?;
        Some((ms, c))
    }

    /// Timestamp for a local event at wall-clock time `wall`.
    /// Never goes backwards, even if the wall clock does.
    pub fn tick_at(&mut self, wall: i64) -> String {
        if wall > self.last_ms {
            self.last_ms = wall;
            self.counter = 0;
        } else {
            self.counter += 1;
        }
        Self::format(self.last_ms, self.counter, &self.device)
    }

    /// Merge a timestamp seen from another device so our next tick sorts after it.
    /// This is what makes a device with a slow clock still order its edits correctly.
    pub fn observe(&mut self, remote: &str) {
        if let Some((ms, c)) = Self::parse(remote) {
            if ms > self.last_ms {
                self.last_ms = ms;
                self.counter = c;
            } else if ms == self.last_ms && c > self.counter {
                self.counter = c;
            }
        }
    }
}

// ---------------------------------------------------------------- types

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Commitment {
    pub id: String,
    pub title: String,
    pub notes: String,
    pub person: String,
    /// manual | whatsapp | email
    pub source: String,
    /// i_owe | owed_to_me
    pub direction: String,
    pub due_at: Option<i64>,
    pub remind_at: Option<i64>,
    /// open | done
    pub status: String,
    pub done_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
    /// Where an imported promise came from (file + message), used to skip re-imports.
    #[serde(default)]
    pub source_ref: String,
    /// Highest of the three group clocks below.
    pub hlc: String,
    /// title, notes, person, source, direction, due_at, source_ref
    #[serde(default)]
    pub hlc_content: String,
    /// status, done_at
    #[serde(default)]
    pub hlc_status: String,
    /// remind_at
    #[serde(default)]
    pub hlc_remind: String,
    pub deleted: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitmentInput {
    pub id: Option<String>,
    pub title: String,
    #[serde(default)]
    pub notes: String,
    #[serde(default)]
    pub person: String,
    #[serde(default = "default_source")]
    pub source: String,
    #[serde(default = "default_direction")]
    pub direction: String,
    pub due_at: Option<i64>,
    pub remind_at: Option<i64>,
    #[serde(default)]
    pub source_ref: String,
}
fn default_source() -> String {
    "manual".into()
}
fn default_direction() -> String {
    "i_owe".into()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Person {
    pub name: String,
    pub i_owe: i64,
    pub owed_to_me: i64,
}

const COLS: &str = "id, title, notes, person, source, direction, due_at, remind_at, status, done_at, \
                    created_at, updated_at, source_ref, hlc, hlc_content, hlc_status, hlc_remind, deleted";

fn row_to_commitment(r: &Row) -> rusqlite::Result<Commitment> {
    Ok(Commitment {
        id: r.get(0)?,
        title: r.get(1)?,
        notes: r.get(2)?,
        person: r.get(3)?,
        source: r.get(4)?,
        direction: r.get(5)?,
        due_at: r.get(6)?,
        remind_at: r.get(7)?,
        status: r.get(8)?,
        done_at: r.get(9)?,
        created_at: r.get(10)?,
        updated_at: r.get(11)?,
        source_ref: r.get(12)?,
        hlc: r.get(13)?,
        hlc_content: r.get(14)?,
        hlc_status: r.get(15)?,
        hlc_remind: r.get(16)?,
        deleted: r.get::<_, i64>(17)? != 0,
    })
}

type R<T> = Result<T, String>;
fn e<E: std::fmt::Display>(err: E) -> String {
    err.to_string()
}

// ---------------------------------------------------------------- migrations

const MIGRATIONS: &[&str] = &[
    // v1
    r#"
    CREATE TABLE commitments (
        rid         INTEGER PRIMARY KEY,           -- stable rowid, used by FTS
        id          TEXT NOT NULL UNIQUE,          -- global id (uuid), used by sync
        title       TEXT NOT NULL,
        notes       TEXT NOT NULL DEFAULT '',
        person      TEXT NOT NULL DEFAULT '',
        source      TEXT NOT NULL DEFAULT 'manual',
        direction   TEXT NOT NULL DEFAULT 'i_owe',
        due_at      INTEGER,
        remind_at   INTEGER,
        status      TEXT NOT NULL DEFAULT 'open',
        done_at     INTEGER,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL,
        source_ref  TEXT NOT NULL DEFAULT '',
        hlc         TEXT NOT NULL,
        hlc_content TEXT NOT NULL,
        hlc_status  TEXT NOT NULL,
        hlc_remind  TEXT NOT NULL,
        deleted     INTEGER NOT NULL DEFAULT 0,
        notified    INTEGER NOT NULL DEFAULT 0     -- local only, never synced
    );
    CREATE INDEX idx_due_reminders ON commitments(remind_at) WHERE deleted = 0 AND status = 'open' AND notified = 0;
    CREATE INDEX idx_open_due ON commitments(due_at) WHERE deleted = 0 AND status = 'open';
    CREATE INDEX idx_person ON commitments(person) WHERE deleted = 0;
    CREATE INDEX idx_source_ref ON commitments(source_ref) WHERE source_ref <> '';
    CREATE VIRTUAL TABLE commitments_fts USING fts5(
        title, notes, person,
        content = '', contentless_delete = 1,
        tokenize = 'unicode61 remove_diacritics 2', prefix = '2 3'
    );
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE outbox (seq INTEGER PRIMARY KEY, hlc TEXT NOT NULL, payload TEXT NOT NULL);
    CREATE TABLE sync_cursors (device TEXT PRIMARY KEY, last_file TEXT NOT NULL);
    "#,
    // v2: messages from Gmail / Telegram waiting to be checked for promises (local only, never synced)
    r#"
    CREATE TABLE inbox (id TEXT PRIMARY KEY, source TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE seen (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
    "#,
];

fn migrate(conn: &mut Connection) -> R<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).map_err(e)?;
    for (i, sql) in MIGRATIONS.iter().enumerate().skip(version as usize) {
        let tx = conn.transaction().map_err(e)?;
        tx.execute_batch(sql).map_err(e)?;
        tx.pragma_update(None, "user_version", (i + 1) as i64).map_err(e)?;
        tx.commit().map_err(e)?;
    }
    Ok(())
}

// ---------------------------------------------------------------- Db

pub struct Db {
    conn: Connection,
    pub device: String,
    hlc: Hlc,
    /// Added to the wall clock; only the tests change it (to simulate a device whose clock is wrong).
    clock_skew_ms: i64,
}

impl Db {
    /// Opens (or creates) the encrypted database. Fails if the key is wrong or the file
    /// is not an Ora database.
    pub fn open(path: &Path, key: &[u8; 32]) -> R<Self> {
        let conn = Connection::open(path).map_err(e)?;
        // Raw key (hex blob), so SQLCipher skips its password KDF: the key is already random.
        conn.execute_batch(&format!("PRAGMA key = \"x'{}'\";", hex::encode(key))).map_err(e)?;
        // The first real read is where a wrong key shows up.
        conn.query_row("SELECT count(*) FROM sqlite_master", [], |r| r.get::<_, i64>(0))
            .map_err(|_| "Cannot open the database: wrong key or not an Ora database".to_string())?;
        Self::init(conn)
    }

    #[allow(dead_code)] // used by the tests
    pub fn open_in_memory() -> R<Self> {
        Self::init(Connection::open_in_memory().map_err(e)?)
    }

    fn init(mut conn: Connection) -> R<Self> {
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA secure_delete = ON;
             PRAGMA busy_timeout = 3000;",
        )
        .map_err(e)?;
        migrate(&mut conn)?;
        let device: String = match conn
            .query_row("SELECT value FROM settings WHERE key='device_id'", [], |r| r.get(0))
            .optional()
            .map_err(e)?
        {
            Some(d) => d,
            None => {
                let d = uuid::Uuid::new_v4().simple().to_string()[..8].to_string();
                conn.execute("INSERT INTO settings(key, value) VALUES ('device_id', ?1)", [&d]).map_err(e)?;
                d
            }
        };
        let mut hlc = Hlc::new(&device);
        if let Some(max) = conn
            .query_row("SELECT max(hlc) FROM commitments", [], |r| r.get::<_, Option<String>>(0))
            .map_err(e)?
        {
            hlc.observe(&max);
        }
        Ok(Self { conn, device, hlc, clock_skew_ms: 0 })
    }

    #[allow(dead_code)] // used by the tests
    pub fn set_clock_skew(&mut self, ms: i64) {
        self.clock_skew_ms = ms;
    }

    fn tick(&mut self) -> String {
        self.hlc.tick_at(now_ms() + self.clock_skew_ms)
    }

    // ------------------------------------------------ settings

    pub fn get_setting(&self, key: &str) -> R<Option<String>> {
        self.conn
            .query_row("SELECT value FROM settings WHERE key=?1", [key], |r| r.get(0))
            .optional()
            .map_err(e)
    }

    pub fn set_setting(&self, key: &str, value: &str) -> R<()> {
        self.conn
            .execute(
                "INSERT INTO settings(key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![key, value],
            )
            .map(|_| ())
            .map_err(e)
    }

    pub fn all_settings(&self) -> R<Vec<(String, String)>> {
        let mut st = self.conn.prepare("SELECT key, value FROM settings ORDER BY key").map_err(e)?;
        let rows = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).map_err(e)?;
        rows.collect::<Result<_, _>>().map_err(e)
    }

    // ------------------------------------------------ reads

    pub fn get(&self, id: &str) -> R<Option<Commitment>> {
        self.conn
            .query_row(&format!("SELECT {COLS} FROM commitments WHERE id=?1"), [id], row_to_commitment)
            .optional()
            .map_err(e)
    }

    /// status: "open" | "done" | "all". Sorted by due date, items without a date last.
    pub fn list(&self, status: &str) -> R<Vec<Commitment>> {
        let sql = format!(
            "SELECT {COLS} FROM commitments
             WHERE deleted = 0 AND (?1 = 'all' OR status = ?1)
             ORDER BY status = 'done', due_at IS NULL, due_at, created_at DESC"
        );
        let mut st = self.conn.prepare(&sql).map_err(e)?;
        let rows = st.query_map([status], row_to_commitment).map_err(e)?;
        rows.collect::<Result<_, _>>().map_err(e)
    }

    /// Full-text search, prefix match on every word, best matches first.
    pub fn search(&self, q: &str) -> R<Vec<Commitment>> {
        let fts = fts_query(q);
        if fts.is_empty() {
            return Ok(vec![]);
        }
        let sql = format!(
            "SELECT {cols} FROM commitments_fts f JOIN commitments c ON c.rid = f.rowid
             WHERE commitments_fts MATCH ?1 AND c.deleted = 0
             ORDER BY c.status = 'done', bm25(commitments_fts, 10.0, 2.0, 5.0)
             LIMIT 100",
            cols = COLS.split(", ").map(|c| format!("c.{}", c.trim())).collect::<Vec<_>>().join(", ")
        );
        let mut st = self.conn.prepare(&sql).map_err(e)?;
        let rows = st.query_map([fts], row_to_commitment).map_err(e)?;
        rows.collect::<Result<_, _>>().map_err(e)
    }

    pub fn people(&self) -> R<Vec<Person>> {
        let mut st = self
            .conn
            .prepare(
                "SELECT person,
                        sum(direction = 'i_owe' AND status = 'open'),
                        sum(direction = 'owed_to_me' AND status = 'open')
                 FROM commitments WHERE deleted = 0 AND person <> ''
                 GROUP BY person COLLATE NOCASE ORDER BY person COLLATE NOCASE",
            )
            .map_err(e)?;
        let rows = st
            .query_map([], |r| Ok(Person { name: r.get(0)?, i_owe: r.get(1)?, owed_to_me: r.get(2)? }))
            .map_err(e)?;
        rows.collect::<Result<_, _>>().map_err(e)
    }

    pub fn has_source_ref(&self, source_ref: &str) -> R<bool> {
        if source_ref.is_empty() {
            return Ok(false);
        }
        self.conn
            .query_row("SELECT count(*) > 0 FROM commitments WHERE source_ref = ?1", [source_ref], |r| r.get(0))
            .map_err(e)
    }

    // ------------------------------------------------ writing rows

    /// `shown_before`: a row inserted here for the first time whose reminder is older than this
    /// counts as already shown. Local writes pass 0 (never); rows pulled from another device pass
    /// "10 minutes ago", so pairing doesn't fire a burst of old reminders.
    fn write_row(&self, c: &Commitment, reset_notified: bool, shown_before: i64) -> R<()> {
        self.conn
            .execute(
                "INSERT INTO commitments (id, title, notes, person, source, direction, due_at, remind_at,
                                          status, done_at, created_at, updated_at, source_ref,
                                          hlc, hlc_content, hlc_status, hlc_remind, deleted, notified)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18,
                         CASE WHEN ?8 IS NOT NULL AND ?8 < ?20 THEN 1 ELSE 0 END)
                 ON CONFLICT(id) DO UPDATE SET
                    title = excluded.title, notes = excluded.notes, person = excluded.person,
                    source = excluded.source, direction = excluded.direction, due_at = excluded.due_at,
                    remind_at = excluded.remind_at, status = excluded.status, done_at = excluded.done_at,
                    updated_at = excluded.updated_at, source_ref = excluded.source_ref,
                    hlc = excluded.hlc, hlc_content = excluded.hlc_content, hlc_status = excluded.hlc_status,
                    hlc_remind = excluded.hlc_remind, deleted = excluded.deleted,
                    notified = CASE WHEN ?19 THEN 0 ELSE commitments.notified END",
                params![
                    c.id,
                    c.title,
                    c.notes,
                    c.person,
                    c.source,
                    c.direction,
                    c.due_at,
                    c.remind_at,
                    c.status,
                    c.done_at,
                    c.created_at,
                    c.updated_at,
                    c.source_ref,
                    c.hlc,
                    c.hlc_content,
                    c.hlc_status,
                    c.hlc_remind,
                    c.deleted as i64,
                    reset_notified,
                    shown_before
                ],
            )
            .map_err(e)?;
        self.reindex(&c.id)
    }

    /// Keep the FTS index in step with the row; tombstones are removed from the index.
    fn reindex(&self, id: &str) -> R<()> {
        let (rid, title, notes, person, deleted): (i64, String, String, String, bool) = self
            .conn
            .query_row("SELECT rid, title, notes, person, deleted FROM commitments WHERE id=?1", [id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get::<_, i64>(4)? != 0))
            })
            .map_err(e)?;
        self.conn.execute("DELETE FROM commitments_fts WHERE rowid=?1", [rid]).map_err(e)?;
        if !deleted {
            self.conn
                .execute(
                    "INSERT INTO commitments_fts(rowid, title, notes, person) VALUES (?1, ?2, ?3, ?4)",
                    params![rid, title, notes, person],
                )
                .map_err(e)?;
        }
        Ok(())
    }

    fn enqueue(&self, c: &Commitment) -> R<()> {
        let payload = serde_json::to_string(c).map_err(e)?;
        // One pending row per promise: the newest full row replaces older unsent versions, so the
        // outbox stays small while sync is off, and the text of a deleted promise is not kept
        // here waiting to be uploaded (its tombstone replaces it).
        self.conn
            .execute("DELETE FROM outbox WHERE json_extract(payload, '$.id') = ?1", [&c.id])
            .map_err(e)?;
        self.conn
            .execute("INSERT INTO outbox(hlc, payload) VALUES (?1, ?2)", params![c.hlc, payload])
            .map(|_| ())
            .map_err(e)
    }

    /// Stamp a local change: only the field groups that actually changed get the new clock,
    /// so an edit on one device and "done" on another don't overwrite each other.
    fn commit_local(&mut self, mut c: Commitment, old: Option<&Commitment>) -> R<Commitment> {
        let t = self.tick();
        match old {
            None => {
                c.hlc_content = t.clone();
                c.hlc_status = t.clone();
                c.hlc_remind = t.clone();
            }
            Some(o) => {
                if !same_content(&c, o) {
                    c.hlc_content = t.clone();
                }
                if c.status != o.status || c.done_at != o.done_at {
                    c.hlc_status = t.clone();
                }
                if c.remind_at != o.remind_at {
                    c.hlc_remind = t.clone();
                }
            }
        }
        c.hlc = t;
        c.updated_at = now_ms();
        let reset = old.map(|o| o.remind_at != c.remind_at).unwrap_or(true);
        let tx = self.conn.unchecked_transaction().map_err(e)?;
        self.write_row(&c, reset, 0)?;
        self.enqueue(&c)?;
        tx.commit().map_err(e)?;
        Ok(c)
    }

    pub fn upsert(&mut self, input: CommitmentInput) -> R<Commitment> {
        let title = input.title.trim().to_string();
        if title.is_empty() {
            return Err("A promise needs some text".into());
        }
        if !matches!(input.direction.as_str(), "i_owe" | "owed_to_me") {
            return Err("direction must be i_owe or owed_to_me".into());
        }
        let now = now_ms();
        let existing = match &input.id {
            Some(id) => self.get(id)?.filter(|c| !c.deleted),
            None => None,
        };
        if input.id.is_some() && existing.is_none() {
            return Err("That promise was deleted (maybe on another device)".into());
        }
        let c = Commitment {
            id: input.id.clone().unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
            title,
            notes: input.notes.trim().to_string(),
            person: input.person.trim().to_string(),
            source: input.source,
            direction: input.direction,
            due_at: input.due_at,
            remind_at: input.remind_at,
            status: existing.as_ref().map(|o| o.status.clone()).unwrap_or_else(|| "open".into()),
            done_at: existing.as_ref().and_then(|o| o.done_at),
            created_at: existing.as_ref().map(|o| o.created_at).unwrap_or(now),
            updated_at: now,
            source_ref: input.source_ref,
            hlc: String::new(),
            hlc_content: existing.as_ref().map(|o| o.hlc_content.clone()).unwrap_or_default(),
            hlc_status: existing.as_ref().map(|o| o.hlc_status.clone()).unwrap_or_default(),
            hlc_remind: existing.as_ref().map(|o| o.hlc_remind.clone()).unwrap_or_default(),
            deleted: false,
        };
        self.commit_local(c, existing.as_ref())
    }

    fn live(&self, id: &str) -> R<Commitment> {
        self.get(id)?.filter(|c| !c.deleted).ok_or_else(|| "That promise no longer exists".to_string())
    }

    pub fn set_done(&mut self, id: &str, done: bool) -> R<Commitment> {
        let old = self.live(id)?;
        let mut c = old.clone();
        c.status = if done { "done".into() } else { "open".into() };
        c.done_at = if done { Some(now_ms()) } else { None };
        self.commit_local(c, Some(&old))
    }

    pub fn snooze(&mut self, id: &str, minutes: i64) -> R<Commitment> {
        let old = self.live(id)?;
        let mut c = old.clone();
        c.remind_at = Some(now_ms() + minutes * 60_000);
        self.commit_local(c, Some(&old))
    }

    /// Delete = a tombstone that syncs; the text itself is wiped (secure_delete overwrites it).
    pub fn delete(&mut self, id: &str) -> R<()> {
        let old = self.live(id)?;
        let mut c = old.clone();
        wipe(&mut c);
        let t = self.tick();
        c.hlc = t.clone();
        c.hlc_content = t.clone();
        c.hlc_status = t.clone();
        c.hlc_remind = t;
        c.updated_at = now_ms();
        let tx = self.conn.unchecked_transaction().map_err(e)?;
        self.write_row(&c, false, 0)?;
        self.enqueue(&c)?;
        tx.commit().map_err(e)?;
        Ok(())
    }

    fn delete_where(&mut self, sql_where: &str, arg: &str) -> R<usize> {
        let ids: Vec<String> = {
            let mut st = self
                .conn
                .prepare(&format!("SELECT id FROM commitments WHERE deleted = 0 AND {sql_where}"))
                .map_err(e)?;
            let rows = st.query_map([arg], |r| r.get(0)).map_err(e)?;
            rows.collect::<Result<_, _>>().map_err(e)?
        };
        for id in &ids {
            self.delete(id)?;
        }
        Ok(ids.len())
    }

    pub fn delete_person(&mut self, person: &str) -> R<usize> {
        self.delete_where("person = ?1 COLLATE NOCASE", person)
    }

    pub fn delete_everything(&mut self) -> R<usize> {
        let n = self.delete_where("?1 = ?1", "")?;
        self.conn.execute_batch("DELETE FROM inbox; DELETE FROM seen;").map_err(e)?;
        self.conn.execute_batch("VACUUM").map_err(e)?;
        Ok(n)
    }

    // ------------------------------------------------ inbox (Gmail / Telegram messages to check)

    /// Queues a message unless this id was seen before. Returns true if it is new.
    pub fn inbox_add(&self, id: &str, source: &str, body: &str) -> R<bool> {
        let now = now_ms();
        let fresh = self.conn.execute("INSERT OR IGNORE INTO seen(id, at) VALUES (?1, ?2)", params![id, now]).map_err(e)? == 1;
        if fresh {
            self.conn
                .execute("INSERT OR IGNORE INTO inbox(id, source, body, at) VALUES (?1, ?2, ?3, ?4)", params![id, source, body, now])
                .map_err(e)?;
        }
        // seen ids are only needed for as long as the providers might send them again
        self.conn.execute("DELETE FROM seen WHERE at < ?1", [now - 60 * 86_400_000]).map_err(e)?;
        Ok(fresh)
    }

    pub fn was_seen(&self, id: &str) -> R<bool> {
        self.conn.query_row("SELECT count(*) FROM seen WHERE id = ?1", [id], |r| r.get::<_, i64>(0)).map(|n| n > 0).map_err(e)
    }

    /// (id, source, body json, queued at), oldest first.
    pub fn inbox(&self) -> R<Vec<(String, String, String, i64)>> {
        let mut st = self.conn.prepare("SELECT id, source, body, at FROM inbox ORDER BY at, id").map_err(e)?;
        let rows = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).map_err(e)?;
        rows.collect::<Result<_, _>>().map_err(e)
    }

    pub fn inbox_remove(&self, ids: &[String]) -> R<usize> {
        let mut n = 0;
        for id in ids {
            n += self.conn.execute("DELETE FROM inbox WHERE id = ?1", [id]).map_err(e)?;
        }
        Ok(n)
    }

    /// Drops queued messages of one source (on disconnect).
    /// Drops queued messages whose id starts with `prefix` ("tg:" bot, "tgu:" account).
    pub fn inbox_clear_prefix(&self, prefix: &str) -> R<()> {
        self.conn.execute("DELETE FROM inbox WHERE substr(id, 1, length(?1)) = ?1", [prefix]).map(|_| ()).map_err(e)
    }

    pub fn inbox_clear(&self, source: &str) -> R<()> {
        self.conn.execute("DELETE FROM inbox WHERE source = ?1", [source]).map(|_| ()).map_err(e)
    }

    // ------------------------------------------------ reminders

    /// Open promises whose reminder time has passed and that this device hasn't announced yet.
    /// Marks them announced in the same step.
    pub fn take_due_reminders(&self, now: i64) -> R<Vec<Commitment>> {
        let mut st = self
            .conn
            .prepare(&format!(
                "SELECT {COLS} FROM commitments
                 WHERE deleted = 0 AND status = 'open' AND notified = 0 AND remind_at <= ?1
                 ORDER BY remind_at"
            ))
            .map_err(e)?;
        let due: Vec<Commitment> =
            st.query_map([now], row_to_commitment).map_err(e)?.collect::<Result<_, _>>().map_err(e)?;
        for c in &due {
            self.conn.execute("UPDATE commitments SET notified = 1 WHERE id=?1", [&c.id]).map_err(e)?;
        }
        Ok(due)
    }

    pub fn next_reminder_at(&self) -> R<Option<i64>> {
        self.conn
            .query_row(
                "SELECT min(remind_at) FROM commitments WHERE deleted = 0 AND status = 'open' AND notified = 0",
                [],
                |r| r.get(0),
            )
            .map_err(e)
    }

    // ------------------------------------------------ sync plumbing

    pub fn outbox(&self) -> R<Vec<(i64, String, String)>> {
        let mut st = self.conn.prepare("SELECT seq, hlc, payload FROM outbox ORDER BY seq").map_err(e)?;
        let rows = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).map_err(e)?;
        rows.collect::<Result<_, _>>().map_err(e)
    }

    pub fn clear_outbox_upto(&self, seq: i64) -> R<()> {
        self.conn.execute("DELETE FROM outbox WHERE seq <= ?1", [seq]).map(|_| ()).map_err(e)
    }

    /// After joining a sync group (new key), re-send every row so the other devices get our
    /// history encrypted with the new key.
    pub fn requeue_all(&self) -> R<usize> {
        let mut st = self.conn.prepare(&format!("SELECT {COLS} FROM commitments")).map_err(e)?;
        let rows: Vec<Commitment> =
            st.query_map([], row_to_commitment).map_err(e)?.collect::<Result<_, _>>().map_err(e)?;
        self.conn.execute("DELETE FROM outbox", []).map_err(e)?;
        for c in &rows {
            self.enqueue(c)?;
        }
        Ok(rows.len())
    }

    pub fn set_cursor(&self, device: &str, last: &str) -> R<()> {
        self.conn
            .execute(
                "INSERT INTO sync_cursors(device, last_file) VALUES (?1, ?2)
                 ON CONFLICT(device) DO UPDATE SET last_file = excluded.last_file",
                params![device, last],
            )
            .map(|_| ())
            .map_err(e)
    }

    pub fn cursors(&self) -> R<std::collections::HashMap<String, String>> {
        let mut st = self.conn.prepare("SELECT device, last_file FROM sync_cursors").map_err(e)?;
        let rows = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).map_err(e)?;
        rows.collect::<Result<_, _>>().map_err(e)
    }

    pub fn reset_cursors(&self) -> R<()> {
        self.conn.execute("DELETE FROM sync_cursors", []).map(|_| ()).map_err(e)
    }

    /// Merge a row from another device. Returns true if anything changed here.
    ///
    /// Rules (DESIGN.md, "Conflicts"):
    /// 1. A tombstone always wins and stays deleted (delete beats a concurrent edit).
    /// 2. Otherwise each field group takes the side with the higher HLC, independently:
    ///    so "done" on one device and a text edit on another both survive.
    pub fn apply_remote(&mut self, r: &Commitment) -> R<bool> {
        for h in [&r.hlc, &r.hlc_content, &r.hlc_status, &r.hlc_remind] {
            self.hlc.observe(h);
        }
        let Some(local) = self.get(&r.id)? else {
            let tx = self.conn.unchecked_transaction().map_err(e)?;
            self.write_row(r, true, now_ms() - 10 * 60_000)?;
            tx.commit().map_err(e)?;
            return Ok(true);
        };
        if local.deleted {
            return Ok(false);
        }
        let mut m = local.clone();
        if r.deleted {
            m = r.clone();
            wipe(&mut m);
        } else {
            if r.hlc_content > local.hlc_content {
                m.title = r.title.clone();
                m.notes = r.notes.clone();
                m.person = r.person.clone();
                m.source = r.source.clone();
                m.direction = r.direction.clone();
                m.due_at = r.due_at;
                m.source_ref = r.source_ref.clone();
                m.hlc_content = r.hlc_content.clone();
            }
            if r.hlc_status > local.hlc_status {
                m.status = r.status.clone();
                m.done_at = r.done_at;
                m.hlc_status = r.hlc_status.clone();
            }
            if r.hlc_remind > local.hlc_remind {
                m.remind_at = r.remind_at;
                m.hlc_remind = r.hlc_remind.clone();
            }
            m.hlc = [&m.hlc_content, &m.hlc_status, &m.hlc_remind].into_iter().max().cloned().unwrap_or_default();
        }
        if m == local {
            return Ok(false);
        }
        m.updated_at = m.updated_at.max(r.updated_at);
        let tx = self.conn.unchecked_transaction().map_err(e)?;
        self.write_row(&m, m.remind_at != local.remind_at, 0)?;
        tx.commit().map_err(e)?;
        Ok(true)
    }

    pub fn count_open(&self) -> R<i64> {
        self.conn
            .query_row("SELECT count(*) FROM commitments WHERE deleted = 0 AND status = 'open'", [], |r| r.get(0))
            .map_err(e)
    }
}

fn same_content(a: &Commitment, b: &Commitment) -> bool {
    a.title == b.title
        && a.notes == b.notes
        && a.person == b.person
        && a.source == b.source
        && a.direction == b.direction
        && a.due_at == b.due_at
        && a.source_ref == b.source_ref
}

fn wipe(c: &mut Commitment) {
    c.title = String::new();
    c.notes = String::new();
    c.person = String::new();
    c.source_ref = String::new();
    c.due_at = None;
    c.remind_at = None;
    c.deleted = true;
}

/// Turn user text into a safe FTS5 query: every word becomes a quoted prefix term.
pub fn fts_query(q: &str) -> String {
    q.split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .map(|w| format!("\"{}\"*", w.to_lowercase()))
        .collect::<Vec<_>>()
        .join(" ")
}

// ---------------------------------------------------------------- tests

#[cfg(test)]
pub mod tests {
    use super::*;

    pub fn input(title: &str, person: &str) -> CommitmentInput {
        CommitmentInput {
            id: None,
            title: title.into(),
            notes: String::new(),
            person: person.into(),
            source: "manual".into(),
            direction: "i_owe".into(),
            due_at: None,
            remind_at: None,
            source_ref: String::new(),
        }
    }

    #[test]
    fn hlc_is_monotonic_and_sortable() {
        let mut h = Hlc::new("aaaa");
        let a = h.tick_at(1000);
        let b = h.tick_at(1000);
        let c = h.tick_at(999); // clock went backwards
        let d = h.tick_at(2000);
        assert!(a < b && b < c && c < d, "{a} {b} {c} {d}");
        h.observe(&Hlc::format(5000, 7, "bbbb"));
        assert!(h.tick_at(100) > Hlc::format(5000, 7, "bbbb"));
    }

    #[test]
    fn database_file_is_encrypted_and_needs_the_key() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ora.db");
        let key = [7u8; 32];
        {
            let mut db = Db::open(&path, &key).unwrap();
            db.upsert(input("Send the deck to Yash", "Yash")).unwrap();
            db.conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);").unwrap();
        }
        let bytes = std::fs::read(&path).unwrap();
        assert!(!bytes.starts_with(b"SQLite format 3"), "plain SQLite header found");
        assert!(!String::from_utf8_lossy(&bytes).contains("Yash"), "plaintext found in the file");
        assert!(Db::open(&path, &[8u8; 32]).is_err(), "wrong key must fail");
        let db = Db::open(&path, &key).unwrap();
        assert_eq!(db.list("open").unwrap()[0].person, "Yash");
    }

    #[test]
    fn search_finds_prefixes_and_forgets_deleted() {
        let mut db = Db::open_in_memory().unwrap();
        let c = db.upsert(input("Send Yash the pitch deck", "Yash")).unwrap();
        db.upsert(input("Reply to Srushti", "Srushti")).unwrap();
        assert_eq!(db.search("pit").unwrap().len(), 1);
        assert_eq!(db.search("yash deck").unwrap()[0].id, c.id);
        assert_eq!(db.search("\"; DROP TABLE x --").unwrap().len(), 0);
        db.delete(&c.id).unwrap();
        assert!(db.search("pitch").unwrap().is_empty());
        let tomb = db.get(&c.id).unwrap().unwrap();
        assert!(tomb.deleted && tomb.title.is_empty());
    }

    #[test]
    fn open_list_is_sorted_by_due_date_with_undated_last() {
        let mut db = Db::open_in_memory().unwrap();
        let mut a = input("later", "");
        a.due_at = Some(3_000);
        let mut b = input("sooner", "");
        b.due_at = Some(1_000);
        db.upsert(input("no date", "")).unwrap();
        db.upsert(a).unwrap();
        db.upsert(b).unwrap();
        let titles: Vec<String> = db.list("open").unwrap().into_iter().map(|c| c.title).collect();
        assert_eq!(titles, ["Sooner", "Later", "No date"].map(|s| s.to_lowercase()));
    }

    #[test]
    fn reminders_fire_once_and_snooze_rearms() {
        let mut db = Db::open_in_memory().unwrap();
        let mut i = input("Call mom", "");
        i.remind_at = Some(1_000);
        let c = db.upsert(i).unwrap();
        assert_eq!(db.take_due_reminders(2_000).unwrap().len(), 1);
        assert_eq!(db.take_due_reminders(3_000).unwrap().len(), 0);
        db.snooze(&c.id, 0).unwrap();
        assert_eq!(db.take_due_reminders(now_ms() + 1).unwrap().len(), 1);
        db.set_done(&c.id, true).unwrap();
        db.snooze(&c.id, 0).unwrap();
        assert_eq!(db.take_due_reminders(now_ms() + 1).unwrap().len(), 0, "done items don't remind");
    }

    #[test]
    fn import_refs_are_remembered() {
        let mut db = Db::open_in_memory().unwrap();
        let mut i = input("Send the deck", "Yash");
        i.source_ref = "chat.txt#12".into();
        db.upsert(i).unwrap();
        assert!(db.has_source_ref("chat.txt#12").unwrap());
        assert!(!db.has_source_ref("chat.txt#13").unwrap());
    }

    #[test]
    fn delete_person_removes_all_their_items() {
        let mut db = Db::open_in_memory().unwrap();
        db.upsert(input("A", "Srushti")).unwrap();
        db.upsert(input("B", "srushti")).unwrap();
        db.upsert(input("C", "Yash")).unwrap();
        assert_eq!(db.delete_person("SRUSHTI").unwrap(), 2);
        assert_eq!(db.list("all").unwrap().len(), 1);
    }

    // ------------------------------------------------ conflict rules (see DESIGN.md)

    fn edit(db: &mut Db, id: &str, title: &str) -> Commitment {
        let mut i = input(title, "");
        i.id = Some(id.into());
        db.upsert(i).unwrap()
    }

    /// Two devices that both start from the same row.
    fn pair_with_row() -> (Db, Db, Commitment) {
        let mut a = Db::open_in_memory().unwrap();
        let mut b = Db::open_in_memory().unwrap();
        let c = a.upsert(input("Book dinner for Friday", "")).unwrap();
        assert!(b.apply_remote(&c).unwrap());
        (a, b, c)
    }

    #[test]
    fn later_edit_wins_and_stale_copies_are_ignored() {
        let (mut a, mut b, c) = pair_with_row();
        let newer = edit(&mut b, &c.id, "Book dinner for Saturday");
        assert!(newer.hlc > c.hlc);
        assert!(a.apply_remote(&newer).unwrap());
        assert!(!b.apply_remote(&c).unwrap());
        assert_eq!(a.get(&c.id).unwrap().unwrap().title, "Book dinner for Saturday");
    }

    #[test]
    fn concurrent_edits_converge_both_ways() {
        let (mut a, mut b, c) = pair_with_row();
        let ea = edit(&mut a, &c.id, "Edit from A");
        let eb = edit(&mut b, &c.id, "Edit from B");
        a.apply_remote(&eb).unwrap();
        b.apply_remote(&ea).unwrap();
        let (ra, rb) = (a.get(&c.id).unwrap().unwrap(), b.get(&c.id).unwrap().unwrap());
        assert_eq!(ra.title, rb.title, "both devices must end with the same text");
        assert_eq!(ra.hlc_content, rb.hlc_content);
    }

    #[test]
    fn done_and_a_concurrent_text_edit_both_survive() {
        let (mut a, mut b, c) = pair_with_row();
        let done = a.set_done(&c.id, true).unwrap();
        let edited = edit(&mut b, &c.id, "Book dinner for 6 people");
        a.apply_remote(&edited).unwrap();
        b.apply_remote(&done).unwrap();
        for db in [&a, &b] {
            let r = db.get(&c.id).unwrap().unwrap();
            assert_eq!(r.status, "done");
            assert_eq!(r.title, "Book dinner for 6 people");
        }
    }

    #[test]
    fn delete_beats_a_concurrent_edit() {
        let (mut a, mut b, c) = pair_with_row();
        a.delete(&c.id).unwrap();
        let tomb = a.get(&c.id).unwrap().unwrap();
        // B edits "later" by the clock, but the delete still wins on both sides.
        b.set_clock_skew(60_000);
        let edited = edit(&mut b, &c.id, "Edited after the delete");
        assert!(!a.apply_remote(&edited).unwrap());
        assert!(b.apply_remote(&tomb).unwrap());
        for db in [&a, &b] {
            let r = db.get(&c.id).unwrap().unwrap();
            assert!(r.deleted && r.title.is_empty());
        }
        assert!(b.upsert(CommitmentInput { id: Some(c.id.clone()), ..input("x", "") }).is_err());
    }

    #[test]
    fn a_slow_clock_still_orders_edits_after_what_it_has_seen() {
        let (mut a, mut b, c) = pair_with_row();
        // B's clock is 10 minutes behind. A edits; B sees it and then edits.
        b.set_clock_skew(-10 * 60_000);
        let ea = edit(&mut a, &c.id, "A's edit");
        b.apply_remote(&ea).unwrap();
        let eb = edit(&mut b, &c.id, "B's later edit");
        assert!(eb.hlc_content > ea.hlc_content, "HLC must order B's edit after A's");
        a.apply_remote(&eb).unwrap();
        assert_eq!(a.get(&c.id).unwrap().unwrap().title, "B's later edit");
    }

    #[test]
    fn snoozes_merge_by_latest_clock() {
        let (mut a, mut b, c) = pair_with_row();
        let sa = a.snooze(&c.id, 60).unwrap();
        let sb = b.snooze(&c.id, 120).unwrap();
        a.apply_remote(&sb).unwrap();
        b.apply_remote(&sa).unwrap();
        assert_eq!(a.get(&c.id).unwrap().unwrap().remind_at, b.get(&c.id).unwrap().unwrap().remind_at);
    }

    #[test]
    fn inbox_queues_each_message_once() {
        let db = Db::open_in_memory().unwrap();
        assert!(db.inbox_add("gmail:1", "gmail", "{}").unwrap());
        assert!(!db.inbox_add("gmail:1", "gmail", "{}").unwrap());
        assert!(db.inbox_add("tg:1:2", "telegram", "{}").unwrap());
        assert_eq!(db.inbox().unwrap().len(), 2);
        db.inbox_remove(&["gmail:1".into()]).unwrap();
        // dismissed, and still never queued again
        assert!(!db.inbox_add("gmail:1", "gmail", "{}").unwrap());
        assert!(db.was_seen("gmail:1").unwrap());
        db.inbox_clear("telegram").unwrap();
        assert!(db.inbox().unwrap().is_empty());
    }

    #[test]
    fn v1_database_migrates_to_v2_and_keeps_its_rows() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(MIGRATIONS[0]).unwrap();
        conn.pragma_update(None, "user_version", 1).unwrap();
        conn.execute(
            "INSERT INTO commitments (id, title, created_at, updated_at, hlc, hlc_content, hlc_status, hlc_remind)
             VALUES ('old1', 'Send the deck', 1, 1, 'h', 'h', 'h', 'h')",
            [],
        )
        .unwrap();
        let db = Db::init(conn).unwrap();
        let v: i64 = db.conn.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        assert_eq!(v as usize, MIGRATIONS.len());
        assert_eq!(db.get("old1").unwrap().unwrap().title, "Send the deck");
        assert!(db.inbox_add("gmail:1", "gmail", "{}").unwrap());
    }
}
