<p align="center">
  <img src="docs/pier.png" width="96" height="96" alt="">
</p>

<h1 align="center">Pier</h1>

<p align="center">
  A lightweight Docker Desktop alternative for Windows, inspired by <a href="https://orbstack.dev/">OrbStack</a>.
</p>

<p align="center">
  <a href="https://github.com/tws9797/pier/releases/latest"><strong>Download for Windows x64</strong></a>
  · <a href="docs/guide.md">User guide</a>
  · <a href="README.zh-CN.md">中文</a>
  · <a href="LICENSE">MIT</a>
</p>

Pier connects to Docker Engine in your WSL2 distro. Start and stop containers,
search live logs, and manage images and volumes without moving your data.

![Pier showing Compose services and live container logs with sample data](docs/screenshots/containers.jpg)

## Get started

Install [Docker Engine](https://docs.docker.com/engine/install/) in [WSL2](https://learn.microsoft.com/windows/wsl/install) if you haven't already.
Open Pier, select your distro under **Settings → WSL distro**, then choose **Start engine** if needed.

## Code signing policy

The [maintainer](https://github.com/tws9797) reviews contributions and approves releases.
The installer is unsigned, so Windows may show **Unknown publisher**.
Pier verifies in-app updates using its embedded public key.

[Privacy and network access](docs/guide.md#privacy-and-network-access) · [Architecture](docs/architecture.md) · [Build and release](docs/releasing.md)
