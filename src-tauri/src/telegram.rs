//! Telegram connection through the user's own bot (Bot API, long polling).
//!
//! * The user makes a bot with @BotFather and pastes its token into Ora. The token lives only
//!   in the OS keychain. There is no Ora server: this device polls Telegram directly.
//! * A bot only sees messages sent to it, so the user forwards (or types) messages to their bot.
//!   Ora can't read the user's other chats this way; that would need a full user sign-in.
//! * The first person who writes to the bot after it is connected becomes its owner; messages
//!   from anyone else are ignored, so a stranger who finds the bot can't add promises.

use serde::Serialize;
use serde_json::{json, Value};
use std::time::Duration;

type R<T> = Result<T, String>;

/// Long-poll wait. The HTTP timeout must be longer.
pub const POLL_SECS: u64 = 25;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TgMessage {
    /// "tg:<chat>:<message>"
    pub id: String,
    /// Who wrote the words: the original author for a forwarded message, else the owner.
    pub sender: String,
    pub from_me: bool,
    pub text: String,
    pub sent_at: i64,
    /// The owner's display name, so the extractor knows which sender is "me".
    pub me: String,
}

pub struct Update {
    pub update_id: i64,
    pub from_id: i64,
    pub chat_id: i64,
    pub private: bool,
    pub msg: Option<TgMessage>,
}

fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(10))
        .timeout(Duration::from_secs(POLL_SECS + 15))
        .build()
}

fn call(token: &str, method: &str, body: Value) -> R<Value> {
    let resp = agent().post(&format!("https://api.telegram.org/bot{token}/{method}")).send_json(body);
    let v: Value = match resp {
        Ok(r) => r.into_json().map_err(|e| e.to_string())?,
        Err(ureq::Error::Status(401 | 404, _)) => return Err("Telegram rejected the bot token. Copy it again from @BotFather.".into()),
        Err(ureq::Error::Status(409, _)) => {
            return Err("Another program is reading this bot's messages (webhook or a second copy of Ora).".into())
        }
        Err(ureq::Error::Status(code, _)) => return Err(format!("Telegram HTTP {code}")),
        // Never format the whole error: ureq puts the URL in it, and the URL holds the token.
        Err(ureq::Error::Transport(t)) => return Err(transport_error(&t, token)),
    };
    if v["ok"].as_bool() != Some(true) {
        return Err(format!("Telegram: {}", v["description"].as_str().unwrap_or("error")));
    }
    Ok(v["result"].clone())
}

/// "network: Dns Failed: ..." without the request URL (which contains the bot token).
fn transport_error(t: &ureq::Transport, token: &str) -> String {
    let detail = t.message().map(|m| format!(": {m}")).unwrap_or_default();
    let s = format!("network: {}{detail}", t.kind());
    if token.is_empty() { s } else { s.replace(token, "<token>") }
}

/// Six random digits the user sends to the bot to claim it.
pub fn new_claim_code() -> String {
    use rand::Rng;
    format!("{:06}", rand::thread_rng().gen_range(0..1_000_000))
}

/// "/start 123456" (from the t.me link) or just "123456".
pub fn claims(text: &str, code: &str) -> bool {
    let t = text.trim();
    code.len() == 6 && (t == code || t.strip_prefix("/start").map(str::trim) == Some(code))
}

pub fn valid_token(token: &str) -> bool {
    let Some((id, secret)) = token.split_once(':') else { return false };
    !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()) && secret.len() >= 30
        && secret.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Checks the token and returns the bot's @username.
pub fn get_me(token: &str) -> R<String> {
    let v = call(token, "getMe", json!({}))?;
    Ok(v["username"].as_str().unwrap_or_default().to_string())
}

pub fn send(token: &str, chat_id: i64, text: &str) {
    let _ = call(token, "sendMessage", json!({ "chat_id": chat_id, "text": text }));
}

fn name_of(u: &Value) -> String {
    let first = u["first_name"].as_str().unwrap_or_default();
    let last = u["last_name"].as_str().unwrap_or_default();
    let n = format!("{first} {last}").trim().to_string();
    if n.is_empty() { u["title"].as_str().or(u["username"].as_str()).unwrap_or_default().to_string() } else { n }
}

/// Waits up to POLL_SECS for new messages after `offset`.
pub fn updates(token: &str, offset: i64, wait: u64) -> R<Vec<Update>> {
    let v = call(token, "getUpdates", json!({ "offset": offset, "timeout": wait, "allowed_updates": ["message"] }))?;
    Ok(v.as_array().cloned().unwrap_or_default().iter().map(parse_update).collect())
}

