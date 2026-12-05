//! Ora desktop prototype: Tauri 2 shell.
//!
//! The webview talks to Rust only through the narrow commands below; it has no
//! file-system or SQL access of its own (see capabilities/default.json).

mod claude;
mod db;
mod gmail;
mod sync;

use db::{Commitment, CommitmentInput, Connection_, Db, Person};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt as _};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};
use tauri_plugin_notification::NotificationExt;

struct AppState {
    db: Mutex<Db>,
    key: Mutex<sync::Key>,
    key_store: &'static str,
    profile: String,
    data_dir: PathBuf,
    gmail: Mutex<gmail::Gmail>,
}

type R<T> = Result<T, String>;

fn changed(app: &AppHandle) {
    let _ = app.emit("data-changed", ());
}

// ---------------------------------------------------------------- commands: commitments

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

/// Items found by a connector. Refused if that connection is paused or off:
/// the user decides which apps Ora may read.
#[tauri::command]
fn import_found(app: AppHandle, state: State<AppState>, items: Vec<CommitmentInput>) -> R<usize> {
    let mut db = state.db.lock().unwrap();
    for it in &items {
        if it.source != "manual" {
            match db.connection_state(&it.source)?.as_deref() {
                Some("active") => {}
                Some(s) => return Err(format!("{} is {s}. Turn it on in Connections first.", it.source)),
                None => return Err(format!("Unknown source {}", it.source)),
            }
        }
    }
    for it in items.iter().cloned() {
        db.upsert(it)?;
    }
    drop(db);
    changed(&app);
    Ok(items.len())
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

// ---------------------------------------------------------------- commands: connections

#[tauri::command]
fn connections(state: State<AppState>) -> R<Vec<Connection_>> {
    state.db.lock().unwrap().connections()
}

#[tauri::command]
fn set_connection(app: AppHandle, state: State<AppState>, source: String, conn_state: String, delete_data: bool) -> R<usize> {
    let mut db = state.db.lock().unwrap();
    db.set_connection_state(&source, &conn_state)?;
    let n = if delete_data { db.delete_source(&source)? } else { 0 };
    drop(db);
    changed(&app);
    refresh_tray(&app);
    Ok(n)
}

// ---------------------------------------------------------------- commands: settings + sync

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
}

fn relay_dir(state: &AppState, db: &Db) -> PathBuf {
    db.get_setting("relay_dir")
        .ok()
        .flatten()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| state.data_dir.parent().unwrap_or(&state.data_dir).join("ora-relay"))
}

#[tauri::command]
fn info(app: AppHandle, state: State<AppState>) -> R<Info> {
    let db = state.db.lock().unwrap();
    Ok(Info {
        device_id: db.device.clone(),
        profile: state.profile.clone(),
        key_store: state.key_store,
        data_dir: state.data_dir.display().to_string(),
        relay_dir: relay_dir(&state, &db).display().to_string(),
        settings: db.all_settings()?,
        autostart: app.autolaunch().is_enabled().unwrap_or(false),
        next_reminder_at: db.next_reminder_at()?,
    })
}

#[tauri::command]
fn set_setting(state: State<AppState>, key: String, value: String) -> R<()> {
    if key == "device_id" {
        return Err("device_id is fixed".into());
    }
    state.db.lock().unwrap().set_setting(&key, &value)
}

#[tauri::command]
fn set_autostart(app: AppHandle, on: bool) -> R<()> {
    let al = app.autolaunch();
    if on { al.enable() } else { al.disable() }.map_err(|e| e.to_string())
}

#[tauri::command]
fn pairing_code(state: State<AppState>) -> String {
    sync::pairing_code(&state.key.lock().unwrap())
}

#[tauri::command]
fn pair_with(state: State<AppState>, code: String) -> R<()> {
    let key = sync::parse_pairing_code(&code)?;
    sync::store_key(&state.profile, &state.data_dir, &key)?;
    *state.key.lock().unwrap() = key;
    Ok(())
}

fn do_sync(app: &AppHandle) -> R<sync::SyncReport> {
    let state = app.state::<AppState>();
    let key = *state.key.lock().unwrap();
    let mut db = state.db.lock().unwrap();
    let relay = relay_dir(&state, &db);
    let rep = sync::sync(&mut db, &key, &relay)?;
    drop(db);
    if rep.applied > 0 {
        changed(app);
    }
    Ok(rep)
}

#[tauri::command]
fn sync_now(app: AppHandle) -> R<sync::SyncReport> {
    do_sync(&app)
}

