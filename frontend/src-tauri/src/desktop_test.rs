//! Commands compiled only into the disposable desktop test build. They click
//! real menu items and answer the real open and save panels through AppKit,
//! in process, so no Accessibility permission or UI scripting is needed.
use std::ffi::{c_char, c_void, CStr, CString};
use std::mem::transmute;
use std::sync::{mpsc::channel, Mutex};
use tauri::{AppHandle, Manager, WebviewWindow};

type Id = *mut c_void;

#[link(name = "objc")]
extern "C" {
    fn objc_getClass(name: *const c_char) -> Id;
    fn sel_registerName(name: *const c_char) -> Id;
    fn objc_msgSend();
    fn object_getClass(object: Id) -> Id;
    fn class_getInstanceMethod(class: Id, selector: Id) -> Id;
    fn method_setImplementation(method: Id, implementation: Id) -> Id;
}

fn sel(name: &str) -> Id {
    let name = CString::new(name).unwrap();
    unsafe { sel_registerName(name.as_ptr()) }
}

fn class(name: &str) -> Id {
    let name = CString::new(name).unwrap();
    unsafe { objc_getClass(name.as_ptr()) }
}

// Message sends by signature. A nil receiver returns zero.
unsafe fn get(target: Id, name: &str) -> Id {
    transmute::<_, unsafe extern "C" fn(Id, Id) -> Id>(objc_msgSend as *const ())(target, sel(name))
}
unsafe fn get_int(target: Id, name: &str) -> isize {
    transmute::<_, unsafe extern "C" fn(Id, Id) -> isize>(objc_msgSend as *const ())(
        target,
        sel(name),
    )
}
unsafe fn get_i32(target: Id, name: &str) -> i32 {
    transmute::<_, unsafe extern "C" fn(Id, Id) -> i32>(objc_msgSend as *const ())(
        target,
        sel(name),
    )
}
unsafe fn get_bool(target: Id, name: &str) -> bool {
    transmute::<_, unsafe extern "C" fn(Id, Id) -> i8>(objc_msgSend as *const ())(
        target,
        sel(name),
    ) != 0
}
unsafe fn with(target: Id, name: &str, arg: Id) -> Id {
    transmute::<_, unsafe extern "C" fn(Id, Id, Id) -> Id>(objc_msgSend as *const ())(
        target,
        sel(name),
        arg,
    )
}
unsafe fn at(target: Id, name: &str, index: isize) -> Id {
    transmute::<_, unsafe extern "C" fn(Id, Id, isize) -> Id>(objc_msgSend as *const ())(
        target,
        sel(name),
        index,
    )
}

unsafe fn ns_string(text: &str) -> Id {
    let text = CString::new(text).unwrap();
    with(
        class("NSString"),
        "stringWithUTF8String:",
        text.as_ptr() as Id,
    )
}
unsafe fn string(value: Id) -> String {
    let text = get(value, "UTF8String") as *const c_char;
    if text.is_null() {
        return String::new();
    }
    CStr::from_ptr(text).to_string_lossy().into_owned()
}

fn on_main<T: Send + 'static>(
    app: &AppHandle,
    work: impl FnOnce() -> T + Send + 'static,
) -> Result<T, String> {
    let (sender, receiver) = channel();
    app.run_on_main_thread(move || {
        let _ = sender.send(work());
    })
    .map_err(|e| e.to_string())?;
    receiver.recv().map_err(|e| e.to_string())
}

unsafe fn shared_app() -> Id {
    get(class("NSApplication"), "sharedApplication")
}

/// Every item in the menu bar macOS shows: menu, title, key and enabled state.
#[tauri::command]
pub async fn desktop_test_menu(app: AppHandle) -> Result<Vec<(String, String, String, bool)>, String> {
    on_main(&app, || unsafe {
        let bar = get(shared_app(), "mainMenu");
        let mut found = Vec::new();
        for i in 0..get_int(bar, "numberOfItems") {
            let menu = get(at(bar, "itemAtIndex:", i), "submenu");
            get(menu, "update");
            for k in 0..get_int(menu, "numberOfItems") {
                let item = at(menu, "itemAtIndex:", k);
                if !get_bool(item, "isSeparatorItem") {
                    found.push((
                        string(get(menu, "title")),
                        string(get(item, "title")),
                        string(get(item, "keyEquivalent")),
                        get_bool(item, "isEnabled"),
                    ));
                }
            }
        }
        found
    })
}

