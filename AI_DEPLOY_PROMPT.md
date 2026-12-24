# 新电脑「傻瓜 AI 一键部署指令 & 标准执行手册」（SOP）

> **给用户的用法**：把本仓库或 Releases 便携包解压到新电脑任意目录（例如 `D:\Tools\antigravity-muse-bridge`），在新电脑上打开 Antigravity（或任意 AI 编程助手），把下面灰色框里的提示词直接复制发给它即可！

---

## 一、直接复制发给新电脑 AI 的提示词

```text
请严格阅读当前项目根目录下的 `AI_DEPLOY_PROMPT.md` 和 `README.md`，按照其中的【AI 自动部署标准步骤（Step 1 ~ Step 6）】在本机 Windows 上完成「Antigravity ↔ Muse 双向自动交互系统 v2.0（桌面端原生融合版）」的完整部署与自检。

必须遵守的硬规则：
1. 不要手改项目源码中的任何协议或端口；所有 PowerShell 脚本统一使用 `powershell -NoProfile -ExecutionPolicy Bypass -File ...` 运行，npm 统一使用 `npm.cmd`（避免 Windows 执行策略报错）。
2. 所有写入到 `%USERPROFILE%\.gemini\config\plugins\muse-bridge\` 的 JSON/MD 文件必须为 UTF-8 无 BOM（直接调用 `scripts\install-plugin.ps1` 即可自动处理并动态绑定本机的 `node.exe` 和项目绝对路径）。
3. 严禁要求或保存用户的 Muse 账号密码与 2FA 密钥；扩展通过用户 Edge 中已登录的会话工作。
4. 完成自动化步骤后，给我清晰列出：
   - 自检结果（Daemon、插件、Desktop Relay、单测）
   - 本机自动生成的 Bearer Token（提醒我粘贴到 Edge 扩展弹窗）
   - 我只需要手动点的最后 2 步（Edge 加载解压缩扩展路径 + Muse 创建 `AGY-Bridge` 旁聊）
```

---

## 二、AI 自动部署标准步骤（Step 1 ~ Step 6，照抄执行即可）

> 假设当前工作目录 `<ROOT>` 为本文件夹所在绝对路径（例如 `D:\Tools\antigravity-muse-bridge`）。下面命令全部在 **Windows PowerShell** 中执行。

### Step 1：检查前置环境（Node.js >= 22 LTS & Antigravity）
```powershell
node -v
Test-Path "$env:USERPROFILE\.gemini\config"
```
- **预期**：`node -v` 输出 `v22.x` 或更高版本（如 `v24.x`，`Desktop Relay` 需要 Node.js 22+ 内置 `WebSocket`）。
- **如果缺少 Node.js**：提示用户运行 `winget install OpenJS.NodeJS.LTS` 后重开终端。
- **如果缺少 `.gemini\config`**：提示用户先安装并打开一次 Google Antigravity 桌面版。

