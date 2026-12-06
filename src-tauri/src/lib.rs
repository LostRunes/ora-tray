//! Ora Tray: Tauri 2 shell.
//!
//! Windows (webviews):
//! * `panel`   small list of open promises, opened by clicking the tray icon, hides on blur
//! * `capture` one-line quick capture box, opened by the global hotkey, hides on blur
//! * `main`    the full app (import, people, settings, pairing); created on demand and
//!   destroyed when closed, so it costs no memory while Ora sits in the tray
//!
//! The webviews talk to Rust only through the commands below; they have no file-system
//! or SQL access of their own (see capabilities/default.json).

mod ai;
mod connect;
mod db;
mod google;
mod keychain;
mod notify;
mod sync;
mod syncthing;
mod telegram;
mod tguser;

use db::{Commitment, CommitmentInput, Db, Person};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::mpsc::{channel, RecvTimeoutError, Sender};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, RunEvent, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt as _};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

struct AppState {
    db: Mutex<Db>,
    sync_key: Mutex<sync::Key>,
    profile: String,
    data_dir: PathBuf,
    /// Wakes the scheduler thread when data changes (new reminder time, sync turned on...).
    wake: Mutex<Sender<()>>,
    invite: Mutex<Option<sync::Invite>>,
    joining: Mutex<Option<sync::Joining>>,
    /// When the panel last hid itself because it lost focus (see tray click handling).
    panel_hidden_at: Mutex<Option<Instant>>,
    panel_shown_at: Mutex<Option<Instant>>,
}

type R<T> = Result<T, String>;

/// Tell every window to reload its data, and the scheduler to re-plan.
fn changed(app: &AppHandle) {
    let _ = app.emit("data-changed", ());
    wake(app);
}

fn wake(app: &AppHandle) {
    if let Some(st) = app.try_state::<AppState>() {
        let _ = st.wake.lock().unwrap().send(());
    }
}

// ---------------------------------------------------------------- commands: promises

#[tauri::command]
fn list_commitments(state: State<AppState>, status: String) -> R<Vec<Commitment>> {
    state.db.lock().unwrap().list(&status)
}

#[tauri::command]
fn search(state: State<AppState>, q: String) -> R<Vec<Commitment>> {
    state.db.lock().unwrap().search(&q)
}

#[tauri::command]
fn people(state: State<AppState>) -> R<Vec<Person>> {
    state.db.lock().unwrap().people()
}

#[tauri::command]
fn save_commitment(app: AppHandle, state: State<AppState>, input: CommitmentInput) -> R<Commitment> {
    let c = state.db.lock().unwrap().upsert(input)?;
    changed(&app);
    Ok(c)
}

#[derive(Serialize)]
struct ImportResult {
    added: usize,
    skipped: usize,
}

/// Approved items from an import. Items whose source message was imported before are skipped,
/// so importing the same chat twice adds nothing.
#[tauri::command]
fn import_found(app: AppHandle, state: State<AppState>, items: Vec<CommitmentInput>) -> R<ImportResult> {
    let mut db = state.db.lock().unwrap();
    let (mut added, mut skipped) = (0, 0);
    for it in items {
        if db.has_source_ref(&it.source_ref)? {
            skipped += 1;
            continue;
        }
        db.upsert(it)?;
        added += 1;
    }
    drop(db);
    changed(&app);
    Ok(ImportResult { added, skipped })
}

#[tauri::command]
fn imported_refs(state: State<AppState>, refs: Vec<String>) -> R<Vec<String>> {
    let db = state.db.lock().unwrap();
    let mut out = vec![];
    for r in refs {
        if db.has_source_ref(&r)? {
            out.push(r);
        }
    }
    Ok(out)
}

#[tauri::command]
fn set_done(app: AppHandle, state: State<AppState>, id: String, done: bool) -> R<Commitment> {
    let c = state.db.lock().unwrap().set_done(&id, done)?;
    changed(&app);
    Ok(c)
}

#[tauri::command]
fn snooze(app: AppHandle, state: State<AppState>, id: String, minutes: i64) -> R<Commitment> {
    let c = state.db.lock().unwrap().snooze(&id, minutes)?;
    changed(&app);
    Ok(c)
}

#[tauri::command]
fn delete_commitment(app: AppHandle, state: State<AppState>, id: String) -> R<()> {
    state.db.lock().unwrap().delete(&id)?;
    changed(&app);
    Ok(())
}

#[tauri::command]
fn delete_person(app: AppHandle, state: State<AppState>, person: String) -> R<usize> {
    let n = state.db.lock().unwrap().delete_person(&person)?;
    changed(&app);
    Ok(n)
}

