//! End-to-end encrypted sync through a "dumb relay".
//!
//! The relay only ever sees ciphertext. Here the relay is a shared folder
//! (`<relay>/<device-id>/<hlc>.ora`) so two copies of the app can sync on one
//! machine for a demo; in production the same blobs would go to an HTTP relay
//! (S3-style object store keyed by device + cursor).
//!
//! Blob format: b"ORA1" | 24-byte XChaCha20 nonce | ciphertext+tag.
//! The author's device id is bound in as associated data, so a blob can't be
//! replayed as if it came from another device.

use crate::db::{Commitment, Db};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use chacha20poly1305::aead::{Aead, AeadCore, KeyInit, OsRng, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use rand::RngCore;
use serde::Serialize;
use std::fs;
use std::path::Path;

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

/// Pairing code = the shared sync key, shown once in Settings and typed/scanned on the
/// other device. (Production: X25519 key exchange over a QR code, see README.)
pub fn pairing_code(key: &Key) -> String {
    format!("ORA-{}", B64.encode(key))
}

pub fn parse_pairing_code(code: &str) -> Result<Key, String> {
    let raw = code.trim().strip_prefix("ORA-").ok_or("Pairing code must start with ORA-")?;
    let bytes = B64.decode(raw).map_err(|_| "Pairing code is not valid")?;
    bytes.try_into().map_err(|_| "Pairing code has the wrong length".to_string())
}

// ---------------------------------------------------------------- key storage

/// The sync key lives in the OS keychain (Windows Credential Manager / macOS Keychain).
/// Returns the key and where it is stored.
pub fn load_or_create_key(profile: &str, fallback_dir: &Path) -> (Key, &'static str) {
    let account = format!("sync-key-{profile}");
    if let Ok(entry) = keyring::Entry::new("ora-desktop", &account) {
        match entry.get_password() {
            Ok(s) => {
                if let Ok(k) = parse_pairing_code(&s) {
                    return (k, "OS keychain");
                }
            }
            Err(keyring::Error::NoEntry) => {
                let k = new_key();
                if entry.set_password(&pairing_code(&k)).is_ok() {
                    return (k, "OS keychain");
                }
            }
            Err(_) => {}
        }
    }
    // Fallback for systems without a keychain: a file in the app's data folder.
    let path = fallback_dir.join("sync.key");
    if let Ok(s) = fs::read_to_string(&path) {
        if let Ok(k) = parse_pairing_code(&s) {
            return (k, "file (no keychain available)");
        }
    }
    let k = new_key();
    let _ = fs::write(&path, pairing_code(&k));
    (k, "file (no keychain available)")
}

pub fn store_key(profile: &str, fallback_dir: &Path, key: &Key) -> Result<(), String> {
    let account = format!("sync-key-{profile}");
    if let Ok(entry) = keyring::Entry::new("ora-desktop", &account) {
        if entry.set_password(&pairing_code(key)).is_ok() {
            return Ok(());
        }
    }
    fs::write(fallback_dir.join("sync.key"), pairing_code(key)).map_err(|e| e.to_string())
}

// ---------------------------------------------------------------- sync round

#[derive(Debug, Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReport {
    pub pushed: usize,
    pub pulled: usize,
    pub applied: usize,
    pub undecryptable: usize,
    pub peers: Vec<String>,
}

/// One sync round: push our outbox, then pull every other device's new blobs.
pub fn sync(db: &mut Db, key: &Key, relay: &Path) -> Result<SyncReport, String> {
    let mut rep = SyncReport::default();
    let mine = relay.join(&db.device);
    fs::create_dir_all(&mine).map_err(|e| format!("relay folder: {e}"))?;

    // push
    let out = db.outbox()?;
    if let Some((last_seq, _, _)) = out.last() {
        for (seq, hlc, payload) in &out {
            let blob = seal(key, payload.as_bytes(), db.device.as_bytes());
            // seq suffix keeps two writes in the same HLC tick distinct and ordered
            let tmp = mine.join(format!("{hlc}.{seq:08}.tmp"));
            fs::write(&tmp, blob).map_err(|e| e.to_string())?;
            fs::rename(&tmp, mine.join(format!("{hlc}.{seq:08}.ora"))).map_err(|e| e.to_string())?;
            rep.pushed += 1;
        }
        db.clear_outbox_upto(*last_seq)?;
    }

    // pull
    for entry in fs::read_dir(relay).map_err(|e| e.to_string())?.flatten() {
        let peer = entry.file_name().to_string_lossy().to_string();
        if peer == db.device || !entry.path().is_dir() {
            continue;
        }
        rep.peers.push(peer.clone());
        let cursor = db.cursor(&peer)?;
        let mut files: Vec<String> = fs::read_dir(entry.path())
            .map_err(|e| e.to_string())?
            .flatten()
            .map(|f| f.file_name().to_string_lossy().to_string())
            .filter(|n| n.ends_with(".ora") && n.as_str() > cursor.as_str())
            .collect();
        files.sort();
        for name in files {
            let blob = fs::read(entry.path().join(&name)).map_err(|e| e.to_string())?;
            match open(key, &blob, peer.as_bytes()) {
                Ok(plain) => {
                    let c: Commitment = serde_json::from_slice(&plain).map_err(|e| e.to_string())?;
                    rep.pulled += 1;
                    if db.apply_remote(&c)? {
                        rep.applied += 1;
                    }
                    db.set_cursor(&peer, &name)?;
                }
                Err(_) => {
                    // Keep the cursor here so these can be read after re-pairing.
                    rep.undecryptable += 1;
                    break;
                }
            }
        }
    }
    Ok(rep)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::CommitmentInput;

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
        assert_eq!(parse_pairing_code(&pairing_code(&k)).unwrap(), k);
    }

    #[test]
    fn two_devices_converge_through_relay() {
        let relay = tempfile::tempdir().unwrap();
        let key = new_key();
        let mut laptop = Db::open_in_memory().unwrap();
        let mut phone = Db::open_in_memory().unwrap();
        let c = laptop
            .upsert(CommitmentInput {
                id: None,
                title: "Send Yash the deck".into(),
                notes: String::new(),
                person: "Yash".into(),
                source: "whatsapp".into(),
                direction: "i_owe".into(),
                due_at: None,
                remind_at: None,
            })
            .unwrap();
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
        // A device with another key can't read anything.
        let mut stranger = Db::open_in_memory().unwrap();
        let r = sync(&mut stranger, &new_key(), relay.path()).unwrap();
        assert_eq!(r.applied, 0);
        assert!(r.undecryptable > 0);
    }
}
