use tauri::{
    menu::{AboutMetadata, MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder},
    utils::config::{Csp, CspDirectiveSources},
    Emitter,
};
use std::collections::HashMap;

mod log;
mod setup;
mod sidecar;

/// Port of a backend that didn't start on the default one. Only a port, so
/// the app can't be pointed at another computer.
const PORT_VARIABLE: &str = "INKLEAF_BACKEND_PORT";

fn backend_origin(port: &str) -> Option<String> {
    let port = port.parse::<u16>().ok().filter(|port| *port != 0)?;
    // The backend listens on this address only. "localhost" may try ::1
    // first, where another program could hold the same port.
    Some(format!("http://127.0.0.1:{port}"))
}

/// The configured policy with the default backend addresses replaced by
/// `origin`, so the webview can reach that port and no other local one.
fn allow_backend(csp: Csp, origin: &str) -> Csp {
    let mut directives: HashMap<String, CspDirectiveSources> = csp.into();
    let sources: Vec<String> = directives.remove("connect-src").map(Into::into).unwrap_or_default();
    let sources = std::iter::once(origin.to_string())
        .chain(sources.into_iter().filter(|source| !source.contains("://localhost:")))
        .collect();
    directives.insert("connect-src".into(), CspDirectiveSources::List(sources));
    Csp::DirectiveMap(directives)
}

#[tauri::command]
fn open_external(url: String) -> Result<(), String> {
    open::that(&url).map_err(|e| e.to_string())
}

// Test-only commands that click real menu items, answer real file panels and
// grant paths as the dialog plugin does.
#[cfg(all(feature = "desktop-test", not(debug_assertions)))]
compile_error!("the desktop-test feature must never be built in release mode");
#[cfg(feature = "desktop-test")]
mod desktop_test;

