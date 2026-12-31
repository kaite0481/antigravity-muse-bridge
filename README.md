<div align="center">
  <img src="assets/logo.png" alt="Antigravity ↔ Muse Bridge Logo" width="110" />
  <h1>Antigravity ↔ Muse Bridge</h1>
  <p><strong>Zero-credential local bidirectional automation bridge between Google Antigravity Desktop and Meta Muse (Web + Mobile).</strong></p>
  <p>零凭据本机双向自动交互系统：原生融合 Antigravity 桌面端三视图 MCP App · <code>@muse</code> 子代理 · 手机端远程唤醒桌面可见对话 · 4 层防死循环保护</p>

  <p>
    <img src="https://img.shields.io/badge/Platform-Windows%2010%20%2F%2011%20%C2%B7%20Edge%20%C2%B7%20Antigravity-0078D4?style=flat-square&logo=windows" alt="Platform" />
    <img src="https://img.shields.io/badge/Node.js-%3E%3D%2022%20LTS-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js >= 22" />
    <img src="https://img.shields.io/badge/Release-v3.3.3-6366F1?style=flat-square" alt="Release v3.3.3" />
    <img src="https://img.shields.io/badge/UI-SEP--1865%20MCP%20Apps-EC4899?style=flat-square" alt="SEP-1865 MCP Apps" />
    <img src="https://img.shields.io/badge/License-MIT-10B981?style=flat-square" alt="License MIT" />
  </p>
</div>

---

## ✨ 功能亮点 · Features

