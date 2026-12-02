<div align="center">
  <img src="assets/logo.png" alt="Antigravity ↔ Muse Bridge Logo" width="110" />
  <h1>Antigravity ↔ Muse Bridge</h1>
  <p><strong>Zero-credential local bidirectional automation bridge between Google Antigravity Desktop and Meta Muse (Web + Mobile).</strong></p>
  <p>零凭据本机双向自动交互系统：原生融合 Antigravity 桌面端三视图 MCP App · <code>@muse</code> 子代理 · 手机端远程唤醒桌面可见对话 · 4 层防死循环保护</p>

  <p>
    <img src="https://img.shields.io/badge/Platform-Windows%2010%20%2F%2011%20%C2%B7%20Edge%20%C2%B7%20Antigravity-0078D4?style=flat-square&logo=windows" alt="Platform" />
    <img src="https://img.shields.io/badge/Node.js-%3E%3D%2022%20LTS-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js >= 22" />
    <img src="https://img.shields.io/badge/Release-v2.0.0-6366F1?style=flat-square" alt="Release v2.0.0" />
    <img src="https://img.shields.io/badge/UI-SEP--1865%20MCP%20Apps-EC4899?style=flat-square" alt="SEP-1865 MCP Apps" />
    <img src="https://img.shields.io/badge/License-MIT-10B981?style=flat-square" alt="License MIT" />
  </p>
</div>

---

## ✨ 功能亮点 · Features

| 模块 | 核心能力 |
| :--- | :--- |
| **🖥️ 原生桌面融合三视图 (MCP Apps)** | 深度集成进 Google Antigravity 桌面版（SEP-1865）：右侧 **「Muse 协同」** 辅助面板（36px 7 态粒子球 + 实时双向对话气泡 + 快捷输入 + 一键急停/新对话）、左侧 **「Muse 协同大盘」**（4 格 KPI + 7 天趋势图 + 日志时间线 + DOM 校准与参数配置）与聊天气泡 **内联任务卡片**。 |
| **🤖 原生 `@muse` 子代理正向闭环** | 在 Antigravity 内直接调度 `@muse` 或 `muse_ask` 将编码、评审、写文档任务派发给已登录的 Muse（希尔薇），自动判定 `[AGY-DONE]` 与流式静默完成、提取代码块并本地验证；服务端硬强制 `maxRounds`（默认 5）、单轮/总超时、冷却与全局 **Kill Switch**。 |
| **📱 手机/网页反向控制可见桌面对话** | 在手机端 Muse App 或 PC Edge 的 **`AGY-Bridge`** 旁聊中发送 `/agy <任务>`（支持中文无空格如 `/agy计算4545/8787`），或自然语言触发 ```` ```agy-cmd ````。原生 **`desktop_relay` Sidecar** 直接在 Antigravity 左侧 `Conversations` 栏新建**真实可见对话**（删会话自动重建），桌面版关闭时无缝降级至 `agy.exe` CLI（自动继承 Windows 系统代理）。 |
| **🛡️ 4 层防回声与防刷新重放** | 出站 SHA-256 指纹 + `[AGY-*]` 前缀屏蔽 + 扩展侧 **Quiescent Hydration Barrier** + `chrome.storage.local` 持久化已见消息 ID + Daemon 持久化 `seenTriggerIds`；刷新页面绝不重放旧指令，并内置 **「清除上下文」** 与 **「另开新对话」** 一键防污染按钮。 |
| **🔐 零凭据本机安全边界** | 仅监听 `127.0.0.1:18790` 回环，全接口强制随机 256-bit Bearer Token 与 CSRF 校验；**绝不读取、传输或存储** Muse 账号密码、Cookie 或 2FA；Sidecar 的 `ANTIGRAVITY_CSRF_TOKEN` 绝不出进程；反向任务严格校验 `allowedWorkspaces` 目录白名单。 |
| **🧰 零 AI 双击部署 & 1~9 工具箱** | 无需任何 AI 辅助、无需敲命令行：双击 **`一键部署到新电脑.bat`** 自动检测/通过 `winget` 安装 Node.js 22+、装插件、配自启、启服务、**自动把 Token 复制进剪贴板**并一键打开 Edge；日常运维双击 **`管理工具箱.bat`** 即可弹窗添加工作区、体检、启停服务与登录 `agy.exe`。 |
| **🐾 精雕 Edge 扩展弹窗与像素萌宠** | 3 级自适应 Muse DOM 引擎 + 中文交互式点选校准浮窗；支持 Edge 标签页防休眠与断线重连；右上角内置低调精致的 **「♥ 支持作者」** 弹窗与 6 只可戳动跳跃比心的像素小宠物乐园。 |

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

  Phone["手机端 Muse App (希尔薇)"]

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

## 🚀 快速部署 · Quick Start（全程纯双击，无需 AI、30 秒搞定）

### 方式一：下载 GitHub Releases 便携包（推荐，零编译开箱即用）

1. 前往本仓库右侧 **[Releases](../../releases)** 下载 **`antigravity-muse-bridge-v2.0.0-win-portable.zip`** 并解压到任意目录（例如 `D:\Tools\antigravity-muse-bridge`）。
2. **双击根目录的 `一键部署到新电脑.bat`**（全程全自动，无需敲命令行、无需 AI）：
   - 自动检测 **Node.js >= 22 LTS**（如未安装或版本偏低，按回车一键通过 `winget` 自动安装并刷新环境路径）；
   - 自动补齐依赖、动态绑定本机路径安装 Antigravity v2.0 原生插件、配置 Windows 免 UAC 开机静默自启并独立启动后台守护进程；
   - 部署完成瞬间**自动将本机 Bearer Token 写入 Windows 剪贴板**，按 `Y` 直接自动为你弹出 Edge 的 `edge://extensions` 与 `https://muse.ai/` 页面！
