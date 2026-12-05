//! Optional AI promise finder (Groq, OpenAI-compatible chat API).
//!
//! This is the only code in Ora that talks to the internet, and only when the user has
//! saved a Groq API key and picked "AI (Groq)" in the import dialog. The prompt itself is
//! built in TypeScript (src/extractors/groq.ts) so the Extractor interface stays in one
//! place; Rust only adds the key, which never reaches the webview.

use crate::keychain;
use serde_json::{json, Value};

const URL: &str = "https://api.groq.com/openai/v1/chat/completions";
pub const MODEL: &str = "llama-3.3-70b-versatile";

pub fn available() -> bool {
    matches!(keychain::get_text(&keychain::groq_account()), Ok(Some(k)) if !k.trim().is_empty())
}

/// Sends one system + user prompt and returns the model's JSON reply as text.
pub fn chat_json(system: &str, user: &str) -> Result<String, String> {
    let key = keychain::get_text(&keychain::groq_account())?
        .filter(|k| !k.trim().is_empty())
        .ok_or("No Groq API key saved (Settings > AI extractor)")?;
    let body = json!({
        "model": MODEL,
        "temperature": 0,
        "response_format": { "type": "json_object" },
        "messages": [
            { "role": "system", "content": system },
            { "role": "user", "content": user }
        ]
    });
    let agent = ureq::AgentBuilder::new().timeout(std::time::Duration::from_secs(60)).build();
    let resp: Value = agent
        .post(URL)
        .set("Authorization", &format!("Bearer {}", key.trim()))
        .send_json(body)
        .map_err(|e| match e {
            ureq::Error::Status(401, _) => "Groq rejected the API key".to_string(),
            ureq::Error::Status(429, _) => "Groq rate limit hit, try again in a minute".to_string(),
            ureq::Error::Status(code, r) => format!("Groq HTTP {code}: {}", r.into_string().unwrap_or_default()),
            other => format!("network: {other}"),
        })?
        .into_json()
        .map_err(|e| e.to_string())?;
    resp["choices"][0]["message"]["content"].as_str().map(str::to_string).ok_or("Groq returned no content".into())
}
