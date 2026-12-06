//! Connections: Google (Gmail + Calendar), a Telegram account (phone sign-in, see tguser.rs) and a Telegram bot.
//!
//! New messages are not turned into promises here. They go into the encrypted `inbox` table and
//! the webview runs the same Extractor as the import screen on them (the tray panel's webview is
//! always loaded, so this works while the main window is closed). Messages with promises raise a
//! notification and wait on the Today screen for approval; the rest are dropped from the inbox.
//!
//! Each poller is a thread that runs only while its connection is on. A generation counter stops
//! an old thread after Disconnect (or a reconnect).

use crate::{db, google, keychain, notify, read_text, telegram, tguser, AppState, R};
use serde::Serialize;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;

static GMAIL_GEN: AtomicU64 = AtomicU64::new(0);
static TG_GEN: AtomicU64 = AtomicU64::new(0);
const GMAIL_EVERY: Duration = Duration::from_secs(30);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GoogleStatus {
    /// An OAuth client is available (built in or imported), so "Sign in with Google" can work.
    configured: bool,
    built_in: bool,
    connected: bool,
    account: String,
    since: Option<i64>,
    last_check: Option<i64>,
    error: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TelegramStatus {
    connected: bool,
    bot: String,
    owner: String,
    /// Shown in Connections until someone claims the bot with it.
    claim: String,
    error: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TelegramAccountStatus {
    /// An app key (api_id / api_hash) is available, so phone sign-in can work.
    configured: bool,
    built_in: bool,
    connected: bool,
    account: String,
    since: Option<i64>,
    error: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Connections {
    google: GoogleStatus,
    telegram: TelegramStatus,
    telegram_account: TelegramAccountStatus,
}

#[derive(Serialize)]
pub struct InboxItem {
    id: String,
    source: String,
    at: i64,
    body: Value,
}

fn setting(db: &db::Db, k: &str) -> String {
    db.get_setting(k).ok().flatten().unwrap_or_default()
}

fn secret(account: String) -> Option<String> {
    keychain::get_text(&account).ok().flatten().filter(|s| !s.trim().is_empty())
}

fn emit_status(app: &AppHandle) {
    let _ = app.emit("connections-changed", ());
}

#[tauri::command]
pub fn connections(state: State<AppState>) -> R<Connections> {
    let db = state.db.lock().unwrap();
    let google_on = secret(keychain::google_account(&state.profile)).is_some();
    let tg_on = secret(keychain::telegram_account(&state.profile)).is_some();
    let num = |k: &str| setting(&db, k).parse::<i64>().ok();
    Ok(Connections {
        google: GoogleStatus {
            configured: google::client().is_some(),
            built_in: google::client_built_in(),
            connected: google_on,
            account: setting(&db, "google_account"),
            since: num("google_since").map(|s| s * 1000),
            last_check: num("google_checked"),
            error: if google_on { setting(&db, "google_error") } else { String::new() },
        },
        telegram: TelegramStatus {
            connected: tg_on,
            bot: setting(&db, "telegram_bot"),
            owner: setting(&db, "telegram_owner"),
            claim: if tg_on && setting(&db, "telegram_owner_id").is_empty() { setting(&db, "telegram_claim") } else { String::new() },
            error: if tg_on { setting(&db, "telegram_error") } else { String::new() },
        },
        telegram_account: TelegramAccountStatus {
            configured: tguser::api_key().is_some(),
            built_in: tguser::api_key_built_in(),
            connected: tguser::signed_in(&state.profile),
            account: setting(&db, "tgu_account"),
            since: num("tgu_since"),
            // shown even when signed out: it says why ("Telegram signed Ora out ...")
            error: setting(&db, "tgu_error"),
        },
    })
}

// ---------------------------------------------------------------- Google

/// Stores a fresh sign-in and starts reading new mail from now on.
fn finish_google(app: &AppHandle, refresh: &str) -> R<String> {
    let mut g = google::Google::new();
    let account = g.profile(refresh)?;
    // stop any old poller first, so it can't write its state over the reset below
    GMAIL_GEN.fetch_add(1, Ordering::SeqCst);
    let st = app.state::<AppState>();
    keychain::set_text(&keychain::google_account(&st.profile), refresh)?;
    {
        let db = st.db.lock().unwrap();
        db.set_setting("google_account", &account)?;
        db.set_setting("google_since", &(db::now_ms() / 1000).to_string())?;
        db.set_setting("google_error", "")?;
    }
    spawn_gmail(app.clone());
    emit_status(app);
    Ok(account)
}

/// "Sign in with Google": opens the browser and waits for the redirect (off the main thread).
#[tauri::command]
pub async fn google_sign_in(app: AppHandle) -> R<String> {
    tauri::async_runtime::spawn_blocking(move || {
        let client = google::client().ok_or("Google sign-in is not set up in this copy of Ora yet (see the steps below).")?;
        let refresh = google::sign_in(&client)?;
        finish_google(&app, &refresh)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The link of the sign-in in progress ("" if none), for "Copy sign-in link".
#[tauri::command]
pub fn google_link() -> String {
    google::current_link()
}

#[tauri::command]
pub fn google_cancel() {
    google::CANCEL.store(true, Ordering::SeqCst);
}

/// For a self-built copy: pick the OAuth client JSON downloaded from Google Cloud (or a token
/// file that also holds a refresh token, which then connects straight away).
#[tauri::command]
pub async fn google_import_client(app: AppHandle) -> R<String> {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(fp) = app.dialog().file().add_filter("Google OAuth client", &["json"]).blocking_pick_file() else {
            return Ok(String::new());
        };
        let path = fp.into_path().map_err(|e| e.to_string())?;
        let refresh = google::import_client_json(&read_text(&path)?)?;
        emit_status(&app);
        match refresh {
            Some(r) => finish_google(&app, &r).map(|a| format!("Connected as {a}")),
            None => Ok("Google sign-in is set up. Now click Sign in with Google.".into()),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn google_disconnect(app: AppHandle, state: State<AppState>) -> R<()> {
    GMAIL_GEN.fetch_add(1, Ordering::SeqCst);
    if let Some(r) = secret(keychain::google_account(&state.profile)) {
        std::thread::spawn(move || google::revoke(&r));
    }
    keychain::set_text(&keychain::google_account(&state.profile), "")?;
    let db = state.db.lock().unwrap();
    for k in ["google_account", "google_since", "google_checked", "google_error"] {
        db.set_setting(k, "")?;
    }
    db.inbox_clear("gmail")?;
    drop(db);
    emit_status(&app);
    let _ = app.emit("inbox-new", Vec::<String>::new());
    Ok(())
}

/// Puts one promise on the user's Google Calendar: 30 minutes at the due time, popup 30
/// minutes before. Only when the user clicks it.
#[tauri::command]
pub async fn calendar_add(app: AppHandle, id: String) -> R<String> {
    tauri::async_runtime::spawn_blocking(move || {
        let st = app.state::<AppState>();
        let refresh = secret(keychain::google_account(&st.profile)).ok_or("Sign in with Google first (Connections)")?;
        let c = st.db.lock().unwrap().get(&id)?.ok_or("That promise no longer exists")?;
        let due = c.due_at.ok_or("Give it a due date first (Edit)")?;
        let summary = match (c.direction.as_str(), c.person.is_empty()) {
            ("owed_to_me", false) => format!("Waiting on {}: {}", c.person, c.title),
            (_, false) => format!("{} (for {})", c.title, c.person),
            _ => c.title.clone(),
        };
        let event = json!({
            "summary": summary,
            "description": format!("{}\n\nAdded from Ora.", c.notes).trim().to_string(),
            "start": { "dateTime": google::rfc3339_utc(due) },
            "end": { "dateTime": google::rfc3339_utc(due + 30 * 60_000) },
            "reminders": { "useDefault": false, "overrides": [{ "method": "popup", "minutes": 30 }] }
        });
        google::Google::new().add_event(&refresh, &event)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn spawn_gmail(app: AppHandle) {
    let gen = GMAIL_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    std::thread::spawn(move || {
        let mut g = google::Google::new();
        let mut net_fails = 0u32;
        while GMAIL_GEN.load(Ordering::SeqCst) == gen {
            let result = poll_gmail(&app, &mut g, gen);
            let st = app.state::<AppState>();
            let mut err = result.err().unwrap_or_default();
            // a single dropped connection is normal on Wi-Fi: only report it if it persists
            if err.starts_with("network:") {
                net_fails += 1;
                if net_fails < 3 {
                    err = setting(&st.db.lock().unwrap(), "google_error");
                }
            } else {
                net_fails = 0;
            }
            {
                let db = st.db.lock().unwrap();
                if err.is_empty() {
                    let _ = db.set_setting("google_checked", &db::now_ms().to_string());
                }
                if setting(&db, "google_error") != err {
                    let _ = db.set_setting("google_error", &err);
                    drop(db);
                    emit_status(&app);
                }
            }
            for _ in 0..GMAIL_EVERY.as_secs() {
                if GMAIL_GEN.load(Ordering::SeqCst) != gen {
                    return;
                }
                std::thread::sleep(Duration::from_secs(1));
            }
        }
    });
}

fn poll_gmail(app: &AppHandle, g: &mut google::Google, gen: u64) -> R<()> {
    let st = app.state::<AppState>();
    let Some(refresh) = secret(keychain::google_account(&st.profile)) else {
        GMAIL_GEN.compare_exchange(gen, gen + 1, Ordering::SeqCst, Ordering::SeqCst).ok();
        return Ok(());
    };
    let since: i64 = setting(&st.db.lock().unwrap(), "google_since").parse().unwrap_or(db::now_ms() / 1000);
    if g.me.is_none() {
        g.profile(&refresh)?;
    }
    let mut new = vec![];
    for id in g.list_new(&refresh, since)? {
        let key = format!("gmail:{id}");
        if st.db.lock().unwrap().was_seen(&key)? {
            continue;
        }
        let mail = g.fetch(&refresh, &id)?;
        let body = serde_json::to_string(&mail).map_err(|e| e.to_string())?;
        if st.db.lock().unwrap().inbox_add(&key, "gmail", &body)? {
            new.push(key);
        }
    }
    if !new.is_empty() {
        let _ = app.emit("inbox-new", new);
    }
    Ok(())
}

// ---------------------------------------------------------------- Telegram

#[tauri::command]
pub async fn telegram_connect(app: AppHandle, token: String) -> R<String> {
    tauri::async_runtime::spawn_blocking(move || {
        let token = token.trim().to_string();
        if !telegram::valid_token(&token) {
            return Err("That doesn't look like a bot token. It looks like 123456789:AAH... (from @BotFather).".into());
        }
        let bot = telegram::get_me(&token)?;
        // stop any old poller first, so it can't write its offset or owner over the reset below
        TG_GEN.fetch_add(1, Ordering::SeqCst);
        let st = app.state::<AppState>();
        keychain::set_text(&keychain::telegram_account(&st.profile), &token)?;
        {
            let db = st.db.lock().unwrap();
            db.set_setting("telegram_bot", &bot)?;
            for k in ["telegram_owner", "telegram_owner_id", "telegram_offset", "telegram_error"] {
                db.set_setting(k, "")?;
            }
            // Only someone who can see this code in Ora can claim the bot (see poll_telegram).
            db.set_setting("telegram_claim", &telegram::new_claim_code())?;
        }
        spawn_telegram(app.clone());
        emit_status(&app);
        Ok(bot)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn telegram_disconnect(app: AppHandle, state: State<AppState>) -> R<()> {
    TG_GEN.fetch_add(1, Ordering::SeqCst);
    keychain::set_text(&keychain::telegram_account(&state.profile), "")?;
    let db = state.db.lock().unwrap();
    for k in ["telegram_bot", "telegram_owner", "telegram_owner_id", "telegram_offset", "telegram_error", "telegram_claim"] {
        db.set_setting(k, "")?;
    }
    db.inbox_clear_prefix("tg:")?;
    drop(db);
    emit_status(&app);
    let _ = app.emit("inbox-new", Vec::<String>::new());
    Ok(())
}

const CLAIM_HINT: &str = "This bot is not linked yet. Open the link shown in Ora (Connections > Telegram), or send the 6-digit code shown there.";
const WELCOME: &str = "Connected to Ora on your computer.\n\nForward me messages where someone promised something (or where you did), or just type one, like \"Send the deck to Yash by Friday 5pm\". Ora finds the promise and asks you to approve it.\n\nOnly you can use this bot now.";

fn spawn_telegram(app: AppHandle) {
    let gen = TG_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    std::thread::spawn(move || {
        let mut backoff = 5u64;
        while TG_GEN.load(Ordering::SeqCst) == gen {
            match poll_telegram(&app, gen) {
                Ok(()) => backoff = 5,
                Err(e) => {
                    let st = app.state::<AppState>();
                    let db = st.db.lock().unwrap();
                    let shown = !e.starts_with("network:") || backoff >= 40;
                    if shown && setting(&db, "telegram_error") != e {
                        let _ = db.set_setting("telegram_error", &e);
                        drop(db);
                        emit_status(&app);
                    }
                    for _ in 0..backoff {
                        if TG_GEN.load(Ordering::SeqCst) != gen {
                            return;
                        }
                        std::thread::sleep(Duration::from_secs(1));
                    }
                    backoff = (backoff * 2).min(120);
                }
            }
        }
    });
}

fn poll_telegram(app: &AppHandle, gen: u64) -> R<()> {
    let st = app.state::<AppState>();
    let Some(token) = secret(keychain::telegram_account(&st.profile)) else {
        TG_GEN.compare_exchange(gen, gen + 1, Ordering::SeqCst, Ordering::SeqCst).ok();
        return Ok(());
    };
    let offset: i64 = setting(&st.db.lock().unwrap(), "telegram_offset").parse().unwrap_or(0);
    let updates = telegram::updates(&token, offset, telegram::POLL_SECS)?;
    if TG_GEN.load(Ordering::SeqCst) != gen {
        return Ok(()); // disconnected while waiting: don't record anything
    }
    let mut new = vec![];
    let mut ack_chats = vec![];
    {
        let db = st.db.lock().unwrap();
        if !setting(&db, "telegram_error").is_empty() {
            db.set_setting("telegram_error", "")?;
            emit_status(app);
        }
        for u in &updates {
            db.set_setting("telegram_offset", &(u.update_id + 1).to_string())?;
            if !u.private || u.from_id == 0 {
                continue;
            }
            let owner = setting(&db, "telegram_owner_id");
            if owner.is_empty() {
                // Unclaimed: only the code shown in Ora's Connections screen claims it (the link there
                // sends "/start <code>"), so a stranger who finds the bot first can't take it over.
                let text = u.msg.as_ref().map(|m| m.text.as_str()).unwrap_or_default();
                if telegram::claims(text, &setting(&db, "telegram_claim")) {
                    db.set_setting("telegram_owner_id", &u.from_id.to_string())?;
                    db.set_setting("telegram_owner", u.msg.as_ref().map(|m| m.me.as_str()).unwrap_or("you"))?;
                    db.set_setting("telegram_claim", "")?;
                    telegram::send(&token, u.chat_id, WELCOME);
                    emit_status(app);
                } else {
                    telegram::send(&token, u.chat_id, CLAIM_HINT);
                }
                continue;
            } else if owner != u.from_id.to_string() {
                telegram::send(&token, u.chat_id, "This is someone's private Ora bot.");
                continue;
            }
            let Some(m) = &u.msg else { continue };
            if m.text.starts_with('/') {
                continue; // /start and other commands
            }
            let body = serde_json::to_string(m).map_err(|e| e.to_string())?;
            if db.inbox_add(&m.id, "telegram", &body)? {
                new.push(m.id.clone());
                if !ack_chats.contains(&u.chat_id) {
                    ack_chats.push(u.chat_id);
                }
            }
        }
    }
    for chat in ack_chats {
        telegram::send(&token, chat, "Got it. Ora will check it for promises.");
    }
    if !new.is_empty() {
        let _ = app.emit("inbox-new", new);
    }
    Ok(())
}

// ---------------------------------------------------------------- Telegram account (phone sign-in)

/// Step 1: Telegram sends a code to the user's Telegram app (or by SMS).
#[tauri::command]
pub async fn tgu_send_code(phone: String) -> R<()> {
    tguser::send_code(&phone).await
}

/// Step 2: the code. Signs in, or asks for the cloud password next.
#[tauri::command]
pub async fn tgu_code(app: AppHandle, code: String) -> R<tguser::SignInResult> {
    let r = tguser::enter_code(&app, &code).await;
    emit_status(&app);
    r
}

/// Step 3 (only with two-step verification on).
#[tauri::command]
pub async fn tgu_password(app: AppHandle, password: String) -> R<String> {
    let r = tguser::enter_password(&app, &password).await;
    emit_status(&app);
    r
}

#[tauri::command]
pub async fn tgu_cancel() {
    tguser::cancel().await;
}

#[tauri::command]
pub async fn tgu_disconnect(app: AppHandle) -> R<()> {
    tguser::sign_out(&app).await;
    emit_status(&app);
    let _ = app.emit("inbox-new", Vec::<String>::new());
    Ok(())
}

/// For a self-built copy: the api_id / api_hash made at my.telegram.org.
#[tauri::command]
pub fn tgu_set_app_key(app: AppHandle, api_id: String, api_hash: String) -> R<()> {
    tguser::save_api_key(&api_id, &api_hash)?;
    emit_status(&app);
    Ok(())
}

// ---------------------------------------------------------------- inbox

#[tauri::command]
pub fn inbox_list(state: State<AppState>) -> R<Vec<InboxItem>> {
    let rows = state.db.lock().unwrap().inbox()?;
    Ok(rows
        .into_iter()
        .map(|(id, source, body, at)| InboxItem { id, source, at, body: serde_json::from_str(&body).unwrap_or(Value::Null) })
        .collect())
}

#[tauri::command]
pub fn inbox_dismiss(app: AppHandle, state: State<AppState>, ids: Vec<String>) -> R<usize> {
    let n = state.db.lock().unwrap().inbox_remove(&ids)?;
    if n > 0 {
        let _ = app.emit("inbox-changed", ());
    }
    Ok(n)
}

/// "Ora found a promise in Yash's email": clicking it opens the Today screen.
#[tauri::command]
pub fn notify_found(app: AppHandle, title: String, body: String) {
    notify::message(&app, &title, &body, "main:today");
}

/// Restart the pollers for connections that were on when Ora last ran.
pub fn start(app: &AppHandle) {
    let profile = app.state::<AppState>().profile.clone();
    if secret(keychain::google_account(&profile)).is_some() {
        spawn_gmail(app.clone());
    }
    if secret(keychain::telegram_account(&profile)).is_some() {
        spawn_telegram(app.clone());
    }
    if tguser::signed_in(&profile) {
        tguser::start(app);
    }
}
