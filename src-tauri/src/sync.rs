//! End-to-end encrypted sync through a "dumb relay", plus device pairing.
//!
//! The relay only ever sees ciphertext. Here it is a folder (`<relay>/<device-id>/*.ora`)
//! that can live on a USB stick, a NAS, or inside Syncthing / OneDrive / Dropbox: Ora
//! has no server of its own. See DESIGN.md for the full design and threat model.
//!
//! Blob format: b"ORA1" | 24-byte XChaCha20 nonce | ciphertext+tag.
//! The author's device id is bound in as associated data, so a blob can't be replayed
//! as if it came from another device.
//!
//! Pairing (DESIGN.md, "Pairing"): device A shows a code `ORA1-<A's X25519 public key>-<6 digits>`.
//! B types it, generates its own X25519 key pair and both sides derive
//! `kek = HKDF-SHA256(X25519(a, B), salt = 6 digits, info = "ora-tray pair v1" | A | B)`.
//! B posts its public key (with a MAC proving it knows the code) to the relay; A checks the
//! MAC, both screens show the same safety words, and when the user confirms on A, A sends
//! the group sync key to B encrypted with `kek`.

use crate::db::{Commitment, Db};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use chacha20poly1305::aead::{Aead, AeadCore, KeyInit, OsRng, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use rand::{Rng, RngCore};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use x25519_dalek::{PublicKey, StaticSecret};

const MAGIC: &[u8; 4] = b"ORA1";
pub type Key = [u8; 32];

pub fn new_key() -> Key {
    let mut k = [0u8; 32];
    OsRng.fill_bytes(&mut k);
    k
}

pub fn seal(key: &Key, plaintext: &[u8], aad: &[u8]) -> Vec<u8> {
    let cipher = XChaCha20Poly1305::new(key.into());
    let nonce = XChaCha20Poly1305::generate_nonce(&mut OsRng);
    let ct = cipher.encrypt(&nonce, Payload { msg: plaintext, aad }).expect("encrypt");
    [MAGIC.as_slice(), nonce.as_slice(), &ct].concat()
}

pub fn open(key: &Key, blob: &[u8], aad: &[u8]) -> Result<Vec<u8>, String> {
    if blob.len() < 4 + 24 + 16 || &blob[..4] != MAGIC {
        return Err("not an Ora sync blob".into());
    }
    let cipher = XChaCha20Poly1305::new(key.into());
    let nonce = XNonce::from_slice(&blob[4..28]);
    cipher
        .decrypt(nonce, Payload { msg: &blob[28..], aad })
        .map_err(|_| "could not decrypt (different sync key?)".to_string())
}

// ---------------------------------------------------------------- sync round

#[derive(Debug, Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReport {
    pub pushed: usize,
    pub pulled: usize,
    pub applied: usize,
    pub undecryptable: usize,
    /// unreadable for now (cloud placeholder, locked, too big) or not a valid row
    pub skipped: usize,
    pub peers: Vec<String>,
}

/// Blobs are one promise row each; anything bigger is not ours (or is an attack on memory).
const MAX_BLOB: u64 = 256 * 1024;
/// Cloud folders (OneDrive, Dropbox, Syncthing) don't deliver files in name order, so each round
/// re-reads a peer's blobs from up to this far before the cursor. Re-applying is a no-op (merge
/// is idempotent), so this only costs a few decryptions.
const LOOKBACK_MS: i64 = 24 * 3_600_000;

/// What a sync round needs from the database, taken under the lock.
pub struct Plan {
    device: String,
    outbox: Vec<(i64, String, String)>,
    cursors: HashMap<String, String>,
}

/// What the relay gave back, gathered without the database lock.
pub struct Fetched {
    pushed_upto: Option<i64>,
    rows: Vec<(String, String, Commitment)>, // peer, file name, row
    rep: SyncReport,
}

pub fn plan(db: &Db) -> Result<Plan, String> {
    Ok(Plan { device: db.device.clone(), outbox: db.outbox()?, cursors: db.cursors()? })
}

