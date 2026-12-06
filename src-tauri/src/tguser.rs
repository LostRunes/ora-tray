//! Telegram: sign in with your own account (phone number + code), the way Telegram Desktop does.
//!
//! * Nothing to set up for the user: they type their number, then the code Telegram sends to
//!   their Telegram app (or by SMS), and their 2FA password if they have one.
//! * Ora talks to Telegram directly (MTProto, through the `grammers` library). There is no Ora
//!   server. The app needs an `api_id` / `api_hash` from my.telegram.org, made once by whoever
//!   builds Ora (built in with ORA_TG_API_ID / ORA_TG_API_HASH, or pasted into Connections).
//! * What Ora reads: new messages in one-to-one chats with people, both ways (so it also sees the
//!   promises the user makes), from the moment of sign-in on. Not groups, channels, bots, or
//!   Telegram's own service messages (those carry login codes). Secret chats never reach other
//!   devices, so Ora can't see them. Ora never sends anything from the account.
//! * The session key (full account access) lives only in the OS keychain. The rest of the session
//!   state (who the user is, known chats, update position) is in the encrypted database.

use crate::google::Earlier;
use crate::{db, keychain, AppState, R};
use grammers_client::client::{LoginToken, PasswordToken};
use grammers_client::message::Message;
use grammers_client::peer::Peer;
use grammers_client::sender::{SenderPoolFatHandle, UpdatesConfiguration};
use grammers_client::session::updates::UpdatesLike;
use grammers_client::session::types::{DcOption, PeerId, PeerInfo, PeerKind, UpdateState, UpdatesState};
use grammers_client::session::{BoxFuture, Session, SessionData};
use grammers_client::update::Update;
use grammers_client::{Client, InvocationError, SenderPool, SignInError};
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::mpsc;

/// Bumped on sign-out (or a new sign-in) so an old listener stops.
static GEN: AtomicU64 = AtomicU64::new(0);
/// The listener's connection, so Disconnect can close it.
static LIVE: Mutex<Option<SenderPoolFatHandle>> = Mutex::new(None);
/// A sign-in in progress (between "Send code" and the code / password).
static PENDING: tokio::sync::Mutex<Option<Pending>> = tokio::sync::Mutex::const_new(None);

/// Telegram's own service account: it sends login codes. Never read.
const SERVICE_USER: i64 = 777000;
const SAVE_EVERY: Duration = Duration::from_secs(60);
/// How many people's chat keys to keep (needed to fill gaps after Ora was offline).
const MAX_PEERS: usize = 3000;
/// On start, how many recent chats to check for messages missed while Ora was closed.
const BACKFILL_CHATS: usize = 25;
/// How many earlier messages of a chat go along with a new one, as context for the extractor.
const CONTEXT: usize = 4;

// ---------------------------------------------------------------- app key (my.telegram.org)

pub struct ApiKey {
    pub id: i32,
    pub hash: String,
}

fn built_in_key() -> Option<ApiKey> {
    let id = option_env!("ORA_TG_API_ID")?.trim().parse().ok()?;
    let hash = option_env!("ORA_TG_API_HASH")?.trim().to_string();
    valid_hash(&hash).then_some(ApiKey { id, hash })
}

pub fn api_key_built_in() -> bool {
    built_in_key().is_some()
}

/// The app's key: built in, or pasted into Connections by whoever runs a self-built copy.
pub fn api_key() -> Option<ApiKey> {
    built_in_key().or_else(|| {
        let s = keychain::get_text(&keychain::telegram_api_account()).ok().flatten()?;
        parse_api_key(&s).ok()
    })
}

fn valid_hash(h: &str) -> bool {
    h.len() == 32 && h.bytes().all(|b| b.is_ascii_hexdigit())
}

/// "12345678" + "0123456789abcdef0123456789abcdef", stored as "id:hash".
pub fn parse_api_key(s: &str) -> R<ApiKey> {
    let (id, hash) = s.trim().split_once(':').ok_or("expected api_id:api_hash")?;
    let id: i32 = id.trim().parse().map_err(|_| "api_id is a number, like 12345678".to_string())?;
    let hash = hash.trim().to_lowercase();
    if id <= 0 || !valid_hash(&hash) {
        return Err("api_hash is 32 letters and digits (0-9, a-f)".into());
    }
    Ok(ApiKey { id, hash })
}

