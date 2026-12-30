<p align="center">
  <img src="src-tauri/icons/128x128.png" width="72" alt="">
</p>

<h1 align="center">Pier</h1>

<p align="center">
  Manage Docker in WSL2 from a Windows desktop app.
</p>

<p align="center">
  <a href="https://github.com/tws9797/pier/releases/latest"><strong>Download for Windows x64</strong></a>
  · <a href="README.zh-CN.md">中文指南</a>
  · <a href="docs/guide.md">User guide</a>
  · <a href="#code-signing-policy">Code signing policy</a>
  · <a href="LICENSE">MIT</a>
</p>

![Pier showing Compose services, resource usage and a search for payments in the API container logs](docs/screenshots/containers.jpg)

*The screenshots use Pier's browser preview with sample data.*

Pier connects to Docker Engine in a WSL2 distribution you choose. Keep using
your existing Docker volumes, Compose projects and CLI. Pier runs in the
Windows tray. You can reuse your WSL environment or create a dedicated one.

- **Find a container.** Filter by name or image, see CPU and memory use,
  and start or stop the matching services in a Compose project.
- **Trace a problem.** Search live logs and inspect ports, mounts and
  networks alongside the list.
- **Manage storage.** Pull public images, review selected images or volumes
  and confirm cleanup before it runs.
- **Connect your tools.** Point the Windows Docker CLI at Pier and switch
  back to your previous context from Settings.

In the 1.0 release candidate you can check and control the engine from
the tray, filter images and volumes with Ctrl+F, measure disk usage on
demand and export loaded logs as plain text. See the [guide](docs/guide.md).

## Get started

Pier targets Windows 11 x64 with WSL 2. Reuse a Docker Engine you already
have or set up a dedicated one on first launch. Starting Pier
at sign-in is **off by default**. Switching the Windows Docker context
doesn't enable it.

Pier follows the Windows display language and app theme by default.
In **Settings (设置)**, use **Language / 语言** to switch between English
and Simplified Chinese, or **Theme** to choose light or dark mode.
The tray menu follows the language you choose.

1. Install the Windows x64 setup file. See the [signing policy](#code-signing-policy).
2. Select an existing WSL 2 distro with Docker Engine, or choose **Set up
   pier-engine** to download and verify Debian 13 slim and install systemd,
   Docker Engine, the Linux CLI, Buildx and Compose. Existing Alpine engines
   keep their data and original startup method. Windows may require approval and a
   restart to install WSL. Allow 2 GiB free for a new disk. After an
   interruption, reopen Pier and resume setup.
3. Check the name in the sidebar. Choose **Start engine** if needed.
4. Open **Containers** and select a row to see its logs. If the list is
   empty, [try a public image](docs/guide.md#pull-your-first-image).

For PowerShell, choose **Set up Windows CLI** in the wizard or Settings.
Pier reuses existing tools and downloads missing ones on demand. Open
a new terminal and try `docker --context pier ps`. Your default context
stays the same unless you explicitly switch it in Settings.

In rc.2, `docker --context pier compose up` can use Windows project
folders directly. Pier translates drive-letter bind sources such as
`C:\work\src` for the selected distro. See [Windows bind mounts](docs/guide.md#windows-bind-mounts).

Closing the window leaves Pier in the tray. To exit, use **Quit** in
the tray menu. [Read the guide](docs/guide.md) for idle behavior, keyboard
shortcuts, cleanup, troubleshooting and uninstall instructions.

## Code signing policy

The [maintainer, tws9797](https://github.com/tws9797), reviews contributions
and approves releases. The in-app updater verifies the downloaded installer
against the public key embedded in Pier before running it. The current
installer has no Windows Authenticode signature. Windows may show
**Unknown publisher** on a manual install.

Use the release page above for normal installs. GitHub Actions produces
unsigned test builds without an update manifest.
[Build and release instructions](docs/releasing.md) explain how to verify
artifacts and configure updates for a fork.

### Privacy and network access

**Zero telemetry.** We collect no user data. Pier never sends us usage
events, device identifiers, crash reports, container information, logs or
environment variables. No account is required. Pier talks to Docker locally
through WSL and saves preferences on your PC.

- **Local diagnostics.** In **Settings → Diagnostics**, review previous
  sessions and copy one record. Pier keeps up to 20 sessions locally.
  [How to read an exit record](docs/guide.md#local-diagnostics).
- **Updates are opt-in.** Automatic checks are off by default, including
  after upgrading from an older version without this setting. In
  **Settings → Updates**, use **Look for updates now** for a one-time check.
  If you enable **Check for updates automatically**, Pier checks immediately
  and whenever you open the window.
  Successful checks are cached in memory for 24 hours. Installation always
  requires your approval. [GitHub](https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement)
  receives normal request information such as your IP address.
- **Other connections.** Pulling an image asks Docker to contact the
  registry. Guide links open in your browser. Microsoft's
  [WebView2 diagnostics](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/data-privacy)
  follow Windows settings independently of Pier.
- **Local access.** The Windows pipe accepts only local clients running as
  your Windows user. They can control Docker in the selected distro through
  a relay running as root. Inspect hides environment values, labels and the
  command until you reveal them. Check logs and raw JSON before sharing.

## Develop

Use Node.js 24 and npm. For the desktop app, also install stable Rust
with the MSVC toolchain and the **Desktop development with C++** workload
in Visual Studio Build Tools.

```powershell
npm ci
npm run dev         # Browser preview with sample data
```

For a real Docker connection, stop the preview and run `npm run tauri dev`
on Windows with WSL2. Check the selected distribution before making changes.

```powershell
npm test
npm run build
cargo test --lib --locked --manifest-path src-tauri/Cargo.toml
```

The Rust tests that require a disposable WSL environment are ignored by
default. See [how Pier works](docs/architecture.md) and the
[build guide](docs/releasing.md) for details.

## License

[MIT](LICENSE). Keep the copyright and permission notice with copies or
substantial portions of Pier. Third-party components retain their own licenses.
