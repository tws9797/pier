<p align="center">
  <img src="docs/pier.png" width="96" height="96" alt="">
</p>

<h1 align="center">Pier</h1>

<p align="center">
  受 <a href="https://orbstack.dev/">OrbStack</a> 启发，为 Windows 打造的轻量级 Docker Desktop 替代方案。
</p>

<p align="center">
  <a href="https://github.com/tws9797/pier/releases/latest"><strong>下载 Windows x64 安装包</strong></a>
  · <a href="docs/guide.zh-CN.md">使用指南</a>
  · <a href="README.md">English</a>
  · <a href="LICENSE">MIT</a>
</p>

Pier 直接连接 WSL2 里的 Docker Engine。你可以在 Windows 上启停容器、搜索实时日志、管理镜像和数据卷，无需迁移数据。

![Pier 按 Compose 项目显示容器和实时日志，截图使用示例数据](docs/screenshots/containers.jpg)

## 快速上手

如果还没装好环境，先在 [WSL2](https://learn.microsoft.com/zh-cn/windows/wsl/install) 里安装 [Docker Engine](https://docs.docker.com/engine/install/)。
打开 Pier，在 **Settings → WSL distro** 里选择对应的发行版。如果引擎还没运行，点击 **Start engine**。

安装包暂未签名，Windows 可能显示「未知发布者」。Pier 会单独验证应用内更新的签名。

[签名说明](README.md#code-signing-policy) · [隐私与网络访问](docs/guide.md#privacy-and-network-access) · [工作原理](docs/architecture.md) · [构建与发布](docs/releasing.md)