/// Choose a menu item the way a click does, through its AppKit action.
#[tauri::command]
pub async fn desktop_test_click_menu(app: AppHandle, menu: String, item: String) -> Result<(), String> {
    on_main(&app, move || unsafe {
        let bar = get(shared_app(), "mainMenu");
        for i in 0..get_int(bar, "numberOfItems") {
            let submenu = get(at(bar, "itemAtIndex:", i), "submenu");
            if string(get(submenu, "title")) != menu {
                continue;
            }
            let index = with(submenu, "indexOfItemWithTitle:", ns_string(&item)) as isize;
            if index >= 0 {
                at(submenu, "performActionForItemAtIndex:", index);
                return Ok(());
            }
        }
        Err(format!("No menu item {menu} > {item}"))
    })?
}

/// Send the action of the Quit menu item. It runs from the run loop, as a click
/// does. Inside `on_main` it would deadlock: Tauri is still handling an event,
/// and quitting sends it another.
#[tauri::command]
pub async fn desktop_test_quit(app: AppHandle) -> Result<(), String> {
    on_main(&app, || unsafe {
        let perform: unsafe extern "C" fn(Id, Id, Id, Id, f64) =
            transmute(objc_msgSend as *const ());
        perform(
            shared_app(),
            sel("performSelector:withObject:afterDelay:"),
            sel("terminate:"),
            std::ptr::null_mut(),
            0.0,
        );
    })
}

static ANSWER: Mutex<Option<String>> = Mutex::new(None);

/// Stands in for `-[NSSavePanel URL]` once a test has answered a panel.
unsafe extern "C" fn answered_url(_panel: Id, _selector: Id) -> Id {
    match ANSWER.lock().unwrap().as_deref() {
        Some(path) => with(class("NSURL"), "fileURLWithPath:", ns_string(path)),
        None => std::ptr::null_mut(),
    }
}

/// Describe the open or save panel on screen (kind, file name), cancel it, or
/// answer it with a path. AppKit runs the panel in another process and
/// refuses `ok:` from code, so an answer replaces only the user's part: the
/// path the panel reports and the response of its Save or Open button. The
/// dialog plugin, its scope grant and the page then run as in the app.
/// The path is always the test's own, never the folder the panel shows,
/// which is one of the user's. macOS's own Replace prompt is skipped.
#[tauri::command]
pub async fn desktop_test_panel(
    app: AppHandle,
    action: String,
    path: Option<String>,
) -> Result<Option<(String, String)>, String> {
    on_main(&app, move || unsafe {
        let windows = get(shared_app(), "windows");
        for i in 0..get_int(windows, "count") {
            let panel = at(windows, "objectAtIndex:", i);
            let is = |name: &str| {
                let matches: unsafe extern "C" fn(Id, Id, Id) -> i8 =
                    transmute(objc_msgSend as *const ());
                matches(panel, sel("isKindOfClass:"), class(name)) != 0
            };
            if !is("NSSavePanel") || !get_bool(panel, "isVisible") {
                continue;
            }
            let kind = if is("NSOpenPanel") { "open" } else { "save" };
            let name = string(get(panel, "nameFieldStringValue"));
            match action.as_str() {
                "answer" => {
                    let path = path.ok_or("An answer needs a path")?;
                    *ANSWER.lock().unwrap() = Some(path);
                    let method = class_getInstanceMethod(object_getClass(panel), sel("URL"));
                    method_setImplementation(method, answered_url as *const () as Id);
                    let end: unsafe extern "C" fn(Id, Id, Id, isize) =
                        transmute(objc_msgSend as *const ());
                    end(get(panel, "sheetParent"), sel("endSheet:returnCode:"), panel, 1);
                }
                "cancel" => {
                    with(panel, "cancel:", std::ptr::null_mut());
                }
                _ => {}
            }
            return Ok(Some((kind.to_string(), name)));
        }
        Ok(None)
    })?
}

/// Process IDs of the app and of the web process that runs the page.
#[tauri::command]
pub async fn desktop_test_pids(window: WebviewWindow) -> Result<(u32, i32), String> {
    let (sender, receiver) = channel();
    window
        .with_webview(move |webview| unsafe {
            let _ = sender.send(get_i32(webview.inner() as Id, "_webProcessIdentifier"));
        })
        .map_err(|e| e.to_string())?;
    Ok((std::process::id(), receiver.recv().map_err(|e| e.to_string())?))
}

/// Grant a path as the dialog plugin does after a real selection.
#[tauri::command]
pub fn desktop_test_allow_file(app: AppHandle, path: std::path::PathBuf) -> Result<(), String> {
    use tauri_plugin_fs::FsExt;
    app.fs_scope().allow_file(&path).map_err(|e| e.to_string())?;
    app.state::<tauri::scope::Scopes>()
        .allow_file(&path)
        .map_err(|e| e.to_string())
}
