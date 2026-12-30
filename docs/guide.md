# Using Pier

[Download for Windows x64](https://github.com/tws9797/pier/releases/latest) · [中文指南](../README.zh-CN.md) · [Code signing policy](../README.md#code-signing-policy)

## Choose a language and theme

Open **Settings (设置)**, even if WSL is unavailable. **Language / 语言**
defaults to the Windows display language. Chinese locales use Simplified
Chinese, and other locales use English. Selecting **English** or **简体中文**
changes the window and tray menu immediately. Docker names, commands,
logs and raw JSON stay in their original form.

**Theme (主题)** follows Windows app colors by default. Choose **Light**
or **Dark** to override it. Pier remembers both preferences when you
reopen the window. Select **System default (跟随系统)** on either control
to restore automatic selection for that setting.

## Choose an engine

Install Pier on Windows 11 x64. On first launch, choose one of the following.

- **Use an existing engine** checks the selected WSL 2 distro for Docker Engine.
  This can start the distro. Pier does not install packages in it. If Docker
  is missing, follow the [Engine guide](https://docs.docker.com/engine/install/)
  or choose the separate environment. WSL 1 and Docker Desktop's internal
  distributions are excluded.
- **Set up pier-engine** downloads and verifies Debian 13 slim from the
  [Debian image builds](https://github.com/debuerreotype/docker-debian-artifacts).
  It installs systemd, Docker Engine, the Linux CLI, Buildx and Compose in a
  new WSL 2 distro. Allow access to GitHub, Debian mirrors and Docker's
  Debian repository. If [WSL](https://learn.microsoft.com/windows/wsl/install) is missing,
  approve the Windows administrator prompt. You may need to enable hardware
  virtualization and restart Windows. Reopen Pier and continue setup.
  Pier does not reboot your computer or register a login task. Close shells
  inside the new distro if setup is waiting for it to exit and enable systemd.

Once the sidebar shows **Running**, try `wsl -d pier-engine -- docker ps` for
the dedicated engine. Windows CLI installation and context selection remain
separate. You can change the target in **Settings → WSL distro**.

Allow at least 2 GiB free for a new disk. If setup is interrupted, reopen
Pier and choose **Resume pier-engine setup** or retry. Pier identifies the
new import by its unique folder, then checks both the registration ID and
folder on subsequent retries. A name conflict stops setup. A partial disk
without a registration is left untouched and a retry uses a fresh folder.
Reuse a working `pier-engine` after reinstalling Pier. The disk under
`%LOCALAPPDATA%\dev.pier.engine` survives uninstall.
Back up your data before any manual removal. Distros may share network ports.

Existing Alpine installations keep their engine, images and volumes. Pier
does not convert an existing disk. New Debian engines run Docker on demand.
When Pier releases its connections, WSL can stop the distro once its other
sessions end. Other distros can still keep the shared VM running. On older
Alpine installations, use **Stop engine** to let the distro exit.

Linux package updates are separate from Pier updates. Save work and stop
workloads first. Check `wsl -d pier-engine -- cat /etc/os-release` and use
the matching command, then restart the engine.

- Debian 13 uses `wsl -d pier-engine -u root -- sh -c "apt-get update && apt-get upgrade"`.
- Older Alpine installations use `wsl -d pier-engine -u root -- apk upgrade --update-cache`.

Each distribution has its own containers, images and volumes. Switching
distributions changes where Pier and clients connected to its pipe send
commands. The previous engine can keep running. If your selected distro
disappears, Pier stops accepting new Docker connections until you explicitly
select a distro, even if the same name reappears.

## Pull your first image

1. In **Images**, select **Pull image** and enter `alpine:3.21`. Choose
   **Pull**. Pier can pull public images without registry credentials.
2. You can visit another page while it downloads. Return to **Images** to
   see progress. The original distribution receives the image even if
   you switch away. Keep the window open until the pull finishes.
3. After the image appears, select **Dismiss**. To retry after a failure,
   correct the name in the same field and choose **Pull** again.

Pulling downloads an image. To create a container, use Docker in the same
distribution. For a short example, run this in its Linux shell with a
Docker account that can access the local engine.

```sh
docker run --rm alpine:3.21 sh -c 'echo "Hello from Pier" && sleep 120'
```

In **Containers**, filter by `alpine` and select the new row to find
`Hello from Pier` in **Logs**. Docker removes this example container
when it exits after two minutes. The downloaded image remains.

## Follow a service

Select a row to see **Logs**. Use **Inspect** to check the image, ports,
mounted volumes, networks, environment and raw Docker metadata. Treat logs,
environment variables and raw JSON as sensitive when sharing screenshots.

![Sample MySQL container with the Inspect panel docked to the right, showing its data volume](screenshots/inspect.jpg)

| To do this | Use |
| --- | --- |
| Move between navigation, page controls and the open details panel | F6 or Shift+F6 |
| Filter by container name or image | Ctrl+F with the panel closed |
| Filter images or volumes | Ctrl+F on the corresponding page |
| Select a visible image or volume | Space on a row, Shift+Space for a range |
| Navigate the filtered list | Down from the filter, then Up, Down, Home or End |
| Toggle a row's panel | Enter or Space on the row |
| Switch between Logs and Inspect | Left or Right on a tab, or Home and End |
| Resize the details panel | Shift+Tab from the selected tab to the divider, then use the arrow keys. Home and End go to the limits. Enter resets the size. |
| Search a log | Ctrl+F with Logs open |
| Move to the previous or next match | Enter or Shift+Enter in the search box |
| Clear a search or dismiss a confirmation | Esc |

New windows open on the display under the pointer. When a window no longer
fits the destination screen, Pier uses its available area, excluding the taskbar.
Use the panel's split icon to move it to the side or bottom. A narrow window
temporarily moves a side panel below the list. Widen the window to restore it.
Drag the divider or use the keyboard to resize it.

A Compose group's start and stop buttons affect the
matching rows while a filter is active. Clear the filter to target the
whole project.

On **Images** or **Volumes**, filtering removes hidden items from the
selection and hides **Remove unused**. Choose **Disk usage** to measure
all resources on the selected engine, including those outside the filter.
Use **Largest first** to sort and **Refresh usage** to update the snapshot.
There is no background scan. A dash means that the size is unknown.
Shared layers can make the space recovered differ from the estimate.
An unused volume may still contain important data.

In **Logs**, **Copy logs** copies the selection inside the log or all
loaded text if nothing is selected. **Save loaded logs** downloads the
loaded portion as plain text. Older history may have been trimmed.
Review the file for sensitive data before sharing it.

## Use Pier from the tray

Right-click the icon for the selected distro and engine state. **Check
status** requests a fresh check without waking a sleeping engine. **Start
engine** starts Docker in the selected distro. **Stop engine** asks for
confirmation even if no active containers were found. It leaves the WSL
distro itself alone. A change of target cancels the pending action.

Minimizing asks WebView2 to reduce its working set. Closing the window
releases the webview and keeps the tray and Windows Docker pipe available.

In the same window, Pier remembers the filter, open panel and log search
separately for each distro. Restarting Docker or switching back restores
the panel only when the original container ID still exists. A replacement
container with the same name will not open automatically. A hidden Inspect
value must be revealed again. Closing the window clears the session.

If a log or details request fails, choose **Retry logs** or **Retry inspect**
in the panel. Reconnecting requests a fresh log tail. If WSL cannot answer
a refresh, check the last known distro and use **Try again** before making
changes. Finish or cancel active image pulls before installing a Pier update.

## Use the Windows Docker CLI

Pier starts at Windows sign-in **only if you enable** **Settings → Start
when I sign in to Windows**. This opens the tray and checks which engine is
running. It doesn't start Docker. Switching the CLI context, connecting
to Docker and checking for updates leave the sign-in preference alone.

**Set up Windows CLI** in the wizard or Settings is optional. It reuses
working tools and downloads missing components for Windows x64 from Docker
and GitHub. Each download is verified with a pinned SHA-256. A new CLI
goes into `%LOCALAPPDATA%\Programs\PierCLI` on your user PATH. Compose
and Buildx go into `cli-plugins` under `DOCKER_CONFIG` or `%USERPROFILE%\.docker`.
Retrying keeps files already installed. These tools remain after uninstall
and are updated separately from Pier.

Open a new PowerShell window after setup and run `docker --context pier ps`.
This named context leaves the current default alone. If a context named
`pier` points elsewhere, resolve the name conflict before retrying.

If you already have `docker.exe` on PATH, you can check the bridge from
PowerShell for one command without changing the current context.

```powershell
docker --host npipe:////./pipe/pier_docker ps
```

To make that connection the default, select **Settings → Use Pier for
docker commands**. This changes the Windows Docker context for other
terminals and tools too. **Stop using Pier for docker commands** restores
the previous context, or `default` if that context is gone.

## Avoid losing work

- **Close the window** to leave Pier in the tray. An active pull in the
  window will be cancelled. Click the tray icon to reopen.
- **Stop engine** may interrupt containers or Docker commands. Pier asks
  for confirmation when it detects activity or cannot verify that Docker
  is idle. Check your WSL terminals too. Pier cannot see every job launched
  inside Linux.
- **Stop engine and shut down distro** ends every process in the named
  distribution, including shells and editors. Save your work first.
- **Memory limit** changes the shared WSL2 virtual machine limit for
  all distributions. The change takes effect the next time that VM starts.
- **Delete** removes the selected items after confirmation. To cancel,
  press Esc before the second click. **Remove unused** applies to the
  entire selected engine. Even a named volume may contain important data
  after its container has been removed. Back up data before cleanup.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| No WSL 2 distro found | Install a WSL2 distribution and choose **Refresh distros**. |
| Could not check WSL | Run `wsl --list --verbose` in PowerShell. Once it works, choose **Try again**. |
| Windows cannot find the `pier_docker` pipe | Open Pier, then check `docker context show` and the selected distro. If Docker is stopped, choose **Start engine**. Closing the window keeps the pipe available. **Quit** closes it. |
| First command is slow after sleep | When the distro has stopped naturally, time `wsl -d <distro> -u root --exec true` in PowerShell. This starts the distro. If it also takes several seconds, check for a systemd user session warning and review `journalctl -b -u user@0.service` inside that distro. |
| Unresponsive | Docker stopped answering status checks. Containers may still be working. Pier keeps the last lists read-only and retries automatically. Stopping the engine may interrupt those containers. |
| Engine will not start | Check the distribution name, that Docker Engine is installed there, and that the local Docker socket is available. See [relay options](architecture.md). |
| Containers are missing | Clear the filter, check the sidebar distribution and compare the Windows CLI's `docker context show` with Settings. |
| A volume is in use | Check **Inspect → Mounts** for stopped containers as well as running ones. |
| Memory stays allocated | Close unused WSL shells. See [idle behavior](architecture.md) before stopping an engine. |
| Saved memory limit seems unchanged | Settings shows the saved value. WSL 2 reads it on the next VM start. In a running distro, check `grep MemTotal /proc/meminfo`. Linux reserves some memory, so the value is slightly lower than the limit. |
| Update fails | Leave the current install in place and download the latest setup file from the release page. Versions before 0.1.7 require one manual upgrade. |

## Windows bind mounts

From rc.2, run `docker --context pier compose up` in the Windows project
directory. Compose expands a source like `./src` into an absolute path and
Pier translates it for the selected distro. For a read-only example with a
local Alpine image, run this in PowerShell from a folder containing `src`.

```powershell
docker --context pier run --rm -v "${PWD}\src:/app:ro" alpine:3.21 ls /app
```

Both `-v` and `--mount type=bind` accept absolute drive paths. If translation
fails, check that the drive is mounted and run `wslpath -au 'C:\work\src'`
inside the selected distro with your actual path. Leave
`COMPOSE_CONVERT_WINDOWS_PATHS` unset. Paths like `/c/work` are passed through
as Linux paths. UNC shares and paths into other WSL distros aren't translated.

## Local diagnostics

If Pier disappeared, reopen it and go to **Settings → Diagnostics**.
The most recent problem is selected first. Choose a session by its start
time and use **Copy session details** to copy just that record. Review it
before sharing. Pier never uploads it.

- **Rust panic** identifies a failure in the desktop backend. When available,
  the record includes the source filename, line, column and thread type.
  It omits panic text, full paths, command lines and Docker data.
- **No exit record** means the next launch found an unfinished session.
  **Last seen** is an estimate from a once-per-minute timestamp. A forced
  stop, power loss, crash or failed write can all leave this gap.
- **Exit** shows the exit code when available. Closing the window keeps Pier
  in the tray. **Quit** ends the session. Starting an update installer is
  recorded separately and does not guarantee the installation succeeded.

If the window cannot open, look in
`%LOCALAPPDATA%\dev.pier.app\diagnostics`. The newest entry in
`sessions.json` comes first. It keeps up to 20 sessions including the current
one, with times in Unix milliseconds. The timestamp of `last-seen` tracks
the running session. An unreadable JSON history is set aside as
`sessions.invalid` when possible. To clear these files, quit Pier from the
tray and delete the diagnostics folder. The next launch starts a new history.

## Uninstall

If you enabled the Windows CLI integration, restore your previous context
in Settings first. Undo any shared WSL memory limit you no longer want.
Quit Pier from the tray, then remove **Pier** in **Windows Settings →
Apps → Installed apps**. Your WSL distributions and Docker data are managed
separately.
