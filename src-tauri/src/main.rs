#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod clipboard;
mod flush;
mod settings;
mod store;

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc, Mutex,
    },
    time::{Duration, Instant},
};

use clipboard::{ClipboardCollectorState, COLLECTOR_POLL_INTERVAL_MS};
use flush::{FlushCoordinator, FlushWaitStatus};
use log::{error, info, warn};
use settings::{
    copy_notes_if_target_missing, load_settings, plan_data_dir_migration, probe_dir_writable,
    resolve_data_dir_with, save_settings, AppSettings, DataDirSource, MigrationPlan, ENV_DATA_DIR,
    SETTINGS_FILE_NAME,
};
use store::{
    build_note_summaries, create_default_note, is_valid_color, is_valid_dock_edge, is_valid_note_id,
    is_valid_skin, make_note_id, search_note_summaries, DetachPageOutcome, Note, NoteSummary,
    Store, StoreHealth, UpdateNoteFields, DEFAULT_NOTE_HEIGHT, DEFAULT_NOTE_WIDTH,
    HUB_WINDOW_LABEL, MAX_PAGE_TITLE_CHARS, MIN_EXPANDED_HEIGHT, SHADED_NOTE_HEIGHT,
};
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, RunEvent, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt as AutostartManagerExt};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use tauri_plugin_log::{Target, TargetKind};
use tauri_plugin_opener::OpenerExt;

const CLOSE_FLUSH_TIMEOUT_MS: u64 = 1500;
const QUIT_FLUSH_TIMEOUT_MS: u64 = 2500;
const CASCADE_STEP: f64 = 30.0;
const CASCADE_SLOTS: u64 = 8;
const MIN_WINDOW_WIDTH: f64 = 220.0;
const HUB_WIDTH: f64 = 420.0;
const HUB_HEIGHT: f64 = 520.0;
const HUB_MIN_WIDTH: f64 = 340.0;
const HUB_MIN_HEIGHT: f64 = 360.0;
const TRAY_DOUBLE_CLICK_DEBOUNCE_MS: u64 = 220;
const SNAP_THRESHOLD: f64 = 8.0;
const UNSNAP_THRESHOLD: f64 = 24.0;
const DOCK_EAR_WIDTH: f64 = 26.0;
const DOCK_SUPPRESS_MS: u64 = 350;
const DOCK_MOVE_SETTLE_MS: u64 = 180;

#[derive(Default, Clone)]
struct DockWindowState {
    collapsed: bool,
    suppress_until: Option<Instant>,
    move_seq: u64,
}

fn lock_state<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn lock_dock_states(
    map: &Mutex<HashMap<String, DockWindowState>>,
) -> std::sync::MutexGuard<'_, HashMap<String, DockWindowState>> {
    lock_state(map)
}

