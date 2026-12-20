//! Optional, user-scoped Windows tooling. Package URLs and hashes are fixed at build time.
use crate::{
    context,
    provision::{download, run, system},
    AppState,
};
use std::path::{Path, PathBuf};

struct Tool {
    name: &'static str,
    url: &'static str,
    sha256: &'static str,
    limit: u64,
}

// Upstream docker-cli archive + .sha256, and the release asset digests from
// docker/compose and docker/buildx. The archive contains no daemon.
const DOCKER: Tool = Tool {
    name: "docker",
    url: "https://download.docker.com/win/static/stable/x86_64/docker-cli_29.10.2.zip",
    sha256: "2900a025f479acbfed0ccfe5ef219ada8a8ee166d204e773bafa06c2ccb4a1bf",
    limit: 30_000_000,
};
const PLUGINS: [Tool; 2] = [
    Tool {
        name: "compose",
        url: "https://github.com/docker/compose/releases/download/v5.8.1/docker-compose-windows-x86_64.exe",
        sha256: "7a0e8c884521adfb5dbf7c6250f89172cd7f5cb68ce284c401cc3fe1a116f988",
        limit: 40_000_000,
    },
    Tool {
        name: "buildx",
        url: "https://github.com/docker/buildx/releases/download/v0.39.1/buildx-v0.39.1.windows-amd64.exe",
        sha256: "4a665d2c71f6f87a42313cb8847b8e834e2dfb1626a1b57fcdbaacf41a6c8387",
        limit: 80_000_000,
    },
];

fn dir(key: &str) -> Option<PathBuf> {
    std::env::var_os(key)
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
}

fn managed() -> Option<PathBuf> {
    Some(dir("LOCALAPPDATA")?.join("Programs").join("PierCLI"))
}

fn plugins() -> Result<PathBuf, String> {
    let config = match std::env::var_os("DOCKER_CONFIG") {
        Some(v) if !v.is_empty() => {
            dir("DOCKER_CONFIG").ok_or("DOCKER_CONFIG must be an absolute path.")?
        }
        _ => dir("USERPROFILE")
            .ok_or("USERPROFILE is unavailable")?
            .join(".docker"),
    };
    Ok(config.join("cli-plugins"))
}

// The current desktop process retains its old PATH after installation.
pub(super) fn executable() -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
        .filter(|p| p.is_absolute())
        .chain(managed())
        .map(|p| p.join("docker.exe"))
        .find(|p| p.is_file())
}

fn append_path(old: &str, dir: &str) -> Result<Option<String>, String> {
    if dir.is_empty() || dir.contains(';') || old.contains('\0') {
        return Err("Cannot safely append the Docker CLI directory to PATH.".into());
    }
    let normalized = |s: &str| {
        s.trim()
            .trim_matches('"')
            .trim_end_matches(['\\', '/'])
            .replace('/', "\\")
    };
    if old
        .split(';')
        .any(|p| normalized(p).eq_ignore_ascii_case(&normalized(dir)))
    {
        return Ok(None);
    }
    let sep = if old.is_empty() || old.ends_with(';') {
        ""
    } else {
        ";"
    };
    let new = format!("{old}{sep}{dir}");
    if new.encode_utf16().count() >= 32767 {
        return Err("The user PATH is too long. Shorten it and retry.".into());
    }
    Ok(Some(new))
}

#[cfg(windows)]
fn add_user_path(dir: &Path) -> Result<(), String> {
    use windows_registry::{Type, CURRENT_USER};
    use windows_sys::Win32::UI::WindowsAndMessaging::*;
    let key = CURRENT_USER
        .create("Environment")
        .map_err(|e| e.to_string())?;
    let (old, ty) = match key.get_value("Path") {
        Ok(value) => {
            let ty = value.ty();
            (String::try_from(value).map_err(|e| e.to_string())?, ty)
        }
        Err(e) if e.code().0 as u32 == 0x80070002 => (String::new(), Type::ExpandString),
        Err(e) => return Err(e.to_string()),
    };
    let Some(new) = append_path(&old, dir.to_str().ok_or("Invalid CLI path")?)? else {
        return Ok(());
    };
    match ty {
        Type::String => key.set_string("Path", new),
        Type::ExpandString => key.set_expand_string("Path", new),
        _ => return Err("Unsupported user PATH type.".into()),
    }
    .map_err(|e| e.to_string())?;
    let message: Vec<u16> = "Environment\0".encode_utf16().collect();
    // The NUL-terminated buffer stays live through the synchronous broadcast.
    unsafe {
        SendMessageTimeoutW(
            HWND_BROADCAST,
            WM_SETTINGCHANGE,
            0,
            message.as_ptr() as isize,
            SMTO_ABORTIFHUNG,
            500,
            std::ptr::null_mut(),
        );
    }
    Ok(())
}

