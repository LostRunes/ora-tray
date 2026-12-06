//! Optional: Syncthing as the relay, for people whose OneDrive / Google Drive is full.
//!
//! Syncthing (free, open source) keeps a folder the same on two computers, laptop to laptop, with no
//! cloud storage, across networks. Ora's relay is just a folder, so Syncthing can carry it. Ora only
//! drives it: installs it on Windows (winget, user scope, no admin), starts it hidden, creates the shared
//! folder `C:\OraRelay` (`~/OraRelay` elsewhere) and points the relay setting at it. Devices are added
//! through Syncthing's local REST API on 127.0.0.1, with the API key from Syncthing's own config file.
//!
//! Nothing here runs unless the user clicks "Set up Syncthing". Syncthing's traffic is between the two
//! laptops (or through Syncthing's public relays, which only see encrypted data); Ora's files inside it
//! are encrypted again with the sync key.

use serde::Serialize;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

type R<T> = Result<T, String>;

pub const FOLDER_ID: &str = "ora-relay";

fn hidden(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    cmd
}

/// Where the shared folder lives.
pub fn relay_folder() -> PathBuf {
    if cfg!(windows) {
        PathBuf::from(r"C:\OraRelay")
    } else {
        std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default().join("OraRelay")
    }
}

/// syncthing(.exe) on PATH, or where winget puts it.
pub fn find_exe() -> Option<PathBuf> {
    let name = if cfg!(windows) { "syncthing.exe" } else { "syncthing" };
    let mut places: Vec<PathBuf> = std::env::var_os("PATH").map(|p| std::env::split_paths(&p).map(|d| d.join(name)).collect()).unwrap_or_default();
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        places.push(PathBuf::from(local).join(r"Microsoft\WinGet\Links").join(name));
    }
    places.push(PathBuf::from("/opt/homebrew/bin/syncthing"));
    places.push(PathBuf::from("/usr/local/bin/syncthing"));
    places.into_iter().find(|p| p.is_file())
}

/// Installs Syncthing. Windows: winget (user scope). Elsewhere: says how.
pub fn install() -> R<PathBuf> {
    if let Some(p) = find_exe() {
        return Ok(p);
    }
    if !cfg!(windows) {
        return Err(if cfg!(target_os = "macos") {
            "Install Syncthing first: brew install syncthing (or the app from syncthing.net), then click again.".into()
        } else {
            "Install Syncthing first: sudo apt install syncthing (or your distribution's package), then click again.".into()
        });
    }
    let out = hidden(Command::new("winget").args([
        "install", "--id", "Syncthing.Syncthing", "-e", "--silent", "--accept-source-agreements", "--accept-package-agreements",
    ]))
    .output()
    .map_err(|_| "Windows' installer (winget) isn't available. Install Syncthing from syncthing.net, then click again.".to_string())?;
    find_exe().ok_or_else(|| {
        let text = String::from_utf8_lossy(&out.stdout);
        let last = text.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("no output").trim();
        format!("Syncthing did not install ({last}). Install it from syncthing.net, then click again.")
    })
}

/// Syncthing's config.xml, from `syncthing paths`.
fn config_file(exe: &Path) -> Option<PathBuf> {
    let out = hidden(Command::new(exe).arg("paths")).output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout).to_string();
    let mut lines = text.lines();
    while let Some(l) = lines.next() {
        if l.trim_start().starts_with("Configuration file") {
            return lines.next().map(|p| PathBuf::from(p.trim())).filter(|p| p.is_file());
        }
    }
    None
}

fn tag<'a>(xml: &'a str, name: &str) -> Option<&'a str> {
    let open = format!("<{name}>");
    let start = xml.find(&open)? + open.len();
    let end = xml[start..].find(&format!("</{name}>"))? + start;
    Some(xml[start..end].trim())
}

/// Address and API key of the local REST API (the `<gui>` block of config.xml).
pub fn api_from_config(xml: &str) -> Option<(String, String)> {
    let start = xml.find("<gui ")?;
    let gui = &xml[start..start + xml[start..].find("</gui>")?];
    let tls = gui.split('>').next().unwrap_or_default().contains("tls=\"true\"");
    let addr = tag(gui, "address")?;
    let key = tag(gui, "apikey")?;
    let host = if let Some(port) = addr.strip_prefix("0.0.0.0:") { format!("127.0.0.1:{port}") } else { addr.to_string() };
    Some((format!("{}://{host}", if tls { "https" } else { "http" }), key.to_string()))
}

pub struct Api {
    base: String,
    key: String,
    agent: ureq::Agent,
}