struct AppState {
    store: Store,
    data_dir: Mutex<PathBuf>,
    data_dir_source: Mutex<DataDirSource>,
    settings_path: PathBuf,
    changing_data_dir: AtomicBool,
    quitting: AtomicBool,
    quit_requested: AtomicBool,
    cascade_slot: AtomicU64,
    tray_click_seq: AtomicU64,
    flush: FlushCoordinator,
    dock_states: Mutex<HashMap<String, DockWindowState>>,
    collector: ClipboardCollectorState,
    collector_started: AtomicBool,
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct LogicalRect {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

/// Only the app's own frontend may load in a note webview. Production uses
/// `tauri://localhost`; development uses `http://tauri.localhost`.
fn is_local_origin(url: &tauri::Url) -> bool {
    url.scheme() == "tauri" || url.host_str() == Some("tauri.localhost")
}

fn monitor_work_area(monitor: &tauri::Monitor) -> LogicalRect {
    let scale = monitor.scale_factor();
    let area = monitor.work_area();
    let position = area.position.to_logical::<f64>(scale);
    let size = area.size.to_logical::<f64>(scale);
    LogicalRect {
        x: position.x,
        y: position.y,
        w: size.width,
        h: size.height,
    }
}

/// Clamps a desired window rectangle into a work area. Returns None when the
/// rectangles do not intersect at all (caller should pick another display).
fn clamp_position_into_work_area(desired: &LogicalRect, work: &LogicalRect) -> Option<(f64, f64)> {
    let overlap_left = desired.x.max(work.x);
    let overlap_top = desired.y.max(work.y);
    let overlap_right = (desired.x + desired.w).min(work.x + work.w);
    let overlap_bottom = (desired.y + desired.h).min(work.y + work.h);
    if overlap_right <= overlap_left || overlap_bottom <= overlap_top {
        return None;
    }

    let w = desired.w.min(work.w);
    let h = desired.h.min(work.h);
    let max_x = (work.x + work.w - w).max(work.x);
    let max_y = (work.y + work.h - h).max(work.y);
    Some((
        desired.x.clamp(work.x, max_x),
        desired.y.clamp(work.y, max_y),
    ))
}

fn cascade_base(work: &LogicalRect, slot: u64) -> (f64, f64) {
    let offset = (slot % CASCADE_SLOTS) as f64 * CASCADE_STEP;
    let desired = LogicalRect {
        x: work.x + ((work.w - DEFAULT_NOTE_WIDTH) / 2.0).floor() + offset + 150.0,
        y: work.y + ((work.h - DEFAULT_NOTE_HEIGHT) / 2.0).floor() - 100.0 + offset,
        w: DEFAULT_NOTE_WIDTH,
        h: DEFAULT_NOTE_HEIGHT,
    };
    clamp_position_into_work_area(&desired, work).unwrap_or((work.x + 50.0, work.y + 50.0))
}

fn compute_dock_x(work: &LogicalRect, edge: &str, width: f64, collapsed: bool) -> f64 {
    match edge {
        "left" => {
            if collapsed {
                work.x - width + DOCK_EAR_WIDTH
            } else {
                work.x
            }
        }
        "right" => {
            if collapsed {
                work.x + work.w - DOCK_EAR_WIDTH
            } else {
                work.x + work.w - width
            }
        }
        _ => work.x,
    }
}

fn detect_dock_edge(
    work: &LogicalRect,
    x: f64,
    width: f64,
    current_edge: Option<&str>,
) -> Option<&'static str> {
    let dist_left = (x - work.x).abs();
    let dist_right = ((work.x + work.w) - (x + width)).abs();

    match current_edge {
        Some("left") => {
            if dist_right <= SNAP_THRESHOLD {
                Some("right")
            } else if dist_left <= UNSNAP_THRESHOLD {
                Some("left")
            } else {
                None
            }
        }
        Some("right") => {
            if dist_left <= SNAP_THRESHOLD {
                Some("left")
            } else if dist_right <= UNSNAP_THRESHOLD {
                Some("right")
            } else {
                None
            }
        }
        _ => {
            if dist_left <= SNAP_THRESHOLD {
                Some("left")
            } else if dist_right <= SNAP_THRESHOLD {
                Some("right")
            } else {
                None
            }
        }
    }
}

fn find_monitor_work_area(app: &AppHandle, x: f64, y: f64, w: f64, h: f64) -> LogicalRect {
    let cx = x + w / 2.0;
    let cy = y + h / 2.0;
    let monitors = app.available_monitors().unwrap_or_default();
    for monitor in &monitors {
        let work = monitor_work_area(monitor);
        if cx >= work.x && cx <= work.x + work.w && cy >= work.y && cy <= work.y + work.h {
            return work;
        }
    }
    for monitor in &monitors {
        let work = monitor_work_area(monitor);
        if clamp_position_into_work_area(&LogicalRect { x, y, w, h }, &work).is_some() {
            return work;
        }
    }
    app.primary_monitor()
        .ok()
        .flatten()
        .map(|m| monitor_work_area(&m))
        .unwrap_or(LogicalRect {
            x: 0.0,
            y: 0.0,
            w: 1920.0,
            h: 1040.0,
        })
}

/// Restored bounds are clamped into a connected monitor work area; a window
/// that sits entirely off-screen is moved back to the primary display.
fn clamp_note_position(app: &AppHandle, note: &Note) -> (f64, f64) {
    let effective_height = if note.is_shaded {
        SHADED_NOTE_HEIGHT
    } else {
        note.height
    };
    let desired = LogicalRect {
        x: note.x,
        y: note.y,
        w: note.width.max(1.0),
        h: effective_height.max(1.0),
    };

    let monitors = app.available_monitors().unwrap_or_default();
    for monitor in &monitors {
        let work = monitor_work_area(monitor);
        if let Some(position) = clamp_position_into_work_area(&desired, &work) {
            return position;
        }
    }

    if let Ok(Some(primary)) = app.primary_monitor() {
        let work = monitor_work_area(&primary);
        let fallback = LogicalRect {
            x: work.x + 50.0,
            y: work.y + 50.0,
            w: desired.w,
            h: desired.h,
        };
        if let Some(position) = clamp_position_into_work_area(&fallback, &work) {
            return position;
        }
        return (work.x, work.y);
    }

    (note.x.max(50.0), note.y.max(50.0))
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Err(error) = show_all_notes(app) {
                error!("Failed to show notes from second instance: {error}");
            }
        }))
        .plugin(
            tauri_plugin_log::Builder::new()
                .level(log::LevelFilter::Info)
                .targets([
                    Target::new(TargetKind::Stdout),
                    Target::new(TargetKind::LogDir {
                        file_name: Some("miao-memo".to_string()),
                    }),
                ])
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            None,
        ))
        .invoke_handler(tauri::generate_handler![
            get_note_data,
            update_note,
            set_note_shaded,
            detach_page_to_note,
            notify_timer_due,
            set_note_dock_state,
            set_clipboard_collector,
            ignore_next_clipboard_text,
            create_note,
            delete_note,
            close_window,
            quit_app,
            flush_ack_close,
            flush_ack_quit,
            get_store_status,
            retry_save,
            open_external_url,
            open_note_hub,
            hub_list_notes,
            hub_search_notes,
            hub_open_note,
            hub_delete_note,
            hub_create_note,
            hub_hide
        ])
        .setup(|app| {
            let app_data_dir = app.path().app_data_dir()?;
            let settings_path = app_data_dir.join(SETTINGS_FILE_NAME);
            let env_data_dir = std::env::var(ENV_DATA_DIR).ok();
            let cli_args: Vec<String> = std::env::args().collect();
            let env_or_cli = resolve_data_dir_with(
                env_data_dir.as_deref(),
                &cli_args,
                &AppSettings::default(),
                app_data_dir.clone(),
            );

            let (health_tx, health_rx) = mpsc::channel::<StoreHealth>();
            let app_for_health = app.handle().clone();
            std::thread::spawn(move || {
                while let Ok(health) = health_rx.recv() {
                    if let Err(error) = app_for_health.emit("miao-store-health", health) {
                        error!("Failed to emit store health event: {error}");
                    }
                }
            });

            if !is_isolated_data_dir_source(env_or_cli.source) {
                if let Err(settings_error) = load_settings(&settings_path) {
                    error!("Cannot read settings at {}: {settings_error}", settings_path.display());
                    let store = Store::from_read_error(
                        app_data_dir.join("notes.json"),
                        settings_error.clone(),
                        Some(health_tx),
                    );
                    app.manage(AppState {
                        store,
                        data_dir: Mutex::new(app_data_dir.clone()),
                        data_dir_source: Mutex::new(DataDirSource::Default),
                        settings_path: settings_path.clone(),
                        changing_data_dir: AtomicBool::new(false),
                        quitting: AtomicBool::new(false),
                        quit_requested: AtomicBool::new(false),
                        cascade_slot: AtomicU64::new(0),
                        tray_click_seq: AtomicU64::new(0),
                        flush: FlushCoordinator::new(),
                        dock_states: Mutex::new(HashMap::new()),
                        collector: ClipboardCollectorState::new(),
                        collector_started: AtomicBool::new(false),
                    });

                    setup_tray(app.handle())?;
                    register_global_shortcuts(app.handle().clone());
                    show_settings_error_dialog(
                        app.handle(),
                        settings_path,
                        app_data_dir,
                        settings_error,
                    );
                    return Ok(());
                }
            }

            let app_settings = if is_isolated_data_dir_source(env_or_cli.source) {
                AppSettings::default()
            } else {
                load_settings(&settings_path).unwrap_or_default()
            };
            let resolved = resolve_data_dir_with(
                env_data_dir.as_deref(),
                &cli_args,
                &app_settings,
                app_data_dir,
            );
            let data_dir = resolved.path;
            let data_dir_source = resolved.source;
            fs::create_dir_all(&data_dir)?;
            let db_path = data_dir.join("notes.json");
            info!("Starting MiaoMemo; data_dir={}", data_dir.display());

            store::cleanup_stale_tmp(&db_path);
            import_legacy_electron_data(app.handle(), &db_path);

            let outcome = store::load_db_from_disk(&db_path);
            let safe_to_write = outcome.safe_to_write;
            if let Some(read_error) = &outcome.read_error {
                error!(
                    "Cannot read notes database at {}: {read_error}",
                    db_path.display()
                );
            }

            let dialog_path = db_path.clone();
            let (store, outcome) = Store::from_outcome(db_path, outcome, Some(health_tx));
            if let Some(backup) = &outcome.backup_path {
                warn!(
                    "Recovered notes database; original backed up to {}",
                    backup.display()
                );
            }
            if outcome.repaired_ids > 0 {
                warn!(
                    "Repaired {} duplicate note id(s) on load",
                    outcome.repaired_ids
                );
            }

            app.manage(AppState {
                store,
                data_dir: Mutex::new(data_dir),
                data_dir_source: Mutex::new(data_dir_source),
                settings_path,
                changing_data_dir: AtomicBool::new(false),
                quitting: AtomicBool::new(false),
                quit_requested: AtomicBool::new(false),
                cascade_slot: AtomicU64::new(0),
                tray_click_seq: AtomicU64::new(0),
                flush: FlushCoordinator::new(),
                dock_states: Mutex::new(HashMap::new()),
                collector: ClipboardCollectorState::new(),
                collector_started: AtomicBool::new(false),
            });

            setup_tray(app.handle())?;
            register_global_shortcuts(app.handle().clone());

            if !safe_to_write {
                // Setup runs before the event loop. Start the retry loop on a
                // worker thread so blocking_show() is allowed and the Tauri
                // event loop can pump the native dialog.
                show_read_error_dialog(app.handle(), dialog_path);
                return Ok(());
            }

            let (x, y) = cascade_position(app.handle());
            let migrated = app.state::<AppState>().store.migrate(x, y);

            if migrated || outcome.needs_save {
                if let Err(error) = app.state::<AppState>().store.flush_now() {
                    error!("Failed to persist initial notes database: {error}");
                }
            }

            // 启动时恢复所有便签窗口（与旧 Electron 行为一致；重复 id 修复后
            // 每条便签都是独立窗口）。
            for note in app.state::<AppState>().store.all_notes() {
                spawn_create_note_window(app.handle().clone(), note);
            }

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building MiaoMemo")
        .run(|app_handle, event| match event {
            RunEvent::ExitRequested { api, .. } => {
                let state = app_handle.state::<AppState>();
                if state.quitting.load(Ordering::SeqCst) {
                    if !state.store.health().read_only {
                        if let Err(error) = state.store.flush_now() {
                            error!("Failed to flush notes on exit: {error}");
                        }
                    }
                } else {
                    // Closing the last note leaves MiaoMemo running in the tray.
                    api.prevent_exit();
                }
            }
            RunEvent::Exit => {
                let state = app_handle.state::<AppState>();
                if !state.store.health().read_only {
                    if let Err(error) = state.store.flush_now() {
                        error!("Failed to flush notes on final exit: {error}");
                    }
                }
            }
            _ => {}
        });
}

/// Electron stored notes under `%APPDATA%\MiaoMemo` (or `miao-memo`).
/// Copy that database once so upgrading users keep their notes.
fn import_legacy_electron_data(app: &AppHandle, target: &Path) {
    if target.exists() {
        return;
    }

    let Ok(data_dir) = app.path().data_dir() else {
        return;
    };

    for legacy_dir in ["MiaoMemo", "miao-memo"] {
        let candidate = data_dir.join(legacy_dir).join("notes.json");
        if !candidate.exists() {
            continue;
        }
        match fs::copy(&candidate, target) {
            Ok(_) => {
                info!(
                    "Imported legacy Electron notes from {}",
                    candidate.display()
                );
            }
            Err(error) => {
                warn!(
                    "Failed to import legacy notes from {}: {error}",
                    candidate.display()
                );
            }
        }
        break;
    }
}

fn show_settings_error_dialog(
    app: &AppHandle,
    settings_path: PathBuf,
    app_data_dir: PathBuf,
    initial_error: String,
) {
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(200));
        let mut last_err = initial_error;

        loop {
            let retry = app
                .dialog()
                .message(format!(
                    "无法读取配置文件：\n{}\n\n{last_err}\n\n为避免误开默认数据目录造成数据分叉，MiaoMemo 不会静默回退。请修复后重试。",
                    settings_path.display()
                ))
                .title("MiaoMemo - 配置文件不可读")
                .kind(MessageDialogKind::Error)
                .buttons(MessageDialogButtons::OkCancelCustom(
                    "重试".to_string(),
                    "退出".to_string(),
                ))
                .blocking_show();

            if !retry {
                error!("Exiting because settings.json is unreadable");
                let state = app.state::<AppState>();
                state.quitting.store(true, Ordering::SeqCst);
                app.exit(1);
                return;
            }

            let app_settings = match load_settings(&settings_path) {
                Ok(settings) => settings,
                Err(error) => {
                    last_err = error;
                    continue;
                }
            };

            let resolved = resolve_data_dir_with(
                None,
                std::iter::empty::<String>(),
                &app_settings,
                app_data_dir.clone(),
            );
            if let Err(error) = fs::create_dir_all(&resolved.path) {
                last_err = format!("无法创建数据目录 {}：{error}", resolved.path.display());
                continue;
            }

            let db_path = resolved.path.join("notes.json");
            let state = app.state::<AppState>();
            *lock_state(&state.data_dir) = resolved.path.clone();
            *lock_state(&state.data_dir_source) = resolved.source;

            store::cleanup_stale_tmp(&db_path);
            import_legacy_electron_data(&app, &db_path);

            let outcome = state.store.reload_from_path(db_path.clone());
            if !outcome.safe_to_write {
                show_read_error_dialog(&app, db_path);
                return;
            }

            if let Some(backup) = &outcome.backup_path {
                warn!(
                    "Recovered notes database; original backed up to {}",
                    backup.display()
                );
            }
            let (x, y) = cascade_position(&app);
            let migrated = state.store.migrate(x, y);
            if migrated || outcome.needs_save {
                if let Err(error) = state.store.flush_now() {
                    error!("Failed to persist notes after settings reload: {error}");
                }
            }
            for note in state.store.all_notes() {
                spawn_create_note_window(app.clone(), note);
            }
            return;
        }
    });
}

