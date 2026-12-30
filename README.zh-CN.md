# Pier

在 Windows 上管理 WSL2 里的 Docker。Pier 直接连接你选定的 Linux 发行版，沿用里面的镜像、容器和数据卷。

[下载 Windows x64 安装包](https://github.com/tws9797/pier/releases/latest) · [English](README.md) · [签名说明](README.md#code-signing-policy) · [MIT 许可证](LICENSE)

![Pier 按 Compose 项目分组显示容器，底部在 API 日志中搜索 payments](docs/screenshots/containers.jpg)

*截图来自 Pier 的浏览器预览，使用示例数据。*

## 语言和主题

Pier 默认跟随 Windows 显示语言。中文系统使用简体中文，其他系统使用英文。打开 **设置（Settings）→ 语言 / Language**，可以随时切换简体中文和英文，托盘菜单也会同步切换。**主题** 可选跟随系统、浅色或深色。两项设置都会保留，切换时无需重启 Docker。

## 窗口与键盘

新窗口会在鼠标所在的显示器上打开，避开任务栏。窗口变窄时，右侧详情面板会临时移到底部，拉宽后自动回到右侧。

- 按 **F6** 或 **Shift+F6** 在导航栏、当前页面和已打开的面板之间切换。
- 按 **Ctrl+F** 筛选，按 **↓** 进入列表。容器行按 **Enter** 打开面板，镜像和数据卷按 **空格** 选择，按 **Shift+空格** 连选。
- 在面板标签上用左右方向键切换日志与详情。按 **Shift+Tab** 移到分隔条，用方向键调整大小，**Home** 和 **End** 调到最小或最大，**Enter** 恢复默认尺寸。

## 第一次使用

1. 在 Windows 11 x64 上安装 `Pier_<版本号>_x64-setup.exe`。目前安装包没有 Windows 发布者签名，系统可能显示「未知发布者」。应用内更新会另外验证下载文件的签名。
2. 首次启动时选择一种方式。**复用现有环境** 会检查你选定的 WSL 2 发行版中是否已安装 Docker Engine。**一键配置 pier-engine** 会联网下载并校验精简版 Debian 13，在独立的 WSL 2 磁盘中安装 systemd、Docker Engine、Linux CLI、Buildx 和 Compose。两种方式都不会开启登录启动或切换 Windows Docker 上下文。
3. 缺少 WSL 时，请批准 Windows 的管理员提示。若提示重启，请保存工作，重启电脑后重新打开 Pier 继续配置。已有 Docker 环境的用户升级时保留原选择。检查左下角名称，需要时点 **启动引擎**。看到 **运行中** 和 Docker 版本号就连上了。

   刚装好发行版时，点 **刷新发行版** 重新检测，无需重开 Pier。WSL 1 和 Docker Desktop 的内部发行版不能用作目标。若之前选中的发行版消失，Pier 会暂停接受新的 Docker 连接。即便同名发行版重新出现，也需要你再次选择。日常切换可用 **设置 → WSL 发行版**，切换会影响通过 Pier 连接的 Windows 工具。
4. 进入 **容器**，按名称或镜像筛选，点击一行打开日志。筛选时，项目旁的启停按钮只影响匹配的容器。

## 试跑一个容器

在 **镜像 → 拉取镜像** 输入 `alpine:3.21`，点击 **拉取**。可以切换页面查看其他内容，拉取会在原发行版继续。关闭窗口会取消拉取。当前仅支持公开镜像。

拉取完成后，在同一发行版内能访问 Docker 的 Linux 终端运行下面的命令。

```sh
docker run --rm alpine:3.21 sh -c 'echo "Hello from Pier" && sleep 120'
```

回到 **容器**，搜索 `alpine` 并打开容器，能在 **日志** 看到 `Hello from Pier`。两分钟后 Docker 自动删除这个示例容器，镜像会保留。

## 排查问题

侧栏显示 **无响应** 表示 Docker 连续多次没有响应，容器可能仍在运行。Pier 会保留上次读取的列表，暂停列表操作并自动重试。此时停止引擎可能中断正在运行的任务。

同一窗口中，Pier 会为每个发行版分别记住筛选条件、容器详情页和日志查找词。切回发行版或重启引擎后，只有原容器 ID 仍存在时才恢复面板。离开详情页后需要重新展开隐藏值。关闭窗口会清除这些查看记录。

读取失败时点 **重新加载日志** 或 **重新加载详情** 原地重试。WSL 无响应时，先核对上次的目标，点 **重试** 重新检测。安装更新前，请等待镜像拉取完成或在镜像页取消拉取。

- **日志** 按 Ctrl+F 搜索，Enter 跳到上一处，Shift+Enter 跳到下一处。点分栏图标可将面板移到底部或右侧。
- **详情** 查看端口、数据卷挂载、网络和环境变量。分享截图前请检查日志、环境变量及原始 JSON 中是否包含密钥。
- **数据卷** 中的数据卷无法删除时，检查已停止容器的 **详情 → 挂载**。停止容器仍会保留挂载关系。**清理未使用项** 可能删除含有业务数据的命名卷，请先备份。

![在右侧详情面板查看 MySQL 容器的数据卷、端口和网络](docs/screenshots/inspect.jpg)

## 从 Windows 连接 Docker

独立环境的磁盘保存在 `%LOCALAPPDATA%\dev.pier.engine\wsl`，卸载 Pier 后保留。重装时选 **复用现有环境**，不要注销有数据的发行版。安装软件包时网络中断，可以重试。遇到同名发行版或遗留磁盘，Pier 不会覆盖。不同 WSL 发行版可能共享网络，请避免端口冲突。

已有 Alpine 环境保留原有引擎和数据，升级时不会迁移。新建的 Debian 环境按需启动 Docker，关闭窗口且没有运行中的容器和连接后，Pier 默认等待 5 分钟再释放连接。没有其他会话时，WSL 可以关闭发行版。其他发行版仍在使用 WSL 时，共享虚拟机可能继续运行。旧版 Alpine 环境可能需要手动停止 Docker 才能退出。

引擎运行时，可以在 PowerShell 运行 `wsl -d pier-engine -- docker ps` 或 `wsl -d pier-engine -- docker compose version`。首次向导和设置页都提供 **一键配置 Windows CLI**。点击后复用已有工具，按需下载并校验 Docker CLI、Compose 和 Buildx。新装的 CLI 会加入用户 PATH，在新开的 PowerShell 里运行 `docker --context pier ps` 即可。默认上下文保持不变。

新建磁盘至少需要 2 GiB 剩余空间。安装中断后重新打开 Pier，点击 **继续配置 pier-engine**。导入成功的磁盘会先核对路径和注册信息。同名冲突时停止配置，未注册的残留磁盘会保留。Linux 软件包需单独维护，参见[升级说明](docs/guide.md#choose-an-engine)。

**默认不随 Windows 登录启动。** 选择 Pier 作为 Docker 上下文也不会开启自启动。只有你主动勾选 **设置 → 登录 Windows 时启动 Pier**，Pier 才会在登录时进入托盘。取消勾选即可关闭。

右键托盘图标可以查看上次已知的引擎状态。**检查状态** 不会唤醒休眠的引擎。**停止引擎** 会先确认目标发行版和可能受影响的工作，只停止 Docker。

在 **镜像** 和 **数据卷** 中按 Ctrl+F 筛选，方向键移动，空格选择，Shift+空格连续选择。筛选会取消隐藏项的勾选。点击 **磁盘占用** 才会计算整个引擎的占用，可按大小排序。可回收量为估算值，未使用的卷也可能存有重要数据。

**日志** 中可以复制选中的文字，或保存当前已加载的纯文本日志。较早的记录可能已被截断，分享前请检查敏感信息。

如果重启后提示找不到 `pier_docker`，先打开 Pier，用 `docker context show` 核对当前上下文。若引擎显示已停止，确认发行版后点击 **启动引擎**。关闭窗口会保留托盘和管道，选择 **退出 Pier** 才会退出。

如果 Windows 已有 `docker.exe`，可在 PowerShell 里只针对一次查询指定 Pier，保留当前 Docker 上下文。

```powershell
docker --host npipe:////./pipe/pier_docker ps
```

**设置 → 通过 Pier 运行 docker 命令** 会改变 Windows Docker CLI 的默认上下文，也会影响其他使用它的终端和工具。点击 **恢复原来的 Docker 上下文** 可切回原上下文。如果原上下文已被删除，会回到 `default`。

### 从 Windows 挂载文件和目录

从 rc.2 起，在项目目录运行 `docker --context pier compose up` 时，可以沿用 `./src:/app:ro`。Windows 版 Compose 先将相对路径展开为盘符路径，Pier 再通过当前发行版的 `wslpath` 转换挂载源。`docker run -v` 和 `--mount` 也支持盘符绝对路径。容器内路径、读写权限和命名卷保持不变。

如果转换失败，请检查目标发行版能否执行 `wslpath -au 'C:\work\src'`，将示例路径换成实际目录。请保留 Compose 的默认路径处理方式。开启 `COMPOSE_CONVERT_WINDOWS_PATHS` 后可能得到 `/c/...`，Pier 会将它当作普通 Linux 路径。暂不转换 UNC 路径和跨发行版挂载。

## 隐私与网络访问

**零遥测。** 我们不收集任何用户数据。Pier 不向我们发送使用记录、设备标识、崩溃报告、容器信息、日志或环境变量。无需注册账号。Pier 通过 WSL 在本机与 Docker 通信，偏好设置保存在你的电脑上。

- **本机诊断。** 在 **设置 → 诊断** 查看并复制单次运行记录。Pier 在本机保留最近 20 次运行（含本次）。若上次没有留下退出记录，下次启动时会显示最后检测到的存活时间。强制结束、断电或写入失败都可能导致记录缺失，不能据此断定崩溃。[诊断说明](docs/guide.md#local-diagnostics)。
- **自动检查更新默认关闭**，从没有这项设置的旧版本升级时也一样。在 **设置 → 更新** 点 **立即检查更新** 可手动检查一次。勾选 **自动检查更新** 后，Pier 会在开启时和打开窗口时检查更新。成功结果在内存中缓存 24 小时，安装仍需你确认。[GitHub](https://docs.github.com/zh/site-policy/privacy-policies/github-general-privacy-statement) 会收到 IP 地址等常规请求信息。
- **其他联网行为**包括由 Docker 拉取镜像时访问镜像仓库，以及用浏览器打开你点击的指南链接。微软的 [WebView2 诊断数据](https://learn.microsoft.com/zh-cn/microsoft-edge/webview2/concepts/data-privacy) 由 Windows 设置管理，独立于 Pier。
- **本地权限**方面，Windows 命名管道仅允许以当前 Windows 用户身份运行的本机客户端连接。它们可通过以 root 身份运行的中继控制所选发行版中的 Docker。详情页默认隐藏环境变量值、标签值和启动命令。分享日志或原始 JSON 前，请先检查敏感信息。

## 停止与卸载

| 操作 | 影响 |
| --- | --- |
| 关闭窗口 | Pier 留在托盘，点击托盘图标可重新打开。 |
| 停止引擎 | 空闲时直接停止。检测到活动或无法确认状态时会二次确认。请同时检查 WSL 终端里的任务。 |
| 停止引擎并关闭发行版 | 结束目标发行版内的全部进程，包括编辑器和终端。请先保存工作。 |
| 内存上限 | 显示所有 WSL2 发行版共用的已保存上限，在虚拟机下次启动时生效。选择「WSL 默认值」可恢复默认设置。 |

卸载前，先在 Pier 设置里恢复 Docker 上下文，按需还原 WSL 内存上限。然后从托盘选择 **退出 Pier**，到 Windows「设置 → 应用 → 已安装的应用」卸载 Pier。

## 开发与许可

安装 Node.js 24 后运行 `npm ci` 和 `npm run dev`，可用示例数据预览界面。桌面版还需要 Rust 和 Visual Studio 的 C++ 桌面开发工具。详见[构建与发布](docs/releasing.md)和[工作原理](docs/architecture.md)。

Pier 使用 [MIT 许可证](LICENSE)。允许商用和修改，分发副本或实质性部分时须保留版权及许可声明。
