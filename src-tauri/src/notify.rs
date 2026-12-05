//! Native reminder notifications with "Done" and "Snooze 1 hour" buttons that work from
//! the notification itself.
//!
//! * Windows: a WinRT toast with two buttons; the button's argument (`done:<id>` /
//!   `snooze:<id>`) comes back to `on_activated` in this process.
//! * Linux / macOS: notify-rust with two actions; a short-lived thread waits for the click.
//!
//! The click handler is `crate::handle_notification_action`, which updates the database
//! and tells the open windows to refresh.

use crate::db::Commitment;
use tauri::AppHandle;

pub fn body_for(c: &Commitment) -> String {
    let who = match (c.direction.as_str(), c.person.is_empty()) {
        ("owed_to_me", false) => format!("{} owes you this. Time to follow up?", c.person),
        (_, false) => format!("You told {} you'd do this.", c.person),
        _ => "You said you'd do this.".to_string(),
    };
    who
}

#[cfg(windows)]
pub fn reminder(app: &AppHandle, c: &Commitment) {
    use tauri_winrt_notification::{Duration, Sound, Toast};
    let handle = app.clone();
    let res = Toast::new(&app_id(app))
        .title(&c.title)
        .text1(&body_for(c))
        .duration(Duration::Long)
        .sound(Some(Sound::Reminder))
        .add_button("Done", &format!("done:{}", c.id))
        .add_button("Snooze 1 hour", &format!("snooze:{}", c.id))
        .on_activated(move |action| {
            crate::handle_notification_action(&handle, action.as_deref().unwrap_or("open"));
            Ok(())
        })
        .show();
    if let Err(e) = res {
        eprintln!("toast failed: {e}");
    }
}

#[cfg(windows)]
pub fn summary(app: &AppHandle, text: &str) {
    use tauri_winrt_notification::Toast;
    let handle = app.clone();
    let _ = Toast::new(&app_id(app))
        .title("Ora")
        .text1(text)
        .on_activated(move |_| {
            crate::handle_notification_action(&handle, "open");
            Ok(())
        })
        .show();
}

/// A plain notification; clicking it runs `action` (e.g. "main:today").
#[cfg(windows)]
pub fn message(app: &AppHandle, title: &str, text: &str, action: &str) {
    use tauri_winrt_notification::Toast;
    let handle = app.clone();
    let action = action.to_string();
    let _ = Toast::new(&app_id(app))
        .title(title)
        .text1(text)
        .on_activated(move |_| {
            crate::handle_notification_action(&handle, &action);
            Ok(())
        })
        .show();
}

/// Windows only shows toasts for an app id that a Start-menu shortcut registers. The
/// installer creates that shortcut with our bundle identifier; a dev build (run from
/// `target\`) has none, so it borrows PowerShell's id like tauri-plugin-notification does.
#[cfg(windows)]
fn app_id(app: &AppHandle) -> String {
    let dev = std::env::current_exe()
        .map(|p| p.components().any(|c| c.as_os_str().eq_ignore_ascii_case("target")))
        .unwrap_or(true);
    if dev {
        tauri_winrt_notification::Toast::POWERSHELL_APP_ID.to_string()
    } else {
        app.config().identifier.clone()
    }
}

#[cfg(not(windows))]
pub fn reminder(app: &AppHandle, c: &Commitment) {
    let mut n = notify_rust::Notification::new();
    n.summary(&c.title)
        .body(&body_for(c))
        .action("done", "Done")
        .action("snooze", "Snooze 1 hour")
        .timeout(notify_rust::Timeout::Never);
    let handle = app.clone();
    let id = c.id.clone();
    // wait_for_action blocks until the user clicks or closes it, so it gets its own thread.
    std::thread::spawn(move || match n.show() {
        Ok(shown) => shown.wait_for_action(|action| match action {
            "done" | "snooze" => crate::handle_notification_action(&handle, &format!("{action}:{id}")),
            "default" => crate::handle_notification_action(&handle, "open"),
            _ => {}
        }),
        Err(e) => eprintln!("notification failed: {e}"),
    });
}

#[cfg(not(windows))]
pub fn summary(_app: &AppHandle, text: &str) {
    let _ = notify_rust::Notification::new().summary("Ora").body(text).show();
}

#[cfg(not(windows))]
pub fn message(app: &AppHandle, title: &str, text: &str, action: &str) {
    let mut n = notify_rust::Notification::new();
    n.summary(title).body(text).action("default", "Open");
    let handle = app.clone();
    let action = action.to_string();
    std::thread::spawn(move || {
        if let Ok(shown) = n.show() {
            shown.wait_for_action(|a| {
                if a == "default" {
                    crate::handle_notification_action(&handle, &action);
                }
            });
        }
    });
}