/// Shows only a message, then quits. Without its own backend the app must not
/// open: the page would fall back to the default port and another library.
fn show_startup_error(mut context: tauri::Context, message: String) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
    eprintln!("{message}");
    // Tests read the message above. Alerts open in front of other windows.
    #[cfg(feature = "desktop-test")]
    if std::env::var_os("INKLEAF_TEST_ALERTS").is_none() {
        std::process::exit(1);
    }
    context.config_mut().app.windows.clear();
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(move |app| {
            let handle = app.handle().clone();
            app.dialog()
                .message(message)
                .title("Inkleaf")
                .kind(MessageDialogKind::Error)
                .show(move |_| handle.exit(1));
            Ok(())
        })
        .run(context)
        .expect("error while showing the startup error");
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut context = tauri::generate_context!();
    let mut builder = tauri::Builder::default();
    // A port given at launch means a backend is already running there.
    let given = std::env::var(PORT_VARIABLE).ok();
    let sidecar = match &given {
        Some(_) => None,
        None => match sidecar::start(&context) {
            Ok(sidecar::Start::None) => None,
            Ok(sidecar::Start::Running(sidecar)) => Some(sidecar),
            Ok(sidecar::Start::NewLibrary(library)) => return setup::run(context, library),
            Err(message) => return show_startup_error(context, message),
        },
    };
    if let Some(port) = given.or(sidecar.as_ref().map(|sidecar| sidecar.port.to_string())) {
        let origin = backend_origin(&port)
            .unwrap_or_else(|| panic!("{PORT_VARIABLE} must be a port number from 1 to 65535"));
        let security = &mut context.config_mut().app.security;
        security.csp = security.csp.take().map(|csp| allow_backend(csp, &origin));
        // Runs before the page's own scripts.
        builder = builder.plugin(
            tauri::plugin::Builder::<tauri::Wry>::new("backend-origin")
                .js_init_script(format!("window.__INKLEAF_API_ORIGIN__ = \"{origin}\";"))
                .build(),
        );
    }
    let builder = builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init());
    #[cfg(not(feature = "desktop-test"))]
    let builder = builder.invoke_handler(tauri::generate_handler![open_external]);
    #[cfg(feature = "desktop-test")]
    let builder = builder.invoke_handler(tauri::generate_handler![
        open_external,
        desktop_test::desktop_test_allow_file,
        desktop_test::desktop_test_menu,
        desktop_test::desktop_test_click_menu,
        desktop_test::desktop_test_quit,
        desktop_test::desktop_test_panel,
        desktop_test::desktop_test_pids
    ]);
    // Test windows stay behind the user's own and never take focus.
    #[cfg(all(feature = "desktop-test", target_os = "macos"))]
    let builder = builder.activate_ignoring_other_apps(false);
    builder
        .setup(|app| {
            #[cfg(all(feature = "desktop-test", target_os = "macos"))]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            let keyboard_shortcuts = MenuItemBuilder::new("Keyboard Shortcuts")
                .id("keyboard_shortcuts")
                .accelerator("CmdOrCtrl+/")
                .build(app)?;

            let import_note = MenuItemBuilder::new("Import Markdown…")
                .id("import_note")
                .accelerator("CmdOrCtrl+O")
                .build(app)?;

            let export_note = MenuItemBuilder::new("Export as Markdown…")
                .id("export_note")
                .accelerator("CmdOrCtrl+S")
                .build(app)?;

            let export_library = MenuItemBuilder::new("Export Library…")
                .id("export_library")
                .build(app)?;

            let import_library = MenuItemBuilder::new("Import Library…")
                .id("import_library")
                .build(app)?;

            let app_submenu = SubmenuBuilder::new(app, "Inkleaf")
                .about(Some(AboutMetadata {
                    ..Default::default()
                }))
                .separator()
                .services()
                .separator()
                .hide()
                .hide_others()
                .show_all()
                .separator()
                .quit()
                .build()?;

            let file_submenu = SubmenuBuilder::new(app, "File")
                .item(&import_note)
                .item(&export_note)
                .separator()
                .item(&export_library)
                .item(&import_library)
                .build()?;

            let edit_submenu = SubmenuBuilder::new(app, "Edit")
                .undo()
                .redo()
                .separator()
                .cut()
                .copy()
                .paste()
                .select_all()
                .build()?;

            let view_submenu = SubmenuBuilder::new(app, "View")
                .item(&PredefinedMenuItem::fullscreen(app, None)?)
                .build()?;

            let window_submenu = SubmenuBuilder::new(app, "Window")
                .minimize()
                .item(&PredefinedMenuItem::maximize(app, None)?)
                .close_window()
                .build()?;

            let help_submenu = SubmenuBuilder::new(app, "Help")
                .item(&keyboard_shortcuts)
                .build()?;

            let menu = MenuBuilder::new(app)
                .items(&[&app_submenu, &file_submenu, &edit_submenu, &view_submenu, &window_submenu, &help_submenu])
                .build()?;

            app.set_menu(menu)?;

            app.on_menu_event(move |app, event| {
                if event.id() == keyboard_shortcuts.id() {
                    let _ = app.emit("show-keyboard-shortcuts", ());
                } else if event.id() == import_note.id() {
                    let _ = app.emit("menu-import", ());
                } else if event.id() == export_note.id() {
                    let _ = app.emit("menu-export", ());
                } else if event.id() == export_library.id() {
                    let _ = app.emit("menu-export-library", ());
                } else if event.id() == import_library.id() {
                    let _ = app.emit("menu-import-library", ());
                }
            });

            Ok(())
        })
        .build(context)
        .expect("error while running tauri application")
        .run(move |_app, event| {
            if let (tauri::RunEvent::Exit, Some(sidecar)) = (event, &sidecar) {
                sidecar.stop();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_usable_port_becomes_an_origin() {
        assert_eq!(backend_origin("49152").as_deref(), Some("http://127.0.0.1:49152"));
        for port in ["", "0", "65536", "-1", "80@example.com", "example.com:80"] {
            assert_eq!(backend_origin(port), None, "{port}");
        }
    }

    #[test]
    fn the_policy_allows_the_chosen_port_instead_of_the_default() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let configured = config["app"]["security"]["csp"].as_str().unwrap();
        let before: HashMap<String, CspDirectiveSources> = Csp::Policy(configured.into()).into();
        let after: HashMap<String, CspDirectiveSources> =
            allow_backend(Csp::Policy(configured.into()), "http://127.0.0.1:49152").into();
        let list = |sources: &CspDirectiveSources| -> Vec<String> { sources.clone().into() };
        assert_eq!(
            list(&after["connect-src"]),
            ["http://127.0.0.1:49152", "https:", "ipc:", "http://ipc.localhost"]
        );
        assert_eq!(before.len(), after.len());
        for (name, sources) in before.iter().filter(|(name, _)| *name != "connect-src") {
            assert_eq!(list(sources), list(&after[name]), "{name}");
        }
    }
}
