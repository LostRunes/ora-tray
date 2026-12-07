//! Google connection: "Sign in with Google" (read new Gmail, add events to Google Calendar).
//!
//! * Sign-in is the standard flow for desktop apps (OAuth 2.0 with PKCE and a loopback
//!   redirect): Ora opens the user's browser at Google's consent page, Google redirects to
//!   `http://127.0.0.1:<random port>` where Ora is listening for that one request, and Ora
//!   trades the code for a refresh token. Ora never sees the user's password.
//! * Scopes: `gmail.readonly` (read only, never sends or changes mail) and
//!   `calendar.events` (only used when the user clicks "Add to Google Calendar").
//! * The refresh token lives only in the OS keychain; access tokens only in memory.
//! * The OAuth client (one per app, not per user) comes from the build
//!   (`ORA_GOOGLE_CLIENT_ID` / `ORA_GOOGLE_CLIENT_SECRET`) or, for a self-built copy, from
//!   the client JSON downloaded from Google Cloud, saved in the keychain from Connections.
//!   For desktop apps Google does not treat that secret as confidential: PKCE protects the flow.

use crate::keychain;
use base64::{engine::general_purpose::URL_SAFE, engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rand::RngCore;
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

type R<T> = Result<T, String>;

pub const SCOPES: &str =
    "openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/calendar.events";
const AUTH_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(300);

/// Set by "Cancel" while the browser sign-in is waiting.
pub static CANCEL: AtomicBool = AtomicBool::new(false);
/// Only one browser sign-in at a time.
static IN_PROGRESS: AtomicBool = AtomicBool::new(false);
/// Set by a new sign-in to end the one still waiting.
static SUPERSEDE: AtomicBool = AtomicBool::new(false);
/// The error a replaced sign-in ends with; the Connections screen doesn't show it.
pub const SUPERSEDED: &str = "superseded";

struct Busy;
impl Drop for Busy {
    fn drop(&mut self) {
        IN_PROGRESS.store(false, Ordering::SeqCst);
    }
}

pub struct ClientId {
    pub id: String,
    pub secret: String,
}

/// The app's OAuth client: built in, or imported once from Google Cloud's JSON.
pub fn client() -> Option<ClientId> {
    if let (Some(id), Some(secret)) = (option_env!("ORA_GOOGLE_CLIENT_ID"), option_env!("ORA_GOOGLE_CLIENT_SECRET")) {
        if !id.is_empty() {
            return Some(ClientId { id: id.into(), secret: secret.into() });
        }
    }
    let raw = keychain::get_text(&keychain::google_client_account()).ok()??;
    let v: Value = serde_json::from_str(&raw).ok()?;
    Some(ClientId { id: v["client_id"].as_str()?.into(), secret: v["client_secret"].as_str().unwrap_or_default().into() })
}

pub fn client_built_in() -> bool {
    option_env!("ORA_GOOGLE_CLIENT_ID").is_some_and(|s| !s.is_empty())
}

/// Accepts Google Cloud's "Download JSON" for a Desktop OAuth client (`{"installed": {...}}`),
/// or an "authorized user" token file (`client_id`, `client_secret`, `refresh_token`). Saves the
/// client in the keychain and returns the refresh token if the file had one.
pub fn import_client_json(text: &str) -> R<Option<String>> {
    let (id, secret, refresh) = parse_client_json(text)?;
    keychain::set_text(&keychain::google_client_account(), &json!({ "client_id": id, "client_secret": secret }).to_string())?;
    Ok(refresh)
}

/// (client_id, client_secret, refresh_token if any)
fn parse_client_json(text: &str) -> R<(String, String, Option<String>)> {
    let v: Value = serde_json::from_str(text).map_err(|_| "That file is not JSON".to_string())?;
    let c = if v["installed"].is_object() { &v["installed"] } else if v["web"].is_object() { &v["web"] } else { &v };
    let id = c["client_id"].as_str().filter(|s| s.ends_with(".apps.googleusercontent.com"));
    let Some(id) = id else {
        return Err("No Google OAuth client_id in that file. Download it from Google Cloud > APIs & Services > Credentials.".into());
    };
    let secret = c["client_secret"].as_str().unwrap_or_default().to_string();
    Ok((id.to_string(), secret, v["refresh_token"].as_str().map(str::to_string)))
}

fn b64url(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

fn random(n: usize) -> Vec<u8> {
    let mut b = vec![0u8; n];
    rand::thread_rng().fill_bytes(&mut b);
    b
}

pub fn urlencode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

fn urldecode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'+' => out.push(b' '),
            b'%' if i + 2 < b.len() && b[i + 1].is_ascii_hexdigit() && b[i + 2].is_ascii_hexdigit() => {
                match u8::from_str_radix(std::str::from_utf8(&b[i + 1..i + 3]).unwrap_or("zz"), 16) {
                    Ok(x) => {
                        out.push(x);
                        i += 2;
                    }
                    Err(_) => out.push(b'%'),
                }
            }
            c => out.push(c),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn query_param(query: &str, key: &str) -> Option<String> {
    query.split('&').find_map(|kv| {
        let (k, v) = kv.split_once('=')?;
        (k == key).then(|| urldecode(v))
    })
}

fn http() -> ureq::Agent {
    ureq::AgentBuilder::new().timeout_connect(Duration::from_secs(10)).timeout(Duration::from_secs(20)).build()
}

/// Opens the system browser. Separate from the webview: the user signs in on Google's own page.
pub fn open_browser(url: &str) -> R<()> {
    #[cfg(windows)]
    let r = std::process::Command::new("rundll32").args(["url.dll,FileProtocolHandler", url]).spawn();
    #[cfg(target_os = "macos")]
    let r = std::process::Command::new("open").arg(url).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let r = std::process::Command::new("xdg-open").arg(url).spawn();
    r.map(|_| ()).map_err(|e| format!("could not open the browser: {e}"))
}

const DONE_PAGE: &str = "<!doctype html><meta charset=utf-8><title>Ora</title>\
<body style=\"font:16px system-ui;display:grid;place-items:center;height:90vh;color:#222\">\
<div><h2>Ora is connected to Google</h2><p>You can close this tab and go back to Ora.</p></div>";

/// Browser sign-in. Blocks until Google redirects back (or 5 minutes / Cancel).
/// Returns the refresh token.
/// The sign-in link of the sign-in in progress, so the user can open it in another browser (the
/// one where the right Google account is signed in). It only works on this computer: Google sends
/// the browser back to 127.0.0.1, where Ora is waiting.
static LINK: std::sync::Mutex<String> = std::sync::Mutex::new(String::new());

pub fn current_link() -> String {
    LINK.lock().unwrap().clone()
}

struct ClearLink;
impl Drop for ClearLink {
    fn drop(&mut self) {
        LINK.lock().unwrap().clear();
    }
}

/// Takes the one sign-in slot, ending a sign-in that is still waiting (it notices within 200 ms).
fn claim() -> R<Busy> {
    let asked = Instant::now();
    while IN_PROGRESS.swap(true, Ordering::SeqCst) {
        SUPERSEDE.store(true, Ordering::SeqCst);
        if asked.elapsed() > Duration::from_secs(5) {
            return Err("A Google sign-in is already waiting in your browser. Finish it or press Cancel.".into());
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    CANCEL.store(false, Ordering::SeqCst);
    SUPERSEDE.store(false, Ordering::SeqCst);
    Ok(Busy)
}

pub fn sign_in(client: &ClientId) -> R<String> {
    // A sign-in still waiting (its tab closed, or the Connections screen reopened) is replaced by
    // this one rather than blocking it: the old one ends with SUPERSEDED, which the screen ignores.
    let _busy = claim()?;
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let redirect = format!("http://127.0.0.1:{port}");
    let verifier = b64url(&random(32));
    let challenge = b64url(&Sha256::digest(verifier.as_bytes()));
    let state = b64url(&random(16));
    let url = format!(
        "{AUTH_URL}?client_id={}&redirect_uri={}&response_type=code&scope={}&code_challenge={challenge}\
         &code_challenge_method=S256&state={state}&access_type=offline&prompt=consent%20select_account",
        urlencode(&client.id),
        urlencode(&redirect),
        urlencode(SCOPES),
    );
    *LINK.lock().unwrap() = url.clone();
    let _clear = ClearLink;
    open_browser(&url)?;

    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let started = Instant::now();
    let code = loop {
        if SUPERSEDE.load(Ordering::SeqCst) {
            return Err(SUPERSEDED.into());
        }
        if CANCEL.load(Ordering::SeqCst) {
            return Err("Sign-in cancelled".into());
        }
        if started.elapsed() > SIGN_IN_TIMEOUT {
            return Err("Sign-in timed out. Try again.".into());
        }
        let (mut stream, _) = match listener.accept() {
            Ok(x) => x,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(200));
                continue;
            }
            Err(e) => return Err(e.to_string()),
        };
        let _ = stream.set_nonblocking(false);
        let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
        let mut buf = [0u8; 4096];
        let n = stream.read(&mut buf).unwrap_or(0);
        let req = String::from_utf8_lossy(&buf[..n]);
        // "GET /?state=...&code=...&scope=... HTTP/1.1"
        let path = req.split_whitespace().nth(1).unwrap_or("/");
        let query = path.split_once('?').map(|x| x.1).unwrap_or("");
        let reply = |s: &mut std::net::TcpStream, body: &str| {
            let _ = write!(s, "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
        };
        if query.is_empty() {
            reply(&mut stream, ""); // favicon and the like
            continue;
        }
        if query_param(query, "state").as_deref() != Some(state.as_str()) {
            reply(&mut stream, "Ora: this sign-in link is stale. Start again from Ora.");
            continue;
        }
        if let Some(err) = query_param(query, "error") {
            reply(&mut stream, "Ora was not connected. You can close this tab.");
            return Err(if err == "access_denied" { "You declined access in the browser".into() } else { format!("Google said: {err}") });
        }
        let Some(code) = query_param(query, "code") else { continue };
        reply(&mut stream, DONE_PAGE);
        break code;
    };

    let resp: Value = http()
        .post(TOKEN_URL)
        .send_form(&[
            ("code", &code),
            ("client_id", &client.id),
            ("client_secret", &client.secret),
            ("redirect_uri", &redirect),
            ("grant_type", "authorization_code"),
            ("code_verifier", &verifier),
        ])
        .map_err(|e| match e {
            ureq::Error::Status(code, r) => format!("Google token exchange failed (HTTP {code}): {}", r.into_string().unwrap_or_default()),
            other => format!("network: {other}"),
        })?
        .into_json()
        .map_err(|e| e.to_string())?;
    resp["refresh_token"].as_str().map(str::to_string).ok_or_else(|| "Google sent no refresh token".into())
}

/// Revoke the refresh token at Google (best effort), used by Disconnect.
pub fn revoke(refresh: &str) {
    let _ = http().post("https://oauth2.googleapis.com/revoke").send_form(&[("token", refresh)]);
}

// ---------------------------------------------------------------- API client

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Mail {
    pub id: String,
    pub from: String,
    pub to: String,
    pub subject: String,
    pub text: String,
    pub sent_at: i64,
    pub from_me: bool,
    /// The message this one replies to (from the quoted part), so "Sure, will do by Friday" can
    /// be read together with the "Can you send the deck?" it answers.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub context: Vec<Earlier>,
}

/// An earlier message in the same conversation, sent along as context for the extractor. It is
/// only read, never turned into a promise of its own.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Earlier {
    pub sender: String,
    pub from_me: bool,
    pub text: String,
    pub sent_at: i64,
}

pub struct Google {
    access: Option<(String, Instant)>,
    pub me: Option<String>,
    http: ureq::Agent,
}

impl Google {
    pub fn new() -> Self {
        Self { access: None, me: None, http: http() }
    }

    fn token(&mut self, refresh: &str) -> R<String> {
        if let Some((t, at)) = &self.access {
            if at.elapsed() < Duration::from_secs(50 * 60) {
                return Ok(t.clone());
            }
        }
        let c = client().ok_or("Google sign-in is not set up in this copy of Ora")?;
        let resp: Value = self
            .http
            .post(TOKEN_URL)
            .send_form(&[
                ("client_id", c.id.as_str()),
                ("client_secret", c.secret.as_str()),
                ("refresh_token", refresh),
                ("grant_type", "refresh_token"),
            ])
            .map_err(|e| match e {
                ureq::Error::Status(400 | 401, _) => {
                    "Google sign-in expired or was revoked. Sign in again in Connections.".to_string()
                }
                ureq::Error::Status(code, _) => format!("Google token endpoint HTTP {code}"),
                other => format!("network: {other}"),
            })?
            .into_json()
            .map_err(|e| e.to_string())?;
        let t = resp["access_token"].as_str().ok_or("no access_token in Google's reply")?.to_string();
        self.access = Some((t.clone(), Instant::now()));
        Ok(t)
    }

    fn get(&mut self, refresh: &str, url: &str) -> R<Value> {
        let t = self.token(refresh)?;
        let mut attempt = 0;
        let resp = loop {
            match self.http.get(url).set("Authorization", &format!("Bearer {t}")).call() {
                // a pooled connection the network dropped fails once, then reconnects
                Err(ureq::Error::Transport(_)) if attempt < 2 => {
                    attempt += 1;
                    std::thread::sleep(Duration::from_millis(1500));
                }
                other => break other,
            }
        };
        resp.map_err(|e| match e {
            ureq::Error::Status(401, _) => {
                self.access = None;
                "Gmail: access token expired, retrying".to_string()
            }
            ureq::Error::Status(403, _) => "Gmail access was not granted. Sign in again and allow reading mail.".to_string(),
            ureq::Error::Status(code, _) => format!("Gmail HTTP {code}"),
            other => format!("network: {other}"),
        })?
        .into_json()
        .map_err(|e| e.to_string())
    }

    /// Checks the sign-in works and returns the account's address.
    pub fn profile(&mut self, refresh: &str) -> R<String> {
        let v = self.get(refresh, "https://gmail.googleapis.com/gmail/v1/users/me/profile")?;
        let me = v["emailAddress"].as_str().unwrap_or_default().to_lowercase();
        self.me = Some(me.clone());
        Ok(me)
    }

    /// Ids of inbox/sent messages received after `after_secs` (unix seconds), oldest first.
    pub fn list_new(&mut self, refresh: &str, after_secs: i64) -> R<Vec<String>> {
        let q = format!("after:{after_secs} (in:inbox OR in:sent) -category:promotions -category:social");
        let url = format!("https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=25&q={}", urlencode(&q));
        let v = self.get(refresh, &url)?;
        let mut ids: Vec<String> = v["messages"]
            .as_array()
            .map(|a| a.iter().filter_map(|m| m["id"].as_str().map(str::to_string)).collect())
            .unwrap_or_default();
        ids.reverse();
        Ok(ids)
    }

    pub fn fetch(&mut self, refresh: &str, id: &str) -> R<Mail> {
        let v = self.get(refresh, &format!("https://gmail.googleapis.com/gmail/v1/users/me/messages/{id}?format=full"))?;
        let header = |name: &str| -> String {
            v["payload"]["headers"]
                .as_array()
                .and_then(|hs| hs.iter().find(|h| h["name"].as_str().is_some_and(|n| n.eq_ignore_ascii_case(name))))
                .and_then(|h| h["value"].as_str())
                .unwrap_or_default()
                .to_string()
        };
        let from = header("From");
        let me = self.me.clone().unwrap_or_default();
        let text = find_text(&v["payload"]).unwrap_or_else(|| v["snippet"].as_str().unwrap_or_default().to_string());
        let sent_at = v["internalDate"].as_str().and_then(|s| s.parse().ok()).unwrap_or_else(crate::db::now_ms);
        let context = quoted(&text, &me)
            .map(|(sender, from_me, text)| vec![Earlier { sender, from_me, text, sent_at: sent_at - 1 }])
            .unwrap_or_default();
        Ok(Mail {
            id: id.to_string(),
            from_me: !me.is_empty() && from.to_lowercase().contains(&me),
            from,
            to: header("To"),
            subject: header("Subject"),
            text: strip_quoted(&text),
            sent_at,
            context,
        })
    }

    /// Adds an event to the user's primary Google Calendar. Returns its link.
    pub fn add_event(&mut self, refresh: &str, event: &Value) -> R<String> {
        let t = self.token(refresh)?;
        let v: Value = self
            .http
            .post("https://www.googleapis.com/calendar/v3/calendars/primary/events")
            .set("Authorization", &format!("Bearer {t}"))
            .send_json(event.clone())
            .map_err(|e| match e {
                ureq::Error::Status(403, _) => {
                    "Google Calendar refused: this sign-in doesn't include calendar access. Sign in again.".to_string()
                }
                ureq::Error::Status(401, _) => {
                    self.access = None;
                    "Google sign-in expired, try again".to_string()
                }
                ureq::Error::Status(code, _) => format!("Google Calendar HTTP {code}"),
                other => format!("network: {other}"),
            })?
            .into_json()
            .map_err(|e| e.to_string())?;
        Ok(v["htmlLink"].as_str().unwrap_or_default().to_string())
    }
}

/// Unix milliseconds -> RFC 3339 UTC ("2026-12-03T13:30:00Z"), without a date library.
pub fn rfc3339_utc(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    let z = days + 719_468; // civil_from_days (Howard Hinnant)
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", rem / 3600, rem % 3600 / 60, rem % 60)
}

/// First text/plain part, depth first (falls back to text/html with the tags removed).
fn find_text(part: &Value) -> Option<String> {
    let mime = part["mimeType"].as_str().unwrap_or_default();
    if mime == "text/plain" {
        return decode(part["body"]["data"].as_str()?);
    }
    if let Some(parts) = part["parts"].as_array() {
        for p in parts {
            if let Some(t) = find_text(p) {
                return Some(t);
            }
        }
    }
    if mime == "text/html" {
        let html = decode(part["body"]["data"].as_str()?)?;
        let mut out = String::new();
        let mut in_tag = false;
        for c in html.replace("<br>", "\n").replace("</p>", "\n").replace("</div>", "\n").chars() {
            match c {
                '<' => in_tag = true,
                '>' => in_tag = false,
                _ if !in_tag => out.push(c),
                _ => {}
            }
        }
        return Some(out.replace("&nbsp;", " ").replace("&#39;", "'").replace("&amp;", "&"));
    }
    None
}

fn decode(data: &str) -> Option<String> {
    let padded = match data.len() % 4 {
        2 => format!("{data}=="),
        3 => format!("{data}="),
        _ => data.to_string(),
    };
    URL_SAFE.decode(padded).ok().map(|b| String::from_utf8_lossy(&b).into_owned())
}

/// Drop the quoted previous message ("On Tue, X wrote:" and lines starting with '>').
pub fn strip_quoted(body: &str) -> String {
    let mut out = Vec::new();
    for line in body.lines() {
        let t = line.trim();
        if t.starts_with('>') {
            continue;
        }
        if (t.starts_with("On ") && t.ends_with("wrote:")) || t.starts_with("-----Original Message") {
            break;
        }
        out.push(line);
    }
    out.join("\n").trim().chars().take(4000).collect()
}

/// The quoted message a reply answers: (author, written by me, text). Reads the usual
/// "On <date>, <name> <email> wrote:" line and the "> " lines under it (one level only).
pub fn quoted(body: &str, me: &str) -> Option<(String, bool, String)> {
    let lines: Vec<&str> = body.lines().collect();
    let at = lines.iter().position(|l| {
        let t = l.trim();
        t.starts_with("On ") && t.ends_with("wrote:")
    })?;
    let header = lines[at].trim().trim_start_matches("On ").trim_end_matches("wrote:").trim();
    let email = header.split('<').nth(1).and_then(|s| s.split('>').next()).unwrap_or_default().to_lowercase();
    let from_me = !me.is_empty() && email.contains(&me.to_lowercase());
    let before_email = header.split('<').next().unwrap_or(header).trim();
    // "Tue, Dec 2, 2026 at 5:00 PM Yash Mehta" or "Tue, 2 Dec 2026, Yash"
    let after_time = ["AM ", "PM ", "am ", "pm "].iter().filter_map(|m| before_email.rfind(m).map(|i| i + m.len())).max();
    let name = match after_time {
        Some(i) => &before_email[i..],
        None => before_email.rsplit(',').next().unwrap_or(before_email),
    };
    let name = name.trim().trim_matches('"').trim();
    let sender = if name.is_empty() || name.chars().all(|c| c.is_ascii_digit() || c.is_whitespace()) { email } else { name.to_string() };
    let mut out = vec![];
    for l in &lines[at + 1..] {
        let Some(q) = l.trim_start().strip_prefix('>') else {
            if out.is_empty() { continue } else { break }
        };
        let q = q.strip_prefix(' ').unwrap_or(q);
        if q.starts_with('>') {
            continue; // older messages further down the thread
        }
        if q.trim().starts_with("On ") && q.trim().ends_with("wrote:") {
            break;
        }
        out.push(q);
    }
    let text: String = out.join("\n").trim().chars().take(1500).collect();
    (!text.is_empty() && !sender.is_empty()).then_some((sender, from_me, text))
}

#[cfg(test)]
mod tests {

    #[test]
    fn a_new_sign_in_replaces_one_still_waiting() {
        let first = claim().unwrap();
        // the waiting sign-in's loop: ends when told to, like sign_in does
        let waiter = std::thread::spawn(move || {
            let _held = first;
            let start = Instant::now();
            while !SUPERSEDE.load(Ordering::SeqCst) {
                assert!(start.elapsed() < Duration::from_secs(5), "never told to stop");
                std::thread::sleep(Duration::from_millis(50));
            }
        });
        let second = claim().expect("the new sign-in takes over");
        waiter.join().unwrap();
        assert!(!SUPERSEDE.load(Ordering::SeqCst), "the new sign-in must not end itself");
        drop(second);
        assert!(!IN_PROGRESS.load(Ordering::SeqCst));
    }

    use super::*;

    #[test]
    fn quoted_reply_becomes_context() {
        let body = "Sure, will do by Friday.\n\nOn Tue, Dec 2, 2026 at 5:00 PM Yash Mehta <yash@example.com> wrote:\n> Can you send the deck to the client?\n> Thanks\n>\n> > On Mon, ... wrote:\n> > older stuff";
        let (who, mine, text) = quoted(body, "me@example.com").unwrap();
        assert_eq!(who, "Yash Mehta");
        assert!(!mine);
        assert_eq!(text, "Can you send the deck to the client?\nThanks");
        let (who, mine, _) = quoted("ok\nOn Tue, 2 Dec 2026, Me Rao <ME@example.com> wrote:\n> I'll send it", "me@example.com").unwrap();
        assert_eq!((who.as_str(), mine), ("Me Rao", true));
        assert_eq!(quoted("no quote here", "me@example.com"), None);
    }

    #[test]
    fn helpers() {
        assert_eq!(strip_quoted("I'll send it Friday.\n\nOn Tue, 2 Dec 2026, Yash wrote:\n> can you send it?"), "I'll send it Friday.");
        assert_eq!(decode("SSdsbCBzZW5kIGl0").unwrap(), "I'll send it");
        assert_eq!(rfc3339_utc(1_796_304_600_000), "2026-12-03T13:30:00Z");
        assert_eq!(urldecode("4%2F0Ab_c+d"), "4/0Ab_c d");
        assert_eq!(urldecode("100%"), "100%");
        assert_eq!(urldecode("%+1x"), "% 1x", "a sign is not a hex digit, so the % stays literal");
        assert_eq!(query_param("state=abc&code=4%2Fx", "code").as_deref(), Some("4/x"));
    }

    #[test]
    fn client_files() {
        let id = "1-a.apps.googleusercontent.com";
        // Google Cloud's "Download JSON" for a Desktop client
        let desktop = serde_json::json!({ "installed": { "client_id": id, "client_secret": "s" } }).to_string();
        assert_eq!(parse_client_json(&desktop).unwrap(), (id.into(), "s".into(), None));
        // a Web client
        let web = serde_json::json!({ "web": { "client_id": id } }).to_string();
        assert_eq!(parse_client_json(&web).unwrap().0, id);
        // an authorized-user token file also carries the sign-in
        let token = serde_json::json!({ "client_id": id, "client_secret": "s", "refresh_token": "1//r" }).to_string();
        assert_eq!(parse_client_json(&token).unwrap().2.as_deref(), Some("1//r"));
        assert!(parse_client_json(&serde_json::json!({ "client_id": "not-google" }).to_string()).is_err());
        assert!(parse_client_json("nope").is_err());
    }
}