/// Non-blocking startup error loop. The native dialog is shown with
/// `blocking_show()` on a worker thread (the documented safe context); a
/// successful retry reloads the same Store and resumes migration/window
/// creation. Cancelling exits without touching the unreadable file.
fn show_read_error_dialog(app: &AppHandle, db_path: PathBuf) {
    let app = app.clone();
    std::thread::spawn(move || {
        // Let the Tauri event loop start before opening the native dialog.
        std::thread::sleep(Duration::from_millis(200));

        loop {
            let message = app
                .state::<AppState>()
                .store
                .health()
                .last_error
                .unwrap_or_else(|| "无法读取便签数据库".to_string());

            let retry = app
                .dialog()
                .message(format!(
                    "无法读取便签数据库：\n{}\n\n{}\n\n原始文件不会被覆盖。请修复文件权限或关闭占用后重试。",
                    db_path.display(),
                    message
                ))
                .title("MiaoMemo - 数据库不可读")
                .kind(MessageDialogKind::Error)
                .buttons(MessageDialogButtons::OkCancelCustom(
                    "重试".to_string(),
                    "退出".to_string(),
                ))
                .blocking_show();

            if !retry {
                error!("Exiting because the notes database is unreadable");
                let state = app.state::<AppState>();
                state.quitting.store(true, Ordering::SeqCst);
                app.exit(1);
                return;
            }

            let state = app.state::<AppState>();
            let outcome = state.store.reload_from_disk();
            if !outcome.safe_to_write {
                error!(
                    "Retry could not read notes database at {}",
                    db_path.display()
                );
                continue;
            }

            info!("Notes database reloaded after retry");
            if let Some(backup) = &outcome.backup_path {
                warn!(
                    "Recovered notes database; original backed up to {}",
                    backup.display()
                );
            }

            let (x, y) = cascade_position(&app);
            let migrated = state.store.migrate(x, y);
            if migrated || outcome.needs_save {
                if let Err(error) = state.store.flush_now() {
                    error!("Failed to persist notes after reload: {error}");
                }
            }
            for note in state.store.all_notes() {
                spawn_create_note_window(app.clone(), note);
            }
            return;
        }
    });
}

fn cascade_position(app: &AppHandle) -> (f64, f64) {
    let slot = app
        .state::<AppState>()
        .cascade_slot
        .fetch_add(1, Ordering::SeqCst);
    let work = app
        .primary_monitor()
        .ok()
        .flatten()
        .map(|monitor| monitor_work_area(&monitor))
        .unwrap_or(LogicalRect {
            x: 0.0,
            y: 0.0,
            w: 1920.0,
            h: 1040.0,
        });
    cascade_base(&work, slot)
}

fn detached_note_position(app: &AppHandle, source: &Note) -> (f64, f64) {
    let slot = app
        .state::<AppState>()
        .cascade_slot
        .fetch_add(1, Ordering::SeqCst);
    let step = ((slot % CASCADE_SLOTS) + 1) as f64 * CASCADE_STEP;
    let desired = LogicalRect {
        x: source.x + step,
        y: source.y + step,
        w: DEFAULT_NOTE_WIDTH,
        h: DEFAULT_NOTE_HEIGHT,
    };

    let monitors = app.available_monitors().unwrap_or_default();
    for monitor in &monitors {
        let work = monitor_work_area(monitor);
        if let Some(pos) = clamp_position_into_work_area(&desired, &work) {
            return pos;
        }
    }

    let work = app
        .primary_monitor()
        .ok()
        .flatten()
        .map(|monitor| monitor_work_area(&monitor))
        .unwrap_or(LogicalRect {
            x: 0.0,
            y: 0.0,
            w: 1920.0,
            h: 1040.0,
        });
    cascade_base(&work, slot)
}

#[cfg(target_os = "windows")]
fn strip_windows_dwm_frame(window: &tauri::WebviewWindow) {
    use std::ffi::c_void;

    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmSetWindowAttribute(
            hwnd: *mut c_void,
            dw_attribute: u32,
            pv_attribute: *const c_void,
            cb_attribute: u32,
        ) -> i32;
    }

    const DWMWA_WINDOW_CORNER_PREFERENCE: u32 = 33;
    const DWMWCP_DONOTROUND: u32 = 1;
    const DWMWA_BORDER_COLOR: u32 = 34;
    const DWMWA_COLOR_NONE: u32 = 0xFFFF_FFFE;

    if let Ok(hwnd) = window.hwnd() {
        let raw_hwnd = hwnd.0 as *mut c_void;
        unsafe {
            let corner = DWMWCP_DONOTROUND;
            let _ = DwmSetWindowAttribute(
                raw_hwnd,
                DWMWA_WINDOW_CORNER_PREFERENCE,
                &corner as *const u32 as *const c_void,
                std::mem::size_of::<u32>() as u32,
            );
            let border = DWMWA_COLOR_NONE;
            let _ = DwmSetWindowAttribute(
                raw_hwnd,
                DWMWA_BORDER_COLOR,
                &border as *const u32 as *const c_void,
                std::mem::size_of::<u32>() as u32,
            );
        }
    }
}

#[cfg(not(target_os = "windows"))]
fn strip_windows_dwm_frame(_window: &tauri::WebviewWindow) {}

