mod bridge;
mod cli;
mod context;
mod diagnostics;
mod display;
mod docker;
mod engine;
mod language;
mod provision;
mod startup;
mod tray;
mod update;
mod wsl;
mod wslconfig;

use engine::Engine;
use language::Language;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use http_body_util::BodyExt;
use hyper::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WindowEvent};

#[derive(Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Preferences {
    distro: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    require_choice: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    auto_check_updates: bool,
    #[serde(default, deserialize_with = "language::read", skip_serializing_if = "Language::is_system")]
    language: Language,
}

impl Preferences {
    fn with_distro(&self, name: &str) -> Self {
        Self { distro: Some(name.into()), require_choice: false, ..self.clone() }
    }

    fn may_check_updates(&self, manual: bool) -> bool {
        manual || self.auto_check_updates
    }
}

struct AppState {
    wizard: provision::Wizard,
    /// Engine state shared with the bridge, the event watcher and the idle monitor.
    engine: Arc<Engine>,
    version: Mutex<Option<String>>,
    distros: tokio::sync::Mutex<Option<(Instant, wsl::Distros)>>,
    // Kept even if the selected distro disappears, including across restarts.
    preferred: Mutex<Preferences>,
    streams: Mutex<HashMap<u32, LogStream>>,
    next_stream: AtomicU32,
    /// Goes up each time the main window is destroyed.
    window_epoch: AtomicU32,
    /// See `StatsLink`.
    stats: tokio::sync::Mutex<Option<StatsLink>>,
    config_path: PathBuf,
    /// The app's name, which is also the name of its start-up entry.
    product: String,
    /// See update.rs.
    updates: update::Cache,
}

impl AppState {
    /// Writes the settings to disk. A failure is returned, not swallowed: a
    /// setting that was not saved must not look saved.
    fn choose(&self, name: String, installed: &[String]) -> Result<(), String> {
        if !installed.contains(&name) {
            return Err(format!("{name} is not an available WSL2 distro. Refresh the list and choose again."));
        }
        let mut preferred = self.preferred.lock().unwrap();
        let new = preferred.with_distro(&name);
        write_config(&self.config_path, &new, self.engine.keeps_running())?;
        *preferred = new;
        self.engine.select(name);
        *self.version.lock().unwrap() = None;
        Ok(())
    }

    fn set_language(&self, language: Language) -> Result<(), String> {
        let mut preferred = self.preferred.lock().unwrap();
        let new = Preferences { language, ..preferred.clone() };
        write_config(&self.config_path, &new, self.engine.keeps_running())?;
        *preferred = new;
        Ok(())
    }

    fn set_auto_check_updates(&self, enabled: bool) -> Result<(), String> {
        let mut preferred = self.preferred.lock().unwrap();
        let new = Preferences { auto_check_updates: enabled, ..preferred.clone() };
        write_config(&self.config_path, &new, self.engine.keeps_running())?;
        *preferred = new;
        Ok(())
    }

    /// A fresh install waits for the wizard, even with just one distro.
    /// A partly imported engine must never become the CLI target on a poll.
    fn reconcile(&self, installed: &[String]) -> Result<Option<String>, String> {
        let mut preferred = self.preferred.lock().unwrap();
        if preferred.require_choice {
            self.engine.reconcile(None);
            return Ok(preferred.distro.clone());
        }
        if preferred.distro.as_ref().is_some_and(|name| !installed.contains(name)) {
            // Persist the prompt. A newly registered distro can reuse the
            // missing one's name, even after Pier itself has restarted.
            self.engine.reconcile(None);
            preferred.require_choice = true;
            write_config(&self.config_path, &preferred, self.engine.keeps_running())?;
            return Ok(preferred.distro.clone());
        }
        self.engine.reconcile(preferred.distro.clone());
        Ok(None)
    }

    /// Keeps `task` (a log stream, a pull) as belonging to the window, so
    /// that `stop_stream` can end it and closing the window does. `window`
    /// is the number of the window that asked, as the page itself gave it:
    /// each window is told its number when it is created (`show_main`), and
    /// the number is `window_epoch`, which moves on when the window is
    /// destroyed.
    ///
    /// If that window is gone by now, the task is ended here instead and the
    /// request fails: nothing would ever stop it otherwise. It does not
    /// matter when the request started running (before the window closed,
    /// after it, or after another window was opened): it carries the number
    /// of the window it came from, and only the window that is open now has
    /// the current one.
    ///
    /// Closing the window moves the epoch first, then empties `streams`
    /// under the lock taken here. So a task either fails this check or is in
    /// the map before it is emptied.
    fn keep(&self, window: u32, task: tauri::async_runtime::JoinHandle<()>, ack: Arc<LogAck>) -> Result<u32, String> {
        let mut streams = self.streams.lock().unwrap();
        if self.window_epoch.load(Ordering::Relaxed) != window {
            task.abort();
            return Err("The window was closed".into());
        }
        let id = self.next_stream.fetch_add(1, Ordering::Relaxed);
        streams.insert(id, LogStream { task, ack });
        Ok(id)
    }

    /// The window was destroyed: everything that belonged to it ends. A
    /// destroyed window can no longer stop its own streams, and a quiet
    /// container or a pull still waiting for the registry would never make a
    /// send fail.
    fn window_gone(&self) {
        // From here on only the pipe or running containers keep the engine awake.
        self.engine.window_closed();
        // Before the clean-up below, so a request still on its way fails the
        // check in `keep` and does not register late.
        self.window_epoch.fetch_add(1, Ordering::Relaxed);
        // The stats connection belongs to the window too.
        if let Ok(mut link) = self.stats.try_lock() {
            *link = None;
        }
        for (_, stream) in self.streams.lock().unwrap().drain() {
            stream.task.abort();
        }
    }

    /// Where the docker context in use before Pier's is remembered (context.rs).
    fn context_note(&self) -> PathBuf {
        self.config_path.with_file_name("docker-context")
    }
}