// ---------------------------------------------------------------- commands: real Gmail

/// Connect Gmail with an OAuth token file. Only mail that arrives after this moment is read.
#[tauri::command]
fn gmail_connect(app: AppHandle, state: State<AppState>, token_path: String) -> R<String> {
    let path = PathBuf::from(token_path.trim().trim_matches('"'));
    let me = state.gmail.lock().unwrap().profile(&path)?;
    let db = state.db.lock().unwrap();
    db.set_setting("gmail_token_path", &path.display().to_string())?;
    db.set_setting("gmail_account", &me)?;
    db.set_setting("gmail_since", &(db::now_ms() / 1000).to_string())?;
    db.set_setting("gmail_error", "")?;
    db.set_connection_state("gmail", "active")?;
    drop(db);
    changed(&app);
    Ok(me)
}

#[tauri::command]
fn gmail_disconnect(app: AppHandle, state: State<AppState>) -> R<()> {
    let db = state.db.lock().unwrap();
    for k in ["gmail_token_path", "gmail_account", "gmail_since", "gmail_error"] {
        db.set_setting(k, "")?;
    }
    *state.gmail.lock().unwrap() = gmail::Gmail::new();
    drop(db);
    changed(&app);
    Ok(())
}

/// OS notification requested by the UI (e.g. "Ora found a commitment in Gmail").
#[tauri::command]
fn notify(app: AppHandle, title: String, body: String) -> R<()> {
    app.notification().builder().title(title).body(body).show().map_err(|e| e.to_string())
}

/// "Claude reads my inbox": a headless Claude Code agent with no tools reads one email.
/// Runs off the UI thread because it takes a few seconds.
#[tauri::command]
async fn claude_extract(app: AppHandle, mail: serde_json::Value, now_local: String) -> R<serde_json::Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let me = {
            let st = app.state::<AppState>();
            let db = st.db.lock().unwrap();
            db.get_setting("gmail_account").ok().flatten().unwrap_or_default()
        };
        claude::extract(&mail, &me, &now_local)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn claude_available() -> bool {
    claude::available()
}