fn create_note_window(app: &AppHandle, note: &Note) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window(&note.id) {
        let _ = window.unminimize();
        if let Some(edge) = note.dock_edge.as_deref() {
            let state = app.state::<AppState>();
            let scale = window.scale_factor().unwrap_or(1.0);
            let pos = window
                .outer_position()
                .ok()
                .map(|p| p.to_logical::<f64>(scale));
            let size = window
                .inner_size()
                .ok()
                .map(|s| s.to_logical::<f64>(scale));
            let cur_x = pos.map(|p| p.x).unwrap_or(note.x);
            let cur_y = pos.map(|p| p.y).unwrap_or(note.y);
            let cur_w = size.map(|s| s.width).unwrap_or(note.width);
            let cur_h = size.map(|s| s.height).unwrap_or(note.height);
            let work = find_monitor_work_area(app, cur_x, cur_y, cur_w, cur_h);
            let expanded_x = compute_dock_x(&work, edge, cur_w, false);
            let clamped_y = cur_y.clamp(work.y, (work.y + work.h - cur_h).max(work.y));
            {
                let mut map = lock_dock_states(&state.dock_states);
                let entry = map.entry(note.id.clone()).or_default();
                entry.collapsed = false;
                entry.suppress_until = Some(Instant::now() + Duration::from_millis(DOCK_SUPPRESS_MS));
            }
            let _ = window.set_position(tauri::LogicalPosition::new(expanded_x, clamped_y));
            let _ = app.emit_to(note.id.as_str(), "miao-dock-expanded", ());
        }
        window.show()?;
        window.set_focus()?;
        return Ok(());
    }

    let (clamped_x, clamped_y) = clamp_note_position(app, note);
    let initial_height = if note.is_shaded {
        SHADED_NOTE_HEIGHT
    } else {
        note.height
    };
    let min_height = if note.is_shaded {
        SHADED_NOTE_HEIGHT
    } else {
        MIN_EXPANDED_HEIGHT
    };

    let (spawn_x, spawn_y) = if let Some(edge) = note.dock_edge.as_deref() {
        let work = find_monitor_work_area(app, clamped_x, clamped_y, note.width, initial_height);
        let dock_x = compute_dock_x(&work, edge, note.width, true);
        let dock_y = clamped_y.clamp(work.y, (work.y + work.h - initial_height).max(work.y));
        let state = app.state::<AppState>();
        let mut map = lock_dock_states(&state.dock_states);
        map.insert(
            note.id.clone(),
            DockWindowState {
                collapsed: true,
                suppress_until: Some(Instant::now() + Duration::from_millis(600)),
                move_seq: 0,
            },
        );
        (dock_x, dock_y)
    } else {
        (clamped_x, clamped_y)
    };

    let window = WebviewWindowBuilder::new(app, &note.id, WebviewUrl::App("index.html".into()))
        .title("MiaoMemo")
        .inner_size(note.width, initial_height)
        .position(spawn_x, spawn_y)
        .min_inner_size(MIN_WINDOW_WIDTH, min_height)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(note.is_pinned || note.dock_edge.is_some())
        .skip_taskbar(true)
        .resizable(!note.is_shaded)
        .maximizable(false)
        .visible(false)
        .on_navigation(is_local_origin)
        .on_new_window(|_url, _features| tauri::webview::NewWindowResponse::Deny)
        .build()?;

    strip_windows_dwm_frame(&window);

    let app_handle = app.clone();
    let label = note.id.clone();
    window.on_window_event(move |event| {
        let state = app_handle.state::<AppState>();

        match event {
            WindowEvent::Moved(position) => {
                let move_seq = {
                    let mut map = lock_dock_states(&state.dock_states);
                    let entry = map.entry(label.clone()).or_default();
                    let suppressed = entry
                        .suppress_until
                        .map(|until| Instant::now() < until)
                        .unwrap_or(false);
                    if suppressed || entry.collapsed {
                        return;
                    }
                    entry.move_seq = entry.move_seq.wrapping_add(1);
                    entry.move_seq
                };

                if let Some(window) = app_handle.get_webview_window(&label) {
                    let scale = window.scale_factor().unwrap_or(1.0);
                    let position = position.to_logical::<f64>(scale);
                    if state.store.update_geometry(
                        &label,
                        Some(position.x),
                        Some(position.y),
                        None,
                        None,
                    ) {
                        state.store.schedule();
                    }

                    let app_for_settle = app_handle.clone();
                    let label_for_settle = label.clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(Duration::from_millis(DOCK_MOVE_SETTLE_MS));
                        let state = app_for_settle.state::<AppState>();
                        let should_check = {
                            let map = lock_dock_states(&state.dock_states);
                            map.get(&label_for_settle)
                                .map(|entry| {
                                    !entry.collapsed
                                        && entry.move_seq == move_seq
                                        && !entry
                                            .suppress_until
                                            .map(|u| Instant::now() < u)
                                            .unwrap_or(false)
                                })
                                .unwrap_or(false)
                        };
                        if !should_check {
                            return;
                        }
                        let Some(win) = app_for_settle.get_webview_window(&label_for_settle) else {
                            return;
                        };
                        let Some(note) = state.store.get_note(&label_for_settle) else {
                            return;
                        };
                        let scale = win.scale_factor().unwrap_or(1.0);
                        let Ok(pos) = win.outer_position() else {
                            return;
                        };
                        let Ok(size) = win.inner_size() else {
                            return;
                        };
                        let pos = pos.to_logical::<f64>(scale);
                        let size = size.to_logical::<f64>(scale);
                        let work = find_monitor_work_area(
                            &app_for_settle,
                            pos.x,
                            pos.y,
                            size.width,
                            size.height,
                        );
                        let next_edge = detect_dock_edge(
                            &work,
                            pos.x,
                            size.width,
                            note.dock_edge.as_deref(),
                        );
                        if next_edge == note.dock_edge.as_deref() {
                            return;
                        }
                        let _ = state.store.update_note(
                            &label_for_settle,
                            &UpdateNoteFields {
                                dock_edge: Some(next_edge.map(str::to_string)),
                                ..UpdateNoteFields::default()
                            },
                        );
                        if let Some(edge) = next_edge {
                            let snapped_x = compute_dock_x(&work, edge, size.width, false);
                            let clamped_y =
                                pos.y.clamp(work.y, (work.y + work.h - size.height).max(work.y));
                            {
                                let mut map = lock_dock_states(&state.dock_states);
                                let entry = map.entry(label_for_settle.clone()).or_default();
                                entry.suppress_until =
                                    Some(Instant::now() + Duration::from_millis(DOCK_SUPPRESS_MS));
                            }
                            let _ = win.set_always_on_top(true);
                            let _ = win.set_position(tauri::LogicalPosition::new(snapped_x, clamped_y));
                            if state.store.update_geometry(
                                &label_for_settle,
                                Some(snapped_x),
                                Some(clamped_y),
                                None,
                                None,
                            ) {
                                state.store.schedule();
                            }
                        } else {
                            let _ = win.set_always_on_top(note.is_pinned);
                        }
                        let _ = app_for_settle.emit_to(
                            label_for_settle.as_str(),
                            "miao-dock-changed",
                            next_edge,
                        );
                    });
                }
            }
            WindowEvent::Resized(size) => {
                if state
                    .store
                    .get_note(&label)
                    .map(|note| note.is_shaded)
                    .unwrap_or(false)
                {
                    return;
                }
                if let Some(window) = app_handle.get_webview_window(&label) {
                    let scale = window.scale_factor().unwrap_or(1.0);
                    let size = size.to_logical::<f64>(scale);
                    if state.store.update_geometry(
                        &label,
                        None,
                        None,
                        Some(size.width),
                        Some(size.height),
                    ) {
                        state.store.schedule();
                    }
                }
            }
            WindowEvent::CloseRequested { api, .. } => {
                if state.flush.take_force_close(&label) {
                    return;
                }
                if state.quitting.load(Ordering::SeqCst) {
                    return;
                }

                let Some(request_id) = state.flush.begin_close(&label) else {
                    api.prevent_close();
                    return;
                };
                api.prevent_close();

                if let Err(error) =
                    app_handle.emit_to(label.as_str(), "miao-flush-before-close", request_id)
                {
                    error!("Failed to request close flush for {label}: {error}");
                    state.flush.timeout_close(&label, request_id);
                    state.flush.complete_quit_for_label(&label);
                    state.flush.mark_force_close(&label);
                    spawn_close_window(app_handle.clone(), label.clone());
                    return;
                }

                let app_for_timeout = app_handle.clone();
                let label_for_timeout = label.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(CLOSE_FLUSH_TIMEOUT_MS));
                    let state = app_for_timeout.state::<AppState>();
                    if state.flush.timeout_close(&label_for_timeout, request_id) {
                        warn!(
                            "Close flush timed out for note {label_for_timeout}; keeping the note"
                        );
                        state.flush.complete_quit_for_label(&label_for_timeout);
                        if let Err(error) = state.store.flush_now() {
                            error!("Failed to flush notes after close timeout: {error}");
                        }
                        state.flush.mark_force_close(&label_for_timeout);
                        if let Some(window) = app_for_timeout.get_webview_window(&label_for_timeout)
                        {
                            let _ = window.close();
                        }
                    }
                });
            }
            _ => {}
        }
    });

    window.show()?;
    window.set_focus()?;
    Ok(())
}

fn create_new_note(app: &AppHandle) -> tauri::Result<()> {
    let state = app.state::<AppState>();
    if state.store.health().read_only {
        warn!("Ignoring create-note request: notes database is read-only");
        return Ok(());
    }
    let (x, y) = cascade_position(app);
    let note = create_default_note(make_note_id(), x, y);
    state.store.add_note(note.clone());
    if let Err(error) = state.store.flush_now() {
        error!("Failed to persist new note: {error}");
    }
    spawn_create_note_window(app.clone(), note);
    Ok(())
}

fn show_all_notes(app: &AppHandle) -> tauri::Result<()> {
    let state = app.state::<AppState>();
    if state.store.health().read_only {
        warn!("Ignoring show-all request: notes database is read-only");
        return Ok(());
    }
    let notes = state.store.all_notes();
    if notes.is_empty() {
        return create_new_note(app);
    }

    for note in notes {
        spawn_create_note_window(app.clone(), note);
    }
    Ok(())
}

/// Window operations must not run synchronously on the main thread while a
/// command is being handled: the runtime dispatches creation/closing to the
/// event loop and waiting there deadlocks it. Spawn a worker so commands return
/// immediately and the event loop can finish creating the window.
fn spawn_create_note_window(app: AppHandle, note: Note) {
    std::thread::spawn(move || {
        if let Err(error) = create_note_window(&app, &note) {
            error!("Failed to create note window {}: {error}", note.id);
        }
    });
}

fn spawn_close_window(app: AppHandle, note_id: String) {
    std::thread::spawn(move || {
        if let Some(window) = app.get_webview_window(&note_id) {
            if let Err(error) = window.close() {
                error!("Failed to close note window {note_id}: {error}");
            }
        }
    });
}

fn spawn_set_always_on_top(app: AppHandle, note_id: String, is_pinned: bool) {
    std::thread::spawn(move || {
        if let Some(window) = app.get_webview_window(&note_id) {
            let _ = window.set_always_on_top(is_pinned);
        }
    });
}

fn spawn_set_shaded_window(
    app: AppHandle,
    note_id: String,
    shaded: bool,
    width: f64,
    expanded_height: f64,
) {
    std::thread::spawn(move || {
        let Some(window) = app.get_webview_window(&note_id) else {
            return;
        };
        if shaded {
            let _ = window.set_min_size(Some(tauri::LogicalSize::new(
                MIN_WINDOW_WIDTH,
                SHADED_NOTE_HEIGHT,
            )));
            let _ = window.set_size(tauri::LogicalSize::new(width, SHADED_NOTE_HEIGHT));
            let _ = window.set_resizable(false);
        } else {
            let _ = window.set_resizable(true);
            let _ = window.set_size(tauri::LogicalSize::new(width, expanded_height));
            let _ = window.set_min_size(Some(tauri::LogicalSize::new(
                MIN_WINDOW_WIDTH,
                MIN_EXPANDED_HEIGHT,
            )));
        }
        strip_windows_dwm_frame(&window);
    });
}

fn open_or_show_hub_window(app: &AppHandle, preferred_skin: Option<String>) -> tauri::Result<()> {
    let valid_skin = preferred_skin.filter(|s| is_valid_skin(s));
    if let Some(window) = app.get_webview_window(HUB_WINDOW_LABEL) {
        let _ = window.unminimize();
        let _ = window.center();
        window.show()?;
        window.set_focus()?;
        let _ = app.emit_to(
            HUB_WINDOW_LABEL,
            "miao-hub-shown",
            serde_json::json!({ "skin": valid_skin }),
        );
        return Ok(());
    }

    let hub_url = match &valid_skin {
        Some(skin) => format!("hub.html?skin={skin}"),
        None => "hub.html".to_string(),
    };

    let window = WebviewWindowBuilder::new(
        app,
        HUB_WINDOW_LABEL,
        WebviewUrl::App(hub_url.into()),
    )
    .title("MiaoMemo - 便签总览")
    .inner_size(HUB_WIDTH, HUB_HEIGHT)
    .min_inner_size(HUB_MIN_WIDTH, HUB_MIN_HEIGHT)
    .center()
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(true)
    .maximizable(false)
    .visible(false)
    .on_navigation(is_local_origin)
    .on_new_window(|_url, _features| tauri::webview::NewWindowResponse::Deny)
    .build()?;

    strip_windows_dwm_frame(&window);

    let app_handle = app.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::Focused(false) => {
            if let Some(win) = app_handle.get_webview_window(HUB_WINDOW_LABEL) {
                let _ = win.hide();
            }
        }
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            if let Some(win) = app_handle.get_webview_window(HUB_WINDOW_LABEL) {
                let _ = win.hide();
            }
        }
        _ => {}
    });

    window.show()?;
    window.set_focus()?;
    let _ = app.emit_to(
        HUB_WINDOW_LABEL,
        "miao-hub-shown",
        serde_json::json!({ "skin": valid_skin }),
    );
    Ok(())
}

