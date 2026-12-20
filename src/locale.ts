export type Language = "en" | "zh";
export type Preference = "system" | Language;
export type Theme = "system" | "light" | "dark";

export function preference(value: unknown): Preference {
  return value === "zh" || value === "en" ? value : "system";
}

export function resolveLanguage(choice: Preference, system: string): Language {
  return choice === "system" ? (/^zh(?:[-_]|$)/i.test(system) ? "zh" : "en") : choice;
}

export function theme(value: unknown): Theme {
  return value === "dark" || value === "light" ? value : "system";
}

export function resolveTheme(choice: Theme, light: boolean) {
  return choice === "system" ? (light ? "light" : "dark") : choice;
}

// Keep unknown engine/OS diagnostics intact for troubleshooting.
const errors = new Map([
  ["wsl.exe did not answer in time", "wsl.exe 响应超时。"],
  ["The WSL distro list changed. Refresh and try again.", "WSL 发行版列表已变化，请刷新后重试。"],
  ["Could not refresh the WSL distro list.", "无法刷新 WSL 发行版列表。"],
  ["Could not read WSL versions. Run wsl --list --verbose.", "无法读取 WSL 版本，请运行 wsl --list --verbose。"],
  ["No WSL distro selected", "尚未选择 WSL 发行版。"],
  ["No such distro", "找不到该发行版。"],
  ["The selected distro changed", "所选发行版已变更。"],
  ["Docker Engine is not installed in this distro", "此发行版尚未安装 Docker Engine。"],
  ["Docker engine is not reachable", "无法连接 Docker 引擎。"],
  ["Docker did not answer in time", "Docker 响应超时。"],
  ["Invalid container id", "容器 ID 无效。"],
  ["Automatic update checks are disabled", "自动检查更新已关闭。"],
  ["Docker was started but is not answering yet", "Docker 已启动，暂时还没有响应。"],
  ["Docker did not return container details.", "Docker 未返回容器详情。"],
  ["Docker could not open the log stream.", "Docker 无法打开日志流。"],
  ["No such container", "找不到该容器。"],
  ["Container is running", "容器正在运行。"],
  ["conflict: image is being used by a container", "仍有容器使用此镜像，无法删除。"],
  ["conflict: volume is being used by a container", "仍有容器使用此数据卷，无法删除。"],
  ["The pier context already points elsewhere. Rename it in Docker before retrying.", "已有同名 pier 上下文指向其他引擎。请先在 Docker 中将其重命名。"],
  ["The Docker context changed. Reopen Settings and check the current context.", "Docker 上下文已更改。请重新打开设置，确认当前环境。"],
  ["DOCKER_CONTEXT or DOCKER_HOST overrides the selected context. Check your environment.", "请先检查环境变量 DOCKER_CONTEXT 或 DOCKER_HOST，它会覆盖所选上下文。"],
  ["WSL installation was cancelled. Retry when you are ready to approve it.", "WSL 安装已取消。准备好授权后可重试。"],
  ["Free at least 2 GiB on the pier-engine drive and retry.", "请在 pier-engine 所在磁盘上腾出至少 2 GiB 空间后重试。"],
  ["A different pier-engine or data directory already exists. No files were replaced.", "检测到其他 pier-engine 或数据目录，未覆盖任何文件。"],
  ["Finish setting up pier-engine with Retry setup before selecting it.", "请先在独立环境中重试配置，完成后再选择 pier-engine。"],
  ["Type an image name, for example nginx:alpine", "请输入镜像名称，例如 nginx:alpine。"],
  ["The pull was interrupted", "镜像拉取已中断。"],
  ["Could not reach the update service.", "无法连接更新服务。"],
  ["An update is already being installed", "正在安装更新。"],
  ["The available version changed. Check for updates again before installing.", "可用版本已变化，请重新检查更新后安装。"],
  ["There is no newer version to install", "没有可安装的新版本。"],
  ["That is not an amount of memory this PC has", "此内存上限超出了当前电脑的可用范围。"],
]);

export function displayError(message: string, zh: boolean) {
  if (!zh) return message;
  if (message.startsWith("Could not run wsl.exe: ")) return message.replace("Could not run wsl.exe: ", "无法运行 wsl.exe，");
  if (message.startsWith("Could not open a terminal: ")) return message.replace("Could not open a terminal: ", "无法打开终端，");
  const bulk = /^(\d+) of (\d+) (failed|could not be deleted): ([\s\S]+)$/.exec(message);
  if (!bulk) return errors.get(message) ?? message;
  const [, failed, total, action, reason] = bulk;
  return `共 ${total} 项，${failed} 项${action === "failed" ? "操作失败" : "无法删除"}。${errors.get(reason) ?? reason}`;
}

export function pullResult(text: string, zh: boolean) {
  if (!zh) return text;
  return text.replace(/^Downloaded newer image for /, "已下载新镜像 ")
    .replace(/^Image is up to date for /, "镜像已是最新版本 ");
}

const states = new Map([
  ["created", "已创建"], ["running", "运行中"], ["restarting", "正在重启"], ["paused", "已暂停"],
  ["exited", "已退出"], ["dead", "已失效"], ["removing", "正在删除"], ["healthy", "健康"],
  ["unhealthy", "不健康"], ["starting", "启动中"], ["health: starting", "健康检查中"],
]);

// Translate only known status values. Never rewrite a command, log or arbitrary Docker output.
export function displayState(text: string, zh: boolean): string {
  if (!zh || !text) return text;
  return states.get(text.toLowerCase()) ?? text;
}

const units: Record<string, string> = {
  second: "秒", minute: "分钟", hour: "小时", day: "天", week: "周", month: "个月", year: "年",
};

export function containerStatus(text: string, zh: boolean) {
  if (!zh) return text;
  const match = /^(Up|Exited \(-?\d+\)|Restarting \(-?\d+\)) (.+?)( ago)?( \((?:healthy|unhealthy|health: starting|Paused)\))?$/.exec(text);
  if (!match) return displayState(text, zh);
  const [, prefix, elapsed, ago, suffix] = match;
  const duration = /^(?:(?:About |Less than )?(an?|one|\d+)) (second|minute|hour|day|week|month|year)s?$/i.exec(elapsed);
  if (!duration) return text;
  const lead = prefix === "Up" ? "已运行" : prefix.replace("Exited", "已退出").replace("Restarting", "重启中");
  const approx = elapsed.startsWith("About") ? "约" : elapsed.startsWith("Less than") ? "不到" : "";
  const tail = suffix ? " · " + displayState(suffix.slice(2, -1), true) : "";
  const time = [approx, duration[1].match(/^\d+$/) ? duration[1] : "1", units[duration[2].toLowerCase()]].filter(Boolean).join(" ");
  return ago ? time + "前" + lead.replace("已", "") + tail : lead + " " + time + tail;
}
