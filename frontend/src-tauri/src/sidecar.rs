//! Runs the backend that a standalone build carries: the bundled Node and
//! backend/sidecar.mjs. Only builds that use tauri.standalone.conf.json have
//! one. Other builds expect a backend that someone else started.
use crate::log::Log;
use std::{
    fs::{create_dir_all, File},
    io::{self, BufRead, BufReader, Read},
    path::{Path, PathBuf},
    process::{Child, ChildStdout, Command, Stdio},
    sync::{mpsc, Arc, Mutex},
    thread::{sleep, spawn, JoinHandle},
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

#[derive(Clone)]
struct Launch {
    node: PathBuf,
    backend: PathBuf,
    data: PathBuf,
    log: Log,
}

/// What a running backend prints. Its errors go to the log by themselves.
struct Output {
    lines: ChildStdout,
    errors: JoinHandle<()>,
}

fn lines(output: impl Read) -> impl Iterator<Item = String> {
    BufReader::new(output)
        .split(b'\n')
        .map_while(Result::ok)
        .map(|line| String::from_utf8_lossy(&line).into_owned())
}

/// What a standalone build does at launch.
pub enum Start {
    /// This build has no sidecar.
    None,
    Running(Sidecar),
    /// There is no library yet, or an empty one. The backend isn't running.
    NewLibrary(NewLibrary),
}

/// The missing or empty library, locked until this is dropped.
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
    /// The next launch opens the library without asking. Later ones ask again
    /// for as long as it is empty.
    pub fn start_empty(&self) -> Result<(), String> {
        File::create(self.launch.start_empty_marker())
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
            .output()
            .map_err(|e| format!("Inkleaf couldn't copy the library: {e}"))?;
        lines(&output.stderr[..]).for_each(|line| self.launch.log.error(&line));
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

    fn start_empty_marker(&self) -> PathBuf {
        self.data.join("inkleaf.start-empty")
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

    /// With `report_empty`, the backend says that the library is empty and
    /// exits, instead of opening it.
    fn start(&self, port: u16, report_empty: bool) -> io::Result<(Child, Output)> {
        let mut command = self.command("sidecar.mjs");
        if report_empty {
            command.env("INKLEAF_REPORT_EMPTY", "1");
        }
        let mut child = command
            .env("PORT", port.to_string())
            // The backend stops when this closes, even if the app crashes.
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        let stderr = child.stderr.take().expect("stderr is piped");
        let log = self.log.clone();
        let errors = spawn(move || lines(stderr).for_each(|line| log.error(&line)));
        let lines = child.stdout.take().expect("stdout is piped");
        Ok((child, Output { lines, errors }))
    }
}

/// Starts the backend and waits until it listens, unless the user should first
/// choose a library. The error is a message for the user.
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

    let home = dirs::home_dir();
    let log_path = home.clone().unwrap_or_default().join("Library/Logs").join(&config.identifier).join("backend.log");
    let log = Log::open(log_path.clone(), home);
    log.line(&format!("Inkleaf {} is starting", context.package_info().version), io::stdout());

    let resources =
        tauri::utils::platform::resource_dir(context.package_info(), &tauri::Env::default())
            .map_err(|e| failed(&e))?;
    let node = std::env::current_exe().map_err(|e| failed(&e))?.with_file_name("node");
    let launch = Launch { node, backend: resources.join("backend"), data, log };
    let ask = std::fs::remove_file(launch.start_empty_marker()).is_err();
    let (child, output) = launch.start(0, ask).map_err(|e| failed(&e))?;
    let running = Arc::new(Mutex::new(Running { child, stopping: false }));
    let (ready, first) = mpsc::channel();
    let supervised = running.clone();
    let supervisor = launch.clone();
    spawn(move || supervise(supervisor, supervised, output, ready));
    match first.recv_timeout(START_TIMEOUT) {
        Ok(Ready::Empty) => {
            stop(&running);
            Ok(Start::NewLibrary(NewLibrary { launch, _lock: library }))
        }
        Ok(Ready::Port(port)) => Ok(Start::Running(Sidecar { port, running, _library: library })),
        Err(error) => {
            stop(&running);
            let reason = match error {
                mpsc::RecvTimeoutError::Timeout => "it took too long to get ready.",
                mpsc::RecvTimeoutError::Disconnected => "it stopped before it was ready.",
            };
            Err(failed(&format!("{reason}\n\nDetails are in {}", log_path.display())))
        }
    }
}

enum Ready {
    Port(u16),
    Empty,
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
    mut output: Output,
    ready: mpsc::Sender<Ready>,
) {
    let mut port = None;
    let mut delay = FIRST_RESTART;
    loop {
        let started = Instant::now();
        for line in lines(output.lines) {
            launch.log.line(&line, io::stdout());
            if port.is_none() {
                port = reported_port(&line);
                if let Some(port) = port {
                    let _ = ready.send(Ready::Port(port));
                } else if line == "The library is empty" {
                    let _ = ready.send(Ready::Empty);
                }
            }
        }
        let status = {
            let mut running = running.lock().unwrap();
            if running.stopping {
                return;
            }
            running.child.wait().map_or("unknown".into(), |status| status.to_string())
        };
        // Its last errors come before what happens next.
        let _ = output.errors.join();
        launch.log.error(&format!("The backend stopped by itself ({status})"));
        // It never became ready. Returning drops `ready`, which reports that.
        let Some(port) = port else { return };
        if started.elapsed() > SLOWEST_RESTART * 2 {
            delay = FIRST_RESTART;
        }
        output = loop {
            launch.log.error("Restarting the backend");
            sleep(delay);
            delay = (delay * 2).min(SLOWEST_RESTART);
            let mut running = running.lock().unwrap();
            if running.stopping {
                return;
            }
            match launch.start(port, false) {
                Ok((child, output)) => {
                    running.child = child;
                    break output;
                }
                Err(e) => launch.log.error(&format!("The backend didn't start: {e}")),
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