pub fn save_api_key(id: &str, hash: &str) -> R<()> {
    let k = parse_api_key(&format!("{}:{}", id.trim(), hash.trim()))?;
    keychain::set_text(&keychain::telegram_api_account(), &format!("{}:{}", k.id, k.hash))
}

// ---------------------------------------------------------------- session storage

/// grammers' in-memory session, plus a way to take a copy out for saving.
#[derive(Default)]
pub struct OraSession(Mutex<SessionData>);

#[derive(Debug)]
pub struct Poisoned;
impl std::fmt::Display for Poisoned {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("session lock poisoned")
    }
}
impl std::error::Error for Poisoned {}

impl OraSession {
    fn data(&self) -> Result<std::sync::MutexGuard<'_, SessionData>, Poisoned> {
        self.0.lock().map_err(|_| Poisoned)
    }
}

impl Session for OraSession {
    type Error = Poisoned;

    fn home_dc_id(&self) -> Result<i32, Poisoned> {
        Ok(self.data()?.home_dc)
    }
    fn set_home_dc_id(&self, dc_id: i32) -> BoxFuture<'_, Result<(), Poisoned>> {
        Box::pin(async move {
            self.data()?.home_dc = dc_id;
            Ok(())
        })
    }
    fn dc_option(&self, dc_id: i32) -> Result<Option<DcOption>, Poisoned> {
        Ok(self.data()?.dc_options.get(&dc_id).cloned())
    }
    fn set_dc_option(&self, dc: &DcOption) -> BoxFuture<'_, Result<(), Poisoned>> {
        let dc = dc.clone();
        Box::pin(async move {
            self.data()?.dc_options.insert(dc.id, dc);
            Ok(())
        })
    }
    fn peer(&self, peer: PeerId) -> BoxFuture<'_, Result<Option<PeerInfo>, Poisoned>> {
        Box::pin(async move { Ok(self.data()?.peer_infos.get(&peer).cloned()) })
    }
    fn cache_peer(&self, peer: PeerInfo) -> BoxFuture<'_, Result<(), Poisoned>> {
        Box::pin(async move {
            self.data()?.peer_infos.entry(peer.id()).or_insert_with(|| peer.clone()).extend_info(&peer);
            Ok(())
        })
    }
    fn updates_state(&self) -> BoxFuture<'_, Result<UpdatesState, Poisoned>> {
        Box::pin(async move { Ok(self.data()?.updates_state.clone()) })
    }
    fn set_update_state(&self, update: UpdateState) -> BoxFuture<'_, Result<(), Poisoned>> {
        Box::pin(async move {
            let mut d = self.data()?;
            match update {
                UpdateState::All(s) => d.updates_state = s,
                UpdateState::Primary { pts, date, seq } => {
                    d.updates_state.pts = pts;
                    d.updates_state.date = date;
                    d.updates_state.seq = seq;
                }
                UpdateState::Secondary { qts } => d.updates_state.qts = qts,
                UpdateState::Channel { id, pts } => {
                    d.updates_state.channels.retain(|c| c.id != id);
                    d.updates_state.channels.push(grammers_client::session::types::ChannelState { id, pts });
                }
            }
            Ok(())
        })
    }
}

/// Kept in the OS keychain: the home data centre with its authorization key.
#[derive(Serialize, Deserialize)]
struct Secret {
    dc: DcOption,
}

/// Kept in the encrypted database: everything else grammers needs after a restart.
#[derive(Serialize, Deserialize, Default)]
struct Saved {
    /// One-to-one chats only (users), the signed-in user first.
    peers: Vec<PeerInfo>,
    updates: UpdatesState,
}

impl OraSession {
    fn secret(&self) -> Option<Secret> {
        let d = self.data().ok()?;
        let dc = d.dc_options.get(&d.home_dc)?.clone();
        dc.auth_key.is_some().then_some(Secret { dc })
    }

