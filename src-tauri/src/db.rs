//! Local store: SQLite is the source of truth on this device.
//!
//! * WAL mode, foreign keys, `secure_delete` so deleted text is overwritten on disk.
//! * Schema versioned with `PRAGMA user_version` (forward-only migrations).
//! * Full-text search with a contentless FTS5 table we maintain ourselves, so a
//!   deleted commitment leaves no searchable text behind.
//! * Every local write is stamped with a hybrid logical clock (HLC) and appended to
//!   an outbox; the sync engine encrypts the outbox and ships it to other devices.
//!   Remote rows are merged last-writer-wins by HLC. Deletes are tombstones.

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

// ---------------------------------------------------------------- HLC

/// Hybrid logical clock: wall-clock milliseconds + a counter + the device id.
/// Formatted so plain string comparison gives the causal order.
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

    /// Timestamp for a local event.
    pub fn tick(&mut self) -> String {
        self.tick_at(now_ms())
    }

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
    /// manual | gmail | whatsapp | outlook | slack | calendar | ring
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
    pub hlc: String,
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
}
fn default_source() -> String { "manual".into() }
fn default_direction() -> String { "i_owe".into() }

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Connection_ {
    pub source: String,
    pub label: String,
    /// active | paused | off
    pub state: String,
    pub item_count: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Person {
    pub name: String,
    pub i_owe: i64,
    pub owed_to_me: i64,
}

const COLS: &str = "id, title, notes, person, source, direction, due_at, remind_at, status, done_at, created_at, updated_at, hlc, deleted";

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
        hlc: r.get(12)?,
        deleted: r.get::<_, i64>(13)? != 0,
    })
}

type R<T> = Result<T, String>;
fn e<E: std::fmt::Display>(err: E) -> String { err.to_string() }

// ---------------------------------------------------------------- migrations

const MIGRATIONS: &[&str] = &[
    // v1
    r#"
    CREATE TABLE commitments (
        rid        INTEGER PRIMARY KEY,           -- stable rowid, used by FTS
        id         TEXT NOT NULL UNIQUE,          -- global id (uuid), used by sync
        title      TEXT NOT NULL,
        notes      TEXT NOT NULL DEFAULT '',
        person     TEXT NOT NULL DEFAULT '',
        source     TEXT NOT NULL DEFAULT 'manual',
        direction  TEXT NOT NULL DEFAULT 'i_owe',
        due_at     INTEGER,
        remind_at  INTEGER,
        status     TEXT NOT NULL DEFAULT 'open',
        done_at    INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        hlc        TEXT NOT NULL,
        deleted    INTEGER NOT NULL DEFAULT 0,
        notified   INTEGER NOT NULL DEFAULT 0     -- local only, never synced
    );
    CREATE INDEX idx_due_reminders ON commitments(remind_at) WHERE deleted = 0 AND status = 'open' AND notified = 0;
    CREATE INDEX idx_person ON commitments(person) WHERE deleted = 0;
    CREATE VIRTUAL TABLE commitments_fts USING fts5(
        title, notes, person,
        content = '', contentless_delete = 1,
        tokenize = 'unicode61 remove_diacritics 2', prefix = '2 3'
    );
    CREATE TABLE connections (
        source TEXT PRIMARY KEY,
        label  TEXT NOT NULL,
        state  TEXT NOT NULL DEFAULT 'off'
    );
    INSERT INTO connections(source, label, state) VALUES
        ('gmail', 'Gmail', 'active'),
        ('whatsapp', 'WhatsApp', 'active'),
        ('ring', 'Ora ring', 'active'),
        ('outlook', 'Outlook', 'off'),
        ('slack', 'Slack', 'off'),
        ('calendar', 'Google Calendar', 'paused');
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE outbox (seq INTEGER PRIMARY KEY, hlc TEXT NOT NULL, payload TEXT NOT NULL);
    CREATE TABLE sync_cursors (device TEXT PRIMARY KEY, last_file TEXT NOT NULL);
    "#,
    // v2: Gmail connector remembers which messages it has already looked at
    r#"
    CREATE TABLE seen_messages (id TEXT PRIMARY KEY, seen_at INTEGER NOT NULL);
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
}

