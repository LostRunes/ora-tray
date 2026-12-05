//! Real Gmail connector (read-only use of the Gmail REST API).
//!
//! * Uses an OAuth "authorized user" token file (client_id, client_secret, refresh_token),
//!   e.g. the token.json a Google sign-in script produces. Ora reads the file, refreshes
//!   an access token in memory and never writes the file or sends anything.
//! * Polls for messages newer than the moment the connector was turned on, so only
//!   new mail is processed. Seen message ids are kept in SQLite.
//! * Each new message (inbox or sent) is handed to the UI as an event; the on-device
//!   extractor looks for promises and the user approves them.

use base64::{engine::general_purpose::URL_SAFE as B64URL, Engine};
use serde::Serialize;
use serde_json::Value;
use std::path::Path;

pub struct Gmail {
    access_token: Option<(String, std::time::Instant)>,
    pub me: Option<String>,
    http: ureq::Agent,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Mail {
    pub id: String,
    pub from_name: String,
    pub from_email: String,
    pub to_name: String,
    pub to_email: String,
    pub subject: String,
    pub body: String,
    pub from_me: bool,
}

type R<T> = Result<T, String>;

impl Gmail {
    pub fn new() -> Self {
        // Timeouts so a dead network never blocks the background thread.
        let http = ureq::AgentBuilder::new()
            .timeout_connect(std::time::Duration::from_secs(10))
            .timeout(std::time::Duration::from_secs(20))
            .build();
        Self { access_token: None, me: None, http }
    }

    pub fn token(&mut self, token_file: &Path) -> R<String> {
        if let Some((t, at)) = &self.access_token {
            if at.elapsed().as_secs() < 50 * 60 {
                return Ok(t.clone());
            }
        }
        let raw = std::fs::read_to_string(token_file).map_err(|e| format!("token file: {e}"))?;
        let v: Value = serde_json::from_str(&raw).map_err(|_| "token file is not JSON".to_string())?;
        let field = |k: &str| v.get(k).and_then(|x| x.as_str()).map(str::to_string).ok_or(format!("token file has no {k}"));
        let uri = field("token_uri").unwrap_or_else(|_| "https://oauth2.googleapis.com/token".into());
        let resp: Value = self.http.post(&uri)
            .send_form(&[
                ("client_id", &field("client_id")?),
                ("client_secret", &field("client_secret")?),
                ("refresh_token", &field("refresh_token")?),
                ("grant_type", "refresh_token"),
            ])
            .map_err(|e| match e {
                ureq::Error::Status(400, _) | ureq::Error::Status(401, _) => {
                    "Google rejected the sign-in (expired or revoked). Create a fresh token file and connect again.".to_string()
                }
                ureq::Error::Status(code, _) => format!("Google token endpoint HTTP {code}"),
                other => format!("network: {other}"),
            })?
            .into_json()
            .map_err(|e| e.to_string())?;
        let t = resp["access_token"].as_str().ok_or("no access_token in Google's reply")?.to_string();
        self.access_token = Some((t.clone(), std::time::Instant::now()));
        Ok(t)
    }

    fn get(&mut self, token_file: &Path, url: &str) -> R<Value> {
        let t = self.token(token_file)?;
        // Retry transport failures (e.g. "connection forcibly closed", os error 10054) a couple of
        // times: a pooled keep-alive connection that the network dropped fails once, then reconnects.
        let mut attempt = 0;
        let resp = loop {
            match self.http.get(url).set("Authorization", &format!("Bearer {t}")).call() {
                Err(ureq::Error::Transport(_)) if attempt < 2 => {
                    attempt += 1;
                    std::thread::sleep(std::time::Duration::from_millis(1500));
                }
                other => break other,
            }
        };
        resp
            .map_err(|e| match e {
                ureq::Error::Status(401, _) => {
                    self.access_token = None;
                    "Gmail: access token expired, retrying".to_string()
                }
                ureq::Error::Status(code, _) => format!("Gmail HTTP {code}"),
                other => format!("network: {other}"),
            })?
            .into_json()
            .map_err(|e| e.to_string())
    }

