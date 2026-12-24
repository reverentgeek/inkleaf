//! Runs the backend that a standalone build carries: the bundled Node and
//! backend/sidecar.mjs. Only builds that use tauri.standalone.conf.json have
//! one. Other builds expect a backend that someone else started.
use std::{
    fs::{create_dir_all, File},
    io::{self, BufRead, BufReader, Write},
    path::PathBuf,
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
    script: PathBuf,
    data: PathBuf,
}

impl Launch {
    fn start(&self, port: u16) -> io::Result<(Child, ChildStdout)> {
        let mut child = Command::new(&self.node)
            .arg(&self.script)
            .current_dir(&self.data)
            // Settings come from the .env file only, so the app behaves the
            // same from the Dock and a terminal, and NODE_OPTIONS can't leak in.
            .env_clear()
            .envs(["HOME", "TMPDIR"].iter().filter_map(|n| Some((n, std::env::var_os(n)?))))
            .env("NODE_ENV", "production")
            .env("PORT", port.to_string())
            .env("SQLITE_PATH", self.data.join("inkleaf.db"))
            .env("INKLEAF_ENV_FILE", self.data.join(".env"))
            // The backend stops when this closes, even if the app crashes.
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        let stdout = child.stdout.take().expect("stdout is piped");
        Ok((child, stdout))
    }
}

/// Starts the backend and waits until it listens. `None` means this build
/// has no sidecar. The error is a message for the user.
pub fn start(context: &tauri::Context) -> Result<Option<Sidecar>, String> {
    let config = context.config();
    if config.bundle.external_bin.as_ref().is_none_or(|bins| bins.is_empty()) {
        return Ok(None);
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
    let launch = Launch { node, script: resources.join("backend/sidecar.mjs"), data };
    let (child, stdout) = launch.start(0).map_err(|e| failed(&e))?;
    let running = Arc::new(Mutex::new(Running { child, stopping: false }));
    let (ready, port) = mpsc::channel();
    let supervised = running.clone();
    spawn(move || supervise(launch, supervised, stdout, ready));
    match port.recv_timeout(START_TIMEOUT) {
        Ok(port) => Ok(Some(Sidecar { port, running, _library: library })),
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
