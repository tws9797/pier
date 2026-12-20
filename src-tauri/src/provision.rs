//! First-run setup. The webview supplies no package, URL, path or distro name.
use crate::{docker, wsl, AppState};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tokio::process::Command;

const NAME: &str = "pier-engine";
const ROOTFS: &str = "https://raw.githubusercontent.com/debuerreotype/docker-debian-artifacts/487d9833dca11a746bb161bf9c7d7277a17c41b3/trixie/slim/oci/blobs/rootfs.tar.gz";
const SHA256: &str = "95e67d9a68c49a4851abf3fb57c4ce47e2062edebb16dd0a4bd711b40f37a13b";
const CONFLICT: &str =
    "A different pier-engine or data directory already exists. No files were replaced.";
const BUSY: &str = "Engine setup or selection is already in progress.";

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    phase: &'static str,
    running: bool,
    error: Option<String>,
}

#[derive(Default)]
pub struct Wizard {
    choice: tokio::sync::Mutex<()>,
    progress: Mutex<Progress>,
}

impl Wizard {
    pub fn lock(&self) -> Result<tokio::sync::MutexGuard<'_, ()>, String> {
        self.choice.try_lock().map_err(|_| BUSY.into())
    }

    fn step(&self, phase: &'static str) {
        *self.progress.lock().unwrap() = Progress {
            phase,
            running: true,
            error: None,
        };
    }
}

#[tauri::command]
pub fn setup_progress(state: tauri::State<'_, AppState>) -> Progress {
    state.wizard.progress.lock().unwrap().clone()
}

#[tauri::command]
pub async fn create_engine(state: tauri::State<'_, AppState>) -> Result<(), String> {
    let local = std::env::var_os("LOCALAPPDATA").ok_or("LOCALAPPDATA is unavailable")?;
    // Keep the disk outside both the NSIS directory and the app's removable settings.
    setup(&state, &PathBuf::from(local).join("dev.pier.engine")).await
}

pub(super) async fn setup(state: &AppState, root: &Path) -> Result<(), String> {
    let wizard = &state.wizard;
    let _choice = wizard.lock()?;
    if state.preferred.lock().unwrap().distro.is_some() || state.engine.target().is_ok() {
        return Err("An engine is already selected. Nothing was changed.".into());
    }
    wizard.step("wsl");
    let result = prepare(state, root).await;
    let mut progress = wizard.progress.lock().unwrap();
    progress.running = false;
    progress.error = result.as_ref().err().cloned();
    result
}

fn system(tool: &str) -> Result<Command, String> {
    let dir = std::env::var_os("SystemRoot").ok_or("SystemRoot is unavailable")?;
    let mut cmd = Command::new(PathBuf::from(dir).join("System32").join(tool));
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);
    Ok(cmd)
}

async fn run(cmd: &mut Command, seconds: u64) -> Result<String, String> {
    let out = tokio::time::timeout(Duration::from_secs(seconds), wsl::output(cmd))
        .await
        .map_err(|_| "The operation timed out. Check the network and retry.")?
        .map_err(|e| e.to_string())?;
    if out.status.success() {
        return Ok(wsl::decode(&out.stdout));
    }
    let bytes = if out.stderr.is_empty() {
        &out.stdout
    } else {
        &out.stderr
    };
    let detail = wsl::decode(bytes);
    Err(if detail.trim().is_empty() {
        out.status.to_string()
    } else {
        detail.trim().chars().take(600).collect()
    })
}

fn has_version(output: &str) -> bool {
    output.split_whitespace().any(|part| {
        let mut components = part.split('.');
        (0..3).all(|_| components.next().is_some_and(|n| n.parse::<u32>().is_ok()))
    })
}

async fn ensure_wsl(wizard: &Wizard) -> Result<bool, String> {
    if run(system("wsl.exe")?.arg("--version"), 15)
        .await
        .is_ok_and(|v| has_version(&v))
    {
        return Ok(true);
    }
    wizard.step("installWsl");
    #[cfg(test)]
    println!("Requesting WSL installation without a default distribution");
    // Only this fixed OS operation requests elevation. Import and Docker setup
    // must run under the signed-in account, even if another admin approves UAC.
    let script = r#"$ErrorActionPreference='Stop'
$p = Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\wsl.exe') -ArgumentList '--install --no-distribution --web-download' -Verb RunAs -WindowStyle Hidden -PassThru
$p.WaitForExit()
if ($p.ExitCode -eq 3010) { Write-Output 'restart' }
elseif ($p.ExitCode -ne 0) { throw "WSL setup returned $($p.ExitCode)" }"#;
    let reply = run(
        system(r"WindowsPowerShell\v1.0\powershell.exe")?.args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            script,
        ]),
        900,
    )
    .await?;
    if reply.trim() == "restart" {
        return Ok(false);
    }
    Ok(run(system("wsl.exe")?.arg("--version"), 15)
        .await
        .is_ok_and(|v| has_version(&v)))
}