fn spawn_open_hub_window(app: AppHandle, preferred_skin: Option<String>) {
    std::thread::spawn(move || {
        if let Err(error) = open_or_show_hub_window(&app, preferred_skin) {
            error!("Failed to open Note Hub window: {error}");
        }
    });
}

fn spawn_hide_hub_window(app: AppHandle) {
    std::thread::spawn(move || {
        if let Some(window) = app.get_webview_window(HUB_WINDOW_LABEL) {
            let _ = window.hide();
        }
    });
}

fn toggle_all_notes_visibility(app: &AppHandle) {
    let note_windows: Vec<(String, WebviewWindow)> = app
        .webview_windows()
        .into_iter()
        .filter(|(label, _)| label != HUB_WINDOW_LABEL)
        .collect();

    let any_visible_and_focused = note_windows.iter().any(|(_, win)| {
        win.is_visible().unwrap_or(false) && win.is_focused().unwrap_or(false)
    });

    if any_visible_and_focused {
        for (_, win) in note_windows {
            let _ = win.hide();
        }
        return;
    }

    if let Err(error) = show_all_notes(app) {
        error!("Failed to show all notes from global shortcut: {error}");
    }
}

fn handle_global_new_note(app: &AppHandle) {
    spawn_hide_hub_window(app.clone());
    if let Err(error) = create_new_note(app) {
        error!("Failed to create note from global shortcut: {error}");
    }
}

fn handle_global_open_hub(app: &AppHandle) {
    spawn_open_hub_window(app.clone(), None);
}

fn register_global_shortcuts(app: AppHandle) {
    type ShortcutAction = fn(&AppHandle);
    std::thread::spawn(move || {
        // Let the Tauri event loop start before dispatching run_on_main_thread registrations.
        std::thread::sleep(Duration::from_millis(50));

        let bindings: [(&str, ShortcutAction); 3] = [
            ("Ctrl+Alt+M", toggle_all_notes_visibility),
            ("Ctrl+Alt+N", handle_global_new_note),
            ("Ctrl+Alt+K", handle_global_open_hub),
        ];

        for (accel, action) in bindings {
            let res = app.global_shortcut().on_shortcut(
                accel,
                move |app_handle, _shortcut, event| {
                    if event.state == ShortcutState::Pressed {
                        action(app_handle);
                    }
                },
            );
            if let Err(error) = res {
                warn!("Failed to register global shortcut {accel}: {error}");
            } else {
                info!("Registered global shortcut {accel}");
            }
        }
    });
}

fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let open_hub = MenuItem::with_id(app, "open_hub", "便签总览 (Ctrl+Alt+K)", true, None::<&str>)?;
    let new_note = MenuItem::with_id(app, "new_note", "新建便签 (Ctrl+Alt+N)", true, None::<&str>)?;
    let show_all = MenuItem::with_id(app, "show_all", "显示所有便签 (Ctrl+Alt+M)", true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let autostart_enabled = app.autolaunch().is_enabled().unwrap_or(false);
    let autostart = CheckMenuItem::with_id(
        app,
        "autostart",
        "开机自启动",
        true,
        autostart_enabled,
        None::<&str>,
    )?;
    let open_data_dir = MenuItem::with_id(app, "open_data_dir", "打开数据目录", true, None::<&str>)?;
    let change_data_dir = MenuItem::with_id(app, "change_data_dir", "更改数据目录…", true, None::<&str>)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "退出 MiaoMemo", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &open_hub,
            &new_note,
            &show_all,
            &sep1,
            &autostart,
            &open_data_dir,
            &change_data_dir,
            &sep2,
            &quit,
        ],
    )?;
    let icon = match app.default_window_icon().cloned() {
        Some(icon) => icon,
        None => tauri::image::Image::from_bytes(include_bytes!("../icons/32x32.png"))?,
    };

    let autostart_item = autostart.clone();
    TrayIconBuilder::new()
        .icon(icon)
        .tooltip("MiaoMemo 亚克力便签")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| match event.id.as_ref() {
            "open_hub" => spawn_open_hub_window(app.clone(), None),
            "new_note" => {
                if let Err(error) = create_new_note(app) {
                    error!("Failed to create note from tray: {error}");
                }
            }
            "show_all" => {
                if let Err(error) = show_all_notes(app) {
                    error!("Failed to show notes from tray: {error}");
                }
            }
            "autostart" => handle_toggle_autostart(app, &autostart_item),
            "open_data_dir" => handle_open_data_dir(app),
            "change_data_dir" => spawn_change_data_dir(app.clone()),
            "quit" => request_quit(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } => {
                let app = tray.app_handle().clone();
                let seq = app
                    .state::<AppState>()
                    .tray_click_seq
                    .fetch_add(1, Ordering::SeqCst)
                    + 1;
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(TRAY_DOUBLE_CLICK_DEBOUNCE_MS));
                    if app.state::<AppState>().tray_click_seq.load(Ordering::SeqCst) == seq {
                        spawn_open_hub_window(app, None);
                    }
                });
            }
            TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } => {
                let app = tray.app_handle();
                app.state::<AppState>()
                    .tray_click_seq
                    .fetch_add(1, Ordering::SeqCst);
                if let Err(error) = create_new_note(app) {
                    error!("Failed to create note from tray double-click: {error}");
                }
            }
            _ => {}
        })
        .build(app)?;

    Ok(())
}

fn handle_toggle_autostart(app: &AppHandle, item: &CheckMenuItem<tauri::Wry>) {
    let want_enabled = item.is_checked().unwrap_or(false);
    let autolaunch = app.autolaunch();
    let result = if want_enabled {
        autolaunch.enable()
    } else {
        autolaunch.disable()
    };
    if let Err(error) = result {
        error!("Failed to toggle autostart (target={want_enabled}): {error}");
        let _ = item.set_checked(!want_enabled);
    }
}

fn handle_open_data_dir(app: &AppHandle) {
    let data_dir = lock_state(&app.state::<AppState>().data_dir).clone();
    if let Err(error) = fs::create_dir_all(&data_dir) {
        error!("Failed to ensure data dir {}: {error}", data_dir.display());
    }
    let path_str = data_dir.to_string_lossy().into_owned();
    if let Err(error) = app.opener().open_path(path_str, None::<&str>) {
        error!("Failed to open data dir {}: {error}", data_dir.display());
    }
}

fn flush_all_notes_sync(app: &AppHandle) -> (bool, std::io::Result<bool>) {
    let state = app.state::<AppState>();
    let labels: Vec<String> = app
        .webview_windows()
        .keys()
        .filter(|label| label.as_str() != HUB_WINDOW_LABEL)
        .cloned()
        .collect();
    let not_completed = if labels.is_empty() {
        false
    } else {
        let request_id = state.flush.begin_sync_flush(labels.clone());
        for label in &labels {
            if let Err(error) = app.emit_to(label.as_str(), "miao-flush-before-quit", request_id) {
                error!("Failed to request flush for {label}: {error}");
            }
        }
        let status = state
            .flush
            .wait_for_batch(request_id, Duration::from_millis(QUIT_FLUSH_TIMEOUT_MS));
        state.flush.finish_sync_flush(request_id);
        status != FlushWaitStatus::Completed
    };
    let flush_result = state.store.flush_now();
    (not_completed, flush_result)
}

fn is_isolated_data_dir_source(source: DataDirSource) -> bool {
    matches!(source, DataDirSource::EnvVar | DataDirSource::CliArg)
}