#[tauri::command]
fn delete_everything(app: AppHandle, state: State<AppState>) -> R<usize> {
    let n = state.db.lock().unwrap().delete_everything()?;
    changed(&app);
    Ok(n)
}

// ---------------------------------------------------------------- commands: import files

#[derive(Serialize)]
struct ImportFile {
    name: String,
    text: String,
}

#[derive(Serialize)]
struct Picked {
    path: String,
    files: Vec<ImportFile>,
}

const MAX_FILE: u64 = 50 * 1024 * 1024;
const MAX_FILES: usize = 2000;

pub(crate) fn read_text(path: &std::path::Path) -> R<String> {
    let meta = std::fs::metadata(path).map_err(|e| e.to_string())?;
    if meta.len() > MAX_FILE {
        return Err(format!("{} is larger than 50 MB", path.display()));
    }
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&bytes).to_string();
    Ok(text.trim_start_matches('\u{feff}').to_string())
}

/// Opens a native file / folder picker and reads the chosen chat export or .eml files.
/// The picker runs in Rust so the webview never gets general file-system access.
/// `async` so the blocking dialog doesn't run on the main thread.
#[tauri::command]
async fn pick_import(app: AppHandle, kind: String) -> R<Option<Picked>> {
    if kind == "whatsapp" || kind == "telegram" {
        let (label, ext) = if kind == "telegram" { ("Telegram export (result.json)", "json") } else { ("WhatsApp export", "txt") };
        let Some(fp) = app.dialog().file().add_filter(label, &[ext]).blocking_pick_file() else {
            return Ok(None);
        };
        let path = fp.into_path().map_err(|e| e.to_string())?;
        let name = path.file_name().unwrap_or_default().to_string_lossy().to_string();
        let text = read_text(&path)?;
        return Ok(Some(Picked { path: path.display().to_string(), files: vec![ImportFile { name, text }] }));
    }
    let Some(fp) = app.dialog().file().blocking_pick_folder() else { return Ok(None) };
    let dir = fp.into_path().map_err(|e| e.to_string())?;
    let mut paths: Vec<PathBuf> = std::fs::read_dir(&dir)
        .map_err(|e| e.to_string())?
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().map(|x| x.eq_ignore_ascii_case("eml")).unwrap_or(false))
        .take(MAX_FILES)
        .collect();
    paths.sort();
    if paths.is_empty() {
        return Err(format!("No .eml files in {}", dir.display()));
    }
    let mut files = vec![];
    for p in paths {
        let name = p.file_name().unwrap_or_default().to_string_lossy().to_string();
        files.push(ImportFile { name, text: read_text(&p)? });
    }
    Ok(Some(Picked { path: dir.display().to_string(), files }))
}

// ---------------------------------------------------------------- commands: AI extractor

#[tauri::command]
fn ai_available() -> bool {
    ai::available()
}

#[tauri::command]
fn ai_set_key(key: String) -> R<()> {
    keychain::set_text(&keychain::groq_account(), key.trim())
}

#[tauri::command]
async fn ai_chat(system: String, user: String) -> R<String> {
    tauri::async_runtime::spawn_blocking(move || ai::chat_json(&system, &user)).await.map_err(|e| e.to_string())?
}

// ---------------------------------------------------------------- commands: settings

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Info {
    device_id: String,
    profile: String,
    key_store: &'static str,
    data_dir: String,
    relay_dir: String,
    settings: Vec<(String, String)>,
    autostart: bool,
    next_reminder_at: Option<i64>,
    ai_available: bool,
    ai_model: &'static str,
    hotkey: &'static str,
}

const KEY_STORE: &str = if cfg!(windows) {
    "Windows Credential Manager"
} else if cfg!(target_os = "macos") {
    "macOS Keychain"
} else {
    "Secret Service (GNOME Keyring / KWallet)"
};

fn relay_dir(state: &AppState, db: &Db) -> PathBuf {
    db.get_setting("relay_dir")
        .ok()
        .flatten()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| default_relay(&state.data_dir, &state.profile))
}

/// Next to the app's data folder. A second profile on the same computer (whose data lives one
/// level deeper, in `profile-<name>`) gets the same default, so two profiles pair with no setup.
fn default_relay(data_dir: &std::path::Path, profile: &str) -> PathBuf {
    let app_dir = if profile == "default" { data_dir } else { data_dir.parent().unwrap_or(data_dir) };
    app_dir.parent().unwrap_or(app_dir).join("ora-relay")
}

