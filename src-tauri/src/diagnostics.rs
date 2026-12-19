//! Local session history for the single instance that owns the tray.
//! A missing exit record alone cannot distinguish a crash from power loss,
//! a forced stop or an unsuccessful write. Never invent an exit time or code.

use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager, State};

const KEEP: usize = 20;
const MAX_BYTES: u64 = 64 * 1024;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "outcome", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Outcome {
    Running,
    Interrupted,
    Panic { source: Option<String>, main_thread: bool },
    Exit { code: Option<i32> },
    Update,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    version: String,
    pid: u32,
    hidden: bool,
    started_at: u64,
    last_seen_at: u64,
    #[serde(flatten)]
    outcome: Outcome,
}

fn millis(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}

// No app state, Docker data, thread names, panic messages or absolute paths.
// Even an error from a failed unwrap can contain the whole Docker response.
fn source(file: &str, line: u32, column: u32) -> String {
    let name = file.rsplit(['/', '\\']).next().unwrap_or("unknown");
    format!("{name}:{line}:{column}")
}

struct Journal {
    path: PathBuf,
    sessions: Vec<Session>,
}

impl Journal {
    fn start(dir: PathBuf, hidden: bool) -> io::Result<(Self, Option<File>)> {
        fs::create_dir_all(&dir)?;
        let path = dir.join("sessions.json");
        let heartbeat = dir.join("last-seen");
        let mut sessions: Vec<Session> = match File::open(&path) {
            Ok(file) => {
                let mut bytes = Vec::new();
                file.take(MAX_BYTES + 1).read_to_end(&mut bytes)?;
                // Keep one damaged copy for local inspection. Never pass
                // arbitrary bytes from a failed read on to the webview.
                let mut old: Vec<Session> = match serde_json::from_slice(&bytes) {
                    Ok(records) if bytes.len() <= MAX_BYTES as usize => records,
                    _ => {
                        fs::rename(&path, dir.join("sessions.invalid"))?;
                        Vec::new()
                    }
                };
                old.truncate(KEEP - 1);
                if let Some(last) = old.first_mut().filter(|s| s.outcome == Outcome::Running) {
                    last.outcome = Outcome::Interrupted;
                    if let Ok(tick) = fs::metadata(&heartbeat).and_then(|m| m.modified()) {
                        last.last_seen_at = millis(tick).max(last.started_at);
                    }
                }
                old
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => Vec::new(),
            Err(e) => return Err(e),
        };
        let now = millis(SystemTime::now());
        sessions.insert(0, Session {
            version: env!("CARGO_PKG_VERSION").into(),
            pid: std::process::id(),
            hidden,
            started_at: now,
            last_seen_at: now,
            outcome: Outcome::Running,
        });
        let journal = Self { path, sessions };
        journal.save(&journal.sessions)?;
        // Losing the heartbeat only limits the timestamp we can report.
        // It must not disable the panic hook or the normal exit record.
        let file = File::options().create(true).write(true).truncate(false).open(heartbeat).ok();
        Ok((journal, file))
    }

    fn save(&self, sessions: &[Session]) -> io::Result<()> {
        let mut tmp = tempfile::NamedTempFile::new_in(self.path.parent().unwrap())?;
        tmp.write_all(&serde_json::to_vec_pretty(sessions)?)?;
        tmp.as_file().sync_all()?;
        tmp.persist(&self.path).map(|_| ()).map_err(|e| e.error)
    }

    // The release build aborts on panic. Write synchronously, without
    // acquiring a lock that the panicking thread might already own.
    fn finish(&self, outcome: Outcome) {
        let mut records = self.sessions.clone();
        records[0].last_seen_at = millis(SystemTime::now());
        records[0].outcome = outcome;
        let _ = self.save(&records);
    }

    fn install_hook(self: &Arc<Self>) {
        let journal = self.clone();
        let main = std::thread::current().id();
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            journal.finish(Outcome::Panic {
                source: info.location().map(|l| source(l.file(), l.line(), l.column())),
                main_thread: std::thread::current().id() == main,
            });
            previous(info);
        }));
    }
}

pub struct Recorder(Option<Arc<Journal>>);

pub fn install(app: &AppHandle, hidden: bool) {
    // Called only after the single-instance plugin has accepted this launch.
    // Diagnostics must never stop the app from starting.
    let started = app.path().app_local_data_dir().ok()
        .and_then(|root| Journal::start(root.join("diagnostics"), hidden).ok());
    let journal = started.map(|(journal, file)| {
        let journal = Arc::new(journal);
        journal.install_hook();
        // Update only a timestamp, once a minute. Holding sessions.json
        // open would block its atomic replacement on Windows. A late tick
        // on the separate file cannot overwrite the terminal record.
        if let Some(file) = file {
            tauri::async_runtime::spawn(async move {
                loop {
                    tokio::time::sleep(Duration::from_secs(60)).await;
                    let _ = file.set_modified(SystemTime::now());
                }
            });
        }
        journal
    });
    app.manage(Recorder(journal));
}