struct Registration {
    id: String,
    path: PathBuf,
}

// A name alone is not proof of ownership. On retry check both the original
// registration and its physical directory before any root command is run.
#[cfg(windows)]
fn registration() -> Result<Option<Registration>, String> {
    let key = match windows_registry::CURRENT_USER
        .open(r"Software\Microsoft\Windows\CurrentVersion\Lxss")
    {
        Ok(key) => key,
        Err(e) if e.code().0 as u32 == 0x80070002 => return Ok(None),
        Err(e) => return Err(e.to_string()),
    };
    for id in key.keys().map_err(|e| e.to_string())? {
        if !id.starts_with('{') {
            continue;
        }
        let entry = key.open(&id).map_err(|e| e.to_string())?;
        let Ok(name) = entry.get_string("DistributionName") else {
            continue;
        };
        if name.eq_ignore_ascii_case(NAME) {
            if entry.get_u32("Version") != Ok(2) {
                return Err(CONFLICT.into());
            }
            let path = entry.get_string("BasePath").map_err(|_| CONFLICT)?;
            return Ok(Some(Registration {
                id,
                path: path.into(),
            }));
        }
    }
    Ok(None)
}

#[cfg(not(windows))]
fn registration() -> Result<Option<Registration>, String> {
    Err("Managed engines require Windows x64.".into())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Base {
    Debian,
    Alpine,
}

fn pending(root: &Path, entry: &Registration) -> Option<Base> {
    let expected = std::fs::canonicalize(root.join("wsl")).ok()?;
    if std::fs::canonicalize(&entry.path).ok()? != expected {
        return None;
    }
    let marker = std::fs::read_to_string(root.join("pending")).ok()?;
    // Previous builds wrote only the registration ID. Resume those imports
    // with their original package manager, even across an app upgrade.
    if marker == entry.id {
        Some(Base::Alpine)
    } else if marker.strip_prefix("debian-13:") == Some(entry.id.as_str()) {
        Some(Base::Debian)
    } else {
        None
    }
}

pub(super) fn check_selection(name: &str) -> Result<(), String> {
    if !name.eq_ignore_ascii_case(NAME) {
        return Ok(());
    }
    let Some(local) = std::env::var_os("LOCALAPPDATA") else {
        return Ok(());
    };
    let root = PathBuf::from(local).join("dev.pier.engine");
    if root.join("pending").exists()
        && registration()?.is_some_and(|entry| pending(&root, &entry).is_some())
    {
        return Err("Finish setting up pier-engine with Retry setup before selecting it.".into());
    }
    Ok(())
}

fn verify_archive(mut input: impl std::io::Read) -> Result<(), String> {
    let mut digest = Sha256::new();
    std::io::copy(&mut input, &mut digest).map_err(|e| e.to_string())?;
    if format!("{:x}", digest.finalize()) != SHA256 {
        return Err("The Debian download did not match its expected SHA-256.".into());
    }
    Ok(())
}

async fn import(wizard: &Wizard, root: &Path) -> Result<Base, String> {
    let disk = root.join("wsl");
    let marker = root.join("pending");
    if let Some(entry) = registration()? {
        return pending(root, &entry).ok_or_else(|| CONFLICT.to_owned());
    }
    if marker.try_exists().map_err(|e| e.to_string())?
        || disk.try_exists().map_err(|e| e.to_string())?
    {
        return Err(CONFLICT.into());
    }

    wizard.step("download");
    let temp = tempfile::tempdir().map_err(|e| e.to_string())?;
    let archive = temp.path().join("debian.tar.gz");
    run(
        system("curl.exe")?
            .args([
                "--disable",
                "--fail",
                "--silent",
                "--show-error",
                "--proto",
                "=https",
                "--retry",
                "2",
                "--connect-timeout",
                "20",
                "--max-time",
                "240",
                "--max-filesize",
                "40000000",
                ROOTFS,
                "--output",
            ])
            .arg(&archive),
        760,
    )
    .await?;
    verify_archive(std::fs::File::open(&archive).map_err(|e| e.to_string())?)?;

    wizard.step("import");
    std::fs::create_dir_all(root).map_err(|e| e.to_string())?;
    // Never unregister, overwrite or reset a user's distro, even after a
    // failed import. WSL rejects a name that raced us during the download.
    if registration()?.is_some() || disk.exists() {
        return Err(CONFLICT.into());
    }
    run(
        wsl::wsl()
            .args(["--import", NAME])
            .arg(&disk)
            .arg(&archive)
            .args(["--version", "2"]),
        180,
    )
    .await?;
    let entry = registration()?.ok_or(CONFLICT)?;
    if std::fs::canonicalize(&disk).map_err(|_| CONFLICT)?
        != std::fs::canonicalize(&entry.path).map_err(|_| CONFLICT)?
    {
        return Err(CONFLICT.into());
    }
    std::fs::write(marker, format!("debian-13:{}", entry.id)).map_err(|e| e.to_string())?;
    Ok(Base::Debian)
}

async fn prepare(state: &AppState, root: &Path) -> Result<(), String> {
    let wizard = &state.wizard;
    if !ensure_wsl(wizard).await? {
        wizard.step("restart");
        return Ok(());
    }
    let base = import(wizard, root).await?;
    let verify_owner = || match registration()? {
        Some(entry) if pending(root, &entry) == Some(base) => Ok(()),
        _ => Err(CONFLICT.to_owned()),
    };
    verify_owner()?;
    wizard.step("packages");
    let script = match base {
        Base::Debian => include_str!("provision-debian.sh"),
        Base::Alpine => include_str!("provision.sh"),
    }
    .replace("\r\n", "\n");
    let result = tokio::time::timeout(Duration::from_secs(900), wsl::run_root(NAME, &script))
        .await
        .map_err(|_| "Package installation timed out.")?
        .map_err(|e| {
            let start = e.char_indices().nth_back(1200).map_or(0, |(i, _)| i);
            e[start..].to_owned()
        })?;
    if base == Base::Debian && result.lines().last() != Some("systemd") {
        // WSL reads wsl.conf at the next distro boot. Let the installation
        // shell drain naturally. Never shut down WSL or kill a user's shell.
        wizard.step("systemd");
        tokio::time::timeout(Duration::from_secs(60), async {
            while wsl::running().await?.iter().any(|d| d == NAME) {
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
            Ok::<_, String>(())
        })
        .await
        .map_err(|_| "Close any terminals in pier-engine and retry to start systemd.")??;
    }
    verify_owner()?;
    wizard.step("verify");
    tokio::time::timeout(Duration::from_secs(90), async {
        if base == Base::Debian {
            wsl::run_root(NAME, r#"test "$(cat /proc/1/comm)" = systemd || {
                echo "systemd did not start in pier-engine. Check your WSL version and try again." >&2
                exit 1
            }"#).await?;
        }
        wsl::start_engine(NAME).await?;
        if !docker::ping(NAME).await {
            return Err("Docker did not respond inside pier-engine.".to_string());
        }
        Ok(())
    })
    .await
    .map_err(|_| "Docker startup timed out.")??;

    let _hold = wsl::keepalive(NAME).ok_or("Could not keep pier-engine running.")?;
    let mut cache = state.distros.lock().await;
    let list = wsl::distros().await?;
    verify_owner()?;
    state.engine.scan_finished();
    state.choose(NAME.into(), &list.usable)?;
    *cache = Some((Instant::now(), list));
    state.engine.seen_running(&state.engine.target()?);
    // Without a pending marker, future installs can only reuse this disk.
    let _ = std::fs::remove_file(root.join("pending"));
    wizard.step("ready");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_original_pending_import_can_resume() {
        let base = tempfile::tempdir().unwrap();
        let root = base.path();
        let disk = root.join("wsl");
        std::fs::create_dir(&disk).unwrap();
        let mut entry = Registration {
            id: "original".into(),
            path: disk.clone(),
        };
        assert_eq!(pending(root, &entry), None);
        std::fs::write(root.join("pending"), "original").unwrap();
        assert_eq!(pending(root, &entry), Some(Base::Alpine));
        std::fs::write(root.join("pending"), "unknown:original").unwrap();
        assert_eq!(pending(root, &entry), None);
        std::fs::write(root.join("pending"), "debian-13:original").unwrap();
        assert_eq!(pending(root, &entry), Some(Base::Debian));
        entry.path = root.into();
        assert_eq!(pending(root, &entry), None);
        entry.path = disk;
        entry.id = "replacement".into();
        assert_eq!(pending(root, &entry), None);
    }

    #[test]
    fn an_unexpected_rootfs_is_rejected_before_import() {
        assert!(verify_archive(&b"not a Debian release"[..]).is_err());
        assert!(verify_archive(&[][..]).is_err());
    }

    #[test]
    fn distinguish_localized_wsl_versions_from_an_inbox_launcher_prompt() {
        assert!(has_version("WSL 版本: 3.0.5.0\r\n"));
        assert!(has_version("WSL version: 2.3.24.0"));
        assert!(!has_version(
            "Windows Subsystem for Linux must be updated. Run wsl --install."
        ));
        assert!(!has_version("WSL 2"));
    }
}