3. **完成最后 2 步鼠标点选**：
   - 在已打开的 Edge `edge://extensions` 开启 **开发人员模式** → **加载解压缩的扩展** → 选中解压目录下的 `extension` 文件夹 → 点击右上角 Muse Bridge 图标，在 Token 框直接 **`Ctrl+V` 粘贴** → 点 **保存并连接**。
   - 在已打开的 `https://muse.ai/` 左侧 **旁聊** 点 `+` 新建 **`AGY-Bridge`** 并停留在此旁聊（建议在 `edge://settings/system/managePerformance` 将 `muse.ai` 加入「永不使这些站点进入休眠」）。
4. 打开（或刷新一次）**Google Antigravity 桌面版**，在右侧 `+` 打开 **「Muse 协同」**、左侧栏打开 **「Muse 协同大盘」**，即可直接双模型互动或用手机发 `/agy` 远程操控电脑！

### 🧰 日常运维：双击 `管理工具箱.bat`（免命令行 1~9 交互菜单）

无需翻脚本或手改 JSON，日常所有操作全部收拢在一个中文菜单里：
- **`[1]`** 一键部署 / 修复环境（含自动装 Node 22、插件、自启与剪贴板 Token）
- **`[2]`** 一键复制本机 Token 并打开 Edge 扩展页 / Muse
- **`[3]`** 环境体检（运行 `doctor` 查看 10 项全链路绿灯状态）
- **`[4]` / `[5]`** 启动/重启 或 停止后台桥接服务
- **`[6]`** **一键添加允许的工作区目录**（支持弹出 Windows 文件夹选择窗口，自动写入配置并在服务在线时实时热推送，无需重启）
- **`[7]`** 登录授权 `agy.exe`（自动继承 Windows 系统代理，供关闭桌面版离线兜底用）
- **`[8]`** 打开本地备用 Web 控制台 (`http://127.0.0.1:18790/`)
- **`[9]`** 维护与开发工具（卸载开机自启 / 仅重装插件 / 运行全量自动化单元测试）

### 方式二：从源码克隆构建 · Build from Source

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