| 模块 | 核心能力 |
| :--- | :--- |
| **🖥️ 原生桌面融合三视图 (MCP Apps)** | 深度集成进 Google Antigravity 桌面版（SEP-1865）：右侧 **「Muse 协同」** 辅助面板（36px 7 态粒子球 + 实时双向对话气泡 + 快捷输入 + 一键急停/新对话）、左侧 **「Muse 协同大盘」**（4 格 KPI + 7 天趋势图 + 日志时间线 + DOM 校准与参数配置）与聊天气泡 **内联任务卡片**。 |
| **🤖 原生 `@muse` 子代理正向闭环** | 在 Antigravity 内直接调度 `@muse` 或 `muse_ask` 将编码、评审、写文档任务派发给已登录的 Meta Muse，自动判定 `[AGY-DONE]` 与流式静默完成、提取代码块并本地验证；服务端硬强制 `maxRounds`（默认 5）、单轮/总超时、冷却与全局 **Kill Switch**。 |
| **📱 手机/网页反向控制可见桌面对话** | 在手机端 Muse App 或 PC Edge 的 **`AGY-Bridge`** 旁聊中发送 `/agy <任务>`（支持中文无空格如 `/agy计算4545/8787`），或自然语言触发流式 ```` ```agy-cmd ````。6 层旁聊检测（含顶栏精确切换器 `[data-testid="hatch-chat-switcher-trigger"]`、折叠侧栏 URL 自动学习绑定与中文日期剥离）确保**折叠左侧栏也 100% 在线**；扩展图标实时绿标 **`ON`** / 告警 **`!`**。 |
| **🛡️ 4 层防回声、零丢包与僵尸自愈** | 出站 SHA-256 指纹 + `[AGY-*]` 前缀屏蔽 + Quiescent Hydration Barrier + 持久化 `seenTriggerIds`；MV3 Service Worker `pendingOutbox` 断连队列、20s 心跳保活、失败触发器自动回滚重试、以及 Daemon / Sidecar / Edge 三端僵尸 WebSocket 心跳剔除自愈。 |
| **🔐 零凭据本机安全边界** | 仅监听 `127.0.0.1:18790` 回环，全接口强制随机 256-bit Bearer Token 与 CSRF 校验；**绝不读取、传输或存储** Muse 账号密码、Cookie 或 2FA；Sidecar 的 `ANTIGRAVITY_CSRF_TOKEN` 绝不出进程；反向任务严格校验 `allowedWorkspaces` 目录白名单。 |
| **🖥️ Muse 桌面版 CDP 直连（v3.0 · 零 Edge）** | 直接通过官方 WebView2 策略端口 `127.0.0.1:9229` 连入 **Meta Muse Windows 桌面端 (`Muse.Root.exe`)**，彻底弃用 Edge 与扩展手动加载！支持自动切换 `AGY-Bridge` 旁聊、双通道主备自动切换与防重复触发；桌面端关闭时可无缝回退至 Edge MV3 扩展。 |
| **✨ 纯净对话模式 & 3D 欧泊陶瓷裂开胶囊（v3.2.0）** | 在 Meta Muse 桌面端/网页端自动对人类隐藏 `agy-cmd` 代码块、`[AGY-STATUS]`、`[AGY-RESULT]` 大段技术返回（底层仍完整保留供 Muse 理解与防回声），并用可自由拖拽吸边的 **「梦幻欧泊瓷釉 × 珍珠瓷白」3D 光追活体裂开胶囊**（闭合态轻呼吸/扫光/3D 好奇微张/吞咽弹跳，展开时 `+15° / -15°` 两段式优雅掰开并架起 **柔和 6 层全息极光能量桥 + 居中磨砂状态栏 + 清爽报告卡片**，尊重 `prefers-reduced-motion`）展示实时进度与一键控制；守护进程默认 `silentStatusPush: true` 源头静默中间刷屏气泡，连带净化手机端！ |
| **🧠 智能单会话锁定、实时插话纠偏与全透明审计（v3.3.0）** | **永久锁定同一 Antigravity 对话**（页面刷新、`stop`、`reset`、切换工作目录或 `plan/auto` 模式均不开新对话；仅显式 `/agy new` 或 `newConversation: true` 才新开）；**运行中实时插话纠偏（Mid-run Steer）**直接经 `agentapi` 注入正在执行的对话，不再被拒收；支持通过 Muse 按文件夹短名或路径切换白名单目录（`/agy cwd`）；**诚实软急停**注入高优先级急停指令并轮询 `GetConversation` 核验真实 `RUN_STATE`（绝不谎报已停，且严格隔离非 `[Muse]` 开发对话）；新增 `/agy inspect` 与 `GET /api/v1/reverse/inspect`，并将基于 `transcript.jsonl` 提取的 `[真实执行审计]` 自动附于每次 `[AGY-RESULT]`，让 Muse 实时看清反重力的真实命令、退出码与文件改动！ |
| **🔄 面板自动检查更新 & 零噪音隐藏协议（v3.3.2 ~ v3.3.3）** | 在 Antigravity 原生 **「Muse 协同大盘」**（及备用 Web 控制台）顶部栏内置自动版本检测与 **一键 SHA-256 安全升级**（启动自动检查 + 每 6 小时静默巡检 + Windows 系统代理自适应 + 可选自动重启 Antigravity 桌面端）；远程交互与工作目录协议全部下沉至 Antigravity 原生隐藏规则 `plugin/rules/AGENTS.md`，反重力聊天气泡彻底告别 280 字协议墙，仅留极简 **`[Muse]`** 前缀（仅首次/切换目录附 `[Muse · cwd=...]`），更清爽且每轮直省 ~250 Tokens！ |
| **🎯 新机零配置自动建旁聊、写永久记忆 & 远程多选项交互（v3.3.1）** | **全新用户装完即用**：首次连接 Muse 自动点击新建旁聊、自动重命名为 **`AGY-Bridge`**，并自动将精简协议写入 Muse 永久 **「记忆」**（独立小节，严禁改动 **「人设」** 与个人记忆，支持 `/agy sync`、胶囊与大盘一键重同步）；**远程选项交互升级**：支持单题 5+ 选项不截断、多题逐题向导（`问题 1/N → N/N` + 一句答全）、桌面端卡片底部内嵌自定义输入框 & 手机端 `其他（自定义输入）` 按钮，以及桌面原生弹窗/权限等待实时提醒；**1 行极简审计**（只读干净任务仅附 1 行紧凑审计，改文件/报错时自动展开完整核验）与 **中文目录别名**（如「下载文件夹」「桌面」「文档」）；安装器新增 **安装完成后一键自动重启 Antigravity 桌面端**，彻底杜绝热更新插件后的侧边栏点不开问题！ |

---

## 🏗️ 架构总览 · Architecture

```mermaid
flowchart LR
  subgraph Desktop["Antigravity 桌面版 (原生融合)"]
    Sub["muse 原生子代理<br/>(agents/muse.md + muse-loop)"]
    Pane["右侧「Muse 协同」侧面板<br/>左侧「Muse 协同大盘」<br/>内联交互卡片 (SEP-1865 MCP Apps)"]
    Conv["左侧 Conversations 栏<br/>真实可见桌面对话"]
    Relay["Muse Desktop Relay<br/>(plugin/sidecars/desktop_relay)"]
    MCP["MCP Stdio Server<br/>(mcp/mcp-stdio.mjs)"]
  end

  subgraph Local["本机回环守护进程 (127.0.0.1:18790)"]
    Daemon["Bridge Daemon<br/>锁状态 / 轮次熔断 / 防回声 / Telemetry"]
    CLI["agy.exe CLI 兜底<br/>(仅桌面版关闭时自动降级)"]
  end

  subgraph Browser["Edge 已登录会话 (零密码/2FA)"]
    Ext["Muse Bridge MV3 扩展<br/>3 级自适应 DOM + 点选校准"]
    MuseWeb["https://muse.ai/ 专用旁聊 AGY-Bridge"]
  end

  Phone["手机端 Muse App"]

  Sub --> MCP
  Pane <-->|"app-only 零 Token 轮询"| MCP
  MCP <-->|"HTTP + Bearer Token"| Daemon
  Daemon <-->|"/ws/desktop-relay"| Relay
  Relay <-->|"ConversationService + transcript.jsonl"| Conv
  Daemon -.->|"桌面离线时兜底"| CLI
  Daemon <-->|"/ws/extension"| Ext
  Ext <-->|"DOM 读写 + 4层防回声"| MuseWeb
  MuseWeb <-->|"云端实时同步"| Phone
