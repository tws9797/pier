# How Pier works

```
React UI   ── invoke ────────────► Rust core ── WSL relay ── /var/run/docker.sock
                                      ▲
docker.exe ── \\.\pipe\pier_docker ─────┘
```

- `src-tauri/src/provision.rs` and `provision-debian.sh` handle new installs. The
  target, Debian archive URL and SHA-256 are fixed in the app. Only WSL installation
  can request elevation. Before import, an atomic pending marker records
  the random suffix of the new disk directory. A matching physical path
  allows recovery if Pier exited before saving the WSL ID. Before package
  setup the marker is bound to that registration ID as well. Setup never
  unregisters a distribution. An old ID-only marker
  resumes Alpine using `provision.sh`. Debian setup lets the guest stop
  naturally, then checks that systemd runs as PID 1 before starting Docker.
  No global WSL shutdown is needed. Older Alpine engines keep their service script.
- `src-tauri/src/wsl.rs`: listing distros,
  starting/stopping dockerd, the socket relay, the keep-alive process.
- `src-tauri/src/docker.rs`: HTTP/1.1 client for the Docker Engine API that
  runs over the relay's stdin/stdout.
- `src-tauri/src/bridge.rs`: named pipe so Windows-side tools can use the
  engine.
- `src-tauri/src/lib.rs`: Tauri commands, tray icon, Docker event forwarding.
- `src/`: the UI. `api.ts` is the only file that talks to the backend;
  `docker_api` is a generic pass-through, so most new features need no Rust.

Things worth knowing:

- Status polling never boots a stopped distro. Starting the engine, or a
  Windows tool connecting to the pipe, does. The exception is an engine you
  stopped yourself (Stop, or "shut down distro"): until it is started again
  the pipe closes connections unanswered, so an IDE probing in the background
  cannot bring the distro back.
- While the engine is in use Pier holds a `sleep infinity` session open,
  because WSL shuts a distro down soon after its last session ends. "In use"
  means the window is open, a Windows tool is connected to the pipe, or a
  container is running. After 5 minutes with none of those (`PIER_IDLE_SECS`
  overrides it) Pier lets go of the session and the event stream, so WSL can
  shut the distro down; your own sessions in that distro are left alone. The
  next pipe connection, or opening the window, starts the engine again. The
  rule lives in `src-tauri/src/engine.rs`. "Keep the engine running when
  nothing is using it" in Settings turns this off; the choice is saved in
  `config.json` as `keepRunning`.
- During a cold wake, the start command holds WSL open until the keep-alive
  session can take over. With Unix-socket netcat and `timeout`, the command
  also tries Docker's `/_ping` in that first session. An inconclusive reply
  or a missing tool falls back to the regular relay within the same 60 s
  startup budget. Once Docker answers, Pier signals the event watcher.
  Reconnecting a dropped stream still uses backoff. CLI requests can go
  through as soon as Docker is ready, independently of the event stream.
- Container starts and exits reset the idle clock, even if a short job runs
  entirely between checks. Pier checks every 30 seconds by default. At the
  deadline it asks Docker to confirm a cached zero before releasing anything.
  A failed count, a count still in progress or a newer container event keeps
  the hold in place. The next check can try again.