    fn saved(&self) -> Saved {
        let Ok(d) = self.data() else { return Saved::default() };
        let mut peers: Vec<PeerInfo> = d.peer_infos.values().filter(|p| matches!(p, PeerInfo::User { .. })).cloned().collect();
        peers.sort_by_key(|p| !matches!(p, PeerInfo::User { is_self: Some(true), .. }));
        peers.truncate(MAX_PEERS);
        Saved { peers, updates: d.updates_state.clone() }
    }

    fn restore(secret: Secret, saved: Saved) -> Self {
        let mut d = SessionData { home_dc: secret.dc.id, ..Default::default() };
        d.dc_options.insert(secret.dc.id, secret.dc);
        for p in saved.peers {
            d.peer_infos.insert(p.id(), p);
        }
        d.updates_state = saved.updates;
        OraSession(Mutex::new(d))
    }
}

fn save(app: &AppHandle, session: &OraSession, with_secret: bool) -> R<()> {
    let st = app.state::<AppState>();
    if with_secret {
        let s = session.secret().ok_or("Telegram sign-in did not finish (no session key)")?;
        keychain::set_text(&keychain::telegram_user_account(&st.profile), &serde_json::to_string(&s).map_err(|e| e.to_string())?)?;
    }
    let saved = serde_json::to_string(&session.saved()).map_err(|e| e.to_string())?;
    let db = st.db.lock().unwrap();
    db.set_setting("tgu_session", &saved)
}

fn load(app: &AppHandle) -> Option<OraSession> {
    let st = app.state::<AppState>();
    let s = keychain::get_text(&keychain::telegram_user_account(&st.profile)).ok().flatten()?;
    let secret: Secret = serde_json::from_str(&s).ok()?;
    let saved_text = st.db.lock().unwrap().get_setting("tgu_session").ok().flatten().unwrap_or_default();
    let saved: Saved = serde_json::from_str(&saved_text).unwrap_or_default();
    Some(OraSession::restore(secret, saved))
}

pub fn signed_in(profile: &str) -> bool {
    keychain::get_text(&keychain::telegram_user_account(profile)).ok().flatten().is_some_and(|s| !s.is_empty())
}

// ---------------------------------------------------------------- sign-in

struct Conn {
    client: Client,
    session: Arc<OraSession>,
    handle: SenderPoolFatHandle,
    updates: mpsc::Receiver<UpdatesLike>,
}

fn connect(key: &ApiKey, session: Arc<OraSession>) -> Conn {
    let SenderPool { runner, handle, updates } = SenderPool::new(Arc::clone(&session), key.id);
    let client = Client::new(handle.clone());
    tauri::async_runtime::spawn(runner.run());
    Conn { client, session, handle, updates }
}

enum Step {
    Code(LoginToken),
    Password(PasswordToken),
}

struct Pending {
    conn: Conn,
    step: Step,
}

/// Plain-English text for what Telegram says.
fn explain(e: &InvocationError) -> String {
    match e {
        InvocationError::Rpc(r) => match r.name.as_str() {
            "PHONE_NUMBER_INVALID" => "That number doesn't look right. Start with your country code, like +91 98765 43210.".into(),
            "PHONE_NUMBER_BANNED" => "Telegram has banned this number.".into(),
            "PHONE_CODE_EXPIRED" => "That code has expired. Click \"Send a new code\".".into(),
            "PHONE_CODE_INVALID" => "That code is wrong. Check the latest message from Telegram.".into(),
            "PASSWORD_HASH_INVALID" => "That password is wrong.".into(),
            "API_ID_INVALID" | "API_ID_PUBLISHED_FLOOD" => "Telegram did not accept this copy of Ora's app key (api_id / api_hash).".into(),
            "FLOOD_WAIT" | "FLOOD_PREMIUM_WAIT" => {
                let s = r.value.unwrap_or(60);
                let wait = if s >= 3600 { format!("{} hours", s.div_ceil(3600)) } else { format!("{} minutes", s.div_ceil(60).max(1)) };
                format!("Telegram asks to wait {wait} before trying again.")
            }
            "AUTH_KEY_UNREGISTERED" | "SESSION_REVOKED" | "USER_DEACTIVATED" | "AUTH_KEY_DUPLICATED" => {
                "Telegram signed Ora out (the session was ended, maybe from Settings > Devices). Sign in again.".into()
            }
            other => format!("Telegram said {other} ({})", r.code),
        },
        InvocationError::Io(_) | InvocationError::Dropped(_) => "network: can't reach Telegram".into(),
        other => format!("Telegram error: {other}"),
    }
}