```

---

## 📸 界面预览 · Screenshots

<div align="center">
  <table>
    <tr>
      <td align="center" width="50%">
        <img src="assets/extension-popup.png" alt="Edge Extension Popup" width="320" /><br />
        <sub><b>Edge 扩展控制弹窗</b>（状态监控 · 一键急停 · 点选 DOM 校准 · 顶部「♥ 支持作者」）</sub>
      </td>
      <td align="center" width="50%">
        <img src="assets/support-pets.png" alt="Support Author Pixel Pet Playground" width="320" /><br />
        <sub><b>「支持作者」深色毛玻璃弹层 &amp; 像素萌宠乐园</b>（纯本地 MV3 Canvas · 戳一下会蹦跳比心）</sub>
      </td>
    </tr>
  </table>
</div>

---

## 🚀 快速入门 · Quick Start（独立安装器 · 30 秒搞定）

> [!IMPORTANT]
> **请自己运行安装程序或终端命令——不要让 Antigravity 内部的主机 AI 代理自己安装或重启。** 在对话中途请求 IDE 自带的 AI 代理运行安装程序或关闭/重新启动其主机进程，可能会丢掉当前的会话或桥接。请自行双击 GUI 安装程序，或在独立的 PowerShell 窗口中运行安装命令。

### 选项 A：独立安装程序（大多数用户推荐 · 支持零 Edge 桌面直连）

前往本仓库右侧 **[Releases](../../releases)** 下载 **`antigravity-muse-bridge-installer.exe`**（可与同页面 `SHA256SUMS.txt` 校验哈希）并直接双击运行：

1. **一键安装核心服务**：点击 **「🚀 一键安装 / 升级修复」**，会自动检测/通过 `winget` 安装 Node.js `>= 22 LTS`、部署 Antigravity 原生插件（自动执行 `agy.exe plugin validate --strict`）、配置开机静默自启、拉起后台守护进程并写入免密配对文件 `extension/local-pair.json`；若检测到 Antigravity 桌面端正在运行，安装完成后会提示一键自动重启 Antigravity 以刷新插件绑定（**随时重新运行该 `.exe` 即可一键彻底卸载**，可选保留或清除配置与 Token）。
2. **启用 Muse 桌面版直连（推荐 · 零 Edge · 全自动建旁聊与写记忆）**：点击 **「🖥️ 启用 Muse 桌面直连」**，确认 1 次 Windows 管理员 (UAC) 授权即可为 `Muse.Root.exe` 单独写入 WebView2 本地调试策略（`HKLM\Software\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments\Muse.Root.exe = --remote-debugging-port=9229`，不影响其他应用；随时可用 `scripts\disable-muse-desktop-cdp.ps1` 一键回滚）并重启 Muse 桌面版。状态卡变绿后，**连上即自动创建并重命名 `AGY-Bridge` 旁聊、自动将 v3.3.1 协作协议写入 Muse 永久「记忆」（不动「人设」）**，彻底告别 Edge 浏览器、手动建旁聊与手动粘协议！
   - **支持无头 CLI 自动化参数**：`--version`、`--status`（JSON）、`--install`（`--install-dir` / `--skip-autostart` / `--no-browser` / `--no-auto-node` / `--enable-desktop-cdp` / `--disable-desktop-cdp` / `--cdp-port` / `--restart-antigravity` / `--quiet` / `--log-file`）、`--uninstall`（`--purge-data`）、`--self-test-gui`。
   - **使用卡巴斯基或严格端点防毒软件？** 未签名的开源 C# 安装程序可能触发启发式误报——请直接跳过 `.exe`，改用下方 **选项 B（零二进制脚本）**！
3. **（可选热备）Edge MV3 扩展**：若暂未安装 Muse 桌面版，可点击 **「🌐 备选：Edge 扩展」**，在 Edge `edge://extensions` 开启开发人员模式 → 加载解压缩的扩展 → `Ctrl+V` 粘贴路径并回车，即可自动亮起绿色 **`ON`** 角标（与桌面直连同时在线时自动降为热备，防重复触发）。