/// The file I/O of a round: write our outbox, read every other device's new blobs. Touches no
/// database, so a slow network folder never blocks the app. A file that can't be read, is too
/// big, doesn't decrypt or doesn't parse is counted and skipped; it never stops the round.
pub fn transfer(p: &Plan, key: &Key, relay: &Path) -> Result<Fetched, String> {
    let mut rep = SyncReport::default();
    let mine = relay.join(&p.device);
    fs::create_dir_all(&mine).map_err(|e| format!("relay folder: {e}"))?;

    // push. The seq suffix keeps two writes in the same HLC tick distinct and ordered;
    // write-then-rename so a reader never sees half a file.
    for (seq, hlc, payload) in &p.outbox {
        let blob = seal(key, payload.as_bytes(), p.device.as_bytes());
        let tmp = mine.join(format!("{hlc}.{seq:08}.tmp"));
        fs::write(&tmp, blob).map_err(|e| format!("relay write: {e}"))?;
        fs::rename(&tmp, mine.join(format!("{hlc}.{seq:08}.ora"))).map_err(|e| format!("relay write: {e}"))?;
        rep.pushed += 1;
    }

    // pull
    let mut rows = Vec::new();
    for entry in fs::read_dir(relay).map_err(|e| format!("relay folder: {e}"))?.flatten() {
        let peer = entry.file_name().to_string_lossy().to_string();
        if peer == p.device || peer.starts_with('_') || !entry.path().is_dir() {
            continue;
        }
        let cursor = p.cursors.get(&peer).cloned().unwrap_or_default();
        let from = lookback(&cursor);
        let Ok(dir) = fs::read_dir(entry.path()) else { continue };
        let mut files: Vec<String> = dir
            .flatten()
            .map(|f| f.file_name().to_string_lossy().to_string())
            .filter(|n| n.ends_with(".ora") && n.as_str() > from.as_str())
            .collect();
        files.sort();
        let mut readable = true;
        for name in files {
            let path = entry.path().join(&name);
            let ok_size = fs::metadata(&path).map(|m| m.len() <= MAX_BLOB).unwrap_or(false);
            let Some(blob) = ok_size.then(|| fs::read(&path).ok()).flatten() else {
                rep.skipped += 1; // not downloaded yet, locked, or too big: try again next round
                continue;
            };
            let row = open(key, &blob, peer.as_bytes()).ok();
            let Some(row) = row else {
                // Not in our sync group (or not yet: after pairing the cursors are reset and
                // these are read again). Never applied.
                rep.undecryptable += 1;
                readable = false;
                continue;
            };
            match serde_json::from_slice::<Commitment>(&row) {
                Ok(c) if valid_id(&c.id) => {
                    rep.pulled += 1;
                    rows.push((peer.clone(), name, c));
                }
                _ => rep.skipped += 1,
            }
        }
        if readable {
            rep.peers.push(peer);
        }
    }
    Ok(Fetched { pushed_upto: p.outbox.last().map(|o| o.0), rows, rep })
}

/// Merge what was fetched and move the cursors, under the database lock.
pub fn apply(db: &mut Db, f: Fetched) -> Result<SyncReport, String> {
    let mut rep = f.rep;
    if let Some(seq) = f.pushed_upto {
        db.clear_outbox_upto(seq)?;
    }
    let mut cursors = db.cursors()?;
    for (peer, name, c) in f.rows {
        if db.apply_remote(&c)? {
            rep.applied += 1;
        }
        let cur = cursors.entry(peer.clone()).or_default();
        if name > *cur {
            db.set_cursor(&peer, &name)?;
            *cur = name;
        }
    }
    Ok(rep)
}

/// One sync round in one go (tests; the app runs the three steps with the lock released
/// around `transfer`).
#[cfg_attr(not(test), allow(dead_code))]
pub fn sync(db: &mut Db, key: &Key, relay: &Path) -> Result<SyncReport, String> {
    let p = plan(db)?;
    let f = transfer(&p, key, relay)?;
    apply(db, f)
}

/// Ids are UUIDs (or hex). Anything else from the relay is refused: ids end up in toast XML
/// and notification arguments.
fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
}

/// The file name to read from: the cursor moved back by LOOKBACK_MS. Names start with the
/// 13-digit wall-clock part of the HLC, so this is a string compare.
fn lookback(cursor: &str) -> String {
    match cursor.get(..13).and_then(|ms| ms.parse::<i64>().ok()) {
        Some(ms) => format!("{:013}", (ms - LOOKBACK_MS).max(0)),
        None => String::new(),
    }
}

/// Remove this device's own blobs from the relay (used after joining a new sync group:
/// the old blobs are encrypted with a key nobody else has).
pub fn clear_own_blobs(relay: &Path, device: &str) -> Result<(), String> {
    let dir = relay.join(device);
    if dir.exists() {
        fs::remove_dir_all(&dir).map_err(|e| e.to_string())?;
    }
    Ok(())
}