#[tauri::command]
fn info(app: AppHandle, state: State<AppState>) -> R<Info> {
    let db = state.db.lock().unwrap();
    Ok(Info {
        device_id: db.device.clone(),
        profile: state.profile.clone(),
        key_store: KEY_STORE,
        data_dir: state.data_dir.display().to_string(),
        relay_dir: relay_dir(&state, &db).display().to_string(),
        settings: db.all_settings()?,
        autostart: app.autolaunch().is_enabled().unwrap_or(false),
        next_reminder_at: db.next_reminder_at()?,
        ai_available: ai::available(),
        ai_model: ai::MODEL,
        hotkey: if state.profile == "default" { "Ctrl+Shift+Space" } else { "" },
    })
}

#[tauri::command]
fn set_setting(app: AppHandle, state: State<AppState>, key: String, value: String) -> R<()> {
    if !matches!(key.as_str(), "relay_dir" | "sync_enabled" | "me_names") {
        return Err(format!("{key} can't be changed from the UI"));
    }
    state.db.lock().unwrap().set_setting(&key, &value)?;
    wake(&app);
    Ok(())
}

#[tauri::command]
fn set_autostart(app: AppHandle, on: bool) -> R<()> {
    let al = app.autolaunch();
    if on { al.enable() } else { al.disable() }.map_err(|e| e.to_string())
}

// ---------------------------------------------------------------- commands: Syncthing (relay without cloud storage)

#[tauri::command]
async fn syncthing_status() -> syncthing::Status {
    tauri::async_runtime::spawn_blocking(syncthing::status).await.unwrap_or_default()
}

/// Installs (Windows) and starts Syncthing, creates the shared folder and makes it Ora's relay.
#[tauri::command]
async fn syncthing_setup(app: AppHandle) -> R<String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (api, folder) = syncthing::setup()?;
        let st = app.state::<AppState>();
        {
            let db = st.db.lock().unwrap();
            db.set_setting("relay_dir", &folder.display().to_string())?;
            db.set_setting("syncthing", "1")?;
        }
        wake(&app);
        api.my_id()
    })
    .await
    .map_err(|e| e.to_string())?
}

/// `<OneDrive>\OraRelay` when OneDrive is set up on this computer, for a one-click relay choice.
#[tauri::command]
fn onedrive_relay() -> Option<String> {
    let base = std::env::var_os("OneDrive").or_else(|| std::env::var_os("OneDriveConsumer"))?;
    let base = PathBuf::from(base);
    base.is_dir().then(|| base.join("OraRelay").display().to_string())
}

/// Uses `<OneDrive>\OraRelay` as the relay folder (creates it).
#[tauri::command]
fn use_onedrive_relay(app: AppHandle, state: State<AppState>) -> R<String> {
    let dir = onedrive_relay().ok_or("OneDrive isn't set up on this computer")?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("could not create {dir}: {e}"))?;
    state.db.lock().unwrap().set_setting("relay_dir", &dir)?;
    wake(&app);
    Ok(dir)
}

/// Connects to the other computer by its Syncthing ID (or accepts its request).
#[tauri::command]
async fn syncthing_add(id: String, name: String) -> R<()> {
    tauri::async_runtime::spawn_blocking(move || syncthing::add(&id, &name)).await.map_err(|e| e.to_string())?
}

// ---------------------------------------------------------------- commands: sync + pairing

/// One sync round. The database lock is held only to read the outbox and to merge the result,
/// never during file I/O, so a slow or hung network folder can't freeze the tray, the panel or
/// a Done click on a notification. `SYNC_RUN` keeps two rounds from overlapping.
/// WebView2 flags, identical for every window (WebView2 refuses windows whose flags differ;
/// the panel and capture box get the same string in tauri.conf.json). The first part is
/// Tauri's default. `--disable-gpu`: these are small static pages, software drawing is plenty
/// and saves the ~70 MB GPU process. `--renderer-process-limit=1`: one renderer for all windows.
const WEBVIEW_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --disable-gpu --renderer-process-limit=1";

static SYNC_RUN: Mutex<()> = Mutex::new(());

fn do_sync(app: &AppHandle) -> R<sync::SyncReport> {
    let _one = SYNC_RUN.lock().unwrap_or_else(|p| p.into_inner());
    let state = app.state::<AppState>();
    let key = *state.sync_key.lock().unwrap();
    let (plan, relay) = {
        let db = state.db.lock().unwrap();
        (sync::plan(&db)?, relay_dir(&state, &db))
    };
    let fetched = sync::transfer(&plan, &key, &relay)?;
    let rep = sync::apply(&mut state.db.lock().unwrap(), fetched)?;
    if rep.applied > 0 {
        changed(app);
    }
    let _ = app.emit("sync-status", &rep);
    Ok(rep)
}

#[tauri::command]
async fn sync_now(app: AppHandle) -> R<sync::SyncReport> {
    tauri::async_runtime::spawn_blocking(move || do_sync(&app)).await.map_err(|e| e.to_string())?
}