**首次运行安全提示（开源构建说明）**：
- **Windows SmartScreen**：由于本开源项目目前没有购买商业 EV 代码签名证书，如果 Windows 弹出“Windows 已保护您的 PC”，请点击 **“更多信息” → “仍要运行”**；下载前可对照 Release 中的 `SHA256SUMS.txt` 验证 SHA-256，或查看 `.github/workflows/ci.yml` 与 `scripts/build-installer.ps1` 自行从源码编译。

### 选项 B：1 行在线安装 / 便携包（零二进制 · 杀软严格环境首选）

**方式 B1 — 1 行 PowerShell 命令在线安装**：

```powershell
irm https://raw.githubusercontent.com/kaite0481/antigravity-muse-bridge/main/scripts/web-install.ps1 | iex
```

**方式 B2 — 下载便携 ZIP 双击部署（纯鼠标 · 零命令行）**：

1. 前往 **[Releases](../../releases)** 下载 **`antigravity-muse-bridge-v3.3.3-win-portable.zip`** 并解压到任意目录（例如 `D:\Tools\antigravity-muse-bridge`）。
2. **双击根目录的 `一键部署到新电脑.bat`**（自动装 Node 22+、装插件、启服务、生成 `local-pair.json`、复制 `extension` 路径并打开 Edge）。
3. **如需启用 Muse 桌面版直连（零 Edge）**：在独立终端运行 `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\enable-muse-desktop-cdp.ps1`（会弹 1 次 UAC 授权，自动重启并校验 `127.0.0.1:9229`）。

### 🧰 日常运维：双击 `管理工具箱.bat`（免命令行 1~9 交互菜单）

无需翻脚本或手改 JSON，日常所有操作全部收拢在一个中文菜单里：
- **`[1]`** 一键部署 / 修复环境（自动装 Node 22、插件、自启与免密配对）
- **`[2]`** 刷新免密配对、复制扩展路径并打开 Edge 扩展页 / Muse
- **`[3]`** 环境体检（运行 `doctor` 查看 10 项全链路绿灯状态）
- **`[4]` / `[5]`** 启动/重启 或 停止后台桥接服务
- **`[6]`** **一键添加允许的工作区目录**（支持弹出 Windows 文件夹选择窗口，自动写入配置并在服务在线时实时热推送，无需重启）
- **`[7]`** 登录授权 `agy.exe`（自动继承 Windows 系统代理，供关闭桌面版离线兜底用）
- **`[8]`** 打开本地备用 Web 控制台 (`http://127.0.0.1:18790/`)
- **`[9]`** 维护与开发工具（卸载开机自启 / 仅重装插件 / 运行全量自动化单元测试）

### 选项 C：从源码克隆构建 · Build from Source