// ---------------------------------------------------------------- pairing

/// Invites expire after 10 minutes and after 5 bad attempts.
pub const INVITE_TTL_MS: i64 = 10 * 60_000;
pub const MAX_BAD_ATTEMPTS: u32 = 5;

fn pairing_dir(relay: &Path) -> PathBuf {
    relay.join("_pairing")
}

/// Short public id of an invite: lets both sides find the files without putting the
/// inviter's public key on the relay.
fn invite_id(pub_a: &[u8; 32]) -> String {
    hex::encode(&Sha256::digest(pub_a)[..8])
}

fn derive_kek(shared: &[u8; 32], code6: &str, pub_a: &[u8; 32], pub_b: &[u8; 32]) -> Key {
    let hk = Hkdf::<Sha256>::new(Some(code6.as_bytes()), shared);
    let info = [b"ora-tray pair v1".as_slice(), pub_a, pub_b].concat();
    let mut k = [0u8; 32];
    hk.expand(&info, &mut k).expect("32 bytes is a valid HKDF length");
    k
}

fn request_mac(kek: &Key, pub_b: &[u8; 32], device: &str) -> Vec<u8> {
    let mut m = <Hmac<Sha256> as Mac>::new_from_slice(kek).expect("any key length");
    m.update(b"ora-tray pair request");
    m.update(pub_b);
    m.update(device.as_bytes());
    m.finalize().into_bytes().to_vec()
}

const WORDS: [&str; 64] = [
    "apple", "river", "tiger", "candle", "piano", "rocket", "maple", "ocean", "violet", "falcon", "cactus", "lemon",
    "harbor", "meadow", "comet", "pepper", "garden", "silver", "thunder", "willow", "coffee", "dragon", "island",
    "jungle", "kettle", "lantern", "mango", "nectar", "orbit", "pebble", "quartz", "rabbit", "saffron", "tulip",
    "umbrella", "valley", "walnut", "yogurt", "zebra", "anchor", "bamboo", "cobalt", "desert", "ember", "feather",
    "glacier", "hazel", "igloo", "jasmine", "koala", "lotus", "marble", "nutmeg", "olive", "parrot", "quiver",
    "ribbon", "sunset", "timber", "unicorn", "velvet", "whistle", "yonder", "zephyr",
];

/// Four words both screens show; they match only if both sides hold the same two public keys
/// (so nobody on the relay swapped B's key for their own).
pub fn safety_words(pub_a: &[u8; 32], pub_b: &[u8; 32]) -> String {
    let h = Sha256::digest([pub_a.as_slice(), pub_b].concat());
    // 6 words x 6 bits = 36 bits. An attacker who learned the code and controls the relay would
    // have to find a key pair matching these words: ~2^36 X25519 operations, far longer than
    // the 10-minute life of an invite.
    h[..6].iter().map(|b| WORDS[(*b as usize) % 64]).collect::<Vec<_>>().join(" ")
}

/// State on the device that shows the code (A). Lives in memory only.
pub struct Invite {
    secret: StaticSecret,
    pub_a: [u8; 32],
    code6: String,
    pub created_at: i64,
    pub bad_attempts: u32,
    /// Filled once a valid request has arrived and is waiting for the user to confirm.
    pending: Option<(String, [u8; 32], Key)>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairRequest {
    pub device: String,
    pub safety_words: String,
}

#[derive(Serialize, Deserialize)]
struct RequestFile {
    device: String,
    pub_b: String,
    mac: String,
}

impl Invite {
    pub fn new(now: i64) -> Self {
        let secret = StaticSecret::random_from_rng(OsRng);
        let pub_a = PublicKey::from(&secret).to_bytes();
        let code6 = format!("{:06}", OsRng.gen_range(0..1_000_000));
        Self { secret, pub_a, code6, created_at: now, bad_attempts: 0, pending: None }
    }

    pub fn code(&self) -> String {
        format!("ORA1-{}-{}", B64.encode(self.pub_a), self.code6)
    }

    pub fn expired(&self, now: i64) -> bool {
        now - self.created_at > INVITE_TTL_MS || self.bad_attempts >= MAX_BAD_ATTEMPTS
    }

    fn req_path(&self, relay: &Path) -> PathBuf {
        pairing_dir(relay).join(format!("{}.req", invite_id(&self.pub_a)))
    }