fn write_config(path: &std::path::Path, preferences: &Preferences, keep_running: bool) -> Result<(), String> {
    let failed = |e: std::io::Error| format!("Could not save settings to {}: {e}", path.display());
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(failed)?;
    }
    let mut config = json!(preferences);
    config["keepRunning"] = json!(keep_running);
    // An interrupted write must leave the last selected CLI target intact.
    let tmp = tempfile::NamedTempFile::new_in(path.parent().unwrap_or_else(|| std::path::Path::new("."))).map_err(failed)?;
    std::fs::write(tmp.path(), config.to_string()).map_err(failed)?;
    tmp.persist(path).map_err(|e| failed(e.error))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state_with_a_window() -> AppState {
        AppState {
            wizard: provision::Wizard::default(),
            engine: Arc::new(Engine::new(Some("test".into()))), // nothing here calls WSL
            version: Mutex::new(None),
            distros: tokio::sync::Mutex::new(None),
            preferred: Mutex::new(Preferences::default().with_distro("test")),
            streams: Mutex::new(HashMap::new()),
            next_stream: AtomicU32::new(1),
            window_epoch: AtomicU32::new(0),
            stats: tokio::sync::Mutex::new(None),
            config_path: PathBuf::from("unused"),
            product: "Pier".into(),
            updates: update::Cache::default(),
        }
    }

    fn first_launch(path: PathBuf) -> AppState {
        let mut state = state_with_a_window();
        state.config_path = path;
        *state.preferred.lock().unwrap() = Preferences::default();
        state.engine = Arc::new(Engine::new(None));
        state
    }

    #[tokio::test]
    async fn selected_engine_and_concurrent_choices_block_setup_before_any_download() {
        let dir = tempfile::tempdir().unwrap();
        let state = first_launch(dir.path().join("config.json"));
        let lock = state.wizard.lock().unwrap();
        assert!(provision::setup(&state, dir.path()).await.is_err());
        assert!(select_distro(&state, "Ubuntu".into()).await.is_err());
        drop(lock);
        state.choose("Ubuntu".into(), &["Ubuntu".into()]).unwrap();
        let original = std::fs::read(&state.config_path).unwrap();
        assert!(provision::setup(&state, dir.path()).await.is_err());
        assert_eq!(std::fs::read(&state.config_path).unwrap(), original);
        assert!(state.engine.require("Ubuntu").is_ok());
    }

    #[tokio::test]
    #[cfg(windows)]
    #[ignore = "requires a fresh GitHub-hosted Windows VM with no user distros"]
    async fn real_first_run() {
        assert_eq!(std::env::var("GITHUB_ACTIONS").as_deref(), Ok("true"));
        assert_eq!(std::env::var("PIER_RUNNER").as_deref(), Ok("github-hosted"));
        let root = PathBuf::from(std::env::var_os("RUNNER_TEMP").unwrap()).join("Pier wizard");
        let disk = provision::engine_root().unwrap();
        let name = "pier-engine";
        let interrupted = std::env::var_os("PIER_TEST_INTERRUPT_IMPORT").is_some();
        if interrupted {
            std::fs::create_dir(&root).unwrap();
            assert!(!disk.exists());
        } else {
            assert!(!root.join("config.json").exists());
            assert!(std::fs::read_to_string(disk.join("pending")).unwrap().starts_with("importing:"));
            assert!(provision::check_selection(name).is_err());
        }
        let state = first_launch(root.join("config.json"));
        if interrupted && std::env::var_os("PIER_TEST_INSTALL_WSL").is_some() {
            assert!(!PathBuf::from(std::env::var_os("ProgramFiles").unwrap()).join(r"WSL\wsl.exe").exists());
        }
        provision::setup(&state, &disk).await.unwrap();
        if std::env::var_os("PIER_TEST_INSTALL_WSL").is_some() {
            assert!(PathBuf::from(std::env::var_os("ProgramFiles").unwrap()).join(r"WSL\wsl.exe").is_file());
            println!("Verified the missing WSL runtime was installed by first-run setup");
        }
        assert_eq!(state.engine.distro().unwrap(), name);
        let status = probe(&state, true, true).await.unwrap();
        assert!(status.engine_running && !status.start_on_login && !status.auto_check_updates);
        assert!(!disk.join("pending").exists());
        println!("Verified wizard recovery from the pre-registration checkpoint and disabled startup");
        let base = wsl::run_root(name, r#"set -eu
. /etc/os-release
test "$ID:$VERSION_CODENAME" = debian:trixie
test "$(cat /proc/1/comm)" = systemd
systemctl is-active --quiet docker
for unit in docker.service docker.socket containerd.service; do
    test "$(systemctl is-enabled "$unit")" = disabled
done
test ! -e /usr/local/sbin/pier-docker
docker buildx version
df -k /"#).await.unwrap();
        println!("Verified Debian 13, systemd PID 1 and on-demand Docker: {base}");
        let output = wsl::run_root(name, "docker version --format '{{.Server.Version}}' && docker compose version").await.unwrap();
        println!("Verified first run with real Docker and Compose: {output}");
        let before = wsl::run_root(name, "docker info --format '{{.ID}}'").await.unwrap();
        assert!(!before.is_empty());
        state.engine.stop(name, false).await.unwrap();
        state.engine.start(name).await.unwrap();
        assert!(docker::ping(name).await);
        println!("Verified managed engine stop and restart");

        // A fresh Pier configuration must not claim someone else's existing
        // registration. Selecting it explicitly must preserve the engine.
        let reuse = first_launch(root.join("reuse.json"));
        let status = probe(&reuse, true, false).await.unwrap();
        assert!(status.distro.is_none() && !reuse.config_path.exists());
        assert!(provision::setup(&reuse, &disk).await.unwrap_err().contains("already exists"));
        assert!(!reuse.config_path.exists());
        select_distro(&reuse, name.into()).await.unwrap();
        assert!(probe(&reuse, true, true).await.unwrap().engine_running);
        assert_eq!(wsl::run_root(name, "docker info --format '{{.ID}}'").await.unwrap(), before);
        println!("Verified collision refusal, reuse and unchanged engine identity");
        // Local fixture from this guest, including its ELF loader and
        // libraries. No registry pull or host-side CLI configuration.
        wsl::run_root(name, r#"set -eu
d=$(mktemp -d)
mkdir "$d/bin"
for app in sh cat sleep dd wc; do
    cp -L "/bin/$app" "$d/bin/"
    ldd "/bin/$app" | awk '{for(i=1;i<=NF;i++) if($i ~ /^\//) print $i}' |
        while read -r lib; do cp -L --parents "$lib" "$d"; done
done
tar -C "$d" -cf - . | docker import - pier-test:local
docker tag pier-test:local pier-bench:local
docker run --rm --network none pier-test:local sh -c 'echo ready'"#).await.unwrap();
        println!("Verified a real Linux container on the managed engine");
    }

    #[cfg(windows)]
    #[tokio::test]
    #[ignore = "only the comparison VM with an existing Alpine pier-engine"]
    async fn real_alpine_upgrade() {
        assert_eq!(std::env::var("GITHUB_ACTIONS").as_deref(), Ok("true"));
        assert_eq!(std::env::var("PIER_RUNNER").as_deref(), Ok("github-hosted"));
        let dir = tempfile::tempdir().unwrap();
        let name = "pier-engine";
        let state = first_launch(dir.path().join("config.json"));
        // Simulate settings written by the Alpine wizard. Reconciliation
        // must not rewrite the config or the original engine.
        state.preferred.lock().unwrap().distro = Some(name.into());
        let status = probe(&state, true, false).await.unwrap();
        assert_eq!(status.distro.as_deref(), Some(name));
        assert!(!state.config_path.exists());
        assert!(provision::setup(&state, dir.path()).await.unwrap_err().contains("already selected"));
        println!("Verified the saved Alpine selection still blocks provisioning");
        state.engine.start(name).await.unwrap();
        let check = r#"set -e
test -f /etc/alpine-release
test -x /usr/local/sbin/pier-docker
docker image inspect pier-bench:local --format '{{.Id}}'
docker info --format '{{.ID}}'"#;
        let inspect = || tokio::time::timeout(Duration::from_secs(20), wsl::run_root(name, check));
        let before = inspect().await.expect("Alpine did not answer after startup").unwrap();
        assert_eq!(before.lines().count(), 2);
        println!("Verified Alpine Docker and the original local image are available");
        let clean = first_launch(dir.path().join("reuse.json"));
        assert!(provision::setup(&clean, dir.path()).await.unwrap_err().contains("already exists"));
        select_distro(&clean, name.into()).await.unwrap();
        assert_eq!(inspect().await.expect("Alpine did not answer after reuse").unwrap(), before);
        println!("Verified Alpine upgrade and reuse preserved the engine and image");
    }

    /// A task like a pull that waits for the registry: it never finishes by
    /// itself. The flag goes up when it is ended.
    fn waiting_task() -> (tauri::async_runtime::JoinHandle<()>, Arc<std::sync::atomic::AtomicBool>) {
        struct Ended(Arc<std::sync::atomic::AtomicBool>);
        impl Drop for Ended {
            fn drop(&mut self) {
                self.0.store(true, Ordering::Relaxed);
            }
        }
        let ended = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let guard = Ended(ended.clone());
        let task = tauri::async_runtime::spawn(async move {
            let _guard = guard;
            std::future::pending::<()>().await;
        });
        (task, ended)
    }

    async fn was_ended(flag: &std::sync::atomic::AtomicBool) -> bool {
        for _ in 0..100 {
            if flag.load(Ordering::Relaxed) {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        false
    }

    #[tokio::test]
    async fn closing_the_window_ends_a_stream_it_was_keeping() {
        let state = state_with_a_window();
        let asked_in = state.window_epoch.load(Ordering::Relaxed);
        let (task, ended) = waiting_task();
        assert!(state.keep(asked_in, task, Arc::new(LogAck::default())).is_ok());
        assert!(!ended.load(Ordering::Relaxed));
        state.window_gone();
        assert!(was_ended(&ended).await);
        assert!(state.streams.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_stream_asked_for_before_the_window_closed_is_not_kept_after() {
        // The request came in, the window closed, then the task turned up.
        let state = state_with_a_window();
        let asked_in = state.window_epoch.load(Ordering::Relaxed);
        state.window_gone();
        let (task, ended) = waiting_task();
        assert!(state.keep(asked_in, task, Arc::new(LogAck::default())).is_err());
        assert!(was_ended(&ended).await, "ended at once: nothing would stop it later");
        assert!(state.streams.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_request_from_the_old_window_is_not_taken_for_the_new_one() {
        // Closed and opened again at once. A request the old window sent
        // only gets served now, with a window open again.
        let state = state_with_a_window();
        let old_window = state.window_epoch.load(Ordering::Relaxed);
        state.window_gone();
        state.engine.window_opened();
        let new_window = state.window_epoch.load(Ordering::Relaxed);
        assert_ne!(old_window, new_window);

        let (task, ended) = waiting_task();
        assert!(state.keep(old_window, task, Arc::new(LogAck::default())).is_err());
        assert!(was_ended(&ended).await);

        // The new window keeps what it asks for itself.
        let (task, ended) = waiting_task();
        assert!(state.keep(new_window, task, Arc::new(LogAck::default())).is_ok());
        assert!(!ended.load(Ordering::Relaxed));
        state.window_gone();
        assert!(was_ended(&ended).await);
    }

    #[test]
    fn only_one_log_batch_is_out_at_a_time_and_the_backlog_keeps_the_newest() {
        let mut outbox = LogOutbox::default();
        assert_eq!(outbox.take(), None, "nothing to send yet");

        outbox.push("first\n");
        assert_eq!(outbox.take(), Some(LogBatch { seq: 1, text: "first\n".into() }));

        // The UI has not confirmed: more text arrives, nothing more is sent,
        // however long that lasts. There is no timer that lets it through.
        outbox.push("second\n");
        assert_eq!(outbox.take(), None);

        // A flood while waiting is capped, and it is the old text that goes.
        outbox.push(&"x".repeat(LOG_BATCH_MAX));
        outbox.push("newest\n");
        assert_eq!(outbox.take(), None);
        let kept = outbox.bytes;
        assert!(kept <= LOG_BATCH_MAX && kept > LOG_BATCH_MAX - LOG_PIECE, "kept {kept}");
        assert_eq!(kept, outbox.held.iter().map(String::len).sum::<usize>());

        outbox.confirmed(1);
        let batch = outbox.take().unwrap();
        assert_eq!(batch.seq, 2);
        assert_eq!(batch.text.len(), kept);
        assert!(batch.text.ends_with("newest\n"));
        assert!(!batch.text.contains("second"));
        assert_eq!(outbox.bytes, 0);

        // When the stream ends, what is held goes out even if unconfirmed.
        outbox.push("last words\n");
        assert_eq!(outbox.drain(), Some(LogBatch { seq: 3, text: "last words\n".into() }));
        assert_eq!(outbox.drain(), None);
    }

    #[test]
    fn a_full_log_buffer_takes_small_writes_cheaply_and_keeps_text_intact() {
        // The reviewer's case: the buffer is full and 8 KiB writes keep coming.
        let mut outbox = LogOutbox::default();
        outbox.push(&"x".repeat(LOG_BATCH_MAX));
        let line = format!("{}\n", "é".repeat(4095)); // 8191 bytes of 2-byte characters + newline
        let began = std::time::Instant::now();
        for _ in 0..16_384 {
            outbox.push(&line); // 128 MiB in all
        }
        let took = began.elapsed();
        assert!(took < Duration::from_secs(5), "took {took:?}");
        assert!(outbox.bytes <= LOG_BATCH_MAX && outbox.bytes > LOG_BATCH_MAX - LOG_PIECE);
        assert!(outbox.held.iter().all(|piece| piece.len() <= LOG_PIECE));

        // Whole pieces were dropped, so no character was cut in half: what
        // comes out is the tail of what went in.
        let text = outbox.take().unwrap().text;
        assert!(text.ends_with(&line));
        assert!(text.chars().all(|c| c == 'é' || c == '\n'));
    }

    #[test]
    fn tiny_log_writes_fill_pieces_instead_of_making_one_each() {
        // The reviewer's case: two bytes at a time until the buffer is full.
        let mut outbox = LogOutbox::default();
        for _ in 0..(LOG_BATCH_MAX / 2) {
            outbox.push("a\n");
        }
        assert_eq!(outbox.bytes, LOG_BATCH_MAX);
        assert_eq!(outbox.held.len(), LOG_BATCH_MAX / LOG_PIECE, "32 full pieces, not 262,144 strings");

        // And on: the count stays where it is while old pieces are dropped.
        for _ in 0..100_000 {
            outbox.push("b\n");
        }
        assert!(outbox.held.len() <= LOG_BATCH_MAX / LOG_PIECE + 1);
        assert!(outbox.bytes <= LOG_BATCH_MAX);

        // A character that does not fit in the rest of a piece starts the
        // next one; nothing is split in the middle.
        let mut outbox = LogOutbox::default();
        outbox.push(&"x".repeat(LOG_PIECE - 1));
        outbox.push("é!");
        assert_eq!(outbox.held.len(), 2);
        assert_eq!(outbox.held[1], "é!");
        assert_eq!(outbox.take().unwrap().text, format!("{}é!", "x".repeat(LOG_PIECE - 1)));
    }

    #[test]
    fn a_late_confirmation_of_an_older_batch_lets_nothing_through() {
        let mut outbox = LogOutbox::default();
        outbox.push("one\n");
        assert_eq!(outbox.take().unwrap().seq, 1);
        outbox.confirmed(1);
        outbox.push("two\n");
        assert_eq!(outbox.take().unwrap().seq, 2);

        outbox.push("three\n");
        outbox.confirmed(1); // batch 1 confirmed again, late: batch 2 is still out
        assert_eq!(outbox.take(), None);
        outbox.confirmed(7); // a number that was never sent
        assert_eq!(outbox.take(), None);

        outbox.confirmed(2);
        assert_eq!(outbox.take().unwrap().seq, 3);
    }

    #[test]
    fn an_event_stream_that_keeps_dying_at_once_backs_off_and_is_given_up() {
        let mut backoff = Backoff::new();
        let mut waits = vec![backoff.retry.as_secs()];
        let mut gave_up = false;
        // Docker answers /events with 200 and closes the stream immediately, every time.
        for _ in 0..Backoff::GIVE_UP_AFTER {
            assert!(!gave_up);
            if !backoff.stream_ended(false, Duration::from_millis(50)) {
                gave_up = backoff.failed();
            }
            waits.push(backoff.retry.as_secs());
        }
        assert!(gave_up, "not reconnecting every 2 s for ever");
        assert_eq!(waits, vec![2, 4, 8, 16, 32, 2], "each retry waits longer, then it starts over");

        // A stream that worked for a while, or that Pier closed itself, is not a failure.
        let mut backoff = Backoff::new();
        backoff.failed();
        assert!(backoff.stream_ended(false, Duration::from_secs(31)));
        assert_eq!((backoff.retry.as_secs(), backoff.failures), (2, 0));
        backoff.failed();
        assert!(backoff.stream_ended(true, Duration::from_millis(50)));
        assert_eq!(backoff.failures, 0);
    }

    #[test]
    fn first_run_waits_for_a_choice_and_never_redirects_an_existing_target() {
        let dir = tempfile::tempdir().unwrap();
        let mut state = state_with_a_window();
        state.config_path = dir.path().join("config.json");
        *state.preferred.lock().unwrap() = Preferences::default();
        let both = ["Ubuntu".to_string(), "Debian".to_string()];
        assert_eq!(state.reconcile(&both).unwrap(), None);
        assert!(state.engine.target().is_err());
        assert!(!state.config_path.exists());
        state.choose("Debian".into(), &both).unwrap();
        assert_eq!(state.reconcile(&both[..1]).unwrap().as_deref(), Some("Debian"));
        let saved = std::fs::read(&state.config_path).unwrap();
        *state.preferred.lock().unwrap() = serde_json::from_slice(&saved).unwrap();
        assert_eq!(state.reconcile(&both).unwrap().as_deref(), Some("Debian"));
        assert!(state.engine.target().is_err());
        assert!(state.choose("Debian".into(), &both[..1]).is_err());
        assert!(state.engine.target().is_err());
        assert_eq!(state.reconcile(&both[..1]).unwrap().as_deref(), Some("Debian"));
        state.choose("Ubuntu".into(), &both[..1]).unwrap();
        assert!(state.engine.require("Ubuntu").is_ok());
        let saved: Value = serde_json::from_slice(&std::fs::read(&state.config_path).unwrap()).unwrap();
        assert_eq!(saved["distro"], "Ubuntu");
    }

    #[test]
    fn even_one_first_target_needs_consent_and_failed_switches_leave_it_active() {
        let dir = tempfile::tempdir().unwrap();
        let mut state = state_with_a_window();
        state.config_path = dir.path().join("config.json");
        *state.preferred.lock().unwrap() = Preferences::default();
        state.reconcile(&[]).unwrap();
        state.reconcile(&["Ubuntu".into()]).unwrap();
        assert!(state.engine.target().is_err());
        assert!(!state.config_path.exists());
        state.choose("Ubuntu".into(), &["Ubuntu".into()]).unwrap();
        assert!(state.engine.require("Ubuntu").is_ok());
        assert!(state.config_path.is_file());
        state.config_path.push("blocked");
        assert!(state.choose("Debian".into(), &["Debian".into()]).is_err());
        assert!(state.engine.require("Ubuntu").is_ok());
        assert_eq!(state.preferred.lock().unwrap().distro.as_deref(), Some("Ubuntu"));
    }

    #[test]
    fn a_log_interruption_cannot_be_mistaken_for_a_batch_to_confirm() {
        assert_eq!(json!(LogEvent::Batch(LogBatch { seq: 2, text: "line".into() })),
            json!({"seq": 2, "text": "line"}));
        assert_eq!(json!(LogEvent::Interrupted { error: "connection lost" }),
            json!({"error": "connection lost"}));
    }

    #[test]
    fn update_checks_need_consent_or_an_explicit_request() {
        for json in [json!({}), json!({"distro": "Ubuntu", "keepRunning": true})] {
            let prefs: Preferences = serde_json::from_value(json).unwrap();
            assert!(!prefs.may_check_updates(false));
            assert!(prefs.may_check_updates(true));
        }
        let dir = tempfile::tempdir().unwrap();
        let mut state = state_with_a_window();
        let path = dir.path().join("config.json");
        state.config_path = path.clone();
        let saved = || serde_json::from_slice::<Preferences>(&std::fs::read(&path).unwrap()).unwrap();
        state.set_auto_check_updates(true).unwrap();
        state.choose("Ubuntu".into(), &["Ubuntu".into()]).unwrap();
        assert!(saved().may_check_updates(false));
        state.set_auto_check_updates(false).unwrap();
        assert!(!saved().may_check_updates(false));
        assert_eq!(saved().distro.as_deref(), Some("Ubuntu"));
        state.config_path.push("blocked");
        assert!(state.set_auto_check_updates(true).is_err());
        assert!(!state.preferred.lock().unwrap().may_check_updates(false));
    }

    #[test]
    fn language_does_not_reset_engine_settings_or_take_effect_if_saving_fails() {
        for value in [json!(null), json!("fr"), json!(42)] {
            let prefs: Preferences = serde_json::from_value(json!({"distro":"Ubuntu","language":value})).unwrap();
            assert_eq!(prefs.language, Language::System);
            assert_eq!(prefs.distro.as_deref(), Some("Ubuntu"));
        }
        let dir = tempfile::tempdir().unwrap();
        let mut state = state_with_a_window();
        state.config_path = dir.path().join("config.json");
        state.engine.set_keep_running(true);
        state.set_language(Language::Zh).unwrap();
        state.set_auto_check_updates(true).unwrap();
        state.choose("Ubuntu".into(), &["Ubuntu".into()]).unwrap();
        let saved: Value = serde_json::from_slice(&std::fs::read(&state.config_path).unwrap()).unwrap();
        assert_eq!(saved, json!({"language":"zh","distro":"Ubuntu","keepRunning":true,"autoCheckUpdates":true}));
        assert_eq!(serde_json::from_value::<Preferences>(saved).unwrap().language, Language::Zh);
        state.set_language(Language::System).unwrap();
        let saved: Value = serde_json::from_slice(&std::fs::read(&state.config_path).unwrap()).unwrap();
        assert!(saved.get("language").is_none());
        state.config_path.push("blocked");
        assert!(state.set_language(Language::En).is_err());
        assert_eq!(state.preferred.lock().unwrap().language, Language::System);
    }

    #[test]
    fn settings_are_written_and_a_failure_is_reported() {
        let dir = std::env::temp_dir().join(format!("pier-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);

        let file = dir.join("config.json");
        write_config(&file, &Preferences::default().with_distro("Ubuntu"), true).unwrap();
        let saved: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!(saved, json!({ "distro": "Ubuntu", "keepRunning": true }));

        // A config "directory" that is really a file cannot be written into.
        let blocked = file.join("config.json");
        let error = write_config(&blocked, &Preferences::default().with_distro("Ubuntu"), false).unwrap_err();
        assert!(error.starts_with("Could not save settings to "), "{error}");

        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Status {
    distros: Vec<String>,
    wsl1: Vec<String>,
    missing_distro: Option<String>,
    distro: Option<String>,
    distro_running: bool,
    engine_running: bool,
    engine_unresponsive: bool,
    connections: usize,
    /// Pier let go of an idle engine; it is started again on demand.
    sleeping: bool,
    /// The engine is never let go of while idle (Settings).
    keep_running: bool,
    /// The app is set to start (in the tray) when the user signs in.
    start_on_login: bool,
    auto_check_updates: bool,
    version: Option<String>,
    /// Pier's own version.
    app_version: &'static str,
    pipe: &'static str,
}

/// How long the list of installed distros is reused before asking wsl.exe again.
const DISTROS_TTL: Duration = Duration::from_secs(60);

/// Bound the health check to less than one normal window poll. Other API
/// requests, including slow reads and writes, retain their own timeouts.
const STATUS_TIMEOUT: Duration = Duration::from_secs(3);

/// Reuse a recent answer between probes. Never boot a stopped distro.
#[tauri::command]
async fn status(state: State<'_, AppState>, rescan: Option<bool>) -> Result<Status, String> {
    probe(&state, rescan.unwrap_or(false), false).await
}

/// What `status` does, callable without a window: finds out whether the
/// engine is up and records it, which is what makes the keep-alive, the event
/// stream and the idle rule take hold.
async fn probe(state: &AppState, rescan: bool, tray_check: bool) -> Result<Status, String> {
    // Serialize detection with explicit switches. An old list arriving
    // after a switch must never disconnect a newly selected engine.
    let mut cached = state.distros.lock().await;
    let list = match cached.as_ref() {
        Some((at, list)) if !rescan && at.elapsed() < DISTROS_TTL => list.clone(),
        _ => {
            // On failure keep the active engine and report the error. Never
            // pass a guessed empty list to reconcile. Invalidate the cache
            // so the next poll really retries a failed manual refresh.
            *cached = None;
            let list = wsl::distros().await.inspect_err(|_| state.engine.scan_finished())?;
            *cached = Some((Instant::now(), list.clone()));
            list
        }
    };
    let selection = state.reconcile(&list.usable);
    state.engine.scan_finished();
    let missing_distro = selection?;
    let engine = &state.engine;
    // What is found below is about this target; if the engine is stopped or
    // another distro selected before the probe returns, it is not recorded.
    let target = engine.target().ok();
    drop(cached);
    let distro = target.as_ref().map(|t| t.distro.clone());

    let mut distro_running = false;
    let mut engine_running = false;
    let mut version = None;
    // Only confirmed answers can change the engine's keep-alive.
    let mut known = true;
    if let Some(d) = &distro {
        if !tray_check && target.as_ref().is_some_and(|t| engine.cached_running(t)) {
            known = false; // cached answers must not renew the health check
            distro_running = true;
            engine_running = true;
            version = state.version.lock().unwrap().clone();
        } else {
            // Leave the last known status on screen if WSL cannot answer.
            // Reporting "stopped" would discard the active view and offer
            // to start an engine which may already be serving containers.
            distro_running = wsl::running().await?.contains(d);
            // No probe while the engine is being stopped, or if it changed
            // hands while WSL was answering: by the time the probe ran the
            // distro may have been shut down, and its relay would boot it.
            let probe = target.as_ref().filter(|t| {
                distro_running && engine.can_probe(t) && !(tray_check && engine.is_asleep())
            });
            if let Some(target) = probe {
                // One request answers both "is it up" and "which version".
                let started = Instant::now();
                let request = docker::json(d, Method::GET, "/version", None);
                match tokio::time::timeout(STATUS_TIMEOUT, request).await {
                    Ok(Ok(v)) => {
                        engine_running = true;
                        version = v.get("Version").and_then(Value::as_str).map(str::to_string);
                        *state.version.lock().unwrap() = version.clone();
                    }
                    // The distro is up and Docker did not answer this once.
                    // That is "unknown", not "stopped": keep showing what was
                    // known, keep the keep-alive, and let the next polls
                    // decide. Only repeated failures count as down.
                    _ if !engine.probe_failed(target, started) => {
                        known = false;
                        engine_running = engine.up.load(Ordering::Relaxed);
                        if engine_running {
                            version = state.version.lock().unwrap().clone();
                        }
                    }
                    // It has not answered several times running. Find out
                    // whether dockerd is gone (then it is down, and let go
                    // of) or merely not answering (then it is shown as not
                    // running, but nothing is let go of). Either way the
                    // engine recorded what it found; nothing more to do here.
                    _ => {
                        engine.confirm_down(target).await;
                        engine_running = engine.up.load(Ordering::Relaxed);
                        known = false;
                    }
                }
            } else if distro_running {
                known = false; // not probed, so nothing new is known
            }
        }
    }
    match &target {
        // `known` is false when the engine only looks up from memory.
        Some(target) if engine_running && known => engine.seen_running(target),
        // The distro itself is not running: the engine is certainly down.
        Some(target) if !engine_running && known => engine.seen_stopped(target),
        _ => {}
    }
    let sleeping = !engine_running && engine.is_asleep();

    Ok(Status {
        distros: list.usable,
        wsl1: list.legacy,
        missing_distro,
        distro,
        distro_running,
        engine_running,
        engine_unresponsive: !engine_running && distro_running && engine.unresponsive(),
        connections: engine.connections(),
        sleeping,
        keep_running: engine.keeps_running(),
        start_on_login: startup::enabled(&state.product),
        auto_check_updates: state.preferred.lock().unwrap().auto_check_updates,
        version,
        app_version: env!("CARGO_PKG_VERSION"),
        pipe: bridge::PIPE_NAME,
    })
}

#[tauri::command]
async fn set_distro(state: State<'_, AppState>, name: String) -> Result<(), String> {
    select_distro(&state, name).await
}

async fn select_distro(state: &AppState, name: String) -> Result<(), String> {
    let _choice = state.wizard.lock()?;
    let mut cached = state.distros.lock().await;
    let list = wsl::distros().await?;
    // Never deliver a command already waiting on discovery to a distro
    // that the user picks afterwards.
    state.engine.scan_finished();
    // Keep the wizard available if the proposed first environment lacks Docker.
    let first = state.preferred.lock().unwrap().distro.is_none();
    if first && list.usable.contains(&name) {
        provision::check_selection(&name)?;
        tokio::time::timeout(Duration::from_secs(40),
            wsl::run_root(&name, "command -v dockerd >/dev/null || { echo 'Docker Engine is not installed in this distro' >&2; exit 1; }"))
            .await.map_err(|_| "Checking Docker took too long.")??;
    }
    let result = state.choose(name, &list.usable);
    *cached = Some((Instant::now(), list));
    result
}

/// Chooses whether an idle engine is kept running (true) or let go of after a
/// while so WSL can shut the distro down (false, the default).
///
/// If the choice cannot be saved it is not applied either, and the error is
/// returned: otherwise the switch would work until the next restart and then
/// silently go back.
#[tauri::command]
fn set_keep_running(state: State<'_, AppState>, keep: bool) -> Result<(), String> {
    let preferred = state.preferred.lock().unwrap();
    write_config(&state.config_path, &preferred, keep)?;
    state.engine.set_keep_running(keep);
    Ok(())
}

#[tauri::command]
fn set_language(app: AppHandle, state: State<'_, AppState>, language: Language) -> Result<Language, String> {
    state.set_language(language)?;
    tray::localize(&app);
    Ok(language.resolved())
}

/// Only an explicit change in Settings registers Pier for Windows sign-in.
#[tauri::command]
fn set_start_on_login(state: State<'_, AppState>, enabled: bool) -> Result<(), String> {
    startup::set(&state.product, enabled)
}

/// Start only the distro the window showed when Start was pressed.
#[tauri::command]
async fn engine_start(state: State<'_, AppState>, distro: String) -> Result<(), String> {
    state.engine.require(&distro)?;
    state.engine.start(&distro).await
}

/// Stops dockerd. With `shutdown_distro` the whole distro is terminated too,
/// which hands its memory back to Windows.
#[tauri::command]
///
/// `distro` is the one the window was showing when the button was pressed.
/// It must still be the selected one, and the stop script and the shutdown
/// both act on it, whatever is selected by the time they run.
async fn engine_stop(state: State<'_, AppState>, distro: String, shutdown_distro: bool) -> Result<(), String> {
    state.engine.require(&distro)?;
    // A deliberate stop: nothing wakes the engine again until it is started.
    // With `shutdown_distro` the distro is shut down as part of the same stop,
    // whatever the stop script said or however long it took.
    state.engine.stop(&distro, shutdown_distro).await
}

/// Pass-through to the Docker Engine API. Keeping this generic means new
/// features are usually a frontend-only change.
///
/// `distro` is the one the window believes it is talking to. The request is
/// refused if that is no longer the selected distro (the list on screen is
/// then out of date), and otherwise goes to exactly that distro.
#[tauri::command]
async fn docker_api(
    state: State<'_, AppState>,
    distro: String,
    method: String,
    path: String,
    body: Option<Value>,
) -> Result<Value, String> {
    if !path.starts_with('/') {
        return Err("Path must start with /".into());
    }
    let method = Method::from_bytes(method.as_bytes()).map_err(|e| e.to_string())?;
    state.engine.require(&distro)?;
    // Not while it is being stopped, or after it was stopped on purpose: a
    // request would start a relay in the distro and boot it again. The same
    // rule the pipe follows, enforced here so no caller can get around it.
    state.engine.allows(&distro)?;
    docker::json(&distro, method, &path, body).await
}

/// CPU and memory figures of several containers at once, in the order asked
/// (`null` for one that could not be read). The window asks every few
/// seconds while the list is on screen, so all of them share one relay.
#[tauri::command]
async fn container_stats(state: State<'_, AppState>, distro: String, ids: Vec<String>) -> Result<Vec<Value>, String> {
    if !ids.iter().all(|id| valid_id(id)) {
        return Err("Invalid container id".into());
    }
    if ids.is_empty() {
        return Ok(vec![]);
    }
    state.engine.require(&distro)?;
    state.engine.allows(&distro)?;
    // One sample each, taken at once: Docker's default waits a second per
    // container to work out a CPU percentage, which the window does itself
    // from two samples.
    let paths: Vec<String> = ids.iter().map(|id| format!("/containers/{id}/stats?stream=false&one-shot=true")).collect();

    // The same connection is used again from one refresh to the next, so a
    // list that stays on screen starts a relay once, not every 3 seconds.
    let mut link = state.stats.lock().await;
    if let Some(open) = link.as_mut().filter(|open| open.distro == distro) {
        if let Ok(answers) = open.link.get_each(&paths).await {
            open.used = Instant::now();
            return Ok(answers);
        }
    }
    // None yet, one for another distro, or one that went stale: start afresh.
    *link = None;
    let mut fresh = docker::Link::open(&distro).await?;
    let answers = fresh.get_each(&paths).await?;
    *link = Some(StatsLink { distro, link: fresh, used: Instant::now() });
    Ok(answers)
}

/// The connection `container_stats` keeps between refreshes.
struct StatsLink {
    distro: String,
    link: docker::Link,
    used: Instant,
}

/// Closes the stats connection once nobody has asked for a while (the window
/// was minimised, or another page is showing): an open relay is a wsl.exe
/// and a session in the distro, not something to hold for nothing.
async fn close_idle_stats_link(app: AppHandle) {
    const IDLE: Duration = Duration::from_secs(10);
    loop {
        tokio::time::sleep(IDLE / 2).await;
        let state = app.state::<AppState>();
        let mut link = state.stats.lock().await;
        if link.as_ref().is_some_and(|open| open.used.elapsed() >= IDLE) {
            *link = None;
        }
    }
}

/// Most log text held back for the UI between two flushes (bytes).
const LOG_BATCH_MAX: usize = 512 * 1024;

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || "_.-".contains(c))
}

/// Follows a container's logs, pushing text to `on_chunk` until
/// `stop_stream` is called with the returned id.
#[tauri::command]
async fn stream_logs(
    state: State<'_, AppState>,
    window: u32,
    distro: String,
    id: String,
    tail: u32,
    on_chunk: Channel<LogEvent>,
) -> Result<u32, String> {
    if !valid_id(&id) {
        return Err("Invalid container id".into());
    }
    state.engine.require(&distro)?;
    state.engine.allows(&distro)?;
    let info = docker::json(&distro, Method::GET, &format!("/containers/{id}/json"), None).await?;
    let tty = info["Config"]["Tty"].as_bool().unwrap_or(false);

    // Asked again before the second relay: the engine may have been stopped,
    // or another distro selected, while the first request was answered.
    state.engine.require(&distro)?;
    state.engine.allows(&distro)?;
    let path = format!("/containers/{id}/logs?stdout=1&stderr=1&follow=1&tail={tail}");
    let reply = tokio::time::timeout(Duration::from_secs(20), docker::send(&distro, Method::GET, &path, None))
        .await.map_err(|_| "Docker took too long to open the log stream")??;
    if !reply.response.status().is_success() {
        return Err(format!("Docker returned HTTP {}", reply.response.status()));
    }

    // A window that closed while Docker was answering is noticed by `keep`
    // below: the task is ended (which drops the reply and kills its relay)
    // instead of becoming a stream that nothing would ever stop.
    let consumed = Arc::new(LogAck::default());
    let ack = consumed.clone();
    let task = tauri::async_runtime::spawn(async move {
        let docker::Reply { response, relay: _relay } = reply;
        let mut body = response.into_body();
        let mut decoder = docker::LogDecoder::new(tty);
        // Output goes to the UI in batches, at most one every 50 ms, and at
        // most one at a time: each batch has a number, and the next one is
        // sent only when the UI has confirmed that number (`ack_logs`).
        // Docker is read all the while, and what piles up meanwhile is
        // capped, oldest text first out. If the UI never confirms, sending
        // simply stays paused: there is no timer that gives up and sends
        // anyway. So at most one batch is ever in the channel to the
        // WebView, however fast the container logs and however long the
        // window does not draw.
        let mut outbox = LogOutbox::default();
        let mut interrupted = false;
        let mut flush = tokio::time::interval(Duration::from_millis(50));
        flush.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                frame = body.frame() => {
                    let frame = match frame {
                        Some(Ok(frame)) => frame,
                        Some(Err(_)) => {
                            interrupted = true;
                            break;
                        }
                        None => break,
                    };
                    let Some(data) = frame.data_ref() else { continue };
                    outbox.push(&decoder.push(data));
                }
                _ = flush.tick() => {
                    if let Some(batch) = outbox.take() {
                        if on_chunk.send(LogEvent::Batch(batch)).is_err() {
                            return; // the window is gone
                        }
                    }
                }
                _ = consumed.changed.notified() => outbox.confirmed(consumed.batch.load(Ordering::Relaxed)),
            }
        }
        // The container stopped: what is left is its last words, send them.
        if let Some(batch) = outbox.drain() {
            let _ = on_chunk.send(LogEvent::Batch(batch));
        }
        if interrupted {
            let _ = on_chunk.send(LogEvent::Interrupted { error: "The Docker log stream was interrupted." });
        }
    });

    state.keep(window, task, ack)
}

/// What a pull tells the window: how far it is, and then how it ended.
#[derive(Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum PullEvent {
    Progress(docker::PullProgress),
    Done { message: String },
    Failed { message: String },
}

/// Pulls `image` from its registry (public images only: no credentials are
/// sent). Progress and the outcome go to `on_event`; the returned id stops
/// the pull when given to `stop_stream`, which makes Docker abandon it.
///
/// It is a stream like a container's logs and is kept with them, so closing
/// the window ends it the same way.
#[tauri::command]
async fn pull_image(
    state: State<'_, AppState>,
    window: u32,
    distro: String,
    image: String,
    on_event: Channel<PullEvent>,
) -> Result<u32, String> {
    let reference = docker::pull_reference(&image)?;
    state.engine.require(&distro)?;
    state.engine.allows(&distro)?;

    // The task is handed to `keep` before Docker has answered, so the pull
    // can be cancelled, and ends with the window, from its first moment:
    // Docker answers only once the registry has, which can take a while. If
    // the window closed in the meantime, `keep` ends the task again.
    let task = tauri::async_runtime::spawn(async move {
        let failed = |message: String| on_event.send(PullEvent::Failed { message });
        let path = format!("/images/create?fromImage={reference}");
        // A write, so `send` puts no limit on it; a registry that never
        // answers must not leave the pull "starting" for ever.
        let reply = match tokio::time::timeout(PULL_ANSWER_TIMEOUT, docker::send(&distro, Method::POST, &path, None)).await {
            Ok(Ok(reply)) => reply,
            Ok(Err(e)) => return drop(failed(e)),
            Err(_) => return drop(failed("The registry did not answer in time".into())),
        };
        let docker::Reply { response, relay: _relay } = reply;
        let status = response.status();
        if !status.is_success() {
            // An image that does not exist is refused here, before any progress.
            let said: Value = match response.into_body().collect().await {
                Ok(body) => serde_json::from_slice(&body.to_bytes()).unwrap_or(Value::Null),
                Err(_) => Value::Null,
            };
            let message = said["message"].as_str().map(str::to_string);
            return drop(failed(message.unwrap_or_else(|| format!("Docker returned HTTP {status}"))));
        }
        let mut body = response.into_body();
        let mut tracker = docker::PullTracker::default();
        // Docker reports every few kilobytes of every layer; the window gets
        // the sum a few times a second.
        let mut tick = tokio::time::interval(Duration::from_millis(150));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut changed = false;
        loop {
            tokio::select! {
                frame = body.frame() => {
                    let Some(Ok(frame)) = frame else { break };
                    if let Some(data) = frame.data_ref() {
                        tracker.push(data);
                        changed = true;
                    }
                }
                _ = tick.tick(), if changed => {
                    changed = false;
                    if on_event.send(PullEvent::Progress(tracker.progress())).is_err() {
                        return; // the window is gone
                    }
                }
            }
        }
        let _ = on_event.send(match tracker.finish() {
            Ok(message) => PullEvent::Done { message },
            Err(message) => PullEvent::Failed { message },
        });
    });
    state.keep(window, task, Arc::new(LogAck::default()))
}

/// How long Docker gets to answer a pull at all: it does so once it has
/// heard from the registry, before any layer is fetched.
const PULL_ANSWER_TIMEOUT: Duration = Duration::from_secs(60);

#[tauri::command]
fn set_auto_check_updates(state: State<'_, AppState>, enabled: bool) -> Result<(), String> {
    state.set_auto_check_updates(enabled)
}

/// Only an explicit check in Settings can bypass the opt-in and cache.
#[tauri::command]
async fn update_check(app: AppHandle, state: State<'_, AppState>, fresh: bool) -> Result<update::Info, String> {
    if !state.preferred.lock().unwrap().may_check_updates(fresh) {
        return Err("Automatic update checks are disabled".into());
    }
    update::check(&app, &state.updates, fresh).await
}

/// Installs the newer release. Pier closes for it and is started again by
/// the installer.
#[tauri::command]
async fn update_install(app: AppHandle, version: String) -> Result<(), String> {
    let state = app.state::<AppState>();
    let _choice = state.wizard.lock()?;
    update::install(&app, &version).await
}

/// How much memory WSL may use (`.wslconfig`), and how much the PC has.
#[tauri::command]
fn wsl_memory() -> Result<wslconfig::Memory, String> {
    wslconfig::memory()
}

/// Sets that limit to `gb` gigabytes, or removes it. It applies the next
/// time WSL starts; nothing is shut down here.
#[tauri::command]
fn set_wsl_memory(gb: Option<u32>) -> Result<wslconfig::Memory, String> {
    wslconfig::set_memory(gb)
}

/// Whether docker commands on Windows go to Pier, and what they go to if not.
#[tauri::command]
async fn docker_context(state: State<'_, AppState>) -> Result<context::State, String> {
    Ok(context::state(&state.context_note()).await)
}

/// Points docker commands on Windows at Pier's pipe (`pier` true), or back at
/// what they used before.
#[tauri::command]
async fn set_docker_context(state: State<'_, AppState>, pier: bool) -> Result<context::State, String> {
    let _choice = state.wizard.lock()?;
    let note = state.context_note();
    if pier {
        context::use_pier(&note).await?;
    } else {
        context::leave(&note).await?;
    }
    Ok(context::state(&note).await)
}

struct LogStream {
    task: tauri::async_runtime::JoinHandle<()>,
    ack: Arc<LogAck>,
}

/// The number of the last batch the UI said it drew.
#[derive(Default)]
struct LogAck {
    batch: std::sync::atomic::AtomicU64,
    changed: tokio::sync::Notify,
}

/// One piece of log text on its way to the UI. `seq` is what the UI sends
/// back to confirm it.
#[derive(Clone, Debug, PartialEq, Serialize)]
struct LogBatch {
    seq: u64,
    text: String,
}

#[derive(Clone, Serialize)]
#[serde(untagged)]
enum LogEvent {
    Batch(LogBatch),
    Interrupted { error: &'static str },
}

/// Log text waiting to go to the UI. One batch is out at a time; text that
/// arrives while it is unconfirmed is held here, newest `LOG_BATCH_MAX` bytes.
///
/// The text is kept as a queue of pieces of at most `LOG_PIECE` bytes. When
/// the queue is over the limit whole pieces are dropped from its front, which
/// costs nothing. (Kept as one string, every small write to a full buffer
/// had to shift the remaining half megabyte down.) The limit is therefore
/// held to within one piece: between `LOG_BATCH_MAX - LOG_PIECE` and
/// `LOG_BATCH_MAX` bytes are kept.
#[derive(Default)]
struct LogOutbox {
    held: std::collections::VecDeque<String>,
    /// Bytes in `held`.
    bytes: usize,
    /// Number of the batch that is out and not yet confirmed, if any.
    unconfirmed: Option<u64>,
    sent: u64,
}

/// Largest piece of log text kept as one unit.
const LOG_PIECE: usize = 16 * 1024;

impl LogOutbox {
    fn push(&mut self, mut text: &str) {
        // Text is appended to the newest piece until that piece is full, and
        // only then is a new one begun. So the number of pieces depends on
        // how much text is held, never on how it arrived: a container that
        // writes two bytes at a time does not cost one allocation per write.
        // And no piece is ever large, so dropping the oldest never drops much.
        while !text.is_empty() {
            let room = match self.held.back() {
                Some(newest) if newest.len() < LOG_PIECE => LOG_PIECE - newest.len(),
                _ => {
                    self.held.push_back(String::with_capacity(LOG_PIECE));
                    LOG_PIECE
                }
            };
            let mut end = text.len().min(room);
            while !text.is_char_boundary(end) {
                end -= 1;
            }
            if end == 0 {
                // The next character does not fit in what is left of this
                // piece (it is several bytes long): it starts the next one.
                self.held.push_back(String::with_capacity(LOG_PIECE));
                continue;
            }
            let (fits, rest) = text.split_at(end);
            self.held.back_mut().expect("a piece was just ensured").push_str(fits);
            self.bytes += fits.len();
            text = rest;
        }
        while self.bytes > LOG_BATCH_MAX {
            match self.held.pop_front() {
                Some(oldest) => self.bytes -= oldest.len(),
                None => break,
            }
        }
    }

    /// Everything held, as one string, leaving the outbox empty.
    fn collect(&mut self) -> String {
        let mut text = String::with_capacity(self.bytes);
        text.extend(self.held.drain(..));
        self.bytes = 0;
        text
    }

    /// The next batch, if there is text and the last batch was confirmed.
    fn take(&mut self) -> Option<LogBatch> {
        if self.unconfirmed.is_some() || self.held.is_empty() {
            return None;
        }
        self.sent += 1;
        self.unconfirmed = Some(self.sent);
        Some(LogBatch { seq: self.sent, text: self.collect() })
    }

    /// The UI confirmed batch `seq`. Only the batch that is actually out
    /// counts: a late or repeated confirmation of an older one changes
    /// nothing.
    fn confirmed(&mut self, seq: u64) {
        if self.unconfirmed == Some(seq) {
            self.unconfirmed = None;
        }
    }

    /// Whatever is held, confirmed or not (the stream is over).
    fn drain(&mut self) -> Option<LogBatch> {
        if self.held.is_empty() {
            return None;
        }
        self.sent += 1;
        Some(LogBatch { seq: self.sent, text: self.collect() })
    }
}

/// The UI has drawn the batch it was sent; the next one may go.
#[tauri::command]
fn ack_logs(state: State<'_, AppState>, stream_id: u32, seq: u64) {
    if let Some(stream) = state.streams.lock().unwrap().get(&stream_id) {
        stream.ack.batch.store(seq, Ordering::Relaxed);
        stream.ack.changed.notify_one();
    }
}

#[tauri::command]
fn stop_stream(state: State<'_, AppState>, stream_id: u32) {
    if let Some(stream) = state.streams.lock().unwrap().remove(&stream_id) {
        stream.task.abort();
    }
}

#[tauri::command]
fn open_terminal(state: State<'_, AppState>, distro: String, id: String) -> Result<(), String> {
    state.engine.require(&distro)?;
    state.engine.allows(&distro)?;
    wsl::open_terminal(&distro, &id)
}

/// Forwards Docker's event stream to the UI so lists refresh instantly
/// instead of on a timer. Only connects while the engine is known to be up,
/// so it never boots a stopped distro.
///
/// An open stream lets the idle monitor track changes. Status polls still
/// check Docker periodically since a frozen daemon can leave the socket open.
///
/// The watcher runs on its own, with no window needed: as long as the engine
/// is `expected` to be running it reconnects a dropped stream, backing off
/// from 2 s to 60 s. Before each reconnect it checks that the distro is still
/// running (which boots nothing); if the distro is gone, so is the engine,
/// and Pier lets go of it instead of holding a keep-alive for nothing.
async fn watch_events(app: AppHandle, engine: Arc<Engine>) {
    let mut backoff = Backoff::new();
    // The target the failures in `backoff` were counted against.
    let mut watched: Option<engine::Target> = None;
    loop {
        engine.wait_for_events(backoff.retry).await;
        if !engine.expected.load(Ordering::Relaxed) {
            backoff.reset();
            continue;
        }
        // Everything below is for this target. Whatever it finds is only
        // recorded if the engine has not been stopped, or another distro
        // selected, in the meantime.
        let Ok(target) = engine.target() else { continue };
        // Failures are counted per engine: what went wrong with another
        // distro, or with this one before it was stopped or put to sleep,
        // says nothing about the one being tried now.
        if watched.as_ref() != Some(&target) {
            backoff.reset();
            watched = Some(target.clone());
        }
        let d = target.distro.clone();
        if !engine.up.load(Ordering::Relaxed) {
            // Not confirmed since the last drop: never connect to (and so
            // boot) a distro that has stopped.
            match wsl::running().await {
                Ok(running) if running.contains(&d) => {}
                Ok(_) => {
                    eprintln!("events: {d} is no longer running, letting go of the engine");
                    engine.give_up(&target);
                    continue;
                }
                Err(_) => {
                    backoff.slower(); // WSL could not say; ask again later
                    continue;
                }
            }
        }
        // Asked again right before the relay is started: a stop or a switch
        // may have happened while WSL was answering above.
        if !engine.wants_events(&target) || !engine.still(&target) {
            continue;
        }
        // One failure of the stream: back off, and after too many in a row
        // let go of the engine. The distro is up but Docker is not (stopped
        // from inside the distro, say); without this Pier's own keep-alive
        // would hold the distro awake for an engine that is gone.
        // Returns whether that was one too many.
        let failed = |backoff: &mut Backoff| {
            engine.events_lost(&target);
            backoff.failed()
        };
        let reply = match docker::send(&d, Method::GET, "/events", None).await {
            Ok(r) if r.response.status().is_success() => r,
            _ => {
                if failed(&mut backoff) {
                    // Too many in a row. That alone does not mean the engine is
                    // gone: let go only if dockerd really is. If it is still
                    // there (hung, overloaded), keep the distro awake for its
                    // containers and keep trying, slowly.
                    if engine.confirm_down(&target).await {
                        eprintln!("events: Docker in {d} is gone, letting go of the engine");
                    } else {
                        backoff.retry = Backoff::LAST_RETRY;
                    }
                }
                continue;
            }
        };
        if !engine.events_connected(&target) {
            continue; // out of date already: drop the stream, record nothing
        }
        // The failure count is not cleared here. Response headers alone do
        // not make a healthy stream: one that ends again at once is a
        // failure like any other, or Pier would reconnect every 2 s for
        // ever. It is cleared below, once the stream has lasted.
        let connected = Instant::now();
        let mut closed_on_purpose = false;
        let docker::Reply { response, relay: _relay } = reply;
        let mut body = response.into_body();
        let mut pending = Vec::new();
        let mut check = tokio::time::interval(Duration::from_secs(2));
        loop {
            let frame = tokio::select! {
                frame = body.frame() => frame,
                _ = check.tick() => {
                    // Engine stopped or put to sleep, or another distro was selected.
                    if !engine.wants_events(&target) {
                        closed_on_purpose = true;
                        break;
                    }
                    continue;
                }
            };
            let Some(Ok(frame)) = frame else { break };
            let Some(data) = frame.data_ref() else { continue };
            pending.extend_from_slice(data);
            while let Some(nl) = pending.iter().position(|b| *b == b'\n') {
                let line: Vec<u8> = pending.drain(..=nl).collect();
                let Ok(event) = serde_json::from_slice::<Value>(&line) else { continue };
                // Health checks fire exec_* events every few seconds.
                let action = event["Action"].as_str().unwrap_or("");
                if event["Type"] == "container" && !action.starts_with("exec_") {
                    engine.container_event(&target, action);
                }
                if !action.starts_with("exec_") {
                    let _ = app.emit("docker-event", json!({ "type": event["Type"], "action": action, "id": event["Actor"]["ID"] }));
                }
            }
        }
        if backoff.stream_ended(closed_on_purpose, connected.elapsed()) {
            engine.events_lost(&target);
        } else {
            if failed(&mut backoff) {
                // Too many in a row. That alone does not mean the engine is
                // gone: let go only if dockerd really is. If it is still
                // there (hung, overloaded), keep the distro awake for its
                // containers and keep trying, slowly.
                if engine.confirm_down(&target).await {
                    eprintln!("events: Docker in {d} is gone, letting go of the engine");
                } else {
                    backoff.retry = Backoff::LAST_RETRY;
                }
            }
        }
    }
}

/// How the event watcher paces its reconnects.
struct Backoff {
    /// Wait before the next attempt.
    retry: Duration,
    /// Failures in a row.
    failures: u32,
}

impl Backoff {
    const FIRST_RETRY: Duration = Duration::from_secs(2);
    const LAST_RETRY: Duration = Duration::from_secs(60);
    /// Failures in a row (retries 4, 8, 16, 32 s apart: about a minute)
    /// before the engine counts as gone.
    const GIVE_UP_AFTER: u32 = 5;
    /// A stream that lasted this long was a working one.
    const HEALTHY_AFTER: Duration = Duration::from_secs(30);

    fn new() -> Self {
        Self { retry: Self::FIRST_RETRY, failures: 0 }
    }

    fn reset(&mut self) {
        *self = Self::new();
    }

    /// Waits longer next time, without counting a failure.
    fn slower(&mut self) {
        self.retry = (self.retry * 2).min(Self::LAST_RETRY);
    }

    /// Counts a failure. True when it was one too many: give up, start over.
    fn failed(&mut self) -> bool {
        self.failures += 1;
        if self.failures >= Self::GIVE_UP_AFTER {
            self.reset();
            return true;
        }
        self.slower();
        false
    }

    /// A stream that was open has ended. True (and a fresh start) when that
    /// was fine: it was closed on purpose, or it had worked for a while.
    /// False when it ended almost as soon as it began, which is a failure
    /// for the caller to count, however successful its response headers were.
    fn stream_ended(&mut self, on_purpose: bool, lived: Duration) -> bool {
        let fine = on_purpose || lived >= Self::HEALTHY_AFTER;
        if fine {
            self.reset();
        }
        fine
    }
}

/// Ask WebView2 to trim inactive pages without suspending scripts or IPC.
/// Windows delivers a resize on both minimise and restore, including from
/// the taskbar. Losing focus alone should never slow down a visible window.
#[cfg(windows)]
fn track_window_memory(window: &tauri::WebviewWindow) {
    use std::sync::atomic::AtomicBool;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
    };
    use windows_core::Interface;

    let low = AtomicBool::new(false);
    let main = window.clone();
    window.on_window_event(move |event| {
        if !matches!(event, WindowEvent::Resized(_)) {
            return;
        }
        let Ok(minimised) = main.is_minimized() else { return };
        if low.swap(minimised, Ordering::Relaxed) == minimised {
            return;
        }
        let level = if minimised {
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
        } else {
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
        };
        // SAFETY: with_webview runs on the controller's UI thread.
        let _ = main.with_webview(move |view| unsafe {
            let controller = view.controller();
            // Minimising the parent alone can leave the document visible
            // and polling. Visibility changes also pause UI reads and logs.
            let _ = controller.SetIsVisible(!minimised);
            // Older runtimes may lack the memory hint.
            if let Ok(core) = controller.CoreWebView2().and_then(|core| core.cast::<ICoreWebView2_19>()) {
                let _ = core.SetMemoryUsageTargetLevel(level);
            }
        });
    });
}

/// Shows the main window. Closing it destroys it (and its WebView2
/// processes, the bulk of Pier's memory), so it is created again here when
/// it is not there. Only the tray icon, the pipe bridge and the event watcher
/// live for the whole run.
fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        let _ = app.emit("window-visible", true);
        return;
    }
    // Opening the window is a reason to have the engine back.
    let engine = app.state::<AppState>().engine.clone();
    engine.window_opened();
    tauri::async_runtime::spawn(async move {
        if let Ok(distro) = engine.distro() {
            engine.wake(&distro).await;
        }
    });
    let Some(config) = app.config().app.windows.iter().find(|w| w.label == "main") else { return };
    // The page is told which window it is (`window_epoch` as of now, which
    // stays put until this window is destroyed) and says so with every
    // request for a stream, so a request from an earlier window is never
    // taken for one of this window's (`AppState::keep`).
    let number = app.state::<AppState>().window_epoch.load(Ordering::Relaxed);
    let language = app.state::<AppState>().preferred.lock().unwrap().language;
    let locale = json!({ "preference": language, "resolved": language.resolved() });
    let built = tauri::WebviewWindowBuilder::from_config(app, config)
        .map(|b| b.visible(false).initialization_script(format!("window.__PIER_WINDOW__ = {number}; window.__PIER_LANGUAGE__ = {locale};")))
        .and_then(|b| b.build());
    match built {
        Ok(window) => {
            display::prepare(app, &window, (config.width, config.height));
            #[cfg(windows)]
            track_window_memory(&window);
            let _ = window.show();
            let _ = window.set_focus();
        }
        Err(e) => eprintln!("could not open the main window: {e}"),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut exit_code = None;
    tauri::Builder::default()
        // First, so a second launch ends before it sets anything up. Two
        // copies would each run an engine controller with its own keep-alive
        // sessions: one going to sleep while the other still holds the distro
        // up, Stop reaching only one, a second tray icon. The copy already
        // running opens its window instead, unless the launch was the hidden
        // one at sign-in.
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if !args.iter().any(|arg| arg == startup::HIDDEN) {
                show_main(app);
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            let hidden = std::env::args_os().any(|arg| arg == startup::HIDDEN);
            diagnostics::install(app.handle(), hidden);
            // Before anything is started: whatever Pier starts must end with it.
            wsl::end_children_with_pier();
            let config_path = app.path().app_config_dir()?.join("config.json");
            let config: Value = match std::fs::read(&config_path) {
                Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or(Value::Null),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => json!({}),
                Err(_) => Value::Null,
            };
            // A damaged settings file is not a first launch. Require an
            // explicit selection rather than guessing where to send commands.
            let preferred = serde_json::from_value(config.clone())
                .unwrap_or(Preferences { require_choice: true, ..Preferences::default() });

            let engine = Arc::new(Engine::new(None));
            engine.set_keep_running(config["keepRunning"].as_bool().unwrap_or(false));
            app.manage(AppState {
                wizard: provision::Wizard::default(),
                engine: engine.clone(),
                version: Mutex::new(None),
                distros: tokio::sync::Mutex::new(None),
                preferred: Mutex::new(preferred),
                streams: Mutex::new(HashMap::new()),
                next_stream: AtomicU32::new(1),
                window_epoch: AtomicU32::new(0),
                stats: tokio::sync::Mutex::new(None),
                config_path,
                product: app.config().product_name.clone().unwrap_or_else(|| app.package_info().name.clone()),
                updates: update::Cache::default(),
            });

            tauri::async_runtime::spawn(bridge::run(engine.clone()));
            tauri::async_runtime::spawn(watch_events(app.handle().clone(), engine.clone()));
            tauri::async_runtime::spawn(close_idle_stats_link(app.handle().clone()));
            tauri::async_runtime::spawn({
                let engine = engine.clone();
                async move { engine.watch_idle().await }
            });

            // The window is not created by the configuration but here, so that
            // a start at sign-in (`--hidden`) can do without one: just the tray
            // icon and the pipe, until the icon is clicked.
            if hidden {
                engine.window_closed();
                // No window will ask for the status, so ask once here: if the
                // engine is already up it is taken charge of (kept awake,
                // watched, put to sleep when idle). It boots nothing.
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let _ = probe(&handle.state::<AppState>(), false, false).await;
                });
            } else {
                show_main(app.handle());
            }

            tray::install(app)?;
            Ok(())
        })
        // A destroyed window can no longer stop its own log streams, and a
        // quiet container would never make the send fail, so end them here.
        .on_window_event(|window, event| {
            if let WindowEvent::Destroyed = event {
                window.state::<AppState>().window_gone();
            }
        })
        .invoke_handler(tauri::generate_handler![
            diagnostics::recent_sessions,
            provision::create_engine,
            provision::setup_progress,
            status,
            set_distro,
            set_keep_running,
            set_language,
            set_auto_check_updates,
            set_start_on_login,
            engine_start,
            engine_stop,
            docker_api,
            container_stats,
            stream_logs,
            ack_logs,
            stop_stream,
            open_terminal,
            pull_image,
            docker_context,
            cli::setup_windows_cli,
            set_docker_context,
            wsl_memory,
            set_wsl_memory,
            update_check,
            update_install
        ])
        .build(tauri::generate_context!())
        .expect("error while running Pier")
        // Closing the window lets it be destroyed, but Pier (tray icon and
        // bridge) keeps running: only Quit in the tray menu, which passes an
        // exit code, ends the process.
        .run(move |app, event| match event {
            RunEvent::ExitRequested { api, code: None, .. } => api.prevent_exit(),
            RunEvent::ExitRequested { code, .. } => exit_code = code,
            RunEvent::Exit => diagnostics::finish(app, diagnostics::Outcome::Exit { code: exit_code }),
            _ => {}
        });
}