fn is_signed_out(e: &InvocationError) -> bool {
    matches!(e, InvocationError::Rpc(r) if r.code == 401 || r.name == "SESSION_REVOKED" || r.name == "USER_DEACTIVATED")
}

/// Normalises "+91 98765-43210" to "+919876543210".
pub fn clean_phone(s: &str) -> R<String> {
    let digits: String = s.chars().filter(|c| c.is_ascii_digit()).collect();
    if !(7..=15).contains(&digits.len()) {
        return Err("Type your full number with the country code, like +91 98765 43210.".into());
    }
    Ok(format!("+{digits}"))
}

pub async fn send_code(phone: &str) -> R<()> {
    let key = api_key().ok_or("Telegram sign-in is not set up in this copy of Ora yet (see the steps below).")?;
    let phone = clean_phone(phone)?;
    let mut pending = PENDING.lock().await;
    if let Some(old) = pending.take() {
        old.conn.handle.quit();
    }
    let conn = connect(&key, Arc::new(OraSession::default()));
    match conn.client.request_login_code(&phone, &key.hash).await {
        Ok(token) => {
            *pending = Some(Pending { conn, step: Step::Code(token) });
            Ok(())
        }
        Err(e) => {
            conn.handle.quit();
            Err(explain(&e))
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignInResult {
    /// Signed in: the account's name.
    pub account: Option<String>,
    /// The account has a cloud password; ask for it next.
    pub needs_password: bool,
    pub hint: String,
}

pub async fn enter_code(app: &AppHandle, code: &str) -> R<SignInResult> {
    let code: String = code.chars().filter(|c| c.is_ascii_digit()).collect();
    let mut pending = PENDING.lock().await;
    let Some(p) = pending.take() else { return Err("Start again: type your number and click Send code.".into()) };
    let Step::Code(token) = &p.step else {
        *pending = Some(p);
        return Err("Type your Telegram password.".into());
    };
    match p.conn.client.sign_in(token, &code).await {
        Ok(_) => finish(app, p.conn).await.map(|a| SignInResult { account: Some(a), needs_password: false, hint: String::new() }),
        Err(SignInError::PasswordRequired(t)) => {
            let hint = t.hint().unwrap_or_default().to_string();
            *pending = Some(Pending { conn: p.conn, step: Step::Password(t) });
            Ok(SignInResult { account: None, needs_password: true, hint })
        }
        Err(SignInError::InvalidCode) => {
            *pending = Some(p);
            Err("That code is wrong. Check the latest message from Telegram.".into())
        }
        Err(SignInError::SignUpRequired) => {
            p.conn.handle.quit();
            Err("There's no Telegram account for this number. Make one in the Telegram app first.".into())
        }
        Err(SignInError::Other(e)) => {
            let msg = explain(&e);
            if msg.contains("expired") {
                p.conn.handle.quit();
            } else {
                *pending = Some(p);
            }
            Err(msg)
        }
        Err(e) => {
            p.conn.handle.quit();
            Err(e.to_string())
        }
    }
}

pub async fn enter_password(app: &AppHandle, password: &str) -> R<String> {
    let mut pending = PENDING.lock().await;
    let Some(p) = pending.take() else { return Err("Start again: type your number and click Send code.".into()) };
    let Step::Password(token) = p.step else {
        *pending = Some(p);
        return Err("Type the code first.".into());
    };
    match p.conn.client.check_password(token, password.as_bytes()).await {
        Ok(_) => finish(app, p.conn).await,
        Err(SignInError::InvalidPassword(t)) => {
            *pending = Some(Pending { conn: p.conn, step: Step::Password(t) });
            Err("That password is wrong.".into())
        }
        Err(SignInError::Other(e)) => {
            p.conn.handle.quit();
            Err(explain(&e))
        }
        Err(e) => {
            p.conn.handle.quit();
            Err(e.to_string())
        }
    }
}

pub async fn cancel() {
    if let Some(p) = PENDING.lock().await.take() {
        p.conn.handle.quit();
    }
}

/// Signed in: keep the session, note who it is, and start listening from now on.
async fn finish(app: &AppHandle, conn: Conn) -> R<String> {
    let me = conn.client.get_me().await.map_err(|e| explain(&e))?;
    let name = me.full_name();
    let account = match me.username() {
        Some(u) => format!("{name} (@{u})"),
        None => name.clone(),
    };
    // Learn the recent one-to-one chats, so gaps can be filled after Ora was offline.
    let mut dialogs = conn.client.iter_dialogs().limit(200);
    while let Ok(Some(_)) = dialogs.next().await {}

    stop_listener();
    save(app, &conn.session, true)?;
    {
        let st = app.state::<AppState>();
        let db = st.db.lock().unwrap();
        db.set_setting("tgu_account", &account)?;
        db.set_setting("tgu_me", &name)?;
        db.set_setting("tgu_since", &db::now_ms().to_string())?;
        db.set_setting("tgu_error", "")?;
    }
    spawn_listener(app.clone(), conn);
    Ok(account)
}

// ---------------------------------------------------------------- listening

fn stop_listener() -> u64 {
    let gen = GEN.fetch_add(1, Ordering::SeqCst) + 1;
    if let Some(h) = LIVE.lock().unwrap().take() {
        h.quit();
    }
    gen
}

fn set_error(app: &AppHandle, err: &str) {
    let st = app.state::<AppState>();
    let db = st.db.lock().unwrap();
    if db.get_setting("tgu_error").ok().flatten().unwrap_or_default() != err {
        let _ = db.set_setting("tgu_error", err);
        drop(db);
        let _ = app.emit("connections-changed", ());
    }
}

/// After a restart: reconnect with the saved session.
pub fn start(app: &AppHandle) {
    let (Some(key), Some(session)) = (api_key(), load(app)) else { return };
    let conn = connect(&key, Arc::new(session));
    stop_listener();
    spawn_listener(app.clone(), conn);
}

fn spawn_listener(app: AppHandle, conn: Conn) {
    let gen = GEN.load(Ordering::SeqCst);
    *LIVE.lock().unwrap() = Some(conn.handle.clone());
    tauri::async_runtime::spawn(async move {
        let mut conn = Some(conn);
        let mut backoff = 5u64;
        while GEN.load(Ordering::SeqCst) == gen {
            let c = match conn.take() {
                Some(c) => c,
                None => {
                    // reconnect with the saved session after an error
                    let (Some(key), Some(session)) = (api_key(), load(&app)) else { return };
                    let c = connect(&key, Arc::new(session));
                    *LIVE.lock().unwrap() = Some(c.handle.clone());
                    c
                }
            };
            let handle = c.handle.clone();
            let result = listen(&app, gen, c).await;
            handle.quit();
            match result {
                Ok(()) => return, // stopped on purpose
                Err(e) if is_signed_out(&e) => {
                    let st = app.state::<AppState>();
                    let _ = keychain::set_text(&keychain::telegram_user_account(&st.profile), "");
                    set_error(&app, &explain(&e));
                    return;
                }
                Err(e) => {
                    let msg = explain(&e);
                    if !msg.starts_with("network:") || backoff >= 40 {
                        set_error(&app, &msg);
                    }
                }
            }
            for _ in 0..backoff {
                if GEN.load(Ordering::SeqCst) != gen {
                    return;
                }
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
            backoff = (backoff * 2).min(300);
        }
    });
}

/// Body of one queued Telegram message (same shape as the bot's, plus the chat's name).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountMessage {
    /// "tgu:<user>:<message>"
    pub id: String,
    pub sender: String,
    pub from_me: bool,
    pub text: String,
    pub sent_at: i64,
    pub me: String,
    /// The other person in the chat ("" for Saved Messages).
    pub chat: String,
    pub account: bool,
    /// The chat's last few messages before this one (oldest first), read only as context.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub context: Vec<Earlier>,
}

/// Which messages Ora reads: one-to-one chats with people, plus Saved Messages as notes.
pub fn wanted(kind_user: bool, bot: bool, service: bool, text: &str) -> bool {
    kind_user && !bot && !service && !text.trim().is_empty() && !text.starts_with('/')
}

/// The chat a message is in, if Ora reads that chat (a person, or Saved Messages).
struct Chat {
    id: i64,
    /// "" for Saved Messages
    name: String,
    is_self: bool,
}

fn chat_of(peer: Option<&Peer>, m: &Message, my_id: i64) -> Option<Chat> {
    let pid = m.peer_id();
    if pid.kind() != PeerKind::User {
        return None;
    }
    let id = pid.bare_id_unchecked();
    let (name, bot, support, is_self) = match peer {
        Some(Peer::User(u)) => (u.full_name(), u.is_bot(), u.support(), u.is_self() || id == my_id),
        Some(_) => return None,
        None => (String::new(), false, false, id == my_id),
    };
    if bot || support || id == SERVICE_USER {
        return None;
    }
    let name = if is_self {
        String::new()
    } else if name.trim().is_empty() {
        "someone on Telegram".to_string()
    } else {
        name
    };
    Some(Chat { id, name, is_self })
}

/// Up to CONTEXT messages before `before` (newest first in `msgs`), from the last 2 days,
/// returned oldest first.
fn earlier(msgs: &[Message], chat: &Chat, me: &str, before: i64) -> Vec<Earlier> {
    let mut out: Vec<Earlier> = msgs
        .iter()
        .filter(|m| !m.text().trim().is_empty())
        .map(|m| (m, m.date().as_second() * 1000))
        .filter(|(_, at)| *at <= before && before - at <= 2 * 86_400_000)
        .take(CONTEXT)
        .map(|(m, at)| {
            let out = m.outgoing() || chat.is_self;
            Earlier { sender: if out { me.to_string() } else { chat.name.clone() }, from_me: out, text: m.text().chars().take(1000).collect(), sent_at: at }
        })
        .collect();
    out.reverse();
    out
}

/// Queues one message. Returns the inbox id if it was new.
fn queue(app: &AppHandle, me: &str, chat: &Chat, m: &Message, context: Vec<Earlier>) -> Option<String> {
    if !wanted(true, false, false, m.text()) {
        return None;
    }
    let out = m.outgoing() || chat.is_self;
    let body = AccountMessage {
        id: format!("tgu:{}:{}", chat.id, m.id()),
        sender: if out { me.to_string() } else { chat.name.clone() },
        from_me: out,
        text: m.text().to_string(),
        sent_at: m.date().as_second() * 1000,
        me: me.to_string(),
        chat: chat.name.clone(),
        account: true,
        context,
    };
    let st = app.state::<AppState>();
    let db = st.db.lock().unwrap();
    if db.was_seen(&body.id).unwrap_or(false) {
        return None;
    }
    let json = serde_json::to_string(&body).ok()?;
    db.inbox_add(&body.id, "telegram", &json).ok()?.then_some(body.id)
}

/// Telegram often sends private messages to a user's other devices in a short form without the
/// chat's details. Fetch the message again (one request) to learn who the chat is with.
async fn refetch(client: &Client, m: &Message) -> Option<Message> {
    let r = m.peer_ref().await.ok()??;
    client.get_messages_by_id(r, &[m.id()]).await.ok()?.into_iter().next()?
}

/// The chat's last few messages before `m` (one request), for context.
async fn fetch_earlier(client: &Client, m: &Message, chat: &Chat, me: &str) -> Vec<Earlier> {
    let Ok(Some(r)) = m.peer_ref().await else { return vec![] };
    let mut it = client.iter_messages(r).offset_id(m.id()).limit(CONTEXT);
    let mut msgs = vec![];
    while let Ok(Some(x)) = it.next().await {
        msgs.push(x);
    }
    earlier(&msgs, chat, me, m.date().as_second() * 1000)
}

/// On start: read the newest messages of recent one-to-one chats (since sign-in, at most the last
/// 3 days), so nothing is lost while Ora was closed. Messages already seen are skipped.
async fn backfill(app: &AppHandle, client: &Client, me: &str, my_id: i64) -> Result<(), InvocationError> {
    let since = {
        let st = app.state::<AppState>();
        let db = st.db.lock().unwrap();
        db.get_setting("tgu_since").ok().flatten().and_then(|s| s.parse::<i64>().ok()).unwrap_or(0)
    }
    .max(db::now_ms() - 3 * 86_400_000);
    let mut new = vec![];
    let mut dialogs = client.iter_dialogs().limit(BACKFILL_CHATS);
    while let Some(d) = dialogs.next().await? {
        let peer = d.peer();
        if !matches!(peer, Peer::User(_)) {
            continue;
        }
        let Some(r) = peer.to_ref().await.ok().flatten() else { continue };
        // newest first; a few extra older ones are the context of the oldest new message
        let mut it = client.iter_messages(r).limit(20 + CONTEXT);
        let mut msgs = vec![];
        while let Some(m) = it.next().await? {
            msgs.push(m);
        }
        for (i, m) in msgs.iter().enumerate() {
            if m.date().as_second() * 1000 < since {
                break;
            }
            let Some(chat) = chat_of(Some(peer), m, my_id) else { break };
            let context = earlier(&msgs[i + 1..], &chat, me, m.date().as_second() * 1000);
            if let Some(id) = queue(app, me, &chat, m, context) {
                new.push(id);
            }
        }
    }
    if !new.is_empty() {
        let _ = app.emit("inbox-new", new);
    }
    Ok(())
}

async fn listen(app: &AppHandle, gen: u64, c: Conn) -> Result<(), InvocationError> {
    let Conn { client, session, updates, .. } = c;
    let mut stream = client
        .stream_updates(updates, UpdatesConfiguration { catch_up: true })
        .await
        .map_err(|e| InvocationError::Io(std::io::Error::other(e.to_string())))?;
    // who "me" is, for the extractor and for Saved Messages
    let user = client.get_me().await?;
    let me = user.full_name();
    let my_id = user.id().bare_id_unchecked();
    {
        let st = app.state::<AppState>();
        let _ = st.db.lock().unwrap().set_setting("tgu_me", &me);
    }
    set_error(app, "");
    if let Err(e) = backfill(app, &client, &me, my_id).await {
        if is_signed_out(&e) {
            return Err(e);
        }
    }
    let mut last_save = std::time::Instant::now();
    loop {
        // No timeout around next(): it is not safe to cancel half-way. Disconnect closes the
        // connection instead, which ends next() with an error.
        let next = stream.next().await;
        if GEN.load(Ordering::SeqCst) != gen {
            let _ = stream.sync_update_state().await;
            let _ = save(app, &session, false);
            return Ok(());
        }
        let mut queued = false;
        match next {
            Err(e) => {
                let _ = save(app, &session, false);
                return Err(e);
            }
            Ok(Update::NewMessage(m)) if m.peer_id().kind() == PeerKind::User && wanted(true, false, false, m.text()) => {
                let fetched = if m.peer().is_none() { refetch(&client, &m).await } else { None };
                let peer = m.peer().or_else(|| fetched.as_ref().and_then(|f| f.peer()));
                if let Some(chat) = chat_of(peer, &m, my_id) {
                    let context = fetch_earlier(&client, &m, &chat, &me).await;
                    if let Some(id) = queue(app, &me, &chat, &m, context) {
                        let _ = app.emit("inbox-new", vec![id]);
                        queued = true;
                    }
                }
            }
            Ok(_) => {}
        }
        if queued || last_save.elapsed() >= SAVE_EVERY {
            let _ = stream.sync_update_state().await;
            let _ = save(app, &session, false);
            last_save = std::time::Instant::now();
        }
    }
}

/// Disconnect: ends the session on Telegram's side too (it disappears from Settings > Devices).
pub async fn sign_out(app: &AppHandle) {
    cancel().await;
    stop_listener();
    let st = app.state::<AppState>();
    if let (Some(key), Some(session)) = (api_key(), load(app)) {
        let c = connect(&key, Arc::new(session));
        let _ = tokio::time::timeout(Duration::from_secs(10), c.client.sign_out()).await;
        c.handle.quit();
    }
    let _ = keychain::set_text(&keychain::telegram_user_account(&st.profile), "");
    let db = st.db.lock().unwrap();
    for k in ["tgu_account", "tgu_me", "tgu_since", "tgu_error", "tgu_session"] {
        let _ = db.set_setting(k, "");
    }
    let _ = db.inbox_clear_prefix("tgu:");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn phone_numbers() {
        assert_eq!(clean_phone("+91 98765-43210").unwrap(), "+919876543210");
        assert_eq!(clean_phone("  (1) 415 555 0100 ").unwrap(), "+14155550100");
        assert!(clean_phone("12345").is_err());
        assert!(clean_phone("call me").is_err());
    }

    #[test]
    fn app_keys() {
        let k = parse_api_key("123456: 0123456789ABCDEF0123456789abcdef ").unwrap();
        assert_eq!((k.id, k.hash.as_str()), (123456, "0123456789abcdef0123456789abcdef"));
        assert!(parse_api_key("abc:0123456789abcdef0123456789abcdef").is_err());
        assert!(parse_api_key("123456:tooshort").is_err());
        assert!(parse_api_key("0123456789abcdef0123456789abcdef").is_err());
    }

    #[test]
    fn only_people_are_read() {
        assert!(wanted(true, false, false, "I'll send it Friday"));
        assert!(!wanted(false, false, false, "group message"));
        assert!(!wanted(true, true, false, "bot message"));
        assert!(!wanted(true, false, true, "Login code: 12345"));
        assert!(!wanted(true, false, false, "  "));
        assert!(!wanted(true, false, false, "/start"));
    }

    #[test]
    fn session_round_trip_keeps_key_and_people_only() {
        let s = OraSession::default();
        {
            let mut d = s.data().unwrap();
            let home = d.home_dc;
            d.dc_options.get_mut(&home).unwrap().auth_key = Some([7u8; 256]);
            d.peer_infos.insert(PeerId::self_user(), PeerInfo::User { id: 1, auth: None, bot: Some(false), is_self: Some(true) });
            d.updates_state.pts = 42;
        }
        let secret = s.secret().expect("home dc has a key");
        let json = serde_json::to_string(&secret).unwrap();
        assert!(json.len() < 2000, "fits a Windows credential: {}", json.len());
        let saved = s.saved();
        assert_eq!(saved.updates.pts, 42);
        let back = OraSession::restore(serde_json::from_str(&json).unwrap(), serde_json::from_str(&serde_json::to_string(&saved).unwrap()).unwrap());
        let d = back.data().unwrap();
        assert_eq!(d.dc_options[&d.home_dc].auth_key, Some([7u8; 256]));
        assert_eq!(d.updates_state.pts, 42);
        assert_eq!(d.peer_infos.len(), 1);
    }
}

/// Talks to Telegram for real: `cargo test -- --ignored reaches_telegram`. With a made-up app key
/// Telegram must answer API_ID_INVALID, which proves the MTProto connection, encryption handshake
/// and error handling work end to end, without needing an account.
#[cfg(test)]
#[test]
#[ignore]
fn reaches_telegram() {
    tauri::async_runtime::block_on(async {
        let key = ApiKey { id: 1, hash: "0".repeat(32) };
        let c = connect(&key, Arc::new(OraSession::default()));
        let r = tokio::time::timeout(Duration::from_secs(30), c.client.request_login_code("+15550000000", &key.hash)).await;
        c.handle.quit();
        let err = match r.expect("Telegram answered within 30 s") {
            Ok(_) => panic!("a made-up app key must be refused"),
            Err(e) => e,
        };
        assert!(explain(&err).contains("app key"), "{err}");
    });
}

/// The app key built into this binary (repo secrets in CI) is accepted by Telegram: it asks for a
/// code for a made-up number, so no code is sent to anyone. A bad key would fail with API_ID_INVALID.
#[cfg(test)]
#[test]
#[ignore]
fn built_in_key_is_accepted() {
    let key = built_in_key().expect("build with ORA_TG_API_ID and ORA_TG_API_HASH set");
    tauri::async_runtime::block_on(async {
        let c = connect(&key, Arc::new(OraSession::default()));
        let r = tokio::time::timeout(Duration::from_secs(30), c.client.request_login_code("+15550000000", &key.hash)).await;
        c.handle.quit();
        if let Err(e) = r.expect("Telegram answered within 30 s") {
            assert!(!explain(&e).contains("app key"), "Telegram refused the built-in key: {e}");
        }
    });
}