pub fn parse_update(u: &Value) -> Update {
    let m = &u["message"];
    let from = &m["from"];
    let from_id = from["id"].as_i64().unwrap_or(0);
    let chat_id = m["chat"]["id"].as_i64().unwrap_or(0);
    let me = name_of(from);
    let text = m["text"].as_str().or(m["caption"].as_str()).unwrap_or_default().trim().to_string();
    // Forwarded: Bot API 7+ `forward_origin`, older `forward_from` / `forward_sender_name`.
    let origin = &m["forward_origin"];
    let fwd: Option<(String, i64, Option<i64>)> = if origin.is_object() {
        let who = match origin["type"].as_str().unwrap_or_default() {
            "user" => name_of(&origin["sender_user"]),
            "hidden_user" => origin["sender_user_name"].as_str().unwrap_or_default().to_string(),
            "chat" => name_of(&origin["sender_chat"]),
            "channel" => name_of(&origin["chat"]),
            _ => String::new(),
        };
        Some((who, origin["date"].as_i64().unwrap_or(0), origin["sender_user"]["id"].as_i64()))
    } else if m["forward_date"].is_i64() {
        let who = if m["forward_from"].is_object() {
            name_of(&m["forward_from"])
        } else {
            m["forward_sender_name"].as_str().unwrap_or_default().to_string()
        };
        Some((who, m["forward_date"].as_i64().unwrap_or(0), m["forward_from"]["id"].as_i64()))
    } else {
        None
    };
    let (sender, from_me, date) = match fwd {
        Some((who, date, uid)) => {
            let mine = uid == Some(from_id);
            (if mine || who.is_empty() { me.clone() } else { who }, mine, date)
        }
        None => (me.clone(), true, m["date"].as_i64().unwrap_or(0)),
    };
    let msg = (!text.is_empty() && from_id != 0).then(|| TgMessage {
        id: format!("tg:{chat_id}:{}", m["message_id"].as_i64().unwrap_or(0)),
        sender,
        from_me,
        text: text.chars().take(4000).collect(),
        sent_at: date * 1000,
        me,
    });
    Update {
        update_id: u["update_id"].as_i64().unwrap_or(0),
        from_id,
        chat_id,
        private: m["chat"]["type"].as_str() == Some("private"),
        msg,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forwarded_and_typed() {
        let fwd = json!({"update_id": 7, "message": {
            "message_id": 3, "date": 1_796_000_100,
            "from": {"id": 11, "first_name": "Smita"}, "chat": {"id": 11, "type": "private"},
            "forward_origin": {"type": "user", "date": 1_796_000_000, "sender_user": {"id": 22, "first_name": "Yash", "last_name": "Shah"}},
            "text": "kal tak deck bhej dunga"
        }});
        let u = parse_update(&fwd);
        let m = u.msg.unwrap();
        assert_eq!((m.id.as_str(), m.sender.as_str(), m.from_me, m.sent_at), ("tg:11:3", "Yash Shah", false, 1_796_000_000_000));
        assert_eq!(m.me, "Smita");

        let typed = json!({"update_id": 8, "message": {
            "message_id": 4, "date": 5, "from": {"id": 11, "first_name": "Smita"}, "chat": {"id": 11, "type": "private"},
            "text": "I'll send Priya the notes by Friday"
        }});
        let m = parse_update(&typed).msg.unwrap();
        assert!(m.from_me);
        assert_eq!(m.sender, "Smita");

        let sticker = json!({"update_id": 9, "message": {"message_id": 5, "date": 5, "from": {"id": 11}, "chat": {"id": 11, "type": "private"}}});
        assert!(parse_update(&sticker).msg.is_none());
    }

    #[test]
    fn network_errors_never_contain_the_token() {
        let token = "123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw0";
        // an unroutable port on localhost fails fast with a transport error
        let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(2)).build();
        let err = agent.get(&format!("http://127.0.0.1:9/bot{token}/getMe")).call().unwrap_err();
        assert!(err.to_string().contains(token), "ureq's own message includes the URL");
        let ureq::Error::Transport(t) = err else { panic!("expected a transport error") };
        let msg = transport_error(&t, token);
        assert!(msg.starts_with("network: "));
        assert!(!msg.contains(token) && !msg.contains("AAHdq"), "{msg}");
    }

    #[test]
    fn only_the_code_claims_the_bot() {
        assert!(claims("/start 042917", "042917"));
        assert!(claims(" 042917 ", "042917"));
        assert!(!claims("/start", "042917"));
        assert!(!claims("hi", "042917"));
        assert!(!claims("/start 042918", "042917"));
        assert!(!claims("", ""), "no code set means nobody can claim");
        assert_eq!(new_claim_code().len(), 6);
    }

    #[test]
    fn token_shape() {
        assert!(valid_token("123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw0"));
        assert!(!valid_token("hello"));
        assert!(!valid_token("12a:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw0"));
    }
}