/// Puts one commitment on the user's Google Calendar (30-minute event at the due time,
/// popup 30 minutes before). Only runs when the user clicks the button.
#[tauri::command]
async fn calendar_add(app: AppHandle, id: String) -> R<String> {
    tauri::async_runtime::spawn_blocking(move || {
        let st = app.state::<AppState>();
        let (c, token) = {
            let db = st.db.lock().unwrap();
            let c = db.get(&id)?.ok_or("That commitment no longer exists")?;
            let token = db.get_setting("gmail_token_path").ok().flatten().unwrap_or_default();
            (c, token)
        };
        if token.is_empty() {
            return Err("Connect Google (Connections > Gmail) first".to_string());
        }
        let due = c.due_at.ok_or("Give it a due date first (Edit…)")?;
        let summary = if c.direction == "owed_to_me" && !c.person.is_empty() {
            format!("Waiting on {}: {}", c.person, c.title)
        } else if !c.person.is_empty() {
            format!("{} (for {})", c.title, c.person)
        } else {
            c.title.clone()
        };
        let event = serde_json::json!({
            "summary": summary,
            "description": format!("{}

Added from Ora.", c.notes),
            "start": { "dateTime": gmail::rfc3339_utc(due) },
            "end": { "dateTime": gmail::rfc3339_utc(due + 30 * 60_000) },
            "reminders": { "useDefault": false, "overrides": [{ "method": "popup", "minutes": 30 }] }
        });
        let res = st.gmail.lock().unwrap().add_calendar_event(&PathBuf::from(token), &event)?;
        Ok(res["htmlLink"].as_str().unwrap_or("").to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// One Gmail poll: fetch messages we haven't seen and hand them to the UI.
fn poll_gmail(app: &AppHandle) -> R<usize> {
    let st = app.state::<AppState>();
    let (path, since, active) = {
        let db = st.db.lock().unwrap();
        let path = db.get_setting("gmail_token_path")?.unwrap_or_default();
        let since: i64 = db.get_setting("gmail_since")?.and_then(|s| s.parse().ok()).unwrap_or(0);
        (path, since, db.connection_state("gmail")?.as_deref() == Some("active"))
    };
    if path.is_empty() || !active {
        return Ok(0);
    }
    let path = PathBuf::from(path);
    let mut g = st.gmail.lock().unwrap();
    if g.me.is_none() {
        let me = g.profile(&path)?;
        st.db.lock().unwrap().set_setting("gmail_account", &me)?;
    }
    let ids = g.list_new(&path, since)?;
    let mut n = 0;
    for id in ids.iter().rev() {
        let fresh = st.db.lock().unwrap().mark_seen(id)?;
        if !fresh {
            continue;
        }
        let mail = g.fetch(&path, id)?;
        let _ = app.emit("gmail-message", &mail);
        n += 1;
    }
    Ok(n)
}

// ---------------------------------------------------------------- window + tray

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

fn toggle_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        if w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false) {
            let _ = w.hide();
        } else {
            show_main(app);
        }
    }
}

fn quick_add(app: &AppHandle) {
    show_main(app);
    let _ = app.emit("quick-add", ());
}

fn tray_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let any_active = app
        .state::<AppState>()
        .db
        .lock()
        .unwrap()
        .connections()
        .map(|cs| cs.iter().any(|c| c.state == "active"))
        .unwrap_or(false);
    Menu::with_items(
        app,
        &[
            &MenuItem::with_id(app, "open", "Open Ora", true, None::<&str>)?,
            &MenuItem::with_id(app, "quick", "Quick add…   Ctrl+Shift+Space", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(
                app,
                "pause",
                if any_active { "Pause all connections" } else { "Resume paused connections" },
                true,
                None::<&str>,
            )?,
            &MenuItem::with_id(app, "sync", "Sync now", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "quit", "Quit Ora", true, None::<&str>)?,
        ],
    )
}

fn refresh_tray(app: &AppHandle) {
    if let (Some(tray), Ok(menu)) = (app.tray_by_id("ora"), tray_menu(app)) {
        let _ = tray.set_menu(Some(menu));
    }
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let mut b = TrayIconBuilder::with_id("ora")
        .tooltip("Ora")
        .menu(&tray_menu(app)?)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, ev| match ev.id().as_ref() {
            "open" => show_main(app),
            "quick" => quick_add(app),
            "pause" => {
                let db = app.state::<AppState>();
                let db = db.db.lock().unwrap();
                let any_active = db.connections().map(|cs| cs.iter().any(|c| c.state == "active")).unwrap_or(false);
                let _ = db.set_all_active_connections(any_active);
                drop(db);
                refresh_tray(app);
                changed(app);
            }
            "sync" => {
                let _ = do_sync(app);
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, ev| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = ev {
                toggle_main(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        b = b.icon(icon.clone());
    }
    b.build(app)?;
    Ok(())
}

// ---------------------------------------------------------------- background: reminders + sync

fn spawn_background(app: AppHandle) {
    std::thread::spawn(move || {
        let mut tick: u64 = 0;
        // Consecutive Gmail network failures; a single dropped connection is normal on Wi-Fi,
        // so only surface network errors once they persist (3 polls, about a minute).
        let mut net_fails: u32 = 0;
        loop {
            let due = {
                let st = app.state::<AppState>();
                let db = st.db.lock().unwrap();
                db.take_due_reminders(db::now_ms()).unwrap_or_default()
            };
            for c in &due {
                let body = match (c.direction.as_str(), c.person.is_empty()) {
                    ("owed_to_me", false) => format!("{} owes you this. Time to follow up?", c.person),
                    (_, false) => format!("You told {} you'd do this.", c.person),
                    _ => "You said you'd do this.".to_string(),
                };
                let _ = app.notification().builder().title(&c.title).body(body).show();
                let _ = app.emit("reminder-due", c);
            }
            if !due.is_empty() {
                changed(&app);
            }
            // Sync every 30 s when turned on.
            if tick % 3 == 0 {
                let on = {
                    let st = app.state::<AppState>();
                    let db = st.db.lock().unwrap();
                    db.get_setting("sync_enabled").ok().flatten().as_deref() == Some("1")
                };
                if on {
                    match do_sync(&app) {
                        Ok(rep) => {
                            let _ = app.emit("sync-status", rep);
                        }
                        Err(err) => {
                            let _ = app.emit("sync-error", err);
                        }
                    }
                }
            }
            if tick % 2 == 0 {
                // Remember the last Gmail problem so the Connections screen can show it.
                let result = poll_gmail(&app);
                let st = app.state::<AppState>();
                let db = st.db.lock().unwrap();
                let prev = db.get_setting("gmail_error").ok().flatten().unwrap_or_default();
                let mut now_err = result.err().unwrap_or_default();
                if now_err.starts_with("network:") {
                    net_fails += 1;
                    if net_fails < 3 {
                        now_err = prev.clone(); // keep whatever was shown; retry quietly
                    }
                } else {
                    net_fails = 0;
                }
                if prev != now_err {
                    let _ = db.set_setting("gmail_error", &now_err);
                    if !now_err.is_empty() {
                        eprintln!("gmail: {now_err}");
                        let _ = app.emit("gmail-error", &now_err);
                    }
                }
            }
            tick += 1;
            std::thread::sleep(Duration::from_secs(10));
        }
    });
}

// ---------------------------------------------------------------- demo data

fn seed(db: &mut Db) -> R<()> {
    let now = db::now_ms();
    let h = 3_600_000;
    let items: Vec<(&str, &str, &str, &str, &str, Option<i64>, Option<i64>)> = vec![
        ("Reply to Srushti about the proposal", "She asked for the revised pricing by tomorrow.", "Srushti", "gmail", "i_owe", Some(now + 20 * h), Some(now + 2 * 60_000)),
        ("Send Yash the deck", "\"Will send the deck tonight\" on WhatsApp.", "Yash", "whatsapp", "i_owe", Some(now + 6 * h), Some(now + 5 * h)),
        ("Book dinner for Friday", "Said out loud during the walk with Riya.", "Riya", "ring", "i_owe", Some(now + 50 * h), Some(now + 46 * h)),
        ("Signed contract from Srushti", "She said she'd sign and send it this week.", "Srushti", "gmail", "owed_to_me", Some(now + 72 * h), None),
        ("Feedback on the onboarding flow", "Yash promised notes after the demo.", "Yash", "whatsapp", "owed_to_me", Some(now - 20 * h), None),
        ("Renew the domain", "", "", "manual", "i_owe", Some(now + 9 * 24 * h), None),
    ];
    for (title, notes, person, source, direction, due_at, remind_at) in items {
        db.upsert(CommitmentInput {
            id: None,
            title: title.into(),
            notes: notes.into(),
            person: person.into(),
            source: source.into(),
            direction: direction.into(),
            due_at,
            remind_at,
        })?;
    }
    Ok(())
}

// ---------------------------------------------------------------- entry

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // ORA_PROFILE lets two copies run side by side to demo device-to-device sync.
    let profile = std::env::var("ORA_PROFILE").unwrap_or_else(|_| "default".into());
    let start_hidden = std::env::args().any(|a| a == "--hidden");

    let mut builder = tauri::Builder::default();
    if profile == "default" {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_main(app)));
    }
    builder
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, Some(vec!["--hidden"])))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, ev| {
                    if ev.state() == ShortcutState::Pressed {
                        quick_add(app);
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
            let mut db = Db::open(&data_dir.join("ora.db"))?;
            // Demo data only on the main profile, so a second "device" starts empty and fills up through sync.
            if profile == "default" && db.is_empty()? && db.get_setting("seeded")?.is_none() {
                seed(&mut db)?;
                db.set_setting("seeded", "1")?;
            }
            let (key, key_store) = sync::load_or_create_key(&profile, &data_dir);
            app.manage(AppState {
                db: Mutex::new(db),
                key: Mutex::new(key),
                key_store,
                profile: profile.clone(),
                data_dir,
                gmail: Mutex::new(gmail::Gmail::new()),
            });

            build_tray(app.handle())?;
            if profile == "default" {
                let sc = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::Space);
                if let Err(err) = app.global_shortcut().register(sc) {
                    eprintln!("global shortcut not registered: {err}");
                }
            }
            if let Some(w) = app.get_webview_window("main") {
                if profile != "default" {
                    let _ = w.set_title(&format!("Ora · {profile}"));
                }
                if !start_hidden {
                    let _ = w.show();
                }
            }
            spawn_background(app.handle().clone());
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the window keeps Ora running in the tray (reminders still fire).
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![
            claude_extract,
            claude_available,
            calendar_add,
            list_commitments,
            search,
            people,
            save_commitment,
            import_found,
            set_done,
            snooze,
            delete_commitment,
            delete_person,
            delete_everything,
            connections,
            set_connection,
            info,
            set_setting,
            set_autostart,
            pairing_code,
            pair_with,
            sync_now,
            gmail_connect,
            gmail_disconnect,
            notify
        ])
        .run(tauri::generate_context!())
        .expect("error while running Ora");
}