    /// Look for B's request on the relay. A request with a bad MAC (someone who doesn't
    /// know the code) is deleted and counted.
    pub fn poll(&mut self, relay: &Path) -> Result<Option<PairRequest>, String> {
        if let Some((device, pub_b, _)) = &self.pending {
            return Ok(Some(PairRequest { device: device.clone(), safety_words: safety_words(&self.pub_a, pub_b) }));
        }
        let path = self.req_path(relay);
        let Ok(raw) = fs::read(&path) else { return Ok(None) };
        let _ = fs::remove_file(&path);
        let parsed: Option<(RequestFile, [u8; 32], Vec<u8>)> = serde_json::from_slice::<RequestFile>(&raw)
            .ok()
            .and_then(|r| {
                let pb: [u8; 32] = B64.decode(&r.pub_b).ok()?.try_into().ok()?;
                let mac = B64.decode(&r.mac).ok()?;
                Some((r, pb, mac))
            });
        let Some((req, pub_b, mac)) = parsed else {
            self.bad_attempts += 1;
            return Err("Ignored a malformed pairing request".into());
        };
        let shared = self.secret.diffie_hellman(&PublicKey::from(pub_b)).to_bytes();
        let kek = derive_kek(&shared, &self.code6, &self.pub_a, &pub_b);
        let mut m = <Hmac<Sha256> as Mac>::new_from_slice(&kek).expect("any key length");
        m.update(b"ora-tray pair request");
        m.update(&pub_b);
        m.update(req.device.as_bytes());
        if m.verify_slice(&mac).is_err() {
            self.bad_attempts += 1;
            return Err("A device tried to pair with the wrong code".into());
        }
        self.pending = Some((req.device.clone(), pub_b, kek));
        Ok(Some(PairRequest { device: req.device, safety_words: safety_words(&self.pub_a, &pub_b) }))
    }