async fn install(tool: &Tool, folder: &Path) -> Result<(), String> {
    let docker = tool.name == "docker";
    let file = if docker {
        "docker.exe".into()
    } else {
        format!("docker-{}.exe", tool.name)
    };
    let target = folder.join(&file);
    if target.try_exists().map_err(|e| e.to_string())? {
        return Err(format!(
            "{} already exists. Check this file before retrying.",
            target.display()
        ));
    }
    std::fs::create_dir_all(folder).map_err(|e| e.to_string())?;
    // Same volume, invisible to plugin discovery until verified. A retry only
    // needs the missing components if setup stopped halfway through.
    let tmp = tempfile::tempdir_in(folder).map_err(|e| e.to_string())?;
    let payload = tmp.path().join("download");
    download(tool.url, tool.sha256, &payload, tool.limit)
        .await
        .map_err(|e| format!("{}: {e}", tool.name))?;
    let source = if docker {
        run(
            system("tar.exe")?
                .arg("-xf")
                .arg(&payload)
                .arg("-C")
                .arg(tmp.path())
                .args(["bin/docker.exe", "doc/LICENSE"]),
            60,
        )
        .await?;
        let license = folder.join("LICENSE");
        if !license.exists() {
            publish(&tmp.path().join("doc/LICENSE"), &license)?;
        }
        tmp.path().join("bin/docker.exe")
    } else {
        payload
    };
    publish(&source, &target)
}

fn publish(source: &Path, target: &Path) -> Result<(), String> {
    tempfile::TempPath::try_from_path(source)
        .map_err(|e| e.to_string())?
        .persist_noclobber(target)
        .map_err(|e| e.to_string())
}