### Step 2：确认依赖与预构建成品就绪
如果使用的是 GitHub Releases 便携包，已附带预构建成品，**零编译即可直接运行**；若直接从 GitHub 源码克隆，部署脚本也会自动拉取依赖：
- 守护进程依赖：`node_modules\ws`（约 150 KB 纯 JS；如缺失运行 `npm.cmd install --omit=dev`）
- 桌面端三视图 MCP App 成品：`ui\dist\sidebar.html`、`ui\dist\dashboard.html`、`ui\dist\card.html`（已预打包单文件；只有修改了 `ui\src\*.ts` 或缺失时才需要进入 `ui\` 执行 `npm.cmd install` 和 `node build.mjs`）
- Edge 扩展成品：`extension\`（可直接被 Edge「加载解压缩的扩展」读取）

### Step 3：执行一键部署脚本（自动装插件 + 绑定路径 + 配开机自启 + 拉起守护进程）
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "<ROOT>\scripts\deploy-new-pc.ps1"
```
这条脚本会自动完成全部 6 件事：
1. 校验 Node.js >= 22 LTS；
2. 补齐 `ws` 依赖（若缺失）；
3. 校验 `ui\dist\{sidebar,dashboard,card}.html`（若缺失自动重建）；
4. 调用 `scripts\install-plugin.ps1` 将完整 v2.0 插件安装到 `%USERPROFILE%\.gemini\config\plugins\muse-bridge\`，并**自动把当前电脑真实的 `node.exe` 与 `<ROOT>\mcp\mcp-stdio.mjs` 绝对路径写入 `mcp_config.json` 和 `sidecar.json`（UTF-8 无 BOM）**，然后执行 `agy.exe plugin validate --strict` 严格校验；
5. 调用 `scripts\install-autostart.ps1` 在 Windows 当前用户启动目录创建静默自启快捷方式 `AntigravityMuseBridge.lnk` 并拉起 `127.0.0.1:18790` 守护进程；
6. 运行全量自动化单元测试并打印本机随机生成的 Bearer Token。

> **重要说明（如果你是在 Antigravity 的子终端内执行）**：
> Antigravity 终端结束后可能会回收它自己拉起的子进程。请提醒用户在文件资源管理器里**双击一次 `<ROOT>\启动桥接服务.bat`**（或在独立 PowerShell 运行一次 `scripts\start-daemon.ps1`），或者重启/重新登录电脑后由开机自启接管，守护进程即可永久独立常驻，重启 Antigravity 也不会掉线。

### Step 4：热重载 Antigravity 桌面版 MCP（免重启桌面版）
如果你当前就在 Antigravity 桌面版的对话里（环境变量中存在 `ANTIGRAVITY_LS_ADDRESS` 和 `ANTIGRAVITY_CSRF_TOKEN`），运行以下命令立即热重载插件 MCP 服务器：
```powershell
if ($env:ANTIGRAVITY_LS_ADDRESS -and $env:ANTIGRAVITY_CSRF_TOKEN) {
  Invoke-RestMethod -Method Post `
    -Uri "http://$($env:ANTIGRAVITY_LS_ADDRESS)/exa.language_server_pb.LanguageServerService/RefreshMcpServers" `
    -Headers @{ 'Content-Type' = 'application/json'; 'x-codeium-csrf-token' = $env:ANTIGRAVITY_CSRF_TOKEN } `
    -Body '{"serverName":"muse-bridge_muse-bridge"}'
}
```
如不在 Antigravity 对话环境中，提醒用户在 Antigravity 桌面版侧边栏点击 **Customizations / MCP Servers** 刷新（或重启一次 Antigravity 桌面版）即可看到：
- 右侧辅助面板 `+` 菜单出现 **「Muse 协同」**
- 左侧导航栏出现 **「Muse 协同大盘」**
- 插件页出现 **Muse Bridge**（包含 `muse` 子代理、`muse-loop` 技能、`AGENTS.md` 规则与 `Muse Desktop Relay` Sidecar）

### Step 5：运行自检并获取本机 Token
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "<ROOT>\scripts\doctor.ps1"
node "<ROOT>\scripts\muse-ctl.mjs" token
```
- 确认以下项全部为 **`[PASS]`**：Node.js、本地 Token、Antigravity v2.0 插件、UI 成品、Bridge Daemon (`127.0.0.1:18790`)。
- 如果 `Desktop Relay` 显示未连接：确认 Antigravity 桌面版已打开，并在 Antigravity 中检查 `sidecar://dashboard` 确保 `muse-bridge/desktop_relay` 已启用。

### Step 6：引导用户完成最后 2 步浏览器手动操作（必须由用户本人点选，AI 不可代劳）
向用户输出以下 2 步清单（附上 Step 5 查到的 `<ROOT>\extension` 路径和本机 Token）：

1. **在 Edge 中加载扩展并填入 Token**
   - 打开 `edge://extensions` → 右上角开启 **开发人员模式** → 点击 **加载解压缩的扩展** → 选择目录：`<ROOT>\extension`
   - 点击 Edge 右上角 **Muse Bridge** 图标 → 粘贴本机 Bearer Token → 点击 **保存并连接**。
2. **在 Muse 中创建专用旁聊 `AGY-Bridge` 并防休眠**
   - 打开已登录的 `https://muse.ai/` → 左侧 **「旁聊」** 点 `+` 新建会话，命名为 **`AGY-Bridge`** 并停留在此会话。
   - 在 `edge://settings/system/managePerformance` 将 `muse.ai` 加入 **「永不使这些站点进入休眠」**（并可右键固定标签页）。
   - 打开 `AGY-Bridge` 旁聊后，点扩展弹窗里的 **「运行 DOM 体检」**；如果按钮/输入框未命中，点 **「开始点选 DOM 校准」** 按浮窗提示点 4 下即可永久保存。
3. **（可选）为离线兜底授权 `agy.exe` CLI**
   - 平时 Antigravity 桌面版开着时，远程任务会自动通过 `Desktop Relay` 直接在**桌面版左侧 `Conversations` 栏新建可见对话**，**不需要**用到 `agy.exe`。
   - 如果希望在**关闭 Antigravity 桌面版时**手机仍能远程执行本地任务，可运行一次 `powershell -NoProfile -ExecutionPolicy Bypass -File "<ROOT>\scripts\login-agy.ps1"` 完成一次 Google OAuth 登录（该脚本会自动读取 Windows 系统代理，无需手动配代理环境变量）。

---

## 三、部署完成后的双端验收测试清单（AI 可直接引导用户验证）

| 验收项 | 操作方式 | 通过标准 |
| :--- | :--- | :--- |
| **1. 桌面端原生监控面板** | 在 Antigravity 桌面版右侧 `+` 打开 **「Muse 协同」**，左侧栏打开 **「Muse 协同大盘」** | 显示 Frosted Graphite 界面、7 态粒子球、Edge 扩展绿色已连接、`AGY-Bridge` 匹配、`Desktop Relay` 已连接、`activeBackend: desktop` |
| **2. 正向派活（Antigravity → Muse）** | 在 Antigravity 里说“用 `muse` 子代理（或 `muse_ask`）让 Muse 写一个快速排序函数” | 聊天内渲染交互卡片，右侧「Muse 协同」实时出现双向对话气泡，几秒后自动命中 `[AGY-DONE]` 返回完整代码 |
| **3. 反向控制（手机/网页 Muse → 桌面版 Antigravity）** | 在手机或 Edge 的 `AGY-Bridge` 里发 `/agy 列出 Downloads 目录下有哪些文件夹` | **Antigravity 桌面版左侧 `Conversations` 栏立即出现 `[Muse] 列出 Downloads...` 可见对话**，执行完自动往 `AGY-Bridge` 回传 `[AGY-RESULT]`（手机同步看到） |
| **4. 重复指令 & 防抢跑** | 连续发两次相同的 `/agy status` | 两次都立刻收到 `[AGY-STATUS]`，不会被吞，且 Muse 同轮不会抢跑降级 |
| **5. 安全可控（急停/越界拦截）** | 点「Muse 协同」红色急停按钮，或发 `/agy cwd=C:\Windows 测试` | 急停立即锁死（`killSwitch: true`）；越界目录立即返回 403 `[AGY-ERR]` 拦截 |

---

## 四、常见故障一秒速查（供新电脑 AI 排查）

1. **`npm` 在 PowerShell 报错 `无法加载文件 npm.ps1`**：改用 `npm.cmd`；运行 `.ps1` 务必带 `-ExecutionPolicy Bypass`。
2. **重启 Antigravity 后扩展显示「本地 Daemon 已断开」**：双击 `<ROOT>\启动桥接服务.bat` 让守护进程脱离 Antigravity 进程树独立常驻。
3. **手机/网页发 `/agy` 没有创建桌面版可见对话，而是走了 `agy-cli`**：检查 `doctor.ps1` 的 `Desktop Relay` 状态，确保 Antigravity 桌面版已打开且 `sidecar://dashboard` 中 `Muse Desktop Relay` 为运行中；检查 `%USERPROFILE%\.antigravity-muse-bridge\config.json` 中 `reverse.executorBackend` 为 `"auto"` 或 `"desktop"`。
4. **Muse 网页改版导致无法读取消息或点不了发送**：在 Edge 扩展弹窗或「Muse 协同大盘 → 系统控制」点 **「开始点选 DOM 校准」** 重新点选 4 个页面元素即可，无需改代码。
5. **需要允许操作 `Downloads` 以外的项目目录（如 `D:\Projects`）**：在「Muse 协同大盘 → 系统控制」或 `%USERPROFILE%\.antigravity-muse-bridge\config.json` 的 `reverse.allowedWorkspaces` 数组中追加该目录路径并保存。
6. **在代理环境下 `login-agy.ps1` 连接超时**：确认 Windows 系统代理已开启（或代理软件已开 TUN 模式），`login-agy.ps1` 与 `agy-cli-executor.mjs` 会自动读取系统代理并强制设置 `NO_PROXY=127.0.0.1,localhost`。