```powershell
git clone https://github.com/kaite0481/antigravity-muse-bridge.git
cd antigravity-muse-bridge

# 1. 安装守护进程依赖（仅 ws）
npm.cmd install

# 2. 编译 3 视图 Frosted Graphite 单文件 MCP App 前端 (ui/dist/*.html)
Push-Location ui
npm.cmd install
node build.mjs
Pop-Location

# 3. 运行全量自动化单元测试
npm.cmd test

# 4. 本地编译独立 Windows GUI/CLI 安装器 (.exe，使用系统自带 csc.exe)
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build-installer.ps1

# 5. 或直接执行脚本部署（或在资源管理器双击 一键部署到新电脑.bat）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\deploy-new-pc.ps1
```

> 💡 **可选参考**：如果你习惯让其他 AI 编程助手替你自动排查或按步骤操作，仓库根目录也附带了一份可选手册 [`AI_DEPLOY_PROMPT.md`](./AI_DEPLOY_PROMPT.md)（日常使用直接双击 `.bat` 即可，完全不依赖 AI）。

---

## 💬 日常指令与 Muse 自然语言协议

### 1. 手机端 / 电脑网页端直接指令（在 `AGY-Bridge` 旁聊发送）
- `/agy <任务描述>`（或中文直连 `/agy计算4545/8787`）：立即唤醒电脑 Antigravity 执行；运行中再发会直接实时插话纠偏到同一对话
- `/agy new <任务描述>`：强制开启一条全新的可见对话
- `/agy cwd 下载文件夹` / `/agy cwd="D:\Projects\app"`：切换工作目录（支持中文目录别名如 `下载`/`桌面`/`文档` 或文件夹短名，不开新对话）
- `/agy inspect`：实时透视 Antigravity 桌面端真实 `RUN_STATE` 与 `transcript.jsonl` 工具执行轨迹
- `/agy sync`：手动将最新 `v3.3.1` 协作协议同步/刷新写入 Muse 的永久「记忆」（不动「人设」）
- `/agy status` / `/agy stop` / `/agy reset`：秒查状态 / 诚实软急停+真状态核验 / 重置锁（保留当前会话上下文）

### 2. Muse 永久「记忆」协议同步（v3.3.1 起自动完成 · 也可手动触发）
从 **v3.3.1** 开始，新用户连接 Muse 后桥接会**自动新建并重命名 `AGY-Bridge` 旁聊，并将协作协议自动写入 Muse 的「记忆」独立小节（不触碰「人设」）**。如需手动刷新，只需在旁聊发送 `/agy sync` 或点击 3D 胶囊/大盘里的 **「同步协议到记忆」** 按钮；也可以直接把下方模板手动发给 Muse：