async fn configure() -> Result<(), String> {
    if !cfg!(all(windows, target_arch = "x86_64")) {
        return Err("Windows CLI setup requires Windows x64.".into());
    }
    let folder = managed().ok_or("LOCALAPPDATA is unavailable")?;
    if executable().is_none() {
        install(&DOCKER, &folder).await?;
        #[cfg(test)]
        if std::env::var_os("PIER_TEST_INTERRUPT_CLI").is_some() {
            assert_eq!(std::env::var("PIER_RUNNER").as_deref(), Ok("github-hosted"));
            assert_eq!(std::env::var("GITHUB_ACTIONS").as_deref(), Ok("true"));
            std::process::exit(87);
        }
    }
    context::command(&["--version"]).await?;
    #[cfg(windows)]
    if executable().as_deref() == Some(&folder.join("docker.exe")) {
        add_user_path(&folder)?;
    }
    context::ensure().await?;
    for tool in &PLUGINS {
        let args = [tool.name, "version"];
        if context::command(&args).await.is_err() {
            install(tool, &plugins()?).await?;
            context::command(&args).await?;
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn setup_windows_cli(
    state: tauri::State<'_, AppState>,
) -> Result<context::State, String> {
    let _choice = state.wizard.lock()?;
    configure().await?;
    Ok(context::state(&state.context_note()).await)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn path_update_preserves_order_variables_and_original_spelling() {
        let folder = r"C:\用户 Data\PierCLI";
        let old = r"%USERPROFILE%\bin;C:\SDK;";
        let updated = append_path(old, folder).unwrap().unwrap();
        assert_eq!(updated, format!("{old}{folder}"));
        assert_eq!(
            append_path(&updated, r"c:\用户 Data\pierCLI\").unwrap(),
            None
        );
        assert_eq!(append_path("", folder).unwrap().unwrap(), folder);
        assert!(append_path(old, r"C:\bad;other").is_err());
        assert!(append_path(&"a".repeat(32766), folder).is_err());
    }

    #[cfg(windows)]
    #[tokio::test]
    #[ignore = "requires a fresh GitHub-hosted Windows VM with an isolated Docker config"]
    async fn real_windows_cli() {
        use context::command;
        assert_eq!(std::env::var("GITHUB_ACTIONS").as_deref(), Ok("true"));
        assert_eq!(std::env::var("PIER_RUNNER").as_deref(), Ok("github-hosted"));
        let config = dir("RUNNER_TEMP").unwrap().join("Pier test config");
        assert_eq!(dir("DOCKER_CONFIG").unwrap(), config);
        assert!(!config.exists());
        if std::env::var_os("PIER_TEST_INTERRUPT_CLI").is_some() {
            assert!(executable().is_none());
        } else {
            assert_eq!(executable().unwrap(), managed().unwrap().join("docker.exe"));
        }
        let path = || {
            windows_registry::CURRENT_USER
                .open("Environment")
                .unwrap()
                .get_string("Path")
                .unwrap_or_default()
        };
        let old = path();
        let folder = managed().unwrap();
        let expected = append_path(&old, folder.to_str().unwrap())
            .unwrap()
            .unwrap();
        configure().await.unwrap();
        assert_eq!(path(), expected);
        assert_eq!(executable().unwrap(), folder.join("docker.exe"));
        let version = command(&["--version"]).await.unwrap();
        assert!(version.contains("29.10.2"), "{version}");
        println!("Verified new Windows CLI: {version}");
        let mut files = vec![executable().unwrap()];
        for (tool, wanted) in PLUGINS.iter().zip(["5.8.1", "0.39.1"]) {
            let file = plugins().unwrap().join(format!("docker-{}.exe", tool.name));
            if !file.exists() {
                // A system plugin was reused. Also exercise the fresh plugin
                // download path in this disposable profile.
                println!(
                    "Reused system plugin {}, testing user installation too",
                    tool.name
                );
                install(tool, &plugins().unwrap()).await.unwrap();
            }
            let version = command(&[tool.name, "version"]).await.unwrap();
            assert!(version.contains(wanted), "{version}");
            println!("Verified Windows plugin: {version}");
            files.push(file);
        }
        let timestamps = || {
            files
                .iter()
                .map(|p| p.metadata().unwrap().modified().unwrap())
                .collect::<Vec<_>>()
        };
        let original = timestamps();
        configure().await.unwrap();
        assert_eq!(timestamps(), original);
        assert_eq!(path(), expected);
        assert_eq!(command(&["context", "show"]).await.unwrap(), "default");
        let note = config.join("previous");
        context::use_pier(&note).await.unwrap();
        assert_eq!(command(&["context", "show"]).await.unwrap(), "pier");
        context::leave(&note).await.unwrap();
        assert_eq!(command(&["context", "show"]).await.unwrap(), "default");
        let other = "npipe:////./pipe/other-test";
        command(&[
            "context",
            "update",
            "pier",
            "--docker",
            &format!("host={other}"),
        ])
        .await
        .unwrap();
        assert!(configure()
            .await
            .unwrap_err()
            .contains("already points elsewhere"));
        assert!(context::use_pier(&note).await.is_err());
        assert_eq!(
            command(&[
                "context",
                "inspect",
                "pier",
                "--format",
                "{{.Endpoints.docker.Host}}"
            ])
            .await
            .unwrap(),
            other
        );
        command(&["context", "rm", "pier"]).await.unwrap();
        configure().await.unwrap();
        assert_eq!(command(&["context", "show"]).await.unwrap(), "default");
        println!(
            "Verified idempotent user PATH, CLI reuse, opt-in switch, restore and conflict refusal"
        );
    }

    #[test]
    fn never_overwrite_a_concurrent_install() {
        let dir = tempfile::tempdir().unwrap();
        let existing = dir.path().join("existing.exe");
        let download = dir.path().join("download");
        std::fs::write(&existing, "original").unwrap();
        std::fs::write(&download, "other").unwrap();
        assert!(publish(&download, &existing).is_err());
        assert_eq!(std::fs::read_to_string(existing).unwrap(), "original");
    }
}
