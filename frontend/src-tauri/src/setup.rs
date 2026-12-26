//! Launch of a standalone build while its library is missing or empty: copy an
//! existing one or start empty. It runs before the backend and the window, in
//! an app of its own, and then restarts Inkleaf.
use crate::sidecar::NewLibrary;
use std::path::Path;
#[cfg(feature = "desktop-test")]
use std::path::PathBuf;
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{
    DialogExt, MessageDialogButtons, MessageDialogKind, MessageDialogResult,
};

const CHOOSE: &str = "Choose Library…";
const EMPTY: &str = "Start Empty";
const QUIT: &str = "Quit";

pub fn run(mut context: tauri::Context, library: NewLibrary) {
    // Tests answer here. Real dialogs open in front of other windows.
    #[cfg(feature = "desktop-test")]
    if std::env::var_os("INKLEAF_TEST_ALERTS").is_none() {
        let result = match std::env::var_os("INKLEAF_TEST_LIBRARY").map(PathBuf::from) {
            Some(source) => library.copy(&source).map(|copied| println!("{copied}")),
            None => library.start_empty(),
        };
        if let Err(message) = result {
            eprintln!("{message}");
            std::process::exit(1);
        }
        drop(library);
        tauri::process::restart(&tauri::Env::default());
    }
    context.config_mut().app.windows.clear();
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(move |app| {
            let app = app.handle().clone();
            // The dialogs block, so they can't run on the main thread.
            std::thread::spawn(move || {
                if !choose(&app, &library) {
                    return app.exit(0);
                }
                // The restarted app takes the lock this one holds.
                drop(library);
                app.cleanup_before_exit();
                tauri::process::restart(&app.env());
            });
            Ok(())
        })
        .run(context)
        .expect("error while setting up the library");
}

/// Asks until there is a library. `false` means the user chose to quit.
fn choose(app: &AppHandle, library: &NewLibrary) -> bool {
    loop {
        let answer = app
            .dialog()
            .message(
                "If you already use Inkleaf on this Mac, you can copy that library here, \
                 with its Trash and version history. The original stays as it is.\n\n\
                 It's a file named inkleaf.db, usually in the backend/data folder of your \
                 Inkleaf source code. Before you copy it, let any unsaved edits finish saving \
                 and quit the other Inkleaf.",
            )
            .title("Bring your notes to this app?")
            .buttons(MessageDialogButtons::YesNoCancelCustom(
                CHOOSE.into(),
                EMPTY.into(),
                QUIT.into(),
            ))
            .blocking_show_with_result();
        let result = match answer {
            MessageDialogResult::Custom(label) if label == CHOOSE => {
                let picked = app
                    .dialog()
                    .file()
                    .set_title("Choose your Inkleaf library")
                    .add_filter("Inkleaf library", &["db"])
                    .blocking_pick_file()
                    .and_then(|file| file.into_path().ok());
                let Some(source) = picked else { continue };
                copy(app, library, &source)
            }
            MessageDialogResult::Custom(label) if label == EMPTY => library.start_empty(),
            _ => return false,
        };
        match result {
            Ok(()) => return true,
            Err(message) => {
                app.dialog()
                    .message(message)
                    .title("Inkleaf couldn't set up your library")
                    .kind(MessageDialogKind::Error)
                    .blocking_show();
            }
        }
    }
}

fn copy(app: &AppHandle, library: &NewLibrary, source: &Path) -> Result<(), String> {
    let copied = library.copy(source)?;
    app.dialog()
        .message(format!(
            "{copied}\n\nUse this app from now on. Changes in one library don't reach the other \
             unless both sync with Atlas."
        ))
        .title("Your library is ready")
        .blocking_show();
    Ok(())
}