/// A: start pairing and show the code.
#[tauri::command]
fn pair_invite(state: State<AppState>) -> String {
    let inv = sync::Invite::new(db::now_ms());
    let code = inv.code();
    *state.invite.lock().unwrap() = Some(inv);
    code
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct PairStatus {
    /// none | waiting | confirm | paired | expired | error
    state: String,
    device: String,
    safety_words: String,
    message: String,
}

fn status(state: &str) -> PairStatus {
    PairStatus { state: state.into(), ..Default::default() }
}

/// Runs a pairing step on a worker thread: they read and write the relay folder, which may be
/// a slow network share, and Tauri runs plain commands on the main (UI) thread.
async fn off_main<T: Send + 'static>(app: AppHandle, f: impl FnOnce(&AppHandle) -> R<T> + Send + 'static) -> R<T> {
    tauri::async_runtime::spawn_blocking(move || f(&app)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn pair_check_invite(app: AppHandle) -> R<PairStatus> {
    off_main(app, |app| check_invite(&app.state::<AppState>())).await
}

/// A: has a device answered the code yet?
fn check_invite(state: &AppState) -> R<PairStatus> {
    let relay = {
        let db = state.db.lock().unwrap();
        relay_dir(state, &db)
    };
    let mut guard = state.invite.lock().unwrap();
    let Some(inv) = guard.as_mut() else { return Ok(status("none")) };
    if inv.expired(db::now_ms()) {
        *guard = None;
        return Ok(PairStatus { message: "The code expired. Make a new one.".into(), ..status("expired") });
    }
    match inv.poll(&relay) {
        Ok(Some(req)) => Ok(PairStatus { device: req.device, safety_words: req.safety_words, ..status("confirm") }),
        Ok(None) => Ok(status("waiting")),
        Err(e) => Ok(PairStatus { message: e, ..status("waiting") }),
    }
}

#[tauri::command]
async fn pair_accept(app: AppHandle) -> R<String> {
    off_main(app, |app| accept(app, &app.state::<AppState>())).await
}

/// A: the user confirmed the words match. Hand over the sync key.
fn accept(app: &AppHandle, state: &AppState) -> R<String> {
    let (relay, key) = {
        let db = state.db.lock().unwrap();
        db.set_setting("sync_enabled", "1")?;
        (relay_dir(state, &db), *state.sync_key.lock().unwrap())
    };
    let inv = state.invite.lock().unwrap().take().ok_or("No pairing in progress")?;
    let device = inv.accept(&relay, &key)?;
    wake(app);
    Ok(device)
}

#[tauri::command]
fn pair_cancel(state: State<AppState>) {
    *state.invite.lock().unwrap() = None;
    *state.joining.lock().unwrap() = None;
}

#[tauri::command]
async fn pair_join(app: AppHandle, code: String) -> R<String> {
    off_main(app, move |app| join(&app.state::<AppState>(), &code)).await
}

/// B: the user typed A's code. Returns the safety words to compare.
fn join(state: &AppState, code: &str) -> R<String> {
    let (relay, device) = {
        let db = state.db.lock().unwrap();
        (relay_dir(state, &db), db.device.clone())
    };
    let j = sync::join(code, &relay, &device, db::now_ms())?;
    let words = j.safety_words.clone();
    *state.joining.lock().unwrap() = Some(j);
    Ok(words)
}

#[tauri::command]
async fn pair_check_join(app: AppHandle) -> R<PairStatus> {
    off_main(app, |app| check_join(app, &app.state::<AppState>())).await
}

/// B: has A confirmed? On success this device switches to the group's sync key and
/// re-sends its own data encrypted with it.
fn check_join(app: &AppHandle, state: &AppState) -> R<PairStatus> {
    let relay = {
        let db = state.db.lock().unwrap();
        relay_dir(state, &db)
    };
    let mut guard = state.joining.lock().unwrap();
    let Some(j) = guard.as_ref() else { return Ok(status("none")) };
    if db::now_ms() - j.created_at > sync::INVITE_TTL_MS {
        *guard = None;
        return Ok(PairStatus { message: "The other device didn't confirm in time.".into(), ..status("expired") });
    }
    let Some(key) = j.poll(&relay)? else { return Ok(status("waiting")) };
    *guard = None;
    drop(guard);
    // Database first, keychain second: if the database step fails nothing has changed and the
    // user can pair again; once the key is stored, the remaining steps can't fail half-way.
    // (Re-queued rows are only encrypted when they are pushed, with whatever key is current.)
    // No sync round may push the re-queued rows with the old key in between.
    let one = SYNC_RUN.lock().unwrap_or_else(|p| p.into_inner());
    {
        let db = state.db.lock().unwrap();
        db.reset_cursors()?;
        db.requeue_all()?;
        db.set_setting("sync_enabled", "1")?;
    }
    keychain::set(&keychain::sync_account(&state.profile), &key)?;
    *state.sync_key.lock().unwrap() = key;
    let device = state.db.lock().unwrap().device.clone();
    // Our old blobs use a key nobody else has. Failing to remove them only wastes relay space.
    let _ = sync::clear_own_blobs(&relay, &device);
    drop(one);
    let _ = do_sync(app);
    wake(app);
    Ok(status("paired"))
}

// ---------------------------------------------------------------- commands: windows

#[tauri::command]
fn hide_window(window: tauri::WebviewWindow) {
    let _ = window.hide();
}

#[tauri::command]
fn open_main(app: AppHandle, view: Option<String>) {
    show_main(&app, view.as_deref());
}

#[tauri::command]
fn open_capture(app: AppHandle) {
    show_capture(&app);
}

/// The capture box grows downwards while its calendar is open.
#[tauri::command]
fn capture_resize(app: AppHandle, tall: bool) {
    if let Some(w) = app.get_webview_window("capture") {
        let _ = w.set_size(tauri::LogicalSize::new(600.0, if tall { 410.0 } else { 118.0 }));
    }
}

// ---------------------------------------------------------------- notifications

/// Called from a notification button (any thread): "done:<id>", "snooze:<id>" or "open".
pub(crate) fn handle_notification_action(app: &AppHandle, action: &str) {
    let st = app.state::<AppState>();
    let res = match action.split_once(':') {
        Some(("done", id)) => st.db.lock().unwrap().set_done(id, true).map(|_| ()),
        Some(("snooze", id)) => st.db.lock().unwrap().snooze(id, 60).map(|_| ()),
        Some(("main", view)) => {
            show_main(app, Some(view));
            Ok(())
        }
        _ => {
            show_panel(app, None);
            Ok(())
        }
    };
    if let Err(e) = res {
        eprintln!("notification action {action}: {e}");
    }
    changed(app);
}

// ---------------------------------------------------------------- windows

const PANEL_W: f64 = 380.0;
const PANEL_H: f64 = 520.0;

/// Show the tray panel next to the tray icon (or bottom-right of the screen without a click
/// position), kept inside the monitor's work area so it never covers the taskbar.
fn show_panel(app: &AppHandle, anchor: Option<PhysicalPosition<f64>>) {
    let Some(w) = app.get_webview_window("panel") else { return };
    let monitor = anchor
        .and_then(|p| app.monitor_from_point(p.x, p.y).ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten());
    if let Some(m) = monitor {
        let scale = m.scale_factor();
        let (pw, ph) = ((PANEL_W * scale) as i32, (PANEL_H * scale) as i32);
        let wa = m.work_area();
        let (left, top) = (wa.position.x, wa.position.y);
        let (right, bottom) = (left + wa.size.width as i32, top + wa.size.height as i32);
        let gap = (8.0 * scale) as i32;
        let (ax, ay) = anchor.map(|p| (p.x as i32, p.y as i32)).unwrap_or((right, bottom));
        // max/min, not clamp: clamp panics if the work area is narrower than the panel
        // (seen as a 0x0 area while monitors or an RDP session change).
        let x = (ax - pw / 2).min(right - pw - gap).max(left + gap);
        // Taskbar at the bottom (usual on Windows): open upwards; at the top (macOS/GNOME): downwards.
        let y = if ay > (top + bottom) / 2 { bottom - ph - gap } else { top + gap };
        let _ = w.set_position(PhysicalPosition::new(x, y));
    }
    *app.state::<AppState>().panel_shown_at.lock().unwrap() = Some(Instant::now());
    let _ = w.show();
    let _ = w.set_focus();
    let _ = app.emit_to("panel", "panel-open", ());
}

fn toggle_panel(app: &AppHandle, anchor: PhysicalPosition<f64>) {
    let Some(w) = app.get_webview_window("panel") else { return };
    if w.is_visible().unwrap_or(false) {
        let _ = w.hide();
        return;
    }
    // Clicking the tray icon while the panel is open first blurs (and hides) the panel,
    // then delivers the click: don't reopen it in that case.
    let st = app.state::<AppState>();
    let just_hidden = st.panel_hidden_at.lock().unwrap().map(|t| t.elapsed() < Duration::from_millis(300));
    if just_hidden != Some(true) {
        show_panel(app, Some(anchor));
    }
}

fn show_capture(app: &AppHandle) {
    if let Some(p) = app.get_webview_window("panel") {
        let _ = p.hide();
    }
    if let Some(w) = app.get_webview_window("capture") {
        let _ = w.center();
        let _ = w.show();
        let _ = w.set_focus();
        let _ = app.emit_to("capture", "capture-open", ());
    }
}

fn show_main(app: &AppHandle, view: Option<&str>) {
    if let Some(p) = app.get_webview_window("panel") {
        let _ = p.hide();
    }
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        to_front(&w);
        if let Some(v) = view {
            let _ = app.emit_to("main", "main-view", v);
        }
        return;
    }
    let profile = app.state::<AppState>().profile.clone();
    let title = if profile == "default" { "Ora".to_string() } else { format!("Ora · {profile}") };
    let url = format!("index.html#{}", view.unwrap_or("list"));
    let built = WebviewWindowBuilder::new(app, "main", WebviewUrl::App(url.into()))
        .additional_browser_args(WEBVIEW_ARGS)
        .title(title)
        .inner_size(1000.0, 700.0)
        .min_inner_size(760.0, 520.0)
        .center()
        .build();
    if let Ok(w) = built {
        to_front(&w);
    }
}

/// Bring a window in front of the app the user is in. Windows refuses plain focus requests from
/// a background process (the window would only flash in the taskbar), but a window that is
/// briefly always-on-top is raised; it is a normal window again right after.
fn to_front(w: &tauri::WebviewWindow) {
    let _ = w.set_always_on_top(true);
    let _ = w.set_focus();
    let _ = w.set_always_on_top(false);
}

fn tray_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    Menu::with_items(
        app,
        &[
            &MenuItem::with_id(app, "panel", "Show promises", true, None::<&str>)?,
            &MenuItem::with_id(app, "capture", "Quick capture…   Ctrl+Shift+Space", true, None::<&str>)?,
            &MenuItem::with_id(app, "import", "Import chat or emails…", true, None::<&str>)?,
            &MenuItem::with_id(app, "open", "Open Ora", true, None::<&str>)?,
            &MenuItem::with_id(app, "help", "How to use Ora", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "sync", "Sync now", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "quit", "Quit Ora", true, None::<&str>)?,
        ],
    )
}