    /// Adds an event to the user's primary Google Calendar (needs the calendar.events scope).
    pub fn add_calendar_event(&mut self, token_file: &Path, event: &Value) -> R<Value> {
        let t = self.token(token_file)?;
        self.http
            .post("https://www.googleapis.com/calendar/v3/calendars/primary/events")
            .set("Authorization", &format!("Bearer {t}"))
            .send_json(event.clone())
            .map_err(|e| match e {
                ureq::Error::Status(403, _) => "Google Calendar refused: the sign-in doesn't include calendar access".to_string(),
                ureq::Error::Status(401, _) => {
                    self.access_token = None;
                    "Google sign-in expired, try again".to_string()
                }
                ureq::Error::Status(code, _) => format!("Google Calendar HTTP {code}"),
                other => format!("network: {other}"),
            })?
            .into_json()
            .map_err(|e| e.to_string())
    }

    /// Checks the token works and returns the account's address.
    pub fn profile(&mut self, token_file: &Path) -> R<String> {
        let v = self.get(token_file, "https://gmail.googleapis.com/gmail/v1/users/me/profile")?;
        let me = v["emailAddress"].as_str().unwrap_or_default().to_lowercase();
        self.me = Some(me.clone());
        Ok(me)
    }

    /// Ids of inbox/sent messages received after `after_secs` (unix seconds).
    pub fn list_new(&mut self, token_file: &Path, after_secs: i64) -> R<Vec<String>> {
        let q = format!("after:{after_secs} (in:inbox OR in:sent) -category:promotions -category:social");
        let url = format!(
            "https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=20&q={}",
            urlencode(&q)
        );
        let v = self.get(token_file, &url)?;
        Ok(v["messages"]
            .as_array()
            .map(|a| a.iter().filter_map(|m| m["id"].as_str().map(str::to_string)).collect())
            .unwrap_or_default())
    }

    pub fn fetch(&mut self, token_file: &Path, id: &str) -> R<Mail> {
        let v = self.get(token_file, &format!("https://gmail.googleapis.com/gmail/v1/users/me/messages/{id}?format=full"))?;
        let header = |name: &str| -> String {
            v["payload"]["headers"]
                .as_array()
                .and_then(|hs| hs.iter().find(|h| h["name"].as_str().map(|n| n.eq_ignore_ascii_case(name)).unwrap_or(false)))
                .and_then(|h| h["value"].as_str())
                .unwrap_or_default()
                .to_string()
        };
        let (from_name, from_email) = split_address(&header("From"));
        let (to_name, to_email) = split_address(header("To").split(',').next().unwrap_or_default());
        let mut body = find_text(&v["payload"]).unwrap_or_else(|| v["snippet"].as_str().unwrap_or_default().to_string());
        body = strip_quoted(&body);
        let me = self.me.clone().unwrap_or_default();
        Ok(Mail {
            id: id.to_string(),
            from_me: !me.is_empty() && from_email.eq_ignore_ascii_case(&me),
            from_name,
            from_email,
            to_name,
            to_email,
            subject: header("Subject"),
            body,
        })
    }
}

/// Unix milliseconds -> RFC 3339 UTC ("2026-12-03T13:30:00Z"), without a date library.
pub fn rfc3339_utc(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // civil_from_days (Howard Hinnant)
    let z = days + 719_468;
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

fn urlencode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// "Yash Shah <yash@x.com>" -> ("Yash Shah", "yash@x.com")
pub fn split_address(s: &str) -> (String, String) {
    let s = s.trim();
    if let (Some(a), Some(b)) = (s.rfind('<'), s.rfind('>')) {
        let name = s[..a].trim().trim_matches('"').to_string();
        let email = s[a + 1..b].trim().to_lowercase();
        let name = if name.is_empty() { email.split('@').next().unwrap_or_default().to_string() } else { name };
        return (name, email);
    }
    (s.split('@').next().unwrap_or_default().to_string(), s.to_lowercase())
}

/// Depth-first search for the first text/plain part (falls back to text/html with tags removed).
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
    B64URL.decode(padded).ok().map(|b| String::from_utf8_lossy(&b).to_string())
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses_and_quotes() {
        assert_eq!(split_address("\"Yash Shah\" <Yash@X.com>"), ("Yash Shah".into(), "yash@x.com".into()));
        assert_eq!(split_address("karan@example.com").0, "karan");
        let b = strip_quoted("I'll send it Friday.\n\nOn Tue, 2 Dec 2026, Yash wrote:\n> can you send it?");
        assert_eq!(b, "I'll send it Friday.");
        assert_eq!(decode("SSdsbCBzZW5kIGl0").unwrap(), "I'll send it");
        assert_eq!(rfc3339_utc(1_796_304_600_000), "2026-12-03T13:30:00Z"); // 7 PM IST
        assert_eq!(rfc3339_utc(0), "1970-01-01T00:00:00Z");
    }
}
