use tauri::{
    menu::{AboutMetadata, MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder},
    Emitter,
};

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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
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
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
