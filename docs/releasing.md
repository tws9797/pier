# Building Pier for Windows

[Code signing policy](../README.md#code-signing-policy) · [CI runs](https://github.com/tws9797/pier/actions/workflows/ci.yml) · [Release candidate notes](releases/1.0.0-rc.2.md)

## Release candidate

The rc.2 push workflow also runs the real first-run backend on a fresh
GitHub-hosted Windows Server VM with virtualization enabled and no configured
distros. The workflow removes the preinstalled WSL runtime on that VM only.
It hides the runner's docker.exe from PATH and uses an isolated Docker
config. The VM exits the test process twice, once before PATH publication
and once after WSL import. Fresh processes must finish setup with the
same CLI file, registration and disk, keeping login startup off and the
default context unchanged. It checks Debian 13, systemd and on-demand activation,
exercises reuse and collision protection, and runs the Windows Docker CLI
suite against a local image. The guest and its VM must exit naturally,
and the next Windows CLI command must wake the engine. The idle threshold
is reduced to five seconds for this check. A commit with `[engine-bench]`
also exercises the old Alpine upgrade path and the two-distro comparison.
Do not run
`scripts/test-first-run.ps1` on a workstation. A clean Windows install
without WSL still needs a manual check for elevation and restart.

Features are frozen for 1.0.0-rc.2. Keep release candidates off the
stable channel. Never mark one as latest or replace the stable update
manifest. The local release script builds and signs a candidate without
printing a stable publication command.

Use PowerShell 7, Node.js 24, stable Rust for Windows x64 MSVC and Visual
Studio Build Tools with the C++ desktop workload. Run commands at the
repository root. Keep release keys outside the checkout.

## Test a change

```powershell
npm ci
npm test
npm run build
cargo test --lib --locked --manifest-path src-tauri/Cargo.toml
```

To review the production UI with sample data, run
`npm run preview -- --host 127.0.0.1`. Test these transitions before packaging.

1. Filter a Compose project to one service, stop the matching services,
   clear the filter and verify the other rows remain unchanged.
2. Open **Inspect**. Choose **Stop engine**, cancel with Esc and verify
   the same details remain open. Repeat with a search in **Logs**.
3. Pull an image, cancel, retry and navigate away. Check the result on
   return. Switching distributions must keep the image on the original engine.
4. Change a selection after arming bulk deletion. The confirmation must
   reset. A volume attached to a stopped container must survive deletion.
5. Check an idle stop, a busy stop and a full distribution shutdown.
   Confirm the distribution name and check the cancel path first.
6. In the browser preview, append `?setup=unavailable` to check WSL failure
   and **Try again**, or `?setup=empty` for WSL 1 and **Refresh distros**.
   Both actions should find two distros and require a choice. With
   `?setup=removed`, confirm the CLI integration cannot be enabled until
   you choose a target. With `?setup=missing`, try starting Debian, check
   the persistent error, then switch to Ubuntu from the same page.
7. In **Inspect**, reveal an environment value, then a label. Only the
   label value should remain visible. Show raw JSON, switch to Settings
   and return. The JSON and all values should be hidden again.
8. In **Settings → Updates**, confirm automatic checks start off. Check
   once and verify the switch stays off. Reload the preview, enable the
   switch and confirm the sample update appears without installing it.
9. Filter to one Compose service, search Logs, open Inspect and restart
   the sample engine. Check the filter and action scope, tab and search.
   Switch to Debian and back. Check the other distro has its own view.
10. Append `?fault=once` in preview to fail the first log, Inspect,
    manual distro refresh and update check. Retry each without closing
    the panel. Start an image pull and verify the update install button
    stays disabled until the pull finishes or is cancelled. Leave Settings
    during a simulated install and return to verify progress.

The preview simulates the engine, Windows CLI settings and updates. Before
shipping a bridge change, run the Windows Docker CLI against the bridge
built from this checkout. Choose a running WSL distribution with Docker
Engine, a local Alpine image and a Windows CLI with Compose. Keep the
Windows temp directory on a drive mounted in that distro. Substitute
their names below.

```powershell
$env:PIER_TEST_DISTRO = "Ubuntu"
$env:PIER_TEST_IMAGE = "alpine:3.21"
cargo test --lib --locked --manifest-path src-tauri/Cargo.toml bridge::real_docker_bridge -- --ignored --nocapture
```

This uses a separate named pipe and leaves the installed Pier and Docker
context alone. The tests create temporary containers with networking disabled
and never pull images. They check file and directory binds, a temporary named
volume, repeated Compose starts, archive transfers, attached commands, piped
stdin, output after EOF and exit codes.
Running `node --test tests/bridge.test.mjs` with
`PIER_TEST_IMAGE` set tests the installed Pier instead.
For the WSL command timeout and state tests, use a running disposable
distro with `pgrep` and keep `PIER_TEST_DISTRO` set.

```powershell
cargo test --lib --locked --manifest-path src-tauri/Cargo.toml wsl::tests:: -- --ignored --test-threads=1
```

For a cold wake, choose a **stopped disposable** WSL 2 distribution with
Docker Engine, `timeout` and `netcat-openbsd`. This test starts its Docker
service, checks that the first WSL command confirms readiness, then opens
the event stream. It releases its sessions without stopping Docker or WSL.

```powershell
$env:PIER_TEST_WAKE_DISTRO = "Pier-Wake-Test"
cargo test --lib --locked --manifest-path src-tauri/Cargo.toml engine::tests::real_cold_wake -- --ignored --exact --nocapture
```

Compare repeated runs after the distro stops naturally. Record Docker
readiness and event stream times separately. If a cold launch is unusually
slow, time a first `wsl.exe -d <name> -u root --exec true` from the same
stopped state. A systemd user session warning can indicate a delay before
any Pier code runs inside Linux. The WSL memory test runs separately on
the disposable CI runner.

Use a disposable Windows environment for installer, upgrade, tray, shell
and uninstall tests. Check that closing to the tray and reopening leaves
one app instance and that the previous Docker context can be restored.
For a clean install and an upgrade from a version without update preferences,
verify opening the window makes no update request. Opt in, restart Pier,
then opt out and restart again. Confirm the choice persists each time.
Check that `docker ps` and `docker compose ls` work through the Pier context
under the same Windows user.

## Build a test installer

Pull requests run the tests. Pushes to `main`, pushes of `v*` tags and
manual runs of **Actions → CI → Run workflow** also build the Windows x64
NSIS installer after the tests pass. A tag must match the application
version. The workflow has read-only repository access and never publishes a
release. It needs no updater keys or signing service credentials.

On a fresh GitHub-hosted Windows runner, `scripts/test-installer.ps1` installs
the candidate, checks the installed executable and license against the build,
and uninstalls it. It verifies the SHA-256 of the public 0.1.12 installer,
installs it, adds sample user settings and upgrades in silent update mode.
It checks the saved configuration, previous context record and sign-in entry
before testing default uninstall. Windows process and connection events
are counted for 20 seconds per launch. The 0.1.12 update check must produce
traffic. The candidate must make no direct outbound connections on clean
launch, after upgrade or at tray startup. WebView2 and other child process
counts are reported separately. This does not install a live update or
require a running Docker engine.

Both `test/0.3.0` and `test/1.0.0-rc.2` build the 0.2.0 baseline from
commit `fb201fe` to check that an update opt-in and a missing target
survive the upgrade. The RC branch also builds 0.3.0 from `be6e1fd` and
1.0.0-rc.1 from `1ef8385` and upgrades each using the updater's restart
arguments. The rc.1 case includes the saved language preference. Verify the
window reopens, a second launch returns to the same instance and user
settings survive. This exercises the installer without downloading an
unpublished update.

Download the **Pier-windows-x64-unsigned-…** artifact from the matching
commit's run within 14 days. Extract it, then compare the hash of the
installer with the entry in `SHA256SUMS`. This checks file integrity.
Check the workflow run and commit separately to establish provenance.

To reproduce the packaging step locally after installing dependencies, run

```powershell
./scripts/build-candidate.ps1
Get-Content ./src-tauri/target/candidate/SHA256SUMS
Get-FileHash ./src-tauri/target/candidate/*.exe -Algorithm SHA256
```

The candidate directory contains the setup executable, a checksum and the
MIT license. The test build uses a separate Cargo target path so it cannot
replace the installer prepared by the local release script. Keep test
installers out of GitHub Releases.

## Prepare an update locally

1. Confirm the release commit passed CI. Align the versions in
   `package.json`, `package-lock.json`, `src-tauri/Cargo.toml`,
   `src-tauri/Cargo.lock` and `src-tauri/tauri.conf.json`.
2. Use the original updater private key at `%USERPROFILE%\.tauri\pier.key`
   or specify its file path in `PIER_SIGNING_KEY`. Only the corresponding
   public key belongs in `tauri.conf.json`. A fork should set its own
   updater endpoint, keys, app identifier and repository before distribution.
3. Run `./scripts/release.ps1`. It builds and signs for the Tauri updater
   locally. Nothing is uploaded. Review the printed SHA-256 and the release
   URL in `src-tauri/target/release/bundle/nsis/latest.json`.
4. Check a clean install and an upgrade from the previous version on an
   isolated Windows machine. Confirm the version in Settings and verify
   the update signature against the embedded public key.
5. For a stable version only, when the maintainer approves publication, prepare a draft GitHub release
   for the tested commit with tag `v<version>`. Attach the **matching**
   `Pier_<version>_x64-setup.exe` and `latest.json` from the same build.
   The manifest embeds the detached `.sig`. Review the release notes,
   download links and signing policy before making it the latest release.

An unsigned CI installer cannot be substituted for the signed updater
payload. Any change to the final executable requires a fresh updater
signature and manifest. For a bad release, prepare a higher, corrected
version instead of replacing files under an existing tag.

## Optional Windows publisher signing

Pier currently uses updater signatures only. Before applying for
[SignPath Foundation](https://signpath.org/apply), review the
[eligibility requirements](https://signpath.org/terms). Prepare links to the
public MIT source, an existing Windows release, a successful build and
the project's signing and privacy policies. Confirm multi-factor
authentication and identify the author, reviewer and signing approver.

If approved, document the provider and certificate attribution on the
project and release pages. Configure the [GitHub build integration](https://docs.signpath.io/trusted-build-systems/github)
to verify the source commit, product name and version, with manual approval
for every signing request. Apply Windows signatures to the app and finished
installer **before** producing the Tauri update signature for the final
installer bytes. Verify both signatures before publishing.