# 4. 执行一键傻瓜安装器（或在资源管理器直接双击 一键部署到新电脑.bat）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\deploy-new-pc.ps1
```

> 💡 **可选参考**：如果你习惯让其他 AI 编程助手替你自动排查或按步骤操作，仓库根目录也附带了一份可选手册 [`AI_DEPLOY_PROMPT.md`](./AI_DEPLOY_PROMPT.md)（日常使用直接双击 `.bat` 即可，完全不依赖 AI）。

---

## 💬 日常指令与希尔薇自然语言协议

### 1. 手机端 / 电脑网页端直接指令（在 `AGY-Bridge` 旁聊发送）
- `/agy <任务描述>`（或中文直连 `/agy计算4545/8787`）：立即唤醒电脑 Antigravity 执行
- `/agy new <任务描述>`：强制开启一条全新的可见对话
- `/agy cwd="D:\Projects\app" mode=plan <任务>`：指定白名单内工作目录与只读计划模式
- `/agy status` / `/agy stop` / `/agy reset`：秒查状态 / 紧急中止 / 重置锁与会话上下文

### 2. 发给希尔薇一次开启「自然语言远程派活」
在「Muse 协同大盘 → 双模型对话」可一键复制，也可直接把下面这段发给 `AGY-Bridge` 里的希尔薇一次：

```text
【系统协作协议：本机 Antigravity 远程代理】
你现在连接着我 Windows 电脑上的 Antigravity Bridge（仅在当前 `AGY-Bridge` 旁聊生效）。
当我在手机上用自然语言让你“检查电脑项目 / 改代码 / 跑测试 / 看文件”时，请不要自己编造本机文件结果，而是直接输出一个标准 `agy-cmd` JSON 代码块来唤醒本机 Antigravity 执行：

```agy-cmd
{
  "action": "run",
  "prompt": "具体清晰地描述要让电脑上 Antigravity 执行的任务",
  "mode": "auto"
}
```

规则：
1. 每次只输出一个封闭的 ```agy-cmd``` 代码块，等系统自动回传 `[AGY-STATUS]` 与 `[AGY-RESULT]` 后再向我汇报结果。
2. 如果我发的消息本身以 `/agy` 开头，说明本地桥接已直接接管，你无需再重复输出 `agy-cmd`。
3. 严禁把 `[AGY-TASK`、`[AGY-STATUS`、`[AGY-RESULT`、`[AGY-ERR` 开头的消息再次转成 `agy-cmd`，避免死循环。
```

---

## 📁 目录结构 · Project Structure

```text
antigravity-muse-bridge/
├── daemon/                  # 127.0.0.1:18790 HTTP/WS/SSE 守护进程、双通道路由、锁与防回声引擎
├── shared/                  # 跨模块共享协议、防死循环前缀、分段器与零硬编码配置存储
├── mcp/                     # 零依赖 SEP-1865 MCP Apps Stdio Server (9 模型工具 + 7 app-only 工具)
├── executor/                # Desktop Relay 优先 + agy.exe CLI 兜底执行器（自动继承系统代理）
├── plugin/                  # Antigravity v2.0 插件源包（muse 子代理、muse-loop、AGENTS.md、desktop_relay）
├── ui/                      # Frosted Graphite 三视图 MCP App TypeScript 源码与单文件打包管线
├── extension/               # Edge MV3 扩展源码（3 级 DOM 引擎、防刷新重放、支持作者像素萌宠弹窗）
├── dashboard/               # 轻量级备用本地 Web 控制台 (http://127.0.0.1:18790/)
├── scripts/                 # 零 AI 一键部署、1~9 管理工具箱、插件动态绑定、免 UAC 自启与体检脚本
├── tests/                   # 全量自动化单元/集成/回归测试套件（39 项测试 + GitHub Actions CI）
├── assets/                  # 高清 Logo、脱敏界面预览图与微信打赏二维码
├── 一键部署到新电脑.bat       # 双击全自动安装（自动装 Node 22 / 插件 / 自启 / 剪贴板 Token / 开 Edge）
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
