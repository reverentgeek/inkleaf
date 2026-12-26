//! The backend's log file, for a standalone build. An app opened from the Dock
//! discards its output. What the backend may print is decided in
//! backend/src/log.ts.
use std::{
    fs::{create_dir_all, rename, File, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

/// The current file and one older one can each reach this size.
const MAX_BYTES: u64 = 1024 * 1024;
const MAX_LINE: usize = 4096;

#[derive(Clone)]
pub struct Log(Arc<Mutex<Inner>>);

struct Inner {
    path: PathBuf,
    home: Option<String>,
    // None if the file can't be written. Logging must never stop the app.
    file: Option<(File, u64)>,
}

impl Log {
    pub fn open(path: PathBuf, home: Option<PathBuf>) -> Self {
        if let Some(folder) = path.parent() {
            let _ = create_dir_all(folder);
        }
        let home = home.and_then(|home| Some(home.to_str()?.to_owned())).filter(|h| h.len() > 1);
        let file = open(&path);
        Log(Arc::new(Mutex::new(Inner { path, home, file })))
    }

    /// Writes a line to the file, and to `terminal` for anyone watching there.
    pub fn line(&self, text: &str, mut terminal: impl Write) {
        let _ = writeln!(terminal, "{text}");
        let mut inner = self.0.lock().unwrap();
        // Logs get shared, and the home folder usually holds a person's name.
        let text = match &inner.home {
            Some(home) => text.replace(home.as_str(), "~"),
            None => text.to_owned(),
        };
        let end = (0..=MAX_LINE.min(text.len())).rev().find(|i| text.is_char_boundary(*i));
        let time = OffsetDateTime::now_utc().replace_nanosecond(0).unwrap_or(OffsetDateTime::UNIX_EPOCH);
        let time = time.format(&Rfc3339).unwrap_or_default();
        let line = format!("{time} {}\n", &text[..end.unwrap_or(0)]);
        if inner.file.as_ref().is_some_and(|(_, size)| size + line.len() as u64 > MAX_BYTES) {
            // Close the file before moving it aside, over the older one.
            inner.file = None;
            let moved = rename(&inner.path, older(&inner.path)).is_ok();
            // Without the move, appending would grow past the limit.
            inner.file = if moved { open(&inner.path) } else { None };
        }
        if let Some((file, size)) = &mut inner.file {
            if file.write_all(line.as_bytes()).is_ok() {
                *size += line.len() as u64;
            }
        }
    }

    pub fn error(&self, text: &str) {
        self.line(text, io::stderr());
    }
}

fn older(path: &Path) -> PathBuf {
    path.with_extension("old.log")
}

fn open(path: &Path) -> Option<(File, u64)> {
    let mut options = OpenOptions::new();
    options.append(true).create(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let file = options.open(path).ok()?;
    let size = file.metadata().ok()?.len();
    Some((file, size))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::{metadata, read_to_string, remove_dir_all};

    fn folder(name: &str) -> PathBuf {
        let folder = std::env::temp_dir().join(format!("inkleaf-log-{name}-{}", std::process::id()));
        let _ = remove_dir_all(&folder);
        folder
    }

    #[test]
    fn the_log_stays_within_its_limit_and_keeps_the_newest_lines() {
        let folder = folder("size");
        let path = folder.join("backend.log");
        let log = Log::open(path.clone(), None);
        let long = "é".repeat(MAX_LINE);
        for i in 0..700 {
            log.line(&format!("{i} {long}"), io::sink());
        }
        log.line("the end", io::sink());
        let (new, old) = (metadata(&path).unwrap().len(), metadata(older(&path)).unwrap().len());
        assert!(new <= MAX_BYTES && old <= MAX_BYTES && old > MAX_BYTES / 2, "{new} {old}");
        assert!(read_to_string(&path).unwrap().ends_with("Z the end\n"));
        // Reopening appends.
        Log::open(path.clone(), None).line("again", io::sink());
        assert!(read_to_string(&path).unwrap().contains("the end\n"));
        remove_dir_all(folder).unwrap();
    }

    #[test]
    fn the_home_folder_is_shortened_and_a_missing_file_is_ignored() {
        let folder = folder("home");
        let path = folder.join("backend.log");
        let log = Log::open(path.clone(), Some("/Users/someone".into()));
        log.line("at /Users/someone/Inkleaf.app/x.mjs:1:2", io::sink());
        assert!(read_to_string(&path).unwrap().ends_with(" at ~/Inkleaf.app/x.mjs:1:2\n"));
        Log::open(path.join("not-a-folder/backend.log"), None).line("lost", io::sink());
        remove_dir_all(folder).unwrap();
    }
}