fn build_tray(app: &AppHandle, profile: &str) -> tauri::Result<()> {
    let tooltip = if profile == "default" { "Ora".to_string() } else { format!("Ora · {profile}") };
    let mut b = TrayIconBuilder::with_id("ora")
        .tooltip(tooltip)
        .menu(&tray_menu(app)?)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, ev| match ev.id().as_ref() {
            "panel" => show_panel(app, None),
            "capture" => show_capture(app),
            "import" => show_main(app, Some("import")),
            "open" => show_main(app, None),
            "help" => show_main(app, Some("help")),
            "sync" => {
                let app = app.clone();
                std::thread::spawn(move || {
                    if let Err(e) = do_sync(&app) {
                        let _ = app.emit("sync-error", e);
                    }
                });
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, ev| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, position, .. } =
                ev
            {
                toggle_panel(tray.app_handle(), position);
            }
        });
    // The original smooth Ora logo (icons/tray.png); the app icon is the fallback.
    match tauri::image::Image::from_bytes(include_bytes!("../icons/tray.png")) {
        Ok(icon) => b = b.icon(icon),
        Err(_) => {
            if let Some(icon) = app.default_window_icon() {
                b = b.icon(icon.clone());
            }
        }
    }
    b.build(app)?;
    Ok(())
}

