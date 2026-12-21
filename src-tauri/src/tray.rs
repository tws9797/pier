//! Taking a menu snapshot does no I/O. Check status explicitly for a fresh
//! probe. A command is bound to the target and epoch shown in the menu.
#[cfg(windows)]
mod icon;

use crate::{
    engine::{Engine, Target},
    AppState, Language,
};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager,
};

#[derive(Clone, Debug, PartialEq)]
pub(super) enum Action {
    Start(Target),
    Stop(Target),
}

pub(super) fn snapshot(engine: &Engine, lang: Language) -> (String, Option<Action>) {
    let Ok(t) = engine.target() else {
        return (lang.text("No engine selected", "未选择引擎").into(), None);
    };
    let name = t.distro.clone();
    let (state, action) = if engine.is_stopping(&name) {
        (lang.text("Stopping", "正在停止"), None)
    } else if engine.is_starting() {
        (lang.text("Starting", "正在启动"), None)
    } else if engine.is_asleep() {
        (lang.text("Sleeping", "已休眠"), Some(Action::Start(t)))
    } else if engine.unresponsive() {
        (lang.text("Not responding", "无响应"), Some(Action::Stop(t)))
    } else if engine.awaiting_reply() {
        (lang.text("No reply yet", "等待响应"), Some(Action::Stop(t)))
    } else if engine.up.load(Ordering::Relaxed) {
        let label = if engine.cached_running(&t) {
            lang.text("Running", "运行中")
        } else {
            lang.text("Running (last known)", "上次检查时运行中")
        };
        (label, Some(Action::Stop(t)))
    } else {
        (
            lang.text("Stopped (last known)", "上次检查时已停止"),
            Some(Action::Start(t)),
        )
    };
    (format!("{state} · {name}"), action)
}

fn language(app: &AppHandle) -> Language {
    app.state::<AppState>()
        .preferred
        .lock()
        .unwrap()
        .language
        .resolved()
}

pub fn localize(app: &AppHandle) {
    let controls = app.state::<Arc<Controls>>();
    let lang = language(app);
    let _ = controls.show.set_text(lang.text("Open Pier", "打开 Pier"));
    let _ = controls.quit.set_text(lang.text("Quit", "退出 Pier"));
    let _ = controls
        .check
        .set_text(lang.text("Check status…", "检查状态…"));
    let _ = controls
        .start
        .set_text(lang.text("Start engine", "启动引擎"));
    let _ = controls
        .stop
        .set_text(lang.text("Stop engine…", "停止引擎…"));
    controls.render(app);
}

struct Controls {
    show: MenuItem<tauri::Wry>,
    quit: MenuItem<tauri::Wry>,
    check: MenuItem<tauri::Wry>,
    label: MenuItem<tauri::Wry>,
    start: MenuItem<tauri::Wry>,
    stop: MenuItem<tauri::Wry>,
    shown: Mutex<Option<Action>>,
    busy: AtomicBool,
}

impl Controls {
    fn render(&self, app: &AppHandle) {
        let lang = language(app);
        let (label, action) = if self.busy.load(Ordering::Acquire) {
            (
                lang.text("Operation in progress…", "正在处理…").into(),
                None,
            )
        } else {
            snapshot(&app.state::<AppState>().engine, lang)
        };
        *self.shown.lock().unwrap() = None;
        if self.label.set_text(label.replace('&', "&&")).is_ok()
            && self
                .start
                .set_enabled(matches!(action, Some(Action::Start(_))))
                .is_ok()
            && self
                .stop
                .set_enabled(matches!(action, Some(Action::Stop(_))))
                .is_ok()
        {
            *self.shown.lock().unwrap() = action;
        }
    }

    fn click(self: &Arc<Self>, app: &AppHandle, id: &str) {
        let action = match (id, self.shown.lock().unwrap().clone()) {
            ("check", _) => None,
            ("start", Some(a @ Action::Start(_))) | ("stop", Some(a @ Action::Stop(_))) => Some(a),
            _ => return,
        };
        if self.busy.swap(true, Ordering::AcqRel) {
            return;
        }
        self.render(app);
        let (app, controls) = (app.clone(), self.clone());
        tauri::async_runtime::spawn(async move {
            if let Err(error) = run(&app, action).await {
                dialog(error, false).await;
            }
            controls.busy.store(false, Ordering::Release);
            let handle = app.clone();
            let _ = app.run_on_main_thread(move || controls.render(&handle));
        });
    }
}

async fn run(app: &AppHandle, action: Option<Action>) -> Result<(), String> {
    let lang = language(app);
    let state = app.state::<AppState>();
    let engine = &state.engine;
    let Some(action) = action else {
        if !engine.is_asleep() && !engine.is_starting() {
            crate::probe(&state, true, true).await?;
        }
        dialog(snapshot(engine, lang).0, false).await;
        return Ok(());
    };
    let check = || {
        if snapshot(engine, lang).1.as_ref() != Some(&action) {
            return Err(lang
                .text(
                    "The selected engine or its state changed. Check its status and try again.",
                    "已切换引擎或引擎状态已变化。请重新检查后再试。",
                )
                .to_string());
        }
        Ok(())
    };
    check()?;
    match &action {
        Action::Start(t) => crate::engine_start(state, t.distro.clone()).await,
        Action::Stop(t) => {
            let warning = stop_warning(engine, t, lang).await;
            check()?;
            if !dialog(warning, true).await {
                return Ok(());
            }
            // The user may have changed distros while the dialog was open.
            check()?;
            crate::engine_stop(state, t.distro.clone(), false).await
        }
    }
}