impl Api {
    fn connect(exe: &Path) -> Option<Api> {
        let xml = std::fs::read_to_string(config_file(exe)?).ok()?;
        let (base, key) = api_from_config(&xml)?;
        let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(10)).build();
        let api = Api { base, key, agent };
        api.get("/rest/system/ping").ok()?;
        Some(api)
    }

    fn get(&self, path: &str) -> R<Value> {
        self.agent
            .get(&format!("{}{path}", self.base))
            .set("X-API-Key", &self.key)
            .call()
            .map_err(|e| format!("Syncthing: {e}"))?
            .into_json()
            .map_err(|e| e.to_string())
    }

    fn put(&self, path: &str, body: &Value) -> R<()> {
        self.agent
            .put(&format!("{}{path}", self.base))
            .set("X-API-Key", &self.key)
            .send_json(body.clone())
            .map(|_| ())
            .map_err(|e| format!("Syncthing: {e}"))
    }

    pub fn my_id(&self) -> R<String> {
        Ok(self.get("/rest/system/status")?["myID"].as_str().unwrap_or_default().to_string())
    }

    /// Creates the shared folder if it isn't there yet.
    fn ensure_folder(&self, path: &Path) -> R<()> {
        let folders = self.get("/rest/config/folders")?;
        if folders.as_array().is_some_and(|a| a.iter().any(|f| f["id"] == FOLDER_ID)) {
            return Ok(());
        }
        std::fs::create_dir_all(path).map_err(|e| format!("could not create {}: {e}", path.display()))?;
        let mut f = self.get("/rest/config/defaults/folder")?;
        f["id"] = json!(FOLDER_ID);
        f["label"] = json!("Ora relay");
        f["path"] = json!(path.display().to_string());
        f["type"] = json!("sendreceive");
        f["devices"] = json!([{ "deviceID": self.my_id()? }]);
        self.put(&format!("/rest/config/folders/{FOLDER_ID}"), &f)
    }

    /// Adds another computer and shares the folder with it (both are no-ops if already done).
    pub fn add_device(&self, id: &str, name: &str) -> R<()> {
        let devices = self.get("/rest/config/devices")?;
        if !devices.as_array().is_some_and(|a| a.iter().any(|d| d["deviceID"] == id)) {
            let mut d = self.get("/rest/config/defaults/device")?;
            d["deviceID"] = json!(id);
            d["name"] = json!(name);
            self.put(&format!("/rest/config/devices/{id}"), &d)?;
        }
        let mut f = self.get(&format!("/rest/config/folders/{FOLDER_ID}"))?;
        let shared = f["devices"].as_array().is_some_and(|a| a.iter().any(|d| d["deviceID"] == id));
        if !shared {
            f["devices"].as_array_mut().ok_or("the Ora folder is missing in Syncthing")?.push(json!({ "deviceID": id }));
            self.put(&format!("/rest/config/folders/{FOLDER_ID}"), &f)?;
        }
        Ok(())
    }
}

fn start(exe: &Path) {
    let _ = hidden(Command::new(exe).args(["serve", "--no-browser"]).env("STNODEFAULTFOLDER", "1")).spawn();
}

/// Connects to a running Syncthing, starting it if needed (up to 30 s).
pub fn running(exe: &Path) -> R<Api> {
    if let Some(api) = Api::connect(exe) {
        return Ok(api);
    }
    start(exe);
    let t = Instant::now();
    while t.elapsed() < Duration::from_secs(30) {
        std::thread::sleep(Duration::from_millis(700));
        if let Some(api) = Api::connect(exe) {
            return Ok(api);
        }
    }
    Err("Syncthing did not start. Open http://127.0.0.1:8384 to check it.".into())
}

/// "Set up Syncthing": install, start, create the shared folder. Returns the folder.
pub fn setup() -> R<(Api, PathBuf)> {
    let exe = install()?;
    let api = running(&exe)?;
    let folder = relay_folder();
    api.ensure_folder(&folder)?;
    Ok((api, folder))
}

