// Prevents an extra console window on Windows in release.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod config;
mod relay;
mod server;
mod sessions;

use config::{Config, MAX_SIZE, MIN_SIZE};
use server::{Presence, PresenceState, PresenceStore, Update};
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::Duration,
};
use tauri::{
    menu::{CheckMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu},
    tray::TrayIconBuilder,
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewWindow, WindowEvent, Wry,
};

struct Shell {
    config: Mutex<Config>,
    dirty: AtomicBool,
    click_through: AtomicBool,
    pin_item: CheckMenuItem<Wry>,
    click_item: CheckMenuItem<Wry>,
    menu: Menu<Wry>,
}

fn main_window(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window("main")
}

// ------------------------------------------------------------------ commands

#[tauri::command]
fn get_state(store: tauri::State<PresenceStore>) -> Presence {
    store.snapshot()
}

#[tauri::command]
fn get_window_size(window: WebviewWindow) -> f64 {
    let sf = window.scale_factor().unwrap_or(1.0);
    window.outer_size().map(|s| s.width as f64 / sf).unwrap_or(config::DEFAULT_SIZE)
}

/// Resize to a square of `size` logical px, keeping the window center fixed.
#[tauri::command]
fn set_window_size(window: WebviewWindow, size: f64) -> Result<(), String> {
    resize_centered(&window, size).map_err(|e| e.to_string())
}

fn resize_centered(window: &WebviewWindow, size: f64) -> tauri::Result<()> {
    let size = size.clamp(MIN_SIZE, MAX_SIZE);
    let sf = window.scale_factor()?;
    let pos = window.outer_position()?;
    let cur = window.outer_size()?;
    let cx = pos.x as f64 + cur.width as f64 / 2.0;
    let cy = pos.y as f64 + cur.height as f64 / 2.0;
    let px = (size * sf).round();
    window.set_size(PhysicalSize::new(px as u32, px as u32))?;
    window.set_position(PhysicalPosition::new((cx - px / 2.0).round() as i32, (cy - px / 2.0).round() as i32))?;
    Ok(())
}

#[tauri::command]
fn toggle_pin(app: AppHandle) {
    if let Some(w) = main_window(&app) {
        let next = !w.is_always_on_top().unwrap_or(true);
        set_pin(&app, next);
    }
}

#[tauri::command]
fn show_context_menu(app: AppHandle, window: WebviewWindow) {
    let shell = app.state::<Shell>();
    let _ = window.popup_menu(&shell.menu);
}

// ------------------------------------------------------------------ shell actions

fn set_pin(app: &AppHandle, on: bool) {
    let shell = app.state::<Shell>();
    if let Some(w) = main_window(app) {
        let _ = w.set_always_on_top(on);
    }
    let _ = shell.pin_item.set_checked(on);
    shell.config.lock().unwrap().always_on_top = on;
    shell.dirty.store(true, Ordering::Relaxed);
}

fn set_click_through(app: &AppHandle, on: bool) {
    let shell = app.state::<Shell>();
    if let Some(w) = main_window(app) {
        let _ = w.set_ignore_cursor_events(on);
    }
    shell.click_through.store(on, Ordering::Relaxed);
    let _ = shell.click_item.set_checked(on);
}

fn reset_position(app: &AppHandle) {
    if let Some(w) = main_window(app) {
        let sf = w.scale_factor().unwrap_or(1.0);
        let px = (config::DEFAULT_SIZE * sf).round() as u32;
        let _ = w.set_size(PhysicalSize::new(px, px));
        let _ = w.center();
        let _ = app.emit("aether://size", config::DEFAULT_SIZE);
    }
}

fn on_menu(app: &AppHandle, event: MenuEvent) {
    let id = event.id().as_ref();
    match id {
        "pin" => {
            let on = main_window(app).and_then(|w| w.is_always_on_top().ok()).unwrap_or(true);
            set_pin(app, !on);
        }
        "click_through" => {
            let on = app.state::<Shell>().click_through.load(Ordering::Relaxed);
            set_click_through(app, !on);
        }
        "reset" => reset_position(app),
        "quit" => {
            flush_config(app);
            app.exit(0);
        }
        _ => {
            if let Some(name) = id.strip_prefix("preset:") {
                let state: Option<PresenceState> = serde_json::from_value(serde_json::Value::String(name.into())).ok();
                if let Some(state) = state {
                    let update = Update {
                        state: Some(state),
                        intensity: Some(0.7),
                        label: Some(format!("preset · {name}")),
                        ..Update::default()
                    };
                    if let Some(p) = app.state::<PresenceStore>().apply(update, true) {
                        server::emit(app, &p);
                    }
                }
            }
        }
    }
}