fn spawn_change_data_dir(app: AppHandle) {
    std::thread::spawn(move || {
        let state = app.state::<AppState>();
        if state.changing_data_dir.swap(true, Ordering::SeqCst) {
            return;
        }
        struct ResetFlag<'a>(&'a AtomicBool);
        impl Drop for ResetFlag<'_> {
            fn drop(&mut self) {
                self.0.store(false, Ordering::SeqCst);
            }
        }
        let _reset = ResetFlag(&state.changing_data_dir);

        let current_source = *lock_state(&state.data_dir_source);
        if is_isolated_data_dir_source(current_source) {
            app.dialog()
                .message("当前使用命令行/环境变量覆盖数据目录，无法在界面修改。")
                .title("MiaoMemo - 无法更改数据目录")
                .kind(MessageDialogKind::Warning)
                .blocking_show();
            return;
        }

        if state.quit_requested.load(Ordering::SeqCst) {
            return;
        }

        let current_dir = lock_state(&state.data_dir).clone();
        let picked = app
            .dialog()
            .file()
            .set_title("选择 MiaoMemo 数据目录（可指向 OneDrive / 坚果云同步文件夹）")
            .set_directory(&current_dir)
            .blocking_pick_folder();
        let Some(file_path) = picked else {
            return;
        };

        if state.quit_requested.load(Ordering::SeqCst) {
            return;
        }

        let Ok(target_dir) = file_path.into_path() else {
            app.dialog()
                .message("无法解析所选目录路径，请选择本地或已挂载磁盘中的目录。")
                .title("MiaoMemo - 无效目录")
                .kind(MessageDialogKind::Error)
                .blocking_show();
            return;
        };

        let plan = plan_data_dir_migration(&current_dir, &target_dir);
        if plan == MigrationPlan::SameDirectory {
            app.dialog()
                .message("所选目录与当前数据目录相同，无需更改。")
                .title("MiaoMemo - 提示")
                .kind(MessageDialogKind::Info)
                .blocking_show();
            return;
        }

        if let Err(error) = probe_dir_writable(&target_dir) {
            app.dialog()
                .message(format!(
                    "无法创建或写入目标目录：\n{}\n\n{error}",
                    target_dir.display()
                ))
                .title("MiaoMemo - 目录不可写")
                .kind(MessageDialogKind::Error)
                .blocking_show();
            return;
        }

        let confirm_msg = match plan {
            MigrationPlan::SameDirectory => return,
            MigrationPlan::UseExistingTargetNotes => format!(
                "目标目录中已存在 notes.json：\n{}\n\n为避免覆盖已有便签，切换后将直接使用目标目录中的便签并立即重启应用（当前目录文件会先保存并保留为备份）。",
                target_dir.display()
            ),
            MigrationPlan::CopyCurrentNotesToTarget => format!(
                "将把当前最新便签数据复制到：\n{}\n\n并立即重启 MiaoMemo 使新目录生效（原目录文件会保留为备份）。\n\n是否立即保存并重启切换？",
                target_dir.display()
            ),
        };
        let confirm_title = if plan == MigrationPlan::UseExistingTargetNotes {
            "MiaoMemo - 检测到已有便签数据"
        } else {
            "MiaoMemo - 确认切换数据目录"
        };

        let confirm_cutover = app
            .dialog()
            .message(confirm_msg)
            .title(confirm_title)
            .kind(if plan == MigrationPlan::UseExistingTargetNotes {
                MessageDialogKind::Warning
            } else {
                MessageDialogKind::Info
            })
            .buttons(MessageDialogButtons::OkCancelCustom(
                "保存并立即重启".to_string(),
                "取消".to_string(),
            ))
            .blocking_show();
        if !confirm_cutover || state.quit_requested.load(Ordering::SeqCst) {
            return;
        }

        // Cutover step: flush open windows, freeze the active store atomically so
        // no late edits occur after flush, copy snapshot if needed, then update
        // settings.json and restart immediately.
        let (not_completed, flush_result) = flush_all_notes_sync(&app);
        if not_completed || flush_result.is_err() {
            let reason = if not_completed {
                "部分便签未能在超时前确认保存"
            } else {
                "写入当前数据目录失败"
            };
            app.dialog()
                .message(format!("{reason}，已取消更改数据目录以确保数据安全。"))
                .title("MiaoMemo - 保存未完成")
                .kind(MessageDialogKind::Error)
                .blocking_show();
            return;
        }

        if let Err(error) = state.store.flush_and_freeze() {
            app.dialog()
                .message(format!("冻结并写入当前数据目录失败：\n{error}"))
                .title("MiaoMemo - 保存失败")
                .kind(MessageDialogKind::Error)
                .blocking_show();
            return;
        }

        if plan == MigrationPlan::CopyCurrentNotesToTarget {
            if let Err(error) = copy_notes_if_target_missing(&current_dir, &target_dir) {
                state.store.unfreeze();
                app.dialog()
                    .message(format!(
                        "复制便签数据到目标目录失败：\n{error}\n\n原目录文件未做任何修改。"
                    ))
                    .title("MiaoMemo - 迁移失败")
                    .kind(MessageDialogKind::Error)
                    .blocking_show();
                return;
            }
        }

        let next_settings = AppSettings {
            custom_data_dir: Some(target_dir.to_string_lossy().into_owned()),
        };
        if let Err(error) = save_settings(&state.settings_path, &next_settings) {
            state.store.unfreeze();
            app.dialog()
                .message(format!("写入 settings.json 失败：\n{error}"))
                .title("MiaoMemo - 保存设置失败")
                .kind(MessageDialogKind::Error)
                .blocking_show();
            return;
        }

        state.quitting.store(true, Ordering::SeqCst);
        app.restart();
    });
}

/// Ask every open note to flush, then exit. The quit can be cancelled when a
/// window times out or the final disk flush fails.
fn request_quit(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        let state = app.state::<AppState>();
        if state.quit_requested.swap(true, Ordering::SeqCst) {
            return;
        }

        let labels: Vec<String> = app
            .webview_windows()
            .keys()
            .filter(|label| label.as_str() != HUB_WINDOW_LABEL)
            .cloned()
            .collect();
        let request_id = state.flush.begin_quit(labels.clone());
        for label in &labels {
            if let Err(error) = app.emit_to(label.as_str(), "miao-flush-before-quit", request_id) {
                error!("Failed to request quit flush for {label}: {error}");
            }
        }

        let wait_status = state
            .flush
            .wait_for_batch(request_id, Duration::from_millis(QUIT_FLUSH_TIMEOUT_MS));
        let flush_result = if state.store.health().read_only {
            Ok(false)
        } else {
            state.store.flush_now()
        };

        if wait_status != FlushWaitStatus::Completed || flush_result.is_err() {
            let detail = if wait_status != FlushWaitStatus::Completed {
                "部分便签未确认保存。"
            } else {
                "最终写入磁盘失败。"
            };
            let proceed = app
                .dialog()
                .message(format!("{detail}\n\n是否仍然退出？未保存的内容可能丢失。"))
                .title("MiaoMemo - 退出确认")
                .kind(MessageDialogKind::Warning)
                .buttons(MessageDialogButtons::OkCancelCustom(
                    "仍然退出".to_string(),
                    "取消".to_string(),
                ))
                .blocking_show();

            if !proceed {
                state.flush.cancel_quit();
                state.quit_requested.store(false, Ordering::SeqCst);
                info!("User cancelled quit after a flush failure/timeout");
                return;
            }
        }

        state.quitting.store(true, Ordering::SeqCst);
        app.exit(0);
    });
}

fn is_hub_window_label(label: &str) -> bool {
    label == HUB_WINDOW_LABEL
}

/// Rejects cross-note Hub commands unless invoked from the fixed `"hub"` window.
fn ensure_hub_window(window: &WebviewWindow) -> Result<(), String> {
    if is_hub_window_label(window.label()) {
        Ok(())
    } else {
        warn!("Rejected hub command from window {}", window.label());
        Err("command is only allowed from the hub window".to_string())
    }
}

/// Rejects note commands whose target note id does not match the calling
/// note window's label.
fn ensure_caller_window(window: &WebviewWindow, note_id: &str) -> Result<(), String> {
    if window.label() == note_id {
        Ok(())
    } else {
        warn!(
            "Rejected note command for {note_id} from window {}",
            window.label()
        );
        Err("note id does not match the calling window".to_string())
    }
}

#[tauri::command]
fn get_note_data(
    window: WebviewWindow,
    note_id: String,
    state: State<'_, AppState>,
) -> Result<Option<Note>, String> {
    ensure_caller_window(&window, &note_id)?;
    Ok(state.store.get_note(&note_id))
}

#[tauri::command]
fn update_note(
    window: WebviewWindow,
    app: AppHandle,
    note_id: String,
    fields: UpdateNoteFields,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    ensure_caller_window(&window, &note_id)?;
    if state.store.health().read_only {
        return Ok(false);
    }
    let Some(updated) = state.store.update_note(&note_id, &fields) else {
        return Ok(false);
    };

    // Only touch the native window when pin state actually changed; otherwise
    // every keystroke would spawn an unnecessary worker thread.
    if let Some(is_pinned) = fields.is_pinned {
        spawn_set_always_on_top(app, note_id, is_pinned || updated.dock_edge.is_some());
    }

    Ok(true)
}

#[tauri::command]
fn set_note_shaded(
    window: WebviewWindow,
    app: AppHandle,
    note_id: String,
    shaded: bool,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    ensure_caller_window(&window, &note_id)?;
    if state.store.health().read_only {
        return Ok(false);
    }

    let scale = window.scale_factor().unwrap_or(1.0);
    let current_logical = window
        .inner_size()
        .ok()
        .map(|size| size.to_logical::<f64>(scale));
    let current_height = current_logical.map(|size| size.height);

    let Some(updated) = state.store.set_note_shaded(&note_id, shaded, current_height) else {
        return Ok(false);
    };

    let target_width = current_logical
        .map(|size| size.width)
        .filter(|w| w.is_finite() && *w >= MIN_WINDOW_WIDTH)
        .unwrap_or(updated.width.max(MIN_WINDOW_WIDTH));

    spawn_set_shaded_window(app, note_id, shaded, target_width, updated.height);
    Ok(true)
}

#[tauri::command]
fn detach_page_to_note(
    window: WebviewWindow,
    app: AppHandle,
    note_id: String,
    page_index: usize,
    state: State<'_, AppState>,
) -> Result<DetachPageOutcome, String> {
    ensure_caller_window(&window, &note_id)?;
    if state.store.health().read_only {
        return Err("notes database is read-only".to_string());
    }
    let source = state
        .store
        .get_note(&note_id)
        .ok_or_else(|| "note not found".to_string())?;
    let (new_x, new_y) = detached_note_position(&app, &source);
    let outcome = state
        .store
        .detach_page_with_source(&note_id, page_index, new_x, new_y)?;
    if let Err(error) = state.store.flush_now() {
        error!("Failed to persist detached note: {error}");
    }
    spawn_create_note_window(app, outcome.detached_note.clone());
    Ok(outcome)
}

