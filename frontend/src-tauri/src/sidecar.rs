//! Runs the backend that a standalone build carries: the bundled Node and
//! backend/sidecar.mjs. Only builds that use tauri.standalone.conf.json have
//! one. Other builds expect a backend that someone else started.
use std::{
    fs::{create_dir_all, File},
    io::{self, BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdout, Command, Stdio},
    sync::{mpsc, Arc, Mutex},
    thread::{sleep, spawn},
    time::{Duration, Instant},
};

/// The first start after an upgrade may rebuild the search index.
const START_TIMEOUT: Duration = Duration::from_secs(120);
/// The backend gives its own cleanup 2 seconds.
const STOP_TIMEOUT: Duration = Duration::from_secs(5);
const FIRST_RESTART: Duration = Duration::from_millis(250);
const SLOWEST_RESTART: Duration = Duration::from_secs(30);

pub struct Sidecar {
    pub port: u16,
    running: Arc<Mutex<Running>>,
    // Held until the app exits.
    _library: File,
}

struct Running {
    child: Child,
    stopping: bool,
}

struct Launch {
    node: PathBuf,
    backend: PathBuf,
    data: PathBuf,
}

/// What a standalone build does at launch.
pub enum Start {
    /// This build has no sidecar.
    None,
    Running(Sidecar),
    /// There is no library yet, so nothing was started.
    NewLibrary(NewLibrary),
}

/// The missing library, locked until this is dropped.
pub struct NewLibrary {
    launch: Launch,
    _lock: File,
}

/// Printed by backend/src/copy-library.ts.
#[derive(serde::Deserialize)]
#[serde(untagged)]
enum CopyResult {
    Failed { error: String },
    Copied(Copied),
}

#[derive(serde::Deserialize)]
pub struct Copied {
    notes: u64,
    trashed: u64,
    revisions: u64,
}

impl std::fmt::Display for Copied {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        let Copied { notes, trashed, revisions } = self;
        write!(f, "Copied and checked: {notes} notes, {trashed} in Trash, {revisions} earlier versions.")
    }
}

impl NewLibrary {
    /// An empty file is an empty SQLite database. It also records the choice.
    pub fn start_empty(&self) -> Result<(), String> {
        File::create_new(self.launch.library())
            .map(drop)
            .map_err(|e| format!("Inkleaf couldn't create a library: {e}"))
    }

    /// Copies and checks a library. The error is a message for the user.
    pub fn copy(&self, source: &Path) -> Result<Copied, String> {
        let output = self
            .launch
            .command("copy-library.mjs")
            .arg(source)
            .stdin(Stdio::null())
            .stderr(Stdio::inherit())
            .output()
            .map_err(|e| format!("Inkleaf couldn't copy the library: {e}"))?;
        let text = String::from_utf8_lossy(&output.stdout);
        match text.lines().last().and_then(|line| serde_json::from_str(line).ok()) {
            Some(CopyResult::Copied(copied)) if output.status.success() => Ok(copied),
            Some(CopyResult::Failed { error }) => Err(error),
            _ => Err("The copy stopped before it finished. Your original library is unchanged.".into()),
        }
    }
}

impl Launch {
    fn library(&self) -> PathBuf {
        self.data.join("inkleaf.db")
    }

    fn command(&self, script: &str) -> Command {
        let mut command = Command::new(&self.node);
        command
            .arg(self.backend.join(script))
            .current_dir(&self.data)
            // Settings come from the .env file only, so the app behaves the
            // same from the Dock and a terminal, and NODE_OPTIONS can't leak in.
            .env_clear()
            .envs(["HOME", "TMPDIR"].iter().filter_map(|n| Some((n, std::env::var_os(n)?))))
            .env("NODE_ENV", "production")
            .env("SQLITE_PATH", self.library())
            .env("INKLEAF_ENV_FILE", self.data.join(".env"));
        command
    }

    fn start(&self, port: u16) -> io::Result<(Child, ChildStdout)> {
        let mut child = self
            .command("sidecar.mjs")
            .env("PORT", port.to_string())
            // The backend stops when this closes, even if the app crashes.
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        let stdout = child.stdout.take().expect("stdout is piped");
        Ok((child, stdout))
    }
}