fn build_menu(app: &AppHandle, pinned: bool) -> tauri::Result<(Menu<Wry>, CheckMenuItem<Wry>, CheckMenuItem<Wry>)> {
    let pin = CheckMenuItem::with_id(app, "pin", "Pin on Top", true, pinned, None::<&str>)?;
    let click = CheckMenuItem::with_id(app, "click_through", "Click-Through Mode", true, false, None::<&str>)?;
    let names = ["idle", "listening", "thinking", "executing", "speaking", "error"];
    let mut items = Vec::new();
    for n in names {
        let mut title = n.to_string();
        title[..1].make_ascii_uppercase();
        items.push(MenuItem::with_id(app, format!("preset:{n}"), title, true, None::<&str>)?);
    }
    let refs: Vec<&dyn tauri::menu::IsMenuItem<Wry>> = items.iter().map(|i| i as _).collect();
    let presets = Submenu::with_items(app, "Preset State", true, &refs)?;
    let reset = MenuItem::with_id(app, "reset", "Reset Position", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit AETHER", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[
            &pin,
            &click,
            &PredefinedMenuItem::separator(app)?,
            &presets,
            &reset,
            &PredefinedMenuItem::separator(app)?,
            &quit,
        ],
    )?;
    Ok((menu, pin, click))
}

// ------------------------------------------------------------------ persistence

fn flush_config(app: &AppHandle) {
    let shell = app.state::<Shell>();
    if shell.dirty.swap(false, Ordering::Relaxed) {
        let cfg = shell.config.lock().unwrap().clone();
        if let Err(e) = cfg.save() {
            eprintln!("[aether] could not save config: {e}");
        }
    }
}

fn restore_window(window: &WebviewWindow, cfg: &Config) -> tauri::Result<()> {
    let sf = window.scale_factor()?;
    let px = (cfg.size * sf).round() as u32;
    window.set_size(PhysicalSize::new(px, px))?;
    window.set_always_on_top(cfg.always_on_top)?;

    // Only restore a position whose center lies on a currently connected monitor.
    let on_screen = match (cfg.x, cfg.y) {
        (Some(x), Some(y)) => {
            let (cx, cy) = (x + px as i32 / 2, y + px as i32 / 2);
            window.available_monitors()?.iter().any(|m| {
                let p = m.position();
                let s = m.size();
                cx >= p.x && cy >= p.y && cx < p.x + s.width as i32 && cy < p.y + s.height as i32
            })
        }
        _ => false,
    };
    if on_screen {
        window.set_position(PhysicalPosition::new(cfg.x.unwrap(), cfg.y.unwrap()))?;
    } else {
        window.center()?;
    }
    window.show()
}

// ------------------------------------------------------------------ entry

fn main() {
    let cfg = Config::load();
    let port = cfg.port;
    let idle_timeout = Duration::from_secs_f64(cfg.idle_timeout_secs);

    tauri::Builder::default()
        .manage(PresenceStore::new())
        .invoke_handler(tauri::generate_handler![
            get_state,
            get_window_size,
            set_window_size,
            toggle_pin,
            show_context_menu
        ])
        .setup(move |app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            let handle = app.handle().clone();
            let (menu, pin_item, click_item) = build_menu(&handle, cfg.always_on_top)?;

            // Tray: the only way back out of click-through mode, plus Quit.
            let mut tray = TrayIconBuilder::with_id("aether").tooltip("AETHER").menu(&menu).show_menu_on_left_click(true);
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)?;

            app.manage(Shell {
                config: Mutex::new(cfg.clone()),
                dirty: AtomicBool::new(false),
                click_through: AtomicBool::new(false),
                pin_item,
                click_item,
                menu,
            });
            app.on_menu_event(on_menu);

            if let Some(w) = main_window(&handle) {
                if let Err(e) = restore_window(&w, &cfg) {
                    eprintln!("[aether] restore failed: {e}");
                    let _ = w.show();
                }
            }

            // debounced config writer
            let saver = handle.clone();
            tauri::async_runtime::spawn(async move {
                let mut tick = tokio::time::interval(Duration::from_millis(800));
                loop {
                    tick.tick().await;
                    flush_config(&saver);
                }
            });

            tauri::async_runtime::spawn(relay::run(handle.clone()));
            tauri::async_runtime::spawn(server::run(handle, port, idle_timeout));
            Ok(())
        })
        .on_window_event(|window, event| {
            let app = window.app_handle();
            let Some(shell) = app.try_state::<Shell>() else { return };
            match event {
                WindowEvent::Moved(p) => {
                    let mut c = shell.config.lock().unwrap();
                    c.x = Some(p.x);
                    c.y = Some(p.y);
                    shell.dirty.store(true, Ordering::Relaxed);
                }
                WindowEvent::Resized(s) => {
                    let sf = window.scale_factor().unwrap_or(1.0);
                    if s.width > 0 {
                        let mut c = shell.config.lock().unwrap();
                        c.size = (s.width as f64 / sf).clamp(MIN_SIZE, MAX_SIZE);
                        if let Ok(p) = window.outer_position() {
                            c.x = Some(p.x);
                            c.y = Some(p.y);
                        }
                        shell.dirty.store(true, Ordering::Relaxed);
                    }
                }
                WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed => flush_config(app),
                _ => {}
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running AETHER");
}