```text
【系统协作协议：本机 Antigravity 远程代理（v3.3.1 · 请写入你的「记忆」）】
请把以下精简规则保存到你「记忆」文件的独立小节「Antigravity Bridge 协议 v3.3.1」（替换旧版协议，严禁改动你的「人设」和其他个人记忆），仅在当前 `AGY-Bridge` 旁聊生效：

当用户让你控制本机 Antigravity（查/改代码、跑命令、看项目）时，输出单个封闭的 ```agy-cmd``` JSON 代码块：
- run：{"action":"run","prompt":"...","mode":"auto"}（默认锁在同一对话；运行中可实时插话纠偏；仅用户明确说开新对话才加 "newConversation":true；未点名换目录时省略 "cwd" 沿用当前目录）
- cwd / inspect / stop / new：对应切换目录（支持“下载文件夹/桌面/文档”等别名）、透视真实执行状态、软急停核验、显式新开对话
- 远程多选项与自定义输入：收到选项或 `[AGY-STATUS] ❓` 时把全部选项（含 5+ 选项）转成原生可点击按钮并在末尾附「其他（自定义输入）」；点该按钮时先请用户输入真实内容再发回同一会话；多组独立问题（如问题 1/5~5/5）先告知总题数及支持一次答全，同时逐题弹卡片汇总回传
- 防循环：用户发 `/agy` 开头时不要重复输出 `agy-cmd`；严禁把 `[AGY-TASK`/`[AGY-STATUS`/`[AGY-RESULT`/`[AGY-ERR` 回传再转成 `agy-cmd`
```

---

## 📁 目录结构 · Project Structure

```text
antigravity-muse-bridge/
├── daemon/                  # 127.0.0.1:18790 HTTP/WS/SSE 守护进程、Muse 桌面直连 CDP 引擎 (muse-desktop-cdp.mjs) 与防回声
├── shared/                  # 跨模块共享协议、防死循环前缀、分段器与零硬编码配置存储
├── mcp/                     # 零依赖 SEP-1865 MCP Apps Stdio Server (9 模型工具 + 7 app-only 工具)
├── executor/                # Desktop Relay 优先 + agy.exe CLI 兜底执行器（自动继承系统代理）
├── plugin/                  # Antigravity v2.0 插件源包（muse 子代理、muse-loop、AGENTS.md、desktop_relay）
├── ui/                      # Frosted Graphite 三视图 MCP App TypeScript 源码与单文件打包管线
├── extension/               # Edge MV3 扩展源码（6 层旁聊检测、流式 agy-cmd、免密配对、热备自动切换）
├── dashboard/               # 轻量级备用本地 Web 控制台 (http://127.0.0.1:18790/)
├── installer/               # 独立 Windows GUI/CLI 安装器 C# 源码与清单 (asInvoker + Per-Monitor V2 DPI)
├── scripts/                 # enable/disable-muse-desktop-cdp.ps1、build-installer.ps1、1 行在线安装、工具箱与体检脚本
├── tests/                   # 全量自动化单元/集成/回归/CDP 测试套件（60 项测试 + GitHub Actions CI）
├── assets/                  # 高清 Logo、脱敏界面预览图与微信打赏二维码
├── 一键部署到新电脑.bat       # 双击全自动安装（自动装 Node 22 / 插件 / 自启 / 免密配对 / 复制扩展路径 / 开 Edge）
├── 管理工具箱.bat             # 双击打开 1~9 中文交互菜单（加工作区 / 体检 / 启停 / 复制 Token / 卸载）
├── 启动桥接服务.bat           # 独立启动后台守护进程
├── 停止桥接服务.bat           # 干净停止后台守护进程
├── DELIVERABLES_MANIFEST.md # 完整源码与预构建成品资产清单
├── CHANGELOG.md             # 版本更新日志
├── AI_DEPLOY_PROMPT.md      # （可选）给 AI 编程助手参考的部署 SOP 文档
└── LICENSE                  # MIT License（含第三方开源归属声明）
```

---

## 🛡️ 安全与隐私承诺 · Security

- **纯本地回环**：Daemon 强校验仅绑定 `127.0.0.1`，禁止外网暴露；全部 API 强制 256-bit 随机 Bearer Token 与 `Sec-Fetch-Site` / `Origin` 校验。
- **零凭据存储**：复用用户 Edge 已登录会话，永不请求、读取或落盘 Muse 账号密码、Cookie 或 2FA 密钥。
- **进程内隔离**：Antigravity Desktop 注入的 `ANTIGRAVITY_CSRF_TOKEN` 仅在 Sidecar 进程内用于本机调用，绝不发往 WebSocket 或写入日志。
- **工作区边界**：反向执行与新建会话均严格校验 `allowedWorkspaces`，拒绝任何 `..` 路径穿越或前缀逃逸。

---

## 🙏 开源致谢 · Acknowledgments

- **[`poliucode/antigravity-codex-mcp`](https://github.com/poliucode/antigravity-codex-mcp)** (`MIT`) — 桌面端 Frosted Graphite 三视图 MCP App 视觉体系与粒子球动效设计灵感与适配来源（详见 [`ui/LICENSE-MIT-ATTRIBUTION.md`](./ui/LICENSE-MIT-ATTRIBUTION.md)）。
- **[@modelcontextprotocol/ext-apps](https://github.com/modelcontextprotocol/ext-apps)** (`MIT`) — SEP-1865 MCP Apps Host/Guest 通信桥接库。
- **[ws](https://github.com/websockets/ws)** (`MIT`) — 守护进程轻量化 WebSocket 服务端库。

---

## ❤️ 支持作者 · Support the Author

<div align="center">
  <p>本项目永久免费、开源、零广告。如果 <b>Antigravity ↔ Muse Bridge</b> 让你的双模型协作或手机远程操控更顺手，欢迎请作者喝瓶快乐水 ♥</p>
  <img src="assets/support-wechat-qr.png" alt="微信打赏二维码" width="210" />
  <br />
  <sub><b>微信扫一扫 · 多少都是爱 ♥</b>（完全随心意，点个 Star ⭐ 也是莫大的鼓励！）</sub>
</div>

---

## 📄 开源协议 · License

本项目遵循 **[MIT License](./LICENSE)** 开源协议发布。