/// Starts the backend and waits until it listens, if there is a library to
/// open. The error is a message for the user.
pub fn start(context: &tauri::Context) -> Result<Start, String> {
    let config = context.config();
    if config.bundle.external_bin.as_ref().is_none_or(|bins| bins.is_empty()) {
        return Ok(Start::None);
    }
    let failed = |e: &dyn std::fmt::Display| format!("Inkleaf couldn't start its backend: {e}");
    let data = dirs::data_dir()
        .ok_or("Inkleaf couldn't find your Application Support folder.")?
        .join(&config.identifier);
    create_dir_all(&data).map_err(|e| failed(&e))?;

    // Every launch gets its own port, so a port collision no longer keeps two
    // apps from syncing the same library.
    let library = File::create(data.join("inkleaf.lock")).map_err(|e| failed(&e))?;
    library.try_lock().map_err(|e| match e {
        std::fs::TryLockError::WouldBlock => "Inkleaf is already open.".to_string(),
        std::fs::TryLockError::Error(e) => failed(&e),
    })?;

    let resources =
        tauri::utils::platform::resource_dir(context.package_info(), &tauri::Env::default())
            .map_err(|e| failed(&e))?;
    let node = std::env::current_exe().map_err(|e| failed(&e))?.with_file_name("node");
    let launch = Launch { node, backend: resources.join("backend"), data };
    // Only a missing file means a new library. Any other failure is an error.
    if !launch.library().try_exists().map_err(|e| failed(&e))? {
        return Ok(Start::NewLibrary(NewLibrary { launch, _lock: library }));
    }
    let (child, stdout) = launch.start(0).map_err(|e| failed(&e))?;
    let running = Arc::new(Mutex::new(Running { child, stopping: false }));
    let (ready, port) = mpsc::channel();
    let supervised = running.clone();
    spawn(move || supervise(launch, supervised, stdout, ready));
    match port.recv_timeout(START_TIMEOUT) {
        Ok(port) => Ok(Start::Running(Sidecar { port, running, _library: library })),
        Err(error) => {
            stop(&running);
            Err(failed(&match error {
                mpsc::RecvTimeoutError::Timeout => "it took too long to get ready.",
                mpsc::RecvTimeoutError::Disconnected => {
                    "it stopped before it was ready. Open Inkleaf from a terminal to see why."
                }
            }))
        }
    }
}

impl Sidecar {
    pub fn stop(&self) {
        stop(&self.running);
    }
}

fn stop(running: &Mutex<Running>) {
    let mut running = running.lock().unwrap();
    running.stopping = true;
    drop(running.child.stdin.take());
    let deadline = Instant::now() + STOP_TIMEOUT;
    while let Ok(None) = running.child.try_wait() {
        if Instant::now() > deadline {
            let _ = running.child.kill();
            let _ = running.child.wait();
            return;
        }
        sleep(Duration::from_millis(10));
    }
}

/// Reports the port once, keeps reading so the backend never blocks on a full
/// pipe, and restarts a backend that stops by itself. It must return on the
/// same port, the only one the page may reach.
fn supervise(
    launch: Launch,
    running: Arc<Mutex<Running>>,
    mut stdout: ChildStdout,
    ready: mpsc::Sender<u16>,
) {
    let mut port = None;
    let mut delay = FIRST_RESTART;
    loop {
        let started = Instant::now();
        for line in BufReader::new(stdout).split(b'\n').map_while(Result::ok) {
            let line = String::from_utf8_lossy(&line);
            let _ = writeln!(io::stdout(), "{line}");
            if port.is_none() {
                port = reported_port(&line);
                if let Some(port) = port {
                    let _ = ready.send(port);
                }
            }
        }
        {
            let mut running = running.lock().unwrap();
            if running.stopping {
                return;
            }
            let _ = running.child.wait();
        }
        // It never became ready. Returning drops `ready`, which reports that.
        let Some(port) = port else { return };
        if started.elapsed() > SLOWEST_RESTART * 2 {
            delay = FIRST_RESTART;
        }
        stdout = loop {
            let _ = writeln!(io::stderr(), "The backend stopped. Restarting it.");
            sleep(delay);
            delay = (delay * 2).min(SLOWEST_RESTART);
            let mut running = running.lock().unwrap();
            if running.stopping {
                return;
            }
            if let Ok((child, stdout)) = launch.start(port) {
                running.child = child;
                break stdout;
            }
        };
    }
}

fn reported_port(line: &str) -> Option<u16> {
    let port = line.strip_prefix("Backend running on http://localhost:")?;
    port.trim_end().parse().ok().filter(|port| *port != 0)
}

#[cfg(test)]
mod tests {
    use super::reported_port;

    #[test]
    fn the_port_comes_only_from_the_ready_line() {
        assert_eq!(reported_port("Backend running on http://localhost:49152"), Some(49152));
        for line in ["", "Backend running on http://localhost:0", "Backend running on http://example.com:80",
            "note: Backend running on http://localhost:49152"] {
            assert_eq!(reported_port(line), None, "{line}");
        }
    }
}