/// When Ora starts with Syncthing set up: make sure it runs too (Ora runs at sign-in).
pub fn start_if_installed() {
    if let Some(exe) = find_exe() {
        if Api::connect(&exe).is_none() {
            start(&exe);
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub id: String,
    pub name: String,
    pub connected: bool,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub installed: bool,
    pub running: bool,
    pub my_id: String,
    pub folder: String,
    /// Computers the Ora folder is shared with.
    pub devices: Vec<Device>,
    /// Computers asking to connect that aren't added yet.
    pub pending: Vec<Device>,
}

pub fn status() -> Status {
    let Some(exe) = find_exe() else { return Status::default() };
    let Some(api) = Api::connect(&exe) else { return Status { installed: true, ..Default::default() } };
    let my_id = api.my_id().unwrap_or_default();
    let folder = api.get(&format!("/rest/config/folders/{FOLDER_ID}")).ok();
    let conns = api.get("/rest/system/connections").unwrap_or(Value::Null);
    let names = api.get("/rest/config/devices").unwrap_or(Value::Null);
    let name_of = |id: &str| {
        names.as_array().and_then(|a| a.iter().find(|d| d["deviceID"] == id)).and_then(|d| d["name"].as_str()).unwrap_or_default().to_string()
    };
    let devices = folder
        .as_ref()
        .and_then(|f| f["devices"].as_array().cloned())
        .unwrap_or_default()
        .iter()
        .filter_map(|d| d["deviceID"].as_str().map(str::to_string))
        .filter(|id| *id != my_id)
        .map(|id| Device { connected: conns["connections"][&id]["connected"].as_bool().unwrap_or(false), name: name_of(&id), id })
        .collect();
    let pending = api
        .get("/rest/cluster/pending/devices")
        .ok()
        .and_then(|p| p.as_object().cloned())
        .unwrap_or_default()
        .into_iter()
        .map(|(id, v)| Device { name: v["name"].as_str().unwrap_or_default().to_string(), id, connected: false })
        .collect();
    Status {
        installed: true,
        running: true,
        my_id,
        folder: folder.and_then(|f| f["path"].as_str().map(str::to_string)).unwrap_or_default(),
        devices,
        pending,
    }
}

/// A Syncthing device ID: 8 groups of 7 letters/digits (A-Z, 2-7), dashes optional.
pub fn clean_id(s: &str) -> R<String> {
    let raw: String = s.chars().filter(|c| c.is_ascii_alphanumeric()).collect::<String>().to_uppercase();
    if raw.len() != 56 || !raw.chars().all(|c| c.is_ascii_uppercase() || ('2'..='7').contains(&c)) {
        return Err("That isn't a Syncthing ID. It looks like ABCDEFG-HIJKLMN-... (8 groups of 7).".into());
    }
    Ok(raw.as_bytes().chunks(7).map(|c| std::str::from_utf8(c).unwrap()).collect::<Vec<_>>().join("-"))
}

pub fn add(id: &str, name: &str) -> R<()> {
    let id = clean_id(id)?;
    let exe = find_exe().ok_or("Set up Syncthing first")?;
    let api = running(&exe)?;
    api.ensure_folder(&relay_folder())?;
    if api.my_id()? == id {
        return Err("That is this computer's own ID. Use the ID shown on the other computer.".into());
    }
    api.add_device(&id, if name.trim().is_empty() { "Ora device" } else { name.trim() })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_api_from_config() {
        let xml = r#"<configuration><device id="X"><address>dynamic</address></device>
            <gui enabled="true" tls="false" sendBasicAuthPrompt="false">
                <address>127.0.0.1:8384</address>
                <apikey>abc123</apikey>
            </gui></configuration>"#;
        assert_eq!(api_from_config(xml), Some(("http://127.0.0.1:8384".into(), "abc123".into())));
        let any = xml.replace("127.0.0.1:8384", "0.0.0.0:9000").replace("tls=\"false\"", "tls=\"true\"");
        assert_eq!(api_from_config(&any), Some(("https://127.0.0.1:9000".into(), "abc123".into())));
        assert_eq!(api_from_config("<configuration/>"), None);
    }

    #[test]
    fn device_ids() {
        let id = "P4YBB52-QERA2FG-JNKSOJW-A356ART-MA7QKEV-FI6ARNO-25LURR5-PYW75QZ";
        assert_eq!(clean_id(id).unwrap(), id);
        assert_eq!(clean_id(&id.replace('-', "").to_lowercase()).unwrap(), id);
        assert_eq!(clean_id(&format!("  {id} \n")).unwrap(), id);
        assert!(clean_id("P4YBB52-QERA2FG").is_err());
        assert!(clean_id(&id.replace('P', "1")).is_err()); // 1 is not in Syncthing's alphabet
    }
}

/// Against the Syncthing running on this computer: `cargo test -- --ignored syncthing_live`.
#[cfg(test)]
#[test]
#[ignore]
fn syncthing_live() {
    let (api, folder) = setup().expect("set up");
    assert_eq!(folder, relay_folder());
    let s = status();
    assert!(s.installed && s.running, "running");
    assert_eq!(s.my_id, api.my_id().unwrap());
    assert_eq!(PathBuf::from(&s.folder), relay_folder());
    println!("me {} folder {} devices {} pending {}", &s.my_id[..7], s.folder, s.devices.len(), s.pending.len());
}