#[tauri::command]
fn notify_timer_due(
    window: WebviewWindow,
    note_id: String,
    summary: String,
) -> Result<(), String> {
    ensure_caller_window(&window, &note_id)?;
    info!("Timer due for note {note_id}: {summary}");
    std::thread::spawn(move || {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.request_user_attention(Some(tauri::UserAttentionType::Informational));
    });
    Ok(())
}

#[tauri::command]
fn set_note_dock_state(
    window: WebviewWindow,
    app: AppHandle,
    note_id: String,
    dock_edge: Option<String>,
    collapsed: bool,
    state: State<'_, AppState>,
) -> Result<(), String> {
    ensure_caller_window(&window, &note_id)?;
    if let Some(edge) = dock_edge.as_deref() {
        if !is_valid_dock_edge(edge) {
            return Err("invalid dock edge".to_string());
        }
    }
    if state.store.health().read_only {
        return Err("notes database is read-only".to_string());
    }

    let note = state
        .store
        .update_note(
            &note_id,
            &UpdateNoteFields {
                dock_edge: Some(dock_edge.clone()),
                ..UpdateNoteFields::default()
            },
        )
        .ok_or_else(|| "note not found".to_string())?;

    let scale = window.scale_factor().unwrap_or(1.0);
    let pos = window
        .outer_position()
        .ok()
        .map(|p| p.to_logical::<f64>(scale));
    let size = window
        .inner_size()
        .ok()
        .map(|s| s.to_logical::<f64>(scale));
    let cur_w = size.map(|s| s.width).unwrap_or(note.width);
    let cur_h = size.map(|s| s.height).unwrap_or(if note.is_shaded {
        SHADED_NOTE_HEIGHT
    } else {
        note.height
    });
    let cur_x = pos.map(|p| p.x).unwrap_or(note.x);
    let cur_y = pos.map(|p| p.y).unwrap_or(note.y);
    let work = find_monitor_work_area(&app, cur_x, cur_y, cur_w, cur_h);

    let effective_collapsed = dock_edge.is_some() && collapsed;
    {
        let mut map = lock_dock_states(&state.dock_states);
        let entry = map.entry(note_id.clone()).or_default();
        entry.collapsed = effective_collapsed;
        entry.suppress_until = Some(Instant::now() + Duration::from_millis(DOCK_SUPPRESS_MS));
    }

    let clamped_y = cur_y.clamp(work.y, (work.y + work.h - cur_h).max(work.y));
    let target_x = if let Some(edge) = dock_edge.as_deref() {
        let x = compute_dock_x(&work, edge, cur_w, effective_collapsed);
        if !effective_collapsed
            && state
                .store
                .update_geometry(&note_id, Some(x), Some(clamped_y), None, None)
        {
            state.store.schedule();
        }
        Some(x)
    } else {
        // Pull away from screen edge so undocked window does not immediately re-snap.
        let min_safe_x = work.x + UNSNAP_THRESHOLD + 8.0;
        let max_safe_x = (work.x + work.w - cur_w - UNSNAP_THRESHOLD - 8.0).max(work.x);
        let safe_x = if max_safe_x >= min_safe_x {
            cur_x.clamp(min_safe_x, max_safe_x)
        } else {
            work.x + ((work.w - cur_w) / 2.0).max(0.0)
        };
        if state
            .store
            .update_geometry(&note_id, Some(safe_x), Some(clamped_y), None, None)
        {
            state.store.schedule();
        }
        Some(safe_x)
    };

    let stay_on_top = note.is_pinned || dock_edge.is_some();
    std::thread::spawn(move || {
        let _ = window.set_always_on_top(stay_on_top);
        if let Some(x) = target_x {
            let _ = window.set_position(tauri::LogicalPosition::new(x, clamped_y));
        }
    });

    Ok(())
}

fn read_clipboard_text() -> Option<String> {
    let mut cb = arboard::Clipboard::new().ok()?;
    cb.get_text().ok()
}

fn ensure_collector_worker_started(app: &AppHandle) {
    let state = app.state::<AppState>();
    if state.collector_started.swap(true, Ordering::SeqCst) {
        return;
    }
    let app_handle = app.clone();
    std::thread::Builder::new()
        .name("miao-memo-clipboard".to_string())
        .spawn(move || loop {
            std::thread::sleep(Duration::from_millis(COLLECTOR_POLL_INTERVAL_MS));
            let state = app_handle.state::<AppState>();
            if !state.collector.is_active() {
                continue;
            }
            if let Some(raw) = read_clipboard_text() {
                if let Some((target_note_id, clip)) = state.collector.process_clipboard_text(&raw) {
                    if let Err(error) =
                        app_handle.emit_to(target_note_id.as_str(), "miao-clipboard-captured", clip)
                    {
                        warn!("Failed to emit clipboard capture to {target_note_id}: {error}");
                    }
                }
            }
        })
        .expect("failed to spawn clipboard collector worker");
}

#[tauri::command]
fn set_clipboard_collector(
    window: WebviewWindow,
    app: AppHandle,
    note_id: String,
    enabled: bool,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    ensure_caller_window(&window, &note_id)?;
    if enabled {
        let baseline = read_clipboard_text();
        if let Some(prev_id) = state.collector.activate(note_id.clone(), baseline.as_deref()) {
            if prev_id != note_id {
                let _ = app.emit_to(prev_id.as_str(), "miao-collector-stopped", ());
            }
        }
        ensure_collector_worker_started(&app);
        Ok(true)
    } else {
        state.collector.deactivate(&note_id);
        Ok(false)
    }
}

#[tauri::command]
fn ignore_next_clipboard_text(
    window: WebviewWindow,
    text: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    if !is_valid_note_id(window.label()) {
        return Err("command is only allowed from a note window".to_string());
    }
    state.collector.ignore_next(&text);
    Ok(())
}

#[tauri::command]
fn create_note(app: AppHandle, state: State<'_, AppState>) -> Result<Note, String> {
    if state.store.health().read_only {
        return Err("notes database is read-only".to_string());
    }
    let (x, y) = cascade_position(&app);
    let note = create_default_note(make_note_id(), x, y);
    state.store.add_note(note.clone());
    if let Err(error) = state.store.flush_now() {
        error!("Failed to persist new note: {error}");
    }
    spawn_create_note_window(app, note.clone());
    Ok(note)
}

#[tauri::command]
fn delete_note(
    window: WebviewWindow,
    app: AppHandle,
    note_id: String,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    ensure_caller_window(&window, &note_id)?;
    state.collector.deactivate(&note_id);
    let removed = state.store.remove_note(&note_id);
    if let Err(error) = state.store.flush_now() {
        error!("Failed to persist note deletion: {error}");
    }
    state.flush.mark_force_close(&note_id);
    spawn_close_window(app, note_id);
    Ok(removed)
}

#[tauri::command]
fn close_window(app: AppHandle, note_id: String, state: State<'_, AppState>) -> bool {
    // The custom close button already awaited the renderer flush. Destroying
    // the window after this point must not start a second handshake.
    state.collector.deactivate(&note_id);
    state.store.remove_if_empty(&note_id);
    if let Err(error) = state.store.flush_now() {
        error!("Failed to persist note close: {error}");
    }
    state.flush.mark_force_close(&note_id);
    spawn_close_window(app, note_id);
    true
}

#[tauri::command]
fn quit_app(app: AppHandle, _state: State<'_, AppState>) {
    request_quit(&app);
}

#[tauri::command]
fn flush_ack_close(
    app: AppHandle,
    window: WebviewWindow,
    request_id: u64,
    state: State<'_, AppState>,
) -> bool {
    let label = window.label().to_string();
    if !state.flush.complete_close(&label, request_id) {
        return false;
    }

    // A close acknowledgment also satisfies a pending quit request for this
    // window; otherwise quitting would wait for a window that is already gone.
    state.flush.complete_quit_for_label(&label);
    state.collector.deactivate(&label);
    state.store.remove_if_empty(&label);
    if let Err(error) = state.store.flush_now() {
        error!("Failed to persist note close for {label}: {error}");
    }
    state.flush.mark_force_close(&label);
    spawn_close_window(app, label);
    true
}

#[tauri::command]
fn flush_ack_quit(window: WebviewWindow, request_id: u64, state: State<'_, AppState>) -> bool {
    state.flush.complete_quit(window.label(), request_id)
}

#[tauri::command]
fn get_store_status(state: State<'_, AppState>) -> StoreHealth {
    state.store.health()
}

#[tauri::command]
fn retry_save(state: State<'_, AppState>) -> Result<StoreHealth, String> {
    state.store.flush_now().map_err(|error| error.to_string())?;
    Ok(state.store.health())
}

fn validate_external_url(url: &str) -> Result<tauri::Url, String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return Err("unsupported url scheme".to_string());
    }
    let parsed = tauri::Url::parse(trimmed).map_err(|_| "invalid url".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("unsupported url scheme".to_string());
    }
    Ok(parsed)
}