async fn stop_warning(engine: &Engine, target: &Target, lang: Language) -> String {
    let name = &target.distro;
    let details = if engine.unresponsive() {
        lang.text(
            "Docker is not responding. Stopping it may interrupt running containers.",
            "Docker 无响应，停止引擎可能中断运行中的容器。",
        )
        .into()
    } else {
        let read = async {
            if !crate::wsl::running().await.ok()?.contains(name) || !engine.still(target) {
                return None;
            }
            let list = crate::docker::json(name, hyper::Method::GET, "/containers/json", None)
                .await
                .ok()?;
            Some(list.as_array()?.len())
        };
        match tokio::time::timeout(crate::STATUS_TIMEOUT, read)
            .await
            .ok()
            .flatten()
        {
            Some(0) => lang
                .text("No active containers were found.", "未发现活动容器。")
                .into(),
            Some(n) if lang == Language::Zh => format!("可能会停止 {n} 个活动容器。"),
            Some(1) => "1 active container may stop.".into(),
            Some(n) => format!("{n} active containers may stop."),
            None => lang
                .text(
                    "Pier could not verify whether Docker is idle.",
                    "无法确认 Docker 是否空闲。",
                )
                .into(),
        }
    };
    let connected = if engine.connections() > 0 {
        lang.text(
            " Windows tools connected through Pier will be disconnected.",
            "通过 Pier 连接的 Windows 工具将断开连接。",
        )
    } else {
        ""
    };
    if lang == Language::Zh {
        return format!(
            "停止 {name} 中的 Docker 吗？\n\n{details}{connected}正在进行的操作可能会中断。"
        );
    }
    format!("Stop Docker in {name}?\n\n{details}{connected} Work in progress may be interrupted.")
}

// The tray is also available without a webview. Default to No, including
// when the native dialog could not be created or the user closes it.
#[cfg(windows)]
async fn dialog(message: String, confirm: bool) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        MessageBoxW, IDYES, MB_DEFBUTTON2, MB_ICONINFORMATION, MB_ICONWARNING, MB_OK, MB_YESNO,
    };
    tauri::async_runtime::spawn_blocking(move || {
        let text: Vec<u16> = message.encode_utf16().chain([0]).collect();
        let flags = if confirm {
            MB_YESNO | MB_DEFBUTTON2 | MB_ICONWARNING
        } else {
            MB_OK | MB_ICONINFORMATION
        };
        // SAFETY: both pointers are zero-terminated UTF-16 and valid for the call.
        let result = unsafe {
            MessageBoxW(
                std::ptr::null_mut(),
                text.as_ptr(),
                windows_sys::w!("Pier"),
                flags,
            )
        };
        confirm && result == IDYES
    })
    .await
    .unwrap_or(false)
}

#[cfg(not(windows))]
async fn dialog(message: String, _: bool) -> bool {
    eprintln!("{message}");
    false
}

pub fn install(app: &tauri::App) -> tauri::Result<()> {
    let item = |id: &'static str, text: &'static str, enabled| {
        MenuItem::with_id(app, id, text, enabled, None::<&str>)
    };
    let show = item("show", "Open Pier", true)?;
    let quit = item("quit", "Quit", true)?;
    let check = item("check", "Check status…", true)?;
    let controls = Arc::new(Controls {
        show,
        quit,
        check,
        label: item("status", "Checking engine…", false)?,
        start: item("start", "Start engine", false)?,
        stop: item("stop", "Stop engine…", false)?,
        shown: Mutex::new(None),
        busy: AtomicBool::new(false),
    });
    let menu = Menu::with_items(
        app,
        &[
            &controls.label,
            &controls.check,
            &controls.start,
            &controls.stop,
            &controls.show,
            &controls.quit,
        ],
    )?;
    app.manage(controls.clone());
    localize(app.handle());
    let commands = controls.clone();
    #[cfg(windows)]
    let image = icon::current(app.handle());
    #[cfg(not(windows))]
    let image = app.default_window_icon().unwrap().clone();
    let tray = TrayIconBuilder::new()
        .icon(image)
        .tooltip("Pier")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| match event.id.as_ref() {
            "show" => crate::show_main(app),
            "quit" => {
                app.state::<AppState>().engine.drop_all_keepalives();
                app.exit(0);
            }
            id => commands.click(app, id),
        })
        .on_tray_icon_event(move |tray, event| match event {
            TrayIconEvent::Enter { .. }
            | TrayIconEvent::Click {
                button: MouseButton::Right,
                button_state: MouseButtonState::Down,
                ..
            } => controls.render(tray.app_handle()),
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } => crate::show_main(tray.app_handle()),
            _ => {}
        })
        .build(app)?;
    #[cfg(windows)]
    icon::follow_taskbar(tray);
    #[cfg(not(windows))]
    drop(tray);
    Ok(())
}
