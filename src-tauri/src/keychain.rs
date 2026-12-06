//! Secrets live only in the OS keychain: Windows Credential Manager, macOS Keychain
//! or the Secret Service on Linux. There is deliberately no file fallback: if the
//! keychain is unavailable Ora refuses to start instead of writing a key next to the
//! database (that would make the encryption at rest pointless).

pub const SERVICE: &str = "ora-tray";

pub type Key = [u8; 32];

fn entry(account: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE, account).map_err(|e| format!("OS keychain unavailable: {e}"))
}

/// Reads a 32-byte key stored as hex, or creates a random one if there is none yet.
pub fn get_or_create(account: &str) -> Result<Key, String> {
    if let Some(k) = get(account)? {
        return Ok(k);
    }
    let k = crate::sync::new_key();
    set(account, &k)?;
    Ok(k)
}

pub fn get(account: &str) -> Result<Option<Key>, String> {
    match entry(account)?.get_password() {
        Ok(s) => {
            let bytes = hex::decode(s.trim()).map_err(|_| format!("keychain entry {account} is not hex"))?;
            let k: Key = bytes.try_into().map_err(|_| format!("keychain entry {account} has the wrong length"))?;
            Ok(Some(k))
        }
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("OS keychain error: {e}")),
    }
}

pub fn set(account: &str, key: &Key) -> Result<(), String> {
    entry(account)?.set_password(&hex::encode(key)).map_err(|e| format!("could not save to the OS keychain: {e}"))
}

/// Free-text secrets (the optional Groq API key).
pub fn get_text(account: &str) -> Result<Option<String>, String> {
    match entry(account)?.get_password() {
        Ok(s) => Ok(Some(s)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("OS keychain error: {e}")),
    }
}

pub fn set_text(account: &str, value: &str) -> Result<(), String> {
    let e = entry(account)?;
    if value.is_empty() {
        return match e.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(err) => Err(err.to_string()),
        };
    }
    e.set_password(value).map_err(|e| e.to_string())
}

/// Keychain account names, per profile so two copies of the app can run side by side.
pub fn db_account(profile: &str) -> String {
    format!("db-key-{profile}")
}
pub fn sync_account(profile: &str) -> String {
    format!("sync-key-{profile}")
}
pub fn groq_account() -> String {
    "groq-api-key".into()
}
/// The app's Google OAuth client (same for every profile), when not built in.
pub fn google_client_account() -> String {
    "google-oauth-client".into()
}
/// The user's Google refresh token.
pub fn google_account(profile: &str) -> String {
    format!("google-{profile}")
}
/// The user's Telegram bot token.
pub fn telegram_account(profile: &str) -> String {
    format!("telegram-bot-{profile}")
}
/// The Telegram app key (api_id:api_hash from my.telegram.org), when not built in.
pub fn telegram_api_account() -> String {
    "telegram-api".into()
}
/// The user's Telegram account session (home data centre + authorization key).
pub fn telegram_user_account(profile: &str) -> String {
    format!("telegram-user-{profile}")
}