- Pier never stops Docker by itself. Only Stop in the window (and "Stop
  engine and shut down distro") does. Going to sleep lets go of Pier's own
  WSL session and event stream and nothing else, because Pier cannot see
  Docker being used from inside the distro: a `docker build` or `docker
  pull` typed into a shell there is neither a container nor a pipe
  connection, it can connect at any moment, and stopping dockerd would cut
  it off.

  When memory comes back is therefore up to WSL, which shuts a distro down
  once nothing in it holds it open:
  - With systemd, that happens by itself shortly after Pier lets go
    (services, dockerd included, do not hold a distro open), unless you
    have a shell or a task of your own in the distro.
  - Without systemd, dockerd is an ordinary process and does hold the
    distro open. WSL can reclaim some cache while Docker runs. Press Stop
    to let the distro exit once any other sessions have ended.
- Ending a `wsl.exe` also ends its `wslhost.exe` helper (`Session` in
  wsl.rs). WSL starts that helper to keep a console-less session open if
  wsl.exe goes away; left behind, it holds the distro up for ever. Pier's
  own process is in a job object, so its children end with it even on a
  crash.
- The Windows pipe uses Hyper on both ends of one HTTP/1 session. Only
  `POST /containers/create` (also with an API version prefix) buffers a
  request body, up to 8 MiB and 30 seconds. Uploads and responses stream.
  An HTTP 101 switch hands both read-ahead buffers back to the raw relay.
- `bridge/mounts.rs` changes just the Windows source strings in
  `HostConfig.Binds` and bind-type `HostConfig.Mounts`. Each create that
  needs translation sends its distinct paths over stdin to one temporary
  WSL process in the connection's distro. It runs `wslpath` on each path.
  A five-second timeout or incomplete output rejects the whole create.
  There is no persistent helper, global mount table or cross-distro cache.
- The Windows pipe prefers `docker system dial-stdio` inside the distro.
  Docker can close its output while the client still has stdin open.
  The relay must forward that EOF so `docker exec` and `docker run` can
  return. OpenBSD `nc -N` can keep waiting for stdin in this case.
- For piped input to `docker exec -i` and `docker run -i`, the Windows
  CLI signals the end of stdin with a zero-length message on a message-type
  pipe. Pier closes the WSL relay's stdin and continues forwarding output
  until Docker finishes or the client disconnects.
- UI requests try `nc` with Unix socket support (netcat-openbsd), then
  `socat`, `docker system dial-stdio`, and finally `python3`. The pipe
  uses the same fallback order when the Docker CLI is absent.
- Which distro the window shows and which distros Pier keeps awake are
  separate. Selecting another distro does not let go of the previous one if
  its engine was up and it may have containers running: it stays held in the
  background and is checked every 5 minutes, and let go once nothing runs
  there. Stopping it from Pier lets go of it at once.
- An open event stream can outlive a responsive Docker daemon. While the
  window is visible, status polls reuse a successful answer for up to 15
  seconds, then check `/version` with a 3-second timeout. A missed check
  forces the next poll to ask again. After three consecutive misses or five
  failed event reconnects Pier checks for `dockerd` and releases its hold
  only if the process is gone. If an engine stops answering status probes,
  Pier shows **Unresponsive** and keeps the last lists read-only until the
  engine answers again.
- Closing the window destroys it and its WebView2 processes; the tray icon,
  the bridge and the event watcher keep running in the Rust process. Clicking
  the tray icon creates the window again. Quit from the tray menu.
- The relay runs as root in the distro. Each local pipe instance grants
  access to the process user's Windows SID and rejects remote clients.
  Clients running as that user have full control of Docker.
- "Use Pier for docker commands" in Settings runs `docker context create
  pier` and `docker context use pier` for you (`src-tauri/src/context.rs`).
  The context in use before is remembered (in `docker-context` next to
  `config.json`) and is what "Stop using Pier" goes back to. A context with
  a conflicting endpoint is never repointed.
- `src-tauri/src/cli.rs` handles the optional Windows CLI setup. It checks
  PATH first, verifies missing downloads before publishing each file without
  replacement, and appends only the managed CLI folder to the user PATH.
  Creating the context and selecting it are separate operations.
- "Memory limit" in Settings is the `memory` line under `[wsl2]` in
  `%UserProfile%\.wslconfig` (`src-tauri/src/wslconfig.rs`). It is WSL's
  setting for all distros together. Clearing it restores the WSL default.
  Pier edits the memory entries and preserves the other settings. WSL reads
  the file on its next VM startup. Pier never shuts down WSL to apply it.
  On the RC branch, CI uses a disposable Windows runner to compare Linux
  `MemTotal` before and after VM restarts at 2 GB, 4 GB and the default.
- Updates (`src-tauri/src/update.rs`): checks are manual unless the user
  enables `autoCheckUpdates` in Settings. The UI and backend both require
  that preference for automatic checks. Pier shows a dot on Settings when
  `latest.json` names a newer version. See the [code signing policy](../README.md#code-signing-policy)
  for how Pier checks for updates and verifies installers.
  Versions before 0.1.6 do not look for updates, and 0.1.6 finds one but
  cannot install it (its installer was killed along with Pier's other child
  processes, which is why `update.rs` starts the installer itself, outside the job), so
  anything before 0.1.7 has to be upgraded by hand once.
- "Pull image" pulls public images only: no registry credentials are sent.
  Stopping the request (Cancel, or closing the window) makes Docker abandon
  the pull.

## Limitations

- Pulling from a private registry or building an image in the UI
- Stop does not stop containerd (about 75 MB with no containers, for as
  long as the distro stays up).
- `name.pier.local` domains with HTTPS