impl Db {
    pub fn open(path: &Path) -> R<Self> {
        let conn = Connection::open(path).map_err(e)?;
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
             PRAGMA foreign_keys = ON;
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
        Ok(Self { conn, device, hlc })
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

    /// status: "open" | "done" | "all"
    pub fn list(&self, status: &str) -> R<Vec<Commitment>> {
        let sql = format!(
            "SELECT {COLS} FROM commitments
             WHERE deleted = 0 AND (?1 = 'all' OR status = ?1)
             ORDER BY status = 'done', coalesce(due_at, remind_at, 9e15), created_at DESC"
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
            cols = COLS.split(", ").map(|c| format!("c.{c}")).collect::<Vec<_>>().join(", ")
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

    // ------------------------------------------------ local writes (stamped + queued for sync)

    fn write_row(&self, c: &Commitment, reset_notified: bool) -> R<()> {
        self.conn
            .execute(
                "INSERT INTO commitments (id, title, notes, person, source, direction, due_at, remind_at,
                                          status, done_at, created_at, updated_at, hlc, deleted)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
                 ON CONFLICT(id) DO UPDATE SET
                    title = excluded.title, notes = excluded.notes, person = excluded.person,
                    source = excluded.source, direction = excluded.direction, due_at = excluded.due_at,
                    remind_at = excluded.remind_at, status = excluded.status, done_at = excluded.done_at,
                    updated_at = excluded.updated_at, hlc = excluded.hlc, deleted = excluded.deleted,
                    notified = CASE WHEN ?15 THEN 0 ELSE commitments.notified END",
                params![
                    c.id, c.title, c.notes, c.person, c.source, c.direction, c.due_at, c.remind_at,
                    c.status, c.done_at, c.created_at, c.updated_at, c.hlc, c.deleted as i64, reset_notified
                ],
            )
            .map_err(e)?;
        self.reindex(&c.id)
    }

    /// Keep the FTS index in step with the row; tombstones are removed from the index.
    fn reindex(&self, id: &str) -> R<()> {
        let (rid, title, notes, person, deleted): (i64, String, String, String, bool) = self
            .conn
            .query_row(
                "SELECT rid, title, notes, person, deleted FROM commitments WHERE id=?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get::<_, i64>(4)? != 0)),
            )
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
        self.conn
            .execute("INSERT INTO outbox(hlc, payload) VALUES (?1, ?2)", params![c.hlc, payload])
            .map(|_| ())
            .map_err(e)
    }

    fn commit_local(&mut self, mut c: Commitment, reset_notified: bool) -> R<Commitment> {
        c.hlc = self.hlc.tick();
        c.updated_at = now_ms();
        let tx = self.conn.unchecked_transaction().map_err(e)?;
        self.write_row(&c, reset_notified)?;
        self.enqueue(&c)?;
        tx.commit().map_err(e)?;
        Ok(c)
    }

    pub fn upsert(&mut self, input: CommitmentInput) -> R<Commitment> {
        let title = input.title.trim().to_string();
        if title.is_empty() {
            return Err("A commitment needs a title".into());
        }
        if !matches!(input.direction.as_str(), "i_owe" | "owed_to_me") {
            return Err("direction must be i_owe or owed_to_me".into());
        }
        let now = now_ms();
        let existing = match &input.id {
            Some(id) => self.get(id)?,
            None => None,
        };
        let reset = existing.as_ref().map(|old| old.remind_at != input.remind_at).unwrap_or(true);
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
            hlc: String::new(),
            deleted: false,
        };
        self.commit_local(c, reset)
    }

    pub fn set_done(&mut self, id: &str, done: bool) -> R<Commitment> {
        let mut c = self.get(id)?.ok_or("Not found")?;
        c.status = if done { "done".into() } else { "open".into() };
        c.done_at = if done { Some(now_ms()) } else { None };
        self.commit_local(c, false)
    }

    pub fn snooze(&mut self, id: &str, minutes: i64) -> R<Commitment> {
        let mut c = self.get(id)?.ok_or("Not found")?;
        c.remind_at = Some(now_ms() + minutes * 60_000);
        self.commit_local(c, true)
    }

    /// Delete = tombstone that syncs; the text itself is wiped (secure_delete overwrites it on disk).
    pub fn delete(&mut self, id: &str) -> R<()> {
        let mut c = self.get(id)?.ok_or("Not found")?;
        c.title = String::new();
        c.notes = String::new();
        c.person = String::new();
        c.due_at = None;
        c.remind_at = None;
        c.deleted = true;
        self.commit_local(c, false)?;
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

    pub fn delete_source(&mut self, source: &str) -> R<usize> {
        self.delete_where("source = ?1", source)
    }

    pub fn delete_everything(&mut self) -> R<usize> {
        let n = self.delete_where("?1 = ?1", "")?;
        self.conn.execute_batch("VACUUM").map_err(e)?;
        Ok(n)
    }

    // ------------------------------------------------ reminders

    /// Open commitments whose reminder time has passed and that this device hasn't announced yet.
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

    // ------------------------------------------------ connections

    pub fn connections(&self) -> R<Vec<Connection_>> {
        let mut st = self
            .conn
            .prepare(
                "SELECT k.source, k.label, k.state,
                        (SELECT count(*) FROM commitments c WHERE c.source = k.source AND c.deleted = 0)
                 FROM connections k ORDER BY k.state = 'off', k.label",
            )
            .map_err(e)?;
        let rows = st
            .query_map([], |r| {
                Ok(Connection_ { source: r.get(0)?, label: r.get(1)?, state: r.get(2)?, item_count: r.get(3)? })
            })
            .map_err(e)?;
        rows.collect::<Result<_, _>>().map_err(e)
    }

    pub fn connection_state(&self, source: &str) -> R<Option<String>> {
        self.conn
            .query_row("SELECT state FROM connections WHERE source=?1", [source], |r| r.get(0))
            .optional()
            .map_err(e)
    }

    pub fn set_connection_state(&self, source: &str, state: &str) -> R<()> {
        if !matches!(state, "active" | "paused" | "off") {
            return Err("state must be active, paused or off".into());
        }
        let n = self
            .conn
            .execute("UPDATE connections SET state=?2 WHERE source=?1", params![source, state])
            .map_err(e)?;
        if n == 0 {
            return Err(format!("Unknown connection {source}"));
        }
        Ok(())
    }

    pub fn set_all_active_connections(&self, paused: bool) -> R<()> {
        let (from, to) = if paused { ("active", "paused") } else { ("paused", "active") };
        self.conn
            .execute("UPDATE connections SET state=?2 WHERE state=?1", params![from, to])
            .map(|_| ())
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

    pub fn cursor(&self, device: &str) -> R<String> {
        Ok(self
            .conn
            .query_row("SELECT last_file FROM sync_cursors WHERE device=?1", [device], |r| r.get(0))
            .optional()
            .map_err(e)?
            .unwrap_or_default())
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

    /// Merge a row from another device. Last writer (highest HLC) wins. Returns true if applied.
    pub fn apply_remote(&mut self, c: &Commitment) -> R<bool> {
        self.hlc.observe(&c.hlc);
        let existing: Option<(String, Option<i64>)> = self
            .conn
            .query_row("SELECT hlc, remind_at FROM commitments WHERE id=?1", [&c.id], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .optional()
            .map_err(e)?;
        let reset = match &existing {
            Some((h, _)) if h.as_str() >= c.hlc.as_str() => return Ok(false),
            Some((_, remind)) => *remind != c.remind_at,
            None => true,
        };
        let tx = self.conn.unchecked_transaction().map_err(e)?;
        self.write_row(c, reset)?;
        tx.commit().map_err(e)?;
        Ok(true)
    }

    /// Returns true the first time a message id is seen.
    pub fn mark_seen(&self, id: &str) -> R<bool> {
        self.conn
            .execute("INSERT OR IGNORE INTO seen_messages(id, seen_at) VALUES (?1, ?2)", params![id, now_ms()])
            .map(|n| n == 1)
            .map_err(e)
    }

    pub fn is_empty(&self) -> R<bool> {
        self.conn
            .query_row("SELECT count(*) = 0 FROM commitments", [], |r| r.get(0))
            .map_err(e)
    }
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
mod tests {
    use super::*;

    fn input(title: &str, person: &str) -> CommitmentInput {
        CommitmentInput {
            id: None,
            title: title.into(),
            notes: String::new(),
            person: person.into(),
            source: "manual".into(),
            direction: "i_owe".into(),
            due_at: None,
            remind_at: None,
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
    fn last_writer_wins_between_devices() {
        let mut a = Db::open_in_memory().unwrap();
        let mut b = Db::open_in_memory().unwrap();
        let c = a.upsert(input("Book dinner for Friday", "")).unwrap();
        assert!(b.apply_remote(&c).unwrap());
        // B edits after seeing A's version -> B's HLC is higher.
        let mut edit = input("Book dinner for Saturday", "");
        edit.id = Some(c.id.clone());
        let newer = b.upsert(edit).unwrap();
        assert!(newer.hlc > c.hlc);
        // A receives B's edit: applied. B receives A's stale copy again: ignored.
        assert!(a.apply_remote(&newer).unwrap());
        assert!(!b.apply_remote(&c).unwrap());
        assert_eq!(a.get(&c.id).unwrap().unwrap().title, "Book dinner for Saturday");
    }

    #[test]
    fn reminders_fire_once() {
        let mut db = Db::open_in_memory().unwrap();
        let mut i = input("Call mom", "");
        i.remind_at = Some(1_000);
        let c = db.upsert(i).unwrap();
        assert_eq!(db.take_due_reminders(2_000).unwrap().len(), 1);
        assert_eq!(db.take_due_reminders(3_000).unwrap().len(), 0);
        db.snooze(&c.id, 0).unwrap();
        assert_eq!(db.take_due_reminders(now_ms() + 1).unwrap().len(), 1);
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
}