pub fn finish(app: &AppHandle, outcome: Outcome) {
    if let Some(recorder) = app.try_state::<Recorder>() {
        if let Some(journal) = &recorder.0 {
            journal.finish(outcome);
        }
    }
}

#[tauri::command]
pub fn recent_sessions(recorder: State<'_, Recorder>) -> Result<Vec<Session>, &'static str> {
    let journal = recorder.0.as_ref().ok_or("Pier could not open the local diagnostic history.")?;
    Ok(journal.sessions[1..].to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_missing_exit_uses_the_last_heartbeat_not_the_next_launch() {
        let dir = tempfile::tempdir().unwrap();
        let (first, file) = Journal::start(dir.path().into(), true).unwrap();
        let file = file.unwrap();
        let tick = first.sessions[0].started_at + 60_000;
        file.set_modified(UNIX_EPOCH + Duration::from_millis(tick)).unwrap();
        drop(file);
        let (second, _) = Journal::start(dir.path().into(), false).unwrap();
        let last = &second.sessions[1];
        assert_eq!(last.outcome, Outcome::Interrupted);
        assert_eq!(last.last_seen_at, tick);
        assert!(last.hidden);
        assert_eq!(second.sessions[0].outcome, Outcome::Running);
        assert!(!second.sessions[0].hidden);
    }

    #[test]
    fn a_late_tick_cannot_overwrite_an_exit_or_an_update() {
        let dir = tempfile::tempdir().unwrap();
        for outcome in [Outcome::Exit { code: Some(0) }, Outcome::Exit { code: Some(3) }, Outcome::Update] {
            let (journal, file) = Journal::start(dir.path().into(), false).unwrap();
            journal.finish(outcome.clone());
            file.unwrap().set_modified(UNIX_EPOCH).unwrap();
            let (next, _) = Journal::start(dir.path().into(), true).unwrap();
            assert_eq!(next.sessions[1].outcome, outcome);
            assert_ne!(next.sessions[1].last_seen_at, 0);
        }
    }

    #[test]
    fn an_unavailable_heartbeat_does_not_turn_a_clean_exit_into_a_crash() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("last-seen")).unwrap();
        let (first, file) = Journal::start(dir.path().into(), true).unwrap();
        assert!(file.is_none());
        first.finish(Outcome::Exit { code: Some(0) });
        let (next, _) = Journal::start(dir.path().into(), false).unwrap();
        assert_eq!(next.sessions[1].outcome, Outcome::Exit { code: Some(0) });
    }

    #[test]
    fn history_is_bounded_and_a_damaged_file_does_not_prevent_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sessions.json");
        for data in [b"[".to_vec(), vec![b' '; MAX_BYTES as usize + 1]] {
            fs::write(&path, &data).unwrap();
            let (journal, _) = Journal::start(dir.path().into(), false).unwrap();
            assert_eq!(journal.sessions.len(), 1);
            assert_eq!(fs::read(dir.path().join("sessions.invalid")).unwrap(), data);
        }
        for code in 0..KEEP as i32 {
            let (journal, _) = Journal::start(dir.path().into(), false).unwrap();
            journal.finish(Outcome::Exit { code: Some(code) });
        }
        let (latest, _) = Journal::start(dir.path().into(), false).unwrap();
        assert_eq!(latest.sessions.len(), KEEP);
        assert_eq!(latest.sessions[KEEP - 1].outcome, Outcome::Exit { code: Some(1) });
        assert!(Journal::start(path.join("blocked"), false).is_err());
    }

    #[test]
    fn a_real_panic_survives_process_exit_without_its_payload() {
        // Only the subprocess installs a hook. Deliberately panic on a
        // worker so other tests in this process keep their own panic hooks.
        const CHILD: &str = "PIER_DIAGNOSTICS_TEST_CHILD";
        if let Some(dir) = std::env::var_os(CHILD) {
            let (journal, _file) = Journal::start(dir.into(), false).unwrap();
            Arc::new(journal).install_hook();
            std::thread::spawn(|| panic!("private Docker response")).join().unwrap_err();
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let result = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "diagnostics::tests::a_real_panic_survives_process_exit_without_its_payload"])
            .env(CHILD, dir.path())
            .output().unwrap();
        assert!(result.status.success());
        let (next, _) = Journal::start(dir.path().into(), true).unwrap();
        let Outcome::Panic { source: Some(place), main_thread: false } = &next.sessions[1].outcome else {
            panic!("no worker panic recorded");
        };
        assert!(place.starts_with("diagnostics.rs:"));
        assert_eq!(source(r"C:\Users\someone\src\engine.rs", 7, 2), "engine.rs:7:2");
        let saved = fs::read_to_string(next.path).unwrap();
        assert!(!saved.contains("private Docker response"));
        assert!(!saved.contains("src/"));
    }
}