#[tauri::command]
fn open_external_url(app: AppHandle, url: String) -> Result<(), String> {
    let parsed = validate_external_url(&url)?;
    app.opener()
        .open_url(parsed.as_str(), None::<&str>)
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn open_note_hub(app: AppHandle, skin: Option<String>) {
    let valid_skin = skin.filter(|s| is_valid_skin(s));
    spawn_open_hub_window(app, valid_skin);
}

#[tauri::command]
fn hub_list_notes(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Vec<NoteSummary>, String> {
    ensure_hub_window(&window)?;
    let notes = state.store.all_notes();
    Ok(build_note_summaries(&notes, |id| {
        app.get_webview_window(id)
            .and_then(|win| win.is_visible().ok())
            .unwrap_or(false)
    }))
}

#[tauri::command]
fn hub_search_notes(
    window: WebviewWindow,
    app: AppHandle,
    query: String,
    state: State<'_, AppState>,
) -> Result<Vec<NoteSummary>, String> {
    ensure_hub_window(&window)?;
    let notes = state.store.all_notes();
    Ok(search_note_summaries(
        &notes,
        |id| {
            app.get_webview_window(id)
                .and_then(|win| win.is_visible().ok())
                .unwrap_or(false)
        },
        &query,
    ))
}

#[tauri::command]
fn hub_open_note(
    window: WebviewWindow,
    app: AppHandle,
    note_id: String,
    page_index: Option<usize>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    ensure_hub_window(&window)?;
    let mut note = state
        .store
        .get_note(&note_id)
        .ok_or_else(|| "note not found".to_string())?;

    if let Some(target_idx) = page_index {
        let clamped = target_idx.min(note.pages.len().saturating_sub(1));
        if let Some(updated) = state.store.update_note(
            &note_id,
            &UpdateNoteFields {
                current_page_index: Some(clamped),
                ..UpdateNoteFields::default()
            },
        ) {
            note = updated;
        }
        if app.get_webview_window(&note_id).is_some() {
            let _ = app.emit_to(note_id.as_str(), "miao-focus-page", clamped);
        }
    }

    spawn_hide_hub_window(app.clone());
    spawn_create_note_window(app, note);
    Ok(())
}

#[tauri::command]
fn hub_delete_note(
    window: WebviewWindow,
    app: AppHandle,
    note_id: String,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    ensure_hub_window(&window)?;
    if state.store.health().read_only {
        return Err("notes database is read-only".to_string());
    }
    state.collector.deactivate(&note_id);
    let removed = state.store.remove_note(&note_id);
    if let Err(error) = state.store.flush_now() {
        error!("Failed to persist note deletion from hub: {error}");
    }
    state.flush.mark_force_close(&note_id);
    spawn_close_window(app, note_id);
    Ok(removed)
}

#[tauri::command]
fn hub_create_note(
    window: WebviewWindow,
    app: AppHandle,
    title: Option<String>,
    color: Option<String>,
    skin: Option<String>,
    state: State<'_, AppState>,
) -> Result<Note, String> {
    ensure_hub_window(&window)?;
    if state.store.health().read_only {
        return Err("notes database is read-only".to_string());
    }
    let (x, y) = cascade_position(&app);
    let mut note = create_default_note(make_note_id(), x, y);
    if let Some(raw_title) = title {
        let trimmed: String = raw_title.trim().chars().take(MAX_PAGE_TITLE_CHARS).collect();
        if !trimmed.is_empty() {
            note.pages[0].title = trimmed;
        }
    }
    if let Some(c) = color {
        if is_valid_color(&c) {
            note.color = c;
        }
    }
    if let Some(s) = skin {
        if is_valid_skin(&s) {
            note.skin = s;
        }
    }
    state.store.add_note(note.clone());
    if let Err(error) = state.store.flush_now() {
        error!("Failed to persist new note from hub: {error}");
    }
    spawn_hide_hub_window(app.clone());
    spawn_create_note_window(app, note.clone());
    Ok(note)
}

#[tauri::command]
fn hub_hide(window: WebviewWindow, app: AppHandle) -> Result<(), String> {
    ensure_hub_window(&window)?;
    spawn_hide_hub_window(app);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rect(x: f64, y: f64, w: f64, h: f64) -> LogicalRect {
        LogicalRect { x, y, w, h }
    }

    #[test]
    fn rapid_cascade_slots_produce_distinct_positions() {
        let work = rect(0.0, 0.0, 1920.0, 1040.0);
        let first = cascade_base(&work, 0);
        let second = cascade_base(&work, 1);
        assert!(
            (first.0 - second.0).abs() >= CASCADE_STEP
                || (first.1 - second.1).abs() >= CASCADE_STEP,
            "consecutive cascade slots must differ by at least one step: {first:?} vs {second:?}"
        );
    }

    #[test]
    fn clamp_keeps_an_on_screen_rect_untouched() {
        let work = rect(0.0, 0.0, 1920.0, 1040.0);
        let desired = rect(120.0, 90.0, 300.0, 350.0);
        assert_eq!(
            clamp_position_into_work_area(&desired, &work),
            Some((120.0, 90.0))
        );
    }

    #[test]
    fn clamp_returns_none_for_a_fully_off_screen_rect() {
        let work = rect(0.0, 0.0, 1920.0, 1040.0);
        let desired = rect(5000.0, 5000.0, 300.0, 350.0);
        assert_eq!(clamp_position_into_work_area(&desired, &work), None);
    }

    #[test]
    fn clamp_pulls_a_taskbar_overlapping_rect_into_the_work_area() {
        // 40px taskbar at the bottom of a 1920x800 display.
        let work = rect(0.0, 0.0, 1920.0, 760.0);
        let desired = rect(100.0, 600.0, 300.0, 350.0);
        let clamped = clamp_position_into_work_area(&desired, &work);
        assert_eq!(clamped, Some((100.0, 760.0 - 350.0)));
    }

    #[test]
    fn clamp_handles_a_window_larger_than_the_work_area() {
        let work = rect(0.0, 0.0, 500.0, 400.0);
        let desired = rect(-50.0, -50.0, 900.0, 900.0);
        assert_eq!(
            clamp_position_into_work_area(&desired, &work),
            Some((0.0, 0.0))
        );
    }

    #[test]
    fn local_origin_predicate_allows_only_the_app_frontend() {
        let tauri_scheme = tauri::Url::parse("tauri://localhost/index.html").unwrap();
        let dev_host = tauri::Url::parse("http://tauri.localhost/index.html").unwrap();
        let remote = tauri::Url::parse("https://evil.example.com/page").unwrap();
        let file = tauri::Url::parse("file:///C:/Windows/notepad.exe").unwrap();

        assert!(is_local_origin(&tauri_scheme));
        assert!(is_local_origin(&dev_host));
        assert!(!is_local_origin(&remote));
        assert!(!is_local_origin(&file));
    }

    #[test]
    fn validate_external_url_allows_only_http_and_https() {
        assert_eq!(
            validate_external_url("https://example.com/a?b=1&c=2")
                .unwrap()
                .as_str(),
            "https://example.com/a?b=1&c=2"
        );
        assert_eq!(
            validate_external_url("  http://example.com/path  ")
                .unwrap()
                .as_str(),
            "http://example.com/path"
        );

        for rejected in [
            "javascript:alert(1)",
            "file:///C:/Windows/notepad.exe",
            "mailto:test@example.com",
            "data:text/html,<script>alert(1)</script>",
            "",
            "   ",
            "not a url",
            "example.com",
        ] {
            assert!(
                validate_external_url(rejected).is_err(),
                "expected URL to be rejected: {rejected:?}"
            );
        }
    }

    #[test]
    fn ensure_hub_window_allows_only_hub_label() {
        assert!(is_hub_window_label("hub"));
        assert!(!is_hub_window_label("note-123"));
        assert!(!is_hub_window_label("HUB"));
        assert!(!is_hub_window_label(""));
    }

    #[test]
    fn global_shortcut_accelerators_parse_cleanly() {
        use std::str::FromStr;
        use tauri_plugin_global_shortcut::Shortcut;

        for accel in ["Ctrl+Alt+M", "Ctrl+Alt+N", "Ctrl+Alt+K"] {
            assert!(
                Shortcut::from_str(accel).is_ok(),
                "expected valid shortcut accelerator: {accel}"
            );
        }
    }

    #[test]
    fn isolated_data_dir_sources_block_ui_override() {
        assert!(is_isolated_data_dir_source(DataDirSource::EnvVar));
        assert!(is_isolated_data_dir_source(DataDirSource::CliArg));
        assert!(!is_isolated_data_dir_source(DataDirSource::Settings));
        assert!(!is_isolated_data_dir_source(DataDirSource::Default));
    }

    #[test]
    fn dock_coordinates_and_snap_thresholds_match_spec() {
        let work = rect(0.0, 0.0, 1920.0, 1040.0);
        let width = 300.0;

        // Right dock: expanded X = 1620.0, collapsed X = 1894.0 (26px ear visible)
        assert_eq!(compute_dock_x(&work, "right", width, false), 1620.0);
        assert_eq!(compute_dock_x(&work, "right", width, true), 1894.0);

        // Left dock: expanded X = 0.0, collapsed X = -274.0 (26px ear visible)
        assert_eq!(compute_dock_x(&work, "left", width, false), 0.0);
        assert_eq!(compute_dock_x(&work, "left", width, true), -274.0);

        // Snap <= 8.0, unsnap > 24.0
        assert_eq!(detect_dock_edge(&work, 8.0, width, None), Some("left"));
        assert_eq!(detect_dock_edge(&work, 9.0, width, None), None);
        assert_eq!(detect_dock_edge(&work, 1612.0, width, None), Some("right"));
        assert_eq!(detect_dock_edge(&work, 1611.0, width, None), None);

        // Hysteresis while docked: stays docked up to 24.0, detaches past 24.0
        assert_eq!(
            detect_dock_edge(&work, 24.0, width, Some("left")),
            Some("left")
        );
        assert_eq!(detect_dock_edge(&work, 25.0, width, Some("left")), None);
        assert_eq!(
            detect_dock_edge(&work, 1620.0 - 24.0, width, Some("right")),
            Some("right")
        );
        assert_eq!(
            detect_dock_edge(&work, 1620.0 - 25.0, width, Some("right")),
            None
        );
    }
}
