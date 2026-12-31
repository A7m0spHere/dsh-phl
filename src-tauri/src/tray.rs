use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager};

const TRAY_ID: &str = "phl-main";
const SHOW: &str = "phl-show";
const PROCESSES: &str = "phl-processes";
const STOP: &str = "phl-stop-instances";
const QUIT: &str = "phl-quit";

struct TrayMenu {
    summary: MenuItem<tauri::Wry>,
    show: MenuItem<tauri::Wry>,
    processes: MenuItem<tauri::Wry>,
    stop: MenuItem<tauri::Wry>,
    quit: MenuItem<tauri::Wry>,
}

pub(crate) fn install(app: &AppHandle) -> tauri::Result<()> {
    let summary = MenuItem::new(app, "0 个实例运行中", false, None::<&str>)?;
    let show = MenuItem::with_id(app, SHOW, "打开 PHL", true, None::<&str>)?;
    let processes = MenuItem::with_id(app, PROCESSES, "查看实例进程", true, None::<&str>)?;
    let stop = MenuItem::with_id(app, STOP, "停止所有实例", false, None::<&str>)?;
    let quit = MenuItem::with_id(app, QUIT, "退出 PHL", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&summary, &show, &processes, &stop, &quit])?;
    TrayIconBuilder::with_id(TRAY_ID)
        .icon(tauri::image::Image::from_bytes(include_bytes!(
            "../icons/32x32.png"
        ))?)
        .tooltip("PHL · 0 个实例运行中")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| {
            if !matches!(event.id().as_ref(), SHOW | PROCESSES | STOP | QUIT) {
                return;
            }
            let Some(main) = app.get_webview_window("main") else {
                return;
            };
            crate::reveal(&main);
            match event.id().as_ref() {
                PROCESSES => {
                    let _ = main.emit("phl://tray-request", "view");
                }
                STOP => {
                    let _ = main.emit("phl://tray-request", "stop");
                }
                QUIT => {
                    let _ = main.emit(crate::CLOSE_REQUESTED, true);
                }
                _ => {}
            }
        })
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                if let Some(main) = tray.app_handle().get_webview_window("main") {
                    crate::reveal(&main);
                }
            }
        })
        .build(app)?;
    app.manage(TrayMenu {
        summary,
        show,
        processes,
        stop,
        quit,
    });
    Ok(())
}

#[tauri::command]
pub(crate) fn hide_to_tray(app: AppHandle) -> Result<bool, String> {
    if app.tray_by_id(TRAY_ID).is_none() {
        return Ok(false);
    }
    let main = app.get_webview_window("main").ok_or("主窗口不可用")?;
    main.hide().map_err(|error| error.to_string())?;
    Ok(true)
}

#[tauri::command]
pub(crate) fn update_tray(
    app: AppHandle,
    running: usize,
    busy: bool,
    language: Option<String>,
) -> Result<(), String> {
    let Some(menu) = app.try_state::<TrayMenu>() else {
        return Ok(());
    };
    let english = language.as_deref() == Some("en");
    let label = match (english, running) {
        (true, 1) => "1 instance running".to_string(),
        (true, _) => format!("{running} instances running"),
        _ => format!("{running} 个实例运行中"),
    };
    for (item, zh, en) in [
        (&menu.show, "打开 PHL", "Open PHL"),
        (&menu.processes, "查看实例进程", "View instance processes"),
        (&menu.stop, "停止所有实例", "Stop all instances"),
        (&menu.quit, "退出 PHL", "Quit PHL"),
    ] {
        item.set_text(if english { en } else { zh })
            .map_err(|error| error.to_string())?;
    }
    menu.summary
        .set_text(&label)
        .map_err(|error| error.to_string())?;
    menu.stop
        .set_enabled(running > 0 || busy)
        .map_err(|error| error.to_string())?;
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        tray.set_tooltip(Some(format!("PHL · {label}")))
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}