    /// The user confirmed the safety words match: send the sync key to B, encrypted with kek.
    pub fn accept(&self, relay: &Path, sync_key: &Key) -> Result<String, String> {
        let (device, _, kek) = self.pending.as_ref().ok_or("No device is waiting to pair")?;
        let id = invite_id(&self.pub_a);
        let blob = seal(kek, sync_key, format!("ora-tray pair response {id}").as_bytes());
        let tmp = pairing_dir(relay).join(format!("{id}.tmp"));
        fs::write(&tmp, blob).map_err(|e| e.to_string())?;
        fs::rename(&tmp, pairing_dir(relay).join(format!("{id}.resp"))).map_err(|e| e.to_string())?;
        Ok(device.clone())
    }
}

/// State on the device that typed the code (B). Lives in memory only.
pub struct Joining {
    id: String,
    kek: Key,
    pub safety_words: String,
    pub created_at: i64,
}

pub fn parse_code(code: &str) -> Result<([u8; 32], String), String> {
    let code: String = code.chars().filter(|c| !c.is_whitespace()).collect();
    let rest = code.strip_prefix("ORA1-").ok_or("A pairing code starts with ORA1-")?;
    let (pk, digits) = rest.rsplit_once('-').ok_or("The pairing code is incomplete")?;
    let pub_a: [u8; 32] = B64
        .decode(pk)
        .ok()
        .and_then(|b| b.try_into().ok())
        .ok_or("The pairing code is not valid (check for typos)")?;
    if digits.len() != 6 || !digits.chars().all(|c| c.is_ascii_digit()) {
        return Err("The pairing code must end with 6 digits".into());
    }
    Ok((pub_a, digits.to_string()))
}

/// B: answer an invite. Writes the request to the relay and returns what to show the user.
pub fn join(code: &str, relay: &Path, my_device: &str, now: i64) -> Result<Joining, String> {
    let (pub_a, code6) = parse_code(code)?;
    let secret = StaticSecret::random_from_rng(OsRng);
    let pub_b = PublicKey::from(&secret).to_bytes();
    let shared = secret.diffie_hellman(&PublicKey::from(pub_a)).to_bytes();
    let kek = derive_kek(&shared, &code6, &pub_a, &pub_b);
    let id = invite_id(&pub_a);
    let req = RequestFile {
        device: my_device.to_string(),
        pub_b: B64.encode(pub_b),
        mac: B64.encode(request_mac(&kek, &pub_b, my_device)),
    };
    let dir = pairing_dir(relay);
    fs::create_dir_all(&dir).map_err(|e| format!("relay folder: {e}"))?;
    let tmp = dir.join(format!("{id}.reqtmp"));
    fs::write(&tmp, serde_json::to_vec(&req).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    fs::rename(&tmp, dir.join(format!("{id}.req"))).map_err(|e| e.to_string())?;
    Ok(Joining { id, kek, safety_words: safety_words(&pub_a, &pub_b), created_at: now })
}

impl Joining {
    /// B: has A confirmed? Returns the group sync key once it arrives.
    pub fn poll(&self, relay: &Path) -> Result<Option<Key>, String> {
        let path = pairing_dir(relay).join(format!("{}.resp", self.id));
        let Ok(blob) = fs::read(&path) else { return Ok(None) };
        let plain = open(&self.kek, &blob, format!("ora-tray pair response {}", self.id).as_bytes());
        let _ = fs::remove_file(&path);
        // Junk planted on the relay (or a half-synced file): drop it and keep waiting for the real one.
        let Ok(plain) = plain else { return Ok(None) };
        let key: Key = plain.try_into().map_err(|_| "The received sync key has the wrong length".to_string())?;
        Ok(Some(key))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::tests::input;

    #[test]
    fn seal_open_roundtrip_and_tamper() {
        let k = new_key();
        let blob = seal(&k, b"hello", b"dev1");
        assert_eq!(open(&k, &blob, b"dev1").unwrap(), b"hello");
        assert!(open(&k, &blob, b"dev2").is_err(), "wrong author must fail");
        assert!(open(&new_key(), &blob, b"dev1").is_err(), "wrong key must fail");
        let mut bad = blob.clone();
        *bad.last_mut().unwrap() ^= 1;
        assert!(open(&k, &bad, b"dev1").is_err(), "tampering must fail");
    }

    #[test]
    fn pairing_hands_over_the_key_and_both_sides_see_the_same_words() {
        let relay = tempfile::tempdir().unwrap();
        let group_key = new_key();
        let mut a = Invite::new(0);
        assert!(a.poll(relay.path()).unwrap().is_none(), "nothing yet");
        let b = join(&a.code(), relay.path(), "phone", 0).unwrap();
        let req = a.poll(relay.path()).unwrap().expect("request arrives");
        assert_eq!(req.device, "phone");
        assert_eq!(req.safety_words, b.safety_words);
        assert!(b.poll(relay.path()).unwrap().is_none(), "no key before A confirms");
        a.accept(relay.path(), &group_key).unwrap();
        assert_eq!(b.poll(relay.path()).unwrap(), Some(group_key));
        // The relay never held the key in the clear.
        for f in fs::read_dir(pairing_dir(relay.path())).unwrap().flatten() {
            assert!(!fs::read(f.path()).unwrap().windows(32).any(|w| w == group_key));
        }
    }

    #[test]
    fn pairing_with_a_wrong_code_is_rejected() {
        let relay = tempfile::tempdir().unwrap();
        let mut a = Invite::new(0);
        let code = a.code();
        let wrong = format!("{}{}", &code[..code.len() - 6], if code.ends_with("000000") { "111111" } else { "000000" });
        join(&wrong, relay.path(), "mallory", 0).unwrap();
        assert!(a.poll(relay.path()).is_err());
        assert_eq!(a.bad_attempts, 1);
        assert!(a.accept(relay.path(), &new_key()).is_err(), "nothing to accept");
    }

    #[test]
    fn a_swapped_public_key_changes_the_safety_words() {
        let a = [1u8; 32];
        assert_ne!(safety_words(&a, &[2u8; 32]), safety_words(&a, &[3u8; 32]));
        assert!(parse_code("ORA1-abc-12345").is_err());
        assert!(parse_code("hello").is_err());
    }

    #[test]
    fn two_devices_converge_through_relay() {
        let relay = tempfile::tempdir().unwrap();
        let key = new_key();
        let mut laptop = Db::open_in_memory().unwrap();
        let mut phone = Db::open_in_memory().unwrap();
        let c = laptop.upsert(input("Send Yash the deck", "Yash")).unwrap();
        let r1 = sync(&mut laptop, &key, relay.path()).unwrap();
        assert_eq!(r1.pushed, 1);
        let r2 = sync(&mut phone, &key, relay.path()).unwrap();
        assert_eq!(r2.applied, 1);
        phone.set_done(&c.id, true).unwrap();
        sync(&mut phone, &key, relay.path()).unwrap();
        sync(&mut laptop, &key, relay.path()).unwrap();
        assert_eq!(laptop.get(&c.id).unwrap().unwrap().status, "done");
        // Nothing on the relay is readable without the key.
        for f in fs::read_dir(relay.path().join(&laptop.device)).unwrap().flatten() {
            let bytes = fs::read(f.path()).unwrap();
            assert!(!String::from_utf8_lossy(&bytes).contains("Yash"));
        }
        // A device with another key can't read anything and applies nothing.
        let mut stranger = Db::open_in_memory().unwrap();
        let r = sync(&mut stranger, &new_key(), relay.path()).unwrap();
        assert_eq!(r.applied, 0);
        assert!(r.undecryptable > 0);
    }

    #[test]
    fn offline_edits_on_both_devices_converge_after_sync() {
        let relay = tempfile::tempdir().unwrap();
        let key = new_key();
        let mut a = Db::open_in_memory().unwrap();
        let mut b = Db::open_in_memory().unwrap();
        let c = a.upsert(input("Plan the offsite", "Priya")).unwrap();
        sync(&mut a, &key, relay.path()).unwrap();
        sync(&mut b, &key, relay.path()).unwrap();
        // Both offline: A renames it, B marks it done and adds a new one.
        let mut ren = input("Plan the offsite in Goa", "Priya");
        ren.id = Some(c.id.clone());
        a.upsert(ren).unwrap();
        b.set_done(&c.id, true).unwrap();
        b.upsert(input("Book the train", "")).unwrap();
        // Sync in either order, twice, and both end up identical.
        for _ in 0..2 {
            sync(&mut b, &key, relay.path()).unwrap();
            sync(&mut a, &key, relay.path()).unwrap();
        }
        let (la, lb) = (a.list("all").unwrap(), b.list("all").unwrap());
        assert_eq!(la.len(), 2);
        assert_eq!(la, lb);
        let off = la.iter().find(|x| x.id == c.id).unwrap();
        assert_eq!((off.title.as_str(), off.status.as_str()), ("Plan the offsite in Goa", "done"));
    }

    #[test]
    fn files_delivered_out_of_order_and_junk_do_not_lose_changes() {
        let relay = tempfile::tempdir().unwrap();
        let key = new_key();
        let mut a = Db::open_in_memory().unwrap();
        let mut b = Db::open_in_memory().unwrap();
        let first = a.upsert(input("First promise", "Yash")).unwrap();
        sync(&mut a, &key, relay.path()).unwrap();
        // Hide the first blob, as a cloud folder that hasn't downloaded it yet would.
        let dir = relay.path().join(&a.device);
        let f1 = fs::read_dir(&dir).unwrap().flatten().next().unwrap().path();
        let hidden = relay.path().join("hidden.ora");
        fs::rename(&f1, &hidden).unwrap();
        let second = a.upsert(input("Second promise", "Priya")).unwrap();
        sync(&mut a, &key, relay.path()).unwrap();
        // A junk file that sorts before everything else, and one that is far too big.
        fs::write(dir.join("0000000000001-0000-x.00000000.ora"), b"junk").unwrap();
        fs::write(dir.join("9999999999998-0000-x.00000000.ora"), vec![0u8; 300 * 1024]).unwrap();
        let r = sync(&mut b, &key, relay.path()).unwrap();
        assert!(b.get(&second.id).unwrap().is_some(), "the newer file is read");
        assert!(r.undecryptable >= 1 && r.skipped >= 1, "junk is counted, not fatal: {r:?}");
        // Now the older file arrives; its name is below the cursor but inside the look-back window.
        fs::rename(&hidden, &f1).unwrap();
        sync(&mut b, &key, relay.path()).unwrap();
        assert!(b.get(&first.id).unwrap().is_some(), "the late file is still read");
    }

    #[test]
    fn the_outbox_keeps_one_row_per_promise_and_no_deleted_text() {
        let mut db = Db::open_in_memory().unwrap();
        let c = db.upsert(input("Secret plan for Rohit", "Rohit")).unwrap();
        db.set_done(&c.id, true).unwrap();
        db.set_done(&c.id, false).unwrap();
        assert_eq!(db.outbox().unwrap().len(), 1);
        db.delete(&c.id).unwrap();
        let out = db.outbox().unwrap();
        assert_eq!(out.len(), 1);
        assert!(!out[0].2.contains("Secret plan"), "only the tombstone waits to be sent");
    }
}