// ---------------------------------------------------------------- scheduler

const SYNC_EVERY: Duration = Duration::from_secs(30);

/// One background thread for reminders and automatic sync. It sleeps until the next
/// reminder is due (or the next sync), and is woken early through a channel when data
/// changes, so an idle Ora does no work at all between events.
fn spawn_scheduler(app: AppHandle, rx: std::sync::mpsc::Receiver<()>) {
    std::thread::spawn(move || {
        let mut first = true;
        let mut last_sync: Option<Instant> = None;
        loop {
            let now = db::now_ms();
            let (due, next, sync_on) = {
                let st = app.state::<AppState>();
                let db = st.db.lock().unwrap();
                let due = db.take_due_reminders(now).unwrap_or_default();
                let next = db.next_reminder_at().ok().flatten();
                let on = db.get_setting("sync_enabled").ok().flatten().as_deref() == Some("1");
                (due, next, on)
            };
            // At startup, a pile of overdue items becomes one calm summary instead of a burst.
            if first && due.len() > 2 {
                notify::summary(&app, &format!("{} promises are overdue. Click to see them.", due.len()));
            } else {
                for c in &due {
                    notify::reminder(&app, c);
                }
            }
            if !due.is_empty() {
                let _ = app.emit("data-changed", ());
            }
            first = false;

            if sync_on && last_sync.map(|t| t.elapsed() >= SYNC_EVERY).unwrap_or(true) {
                if let Err(e) = do_sync(&app) {
                    let _ = app.emit("sync-error", e);
                }
                last_sync = Some(Instant::now());
            }

            // At most a minute: the timeout counts awake time only, so after sleep or hibernate
            // a longer wait would fire reminders late. One wake-up a minute costs nothing measurable.
            let mut wait = Duration::from_secs(60);
            if let Some(t) = next {
                wait = wait.min(Duration::from_millis((t - db::now_ms()).max(250) as u64));
            }
            if sync_on {
                let since = last_sync.map(|t| t.elapsed()).unwrap_or_default();
                wait = wait.min(SYNC_EVERY.saturating_sub(since).max(Duration::from_millis(250)));
            }
            match rx.recv_timeout(wait) {
                Ok(()) => while rx.try_recv().is_ok() {}, // coalesce bursts of changes
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => break,
            }
        }
    });
}

// ---------------------------------------------------------------- demo data for measurements

/// `--seed-demo=N` fills an empty profile with N promises (used to measure the panel with
/// 100 items). Never runs unless asked.
fn seed_demo(db: &mut Db, n: usize) -> R<()> {
    let people = ["Yash", "Priya", "Rohit", "Neha", "Arjun", ""];
    let verbs = ["Send the deck to", "Review the PR for", "Call", "Share notes with", "Book a room for"];
    let now = db::now_ms();
    for i in 0..n {
        let p = people[i % people.len()];
        db.upsert(CommitmentInput {
            id: None,
            title: format!("{} {} #{i}", verbs[i % verbs.len()], if p.is_empty() { "the team" } else { p }),
            notes: String::new(),
            person: p.into(),
            source: "manual".into(),
            direction: if i % 4 == 0 { "owed_to_me".into() } else { "i_owe".into() },
            due_at: if i % 7 == 0 { None } else { Some(now + (i as i64 - 10) * 3 * 3_600_000) },
            remind_at: Some(now + 365 * 86_400_000),
            source_ref: format!("seed#{i}"),
        })?;
    }
    Ok(())
}

// ---------------------------------------------------------------- entry

fn open_store(profile: &str, data_dir: &std::path::Path) -> R<(Db, sync::Key)> {
    let db_key = keychain::get_or_create(&keychain::db_account(profile))?;
    let db = Db::open(&data_dir.join("ora.db"), &db_key)?;
    let sync_key = keychain::get_or_create(&keychain::sync_account(profile))?;
    Ok((db, sync_key))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // ORA_PROFILE lets two copies run side by side to demo device-to-device sync.
    let profile = std::env::var("ORA_PROFILE").unwrap_or_else(|_| "default".into());
    let seed: Option<usize> =
        std::env::args().find_map(|a| a.strip_prefix("--seed-demo=").and_then(|n| n.parse().ok()));
    // `--remind-in=S`: add one promise whose reminder fires S seconds after start (to test or
    // demo the notification buttons without waiting).
    let remind_in: Option<i64> =
        std::env::args().find_map(|a| a.strip_prefix("--remind-in=").and_then(|n| n.parse().ok()));

    let mut builder = tauri::Builder::default();
    if profile == "default" {
        // Opening Ora again (Start menu, desktop icon) while it runs in the tray opens the main
        // window. Not the panel: Windows won't give focus to an app in the background, and the
        // panel hides as soon as it doesn't have focus, so it would flash and vanish.
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_main(app, None)));
    }
    let app = builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, Some(vec!["--hidden"])))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, ev| {
                    if ev.state() == ShortcutState::Pressed {
                        show_capture(app);
                    }
                })
                .build(),
        )
        .setup(move |app| {
            let mut data_dir = app.path().app_data_dir()?;
            if profile != "default" {
                data_dir = data_dir.join(format!("profile-{profile}"));
            }
            std::fs::create_dir_all(&data_dir)?;
            let (mut db, sync_key) = match open_store(&profile, &data_dir) {
                Ok(x) => x,
                Err(e) => {
                    // No keychain = no key = no database. Say so and quit; never fall back to a key file.
                    let handle = app.handle().clone();
                    app.dialog()
                        .message(format!(
                            "Ora keeps its encryption key in {KEY_STORE} and could not use it:\n\n{e}\n\nOra will close."
                        ))
                        .title("Ora can't open its encrypted store")
                        .kind(MessageDialogKind::Error)
                        .show(move |_| handle.exit(1));
                    return Ok(());
                }
            };
            if let Some(n) = seed {
                if db.count_open()? == 0 {
                    seed_demo(&mut db, n)?;
                }
            }
            if let Some(secs) = remind_in {
                let at = db::now_ms() + secs.max(1) * 1000;
                db.upsert(CommitmentInput {
                    id: None,
                    title: "Send the deck to Yash".into(),
                    notes: "Added by --remind-in to try the notification buttons".into(),
                    person: "Yash".into(),
                    source: "manual".into(),
                    direction: "i_owe".into(),
                    due_at: Some(at),
                    remind_at: Some(at),
                    source_ref: String::new(),
                })?;
            }
            let (tx, rx) = channel();
            app.manage(AppState {
                db: Mutex::new(db),
                sync_key: Mutex::new(sync_key),
                profile: profile.clone(),
                data_dir,
                wake: Mutex::new(tx),
                invite: Mutex::new(None),
                joining: Mutex::new(None),
                panel_hidden_at: Mutex::new(None),
                panel_shown_at: Mutex::new(None),
            });

            build_tray(app.handle(), &profile)?;
            if profile == "default" {
                let sc = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::Space);
                if let Err(err) = app.global_shortcut().register(sc) {
                    eprintln!("global shortcut not registered: {err}");
                }
            }
            spawn_scheduler(app.handle().clone(), rx);
            connect::start(app.handle());
            // Syncthing carries the relay folder: make sure it runs whenever Ora does
            if app.state::<AppState>().db.lock().unwrap().get_setting("syncthing").ok().flatten().as_deref() == Some("1") {
                std::thread::spawn(syncthing::start_if_installed);
            }
            // Started at login (autostart passes --hidden): tray only, no window, as the brief asks.
            // Started by the user (Start menu, desktop icon): show the main window, so it visibly opens.
            if !std::env::args().any(|a| a == "--hidden") && seed.is_none() && remind_in.is_none() {
                show_main(app.handle(), None);
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            let label = window.label();
            match event {
                // The panel and the capture box behave like popups: they go away when you click elsewhere.
                WindowEvent::Focused(false) if label == "panel" || label == "capture" => {
                    // Ignore a focus loss in the first moments after opening: on Windows the
                    // tray click or the Start menu can take focus back right after we show it.
                    let shown = window.app_handle().try_state::<AppState>().and_then(|st| *st.panel_shown_at.lock().unwrap());
                    if label == "panel" && shown.is_some_and(|t| t.elapsed() < Duration::from_millis(500)) {
                        return;
                    }
                    let _ = window.hide();
                    if label == "panel" {
                        if let Some(st) = window.app_handle().try_state::<AppState>() {
                            *st.panel_hidden_at.lock().unwrap() = Some(Instant::now());
                        }
                    }
                }
                // Popups are never destroyed (they are reused); the main window is, to free its memory.
                WindowEvent::CloseRequested { api, .. } if label != "main" => {
                    api.prevent_close();
                    let _ = window.hide();
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            list_commitments,
            search,
            people,
            save_commitment,
            import_found,
            imported_refs,
            set_done,
            snooze,
            delete_commitment,
            delete_person,
            delete_everything,
            pick_import,
            ai_available,
            ai_set_key,
            ai_chat,
            info,
            set_setting,
            set_autostart,
            sync_now,
            pair_invite,
            pair_check_invite,
            pair_accept,
            pair_cancel,
            pair_join,
            pair_check_join,
            hide_window,
            open_main,
            open_capture,
            syncthing_status,
            syncthing_setup,
            syncthing_add,
            onedrive_relay,
            use_onedrive_relay,
            capture_resize,
            connect::connections,
            connect::google_sign_in,
            connect::google_cancel,
            connect::google_link,
            connect::google_import_client,
            connect::google_disconnect,
            connect::calendar_add,
            connect::telegram_connect,
            connect::telegram_disconnect,
            connect::tgu_send_code,
            connect::tgu_code,
            connect::tgu_password,
            connect::tgu_cancel,
            connect::tgu_disconnect,
            connect::tgu_set_app_key,
            connect::inbox_list,
            connect::inbox_dismiss,
            connect::notify_found
        ])
        .build(tauri::generate_context!())
        .expect("error while building Ora");

    app.run(|_app, event| {
        // Closing the last window must not quit: Ora lives in the tray.
        if let RunEvent::ExitRequested { api, code: None, .. } = event {
            api.prevent_exit();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::default_relay;
    use std::path::Path;

    #[test]
    fn profiles_on_one_computer_share_the_default_relay() {
        let app = Path::new("C:/Users/u/AppData/Roaming/ai.projectora.tray");
        let main = default_relay(app, "default");
        assert_eq!(main, Path::new("C:/Users/u/AppData/Roaming/ora-relay"));
        assert_eq!(default_relay(&app.join("profile-device2"), "device2"), main);
    }
}
