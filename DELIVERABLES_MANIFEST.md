# Antigravity ↔ Muse 双向自动交互系统 v3.3.2 — 源码与成品清单

本归档包含**全部原始源代码**、**开箱即用的预构建成品**、**自动化测试套件**与**新电脑傻瓜式部署说明书**，不含任何个人账号密码、2FA 密钥、Token 或运行日志。

---

## 一、快速入口（成品 & 说明书）

| 文件 / 目录 | 类型 | 说明 |
| :--- | :--- | :--- |
| `antigravity-muse-bridge-installer.exe` | **独立 GUI/CLI 安装器** | GitHub Release 预构建独立安装器（C# 5.0 / .NET 4.8，内置离线载荷与 `node_modules/ws`，支持一键启用 **Muse 桌面直连**、自动重启 Antigravity 刷新插件、升级修复与彻底卸载，含 `--install`/`--uninstall`/`--enable-desktop-cdp`/`--disable-desktop-cdp`/`--cdp-port`/`--restart-antigravity`/`--status`/`--version`） |
| `一键部署到新电脑.bat` | **零粘贴安装器** | 双击全自动装 Node 22、插件、自启、生成免密配对 `local-pair.json`、复制扩展路径到剪贴板并开 Edge（零二进制备选方案） |
| `scripts\web-install.ps1` | **1 行在线安装** | 复制 `irm .../web-install.ps1 \| iex` 自动拉取最新便携包并完成全量部署 |
| `管理工具箱.bat` | **一站式菜单** | 双击打开 1~9 中文傻瓜交互菜单（复制 Token、体检、启停服务、弹窗添加工作区目录、登录 `agy.exe`、卸载自启与跑单测） |
| `启动桥接服务.bat` | **成品脚本** | 独立于 Antigravity 启动后台桥接服务（重启 Antigravity 不断连） |
| `停止桥接服务.bat` | **成品脚本** | 干净停止本地桥接守护进程 |
| `README.md` | **中文总说明书** | 完整架构图、功能亮点、零 AI 双击部署指南、手机端指令模板与排错说明 |
| `DELIVERABLES_MANIFEST.md` | **资产清单** | 本文档：源码、成品与协议归属全览 |
| `AI_DEPLOY_PROMPT.md` | **可选 AI 手册** | （可选）供习惯让 AI 代理辅助排错或自动部署时使用的 SOP 参考手册 |

---

## 二、预构建成品（开箱即用，无需编译）

| 路径 | 说明 |
| :--- | :--- |
| `ui/dist/sidebar.html` (~307 KiB) | Antigravity 桌面版右侧辅助面板（`aux_pane` ·「Muse 协同」）单文件 SEP-1865 MCP App 成品 |
| `ui/dist/dashboard.html` (~333 KiB) | Antigravity 桌面版左侧全屏监控大盘（`global` ·「Muse 协同大盘」）单文件 MCP App 成品 |
| `ui/dist/card.html` (~293 KiB) | Antigravity 聊天气泡内联交互卡片单文件 MCP App 成品 |
| `extension/` | 完整 Edge Manifest V3 浏览器扩展成品（在 `edge://extensions` 直接「加载解压缩的扩展」选中此目录） |
| `plugin/` | 完整 Antigravity v2.0 插件源包（含 `muse` 子代理、`muse-loop` 技能、`AGENTS.md` 规则、`desktop_relay` Sidecar、MCP 配置与 SVG 图标；通过 `scripts\install-plugin.ps1` 自动动态绑定本机路径安装） |
| `node_modules/ws/` (~150 KiB) | 守护进程唯一运行时依赖（纯 JS WebSocket 库，无原生二进制，离线可直接启动） |

---

## 三、原始源代码结构

### 1. 本地桥接守护进程与共享协议（Node.js >= 22 LTS ESM）
- `package.json` / `package-lock.json`：根工程配置与测试脚本
- `shared/protocol.mjs`：WS/HTTP 消息信封、防死循环前缀（`[AGY-TASK`/`[AGY-STATUS`/`[AGY-RESULT`/`[AGY-ERR`/`[AGY-DONE]`）、SHA-256 哈希、分段器、`/agy` 与 `agy-cmd` 解析器
- `shared/config.mjs`：配置与持久化存储管理（自动按 `os.homedir()` 解析 `%USERPROFILE%\.antigravity-muse-bridge\`，零硬编码用户名）
- `daemon/server.mjs`：仅监听 `127.0.0.1:18790` 的 HTTP/WS/SSE 主服务、CSRF 保护、非阻塞健康检查、`/api/v1/telemetry` 指标聚合与桌面/CLI 混合执行路由
- `daemon/updater.mjs`：GitHub Release 自动检查更新引擎（内置 Windows 系统代理兜底、GitHub HTTPS 白名单、强制 SHA-256 校验与脱离守护进程树的静默原地升级启动器）
- `daemon/muse-desktop-cdp.mjs`：零依赖原生 Meta Muse Windows 桌面端（`Muse.Root.exe` WebView2 `127.0.0.1:9229`）CDP 直连引擎，隔离注入运行时 shim（不改 `window.chrome`），支持自动切换旁聊与无感断线重连
- `daemon/ws-hub.mjs`：双通道中心（`muse-desktop-cdp` 优先 + Edge `/ws/extension` 热备防重与无缝故障切换；`/ws/desktop-relay` 连接 Antigravity 桌面端 Sidecar）
- `daemon/forward-manager.mjs`：目标一正向编排器（会话轮次 `maxRounds`、冷却、超时、严控旁聊）
- `daemon/reverse-manager.mjs`：目标二反向编排器（工作区白名单 403 拦截、会话按 `{id, mode, cwd}` 隔离、20 秒防 Muse 同轮重复触发、防模式降级）
- `daemon/state-machine.mjs`：方向互斥锁（`IDLE / FORWARD_BUSY / REVERSE_BUSY / ABORTED`）与全局 `killSwitch`
- `daemon/echo-registry.mjs`：500 条出站 SHA-256 回声指纹表与触发去重表
- `daemon/logger.mjs`：脱敏结构化 JSONL 审计日志与 SSE 推送

### 2. Antigravity 桌面版原生融合层（MCP Apps + 子代理 + Sidecar + CLI 兜底）
- `mcp/mcp-stdio.mjs`：零依赖 SEP-1865 MCP Apps Stdio Server（暴露 `ui://muse-bridge/{sidebar,dashboard,card}.html`、9 个模型工具 + `muse_sidebar`/`muse_dashboard` 入口工具 + 7 个 `visibility:["app"]` 零主模型 Token 轮询工具）
- `plugin/plugin.json` & `plugin/mcp_config.json` & `plugin/assets/logo.svg`：Antigravity v2.0 插件清单
- `plugin/agents/muse.md`：原生 `muse` 子代理定义（集成进 Antigravity 桌面版 Subagents）
- `plugin/rules/AGENTS.md`：常驻双模型协同与防死循环规则
- `plugin/skills/muse-loop/SKILL.md`：正向自动派活 → 本地验证 → 迭代续跑闭环技能
- `plugin/sidecars/desktop_relay/sidecar.json`、`relay.mjs`、`transcript-reader.mjs`：Antigravity 桌面版原生 Sidecar，调用 `ConversationService/CreateConversation` 与 `agentapi send-message` 在桌面版左侧栏创建真实可见对话，并从 `transcript.jsonl` / `transcript_full.jsonl` 回传结果（CSRF Token 绝不出进程）
- `executor/hybrid-executor.mjs`、`agy-cli-executor.mjs`、`mock-executor.mjs`、`index.mjs`：桌面 Sidecar 优先 + `agy.exe` CLI 自动兜底执行器（含 Windows 系统代理自动继承、`NO_PROXY` 本地回环保护、Windows 进程树强杀与工作区边界校验）

### 3. Frosted Graphite 三视图原生 MCP App 源码（TypeScript + esbuild）
- `ui/package.json`、`ui/build.mjs`：极简 2 依赖单文件打包管线（`@modelcontextprotocol/ext-apps` + `esbuild`，内置 `trim-zod-locales` 裁剪）
- `ui/LICENSE-MIT-ATTRIBUTION.md`：MIT 开源致谢（源自 `poliucode/antigravity-codex-mcp`）
- `ui/src/sidebar.ts`、`dashboard.ts`、`card.ts`、`shared.ts`、`particle-orb.ts`、`markdown.ts`、`i18n.ts`、`icons.ts`：三视图完整 TypeScript 源码

### 4. Edge MV3 浏览器扩展源码
- `extension/manifest.json`：最小权限清单（仅 `https://muse.ai/*` 与 `http://127.0.0.1:18790/*`，零 Cookie/凭据权限）
- `extension/background.js`：Service Worker 持久化 WS 连接、免粘贴 `local-pair.json` 自动配对、120s TTL 待发队列、30s alarm 巡检、60s 僵尸连接自愈与图标状态角标（`ON`/`!`/`OFF`/`STOP`）
- `extension/content.js`、`dom-engine.js`、`protocol-parser.js`：6 层旁聊检测（含 `[data-testid="hatch-chat-switcher-trigger"]`、折叠侧栏 `a[href]` 与持久化 `boundThreadPaths`）、流式 `agy-cmd` 稳态捕获、中文日期清理、`<aside>` 忙态隔离、20s 心跳保活与失败触发器自动回滚重试
- `extension/popup.html`、`popup.css`、`popup.js`、`pixel-pets.js`、`icons/*.png`（含 `icons/support-wechat-qr.png`）：暗色中文扩展弹窗与「支持作者 · 像素萌宠乐园」互动弹层
- `assets/`：高清 `logo.png`、脱敏界面预览图（`extension-popup.png`、`support-pets.png`）与微信收款码 `support-wechat-qr.png`

### 5. 独立安装器、备用本地 Web 控制台、运维脚本 & 自动化测试
- `installer/MuseBridgeInstaller.cs`、`installer/installer.manifest`：独立 Windows GUI/CLI 安装器与卸载器源码（暗色 Frosted-Graphite WinForms、`asInvoker`、Per-Monitor V2 DPI）
- `dashboard/index.html`、`app.js`、`styles.css`：轻量级备用浏览器控制台（`http://127.0.0.1:18790/`）
- `scripts/enable-muse-desktop-cdp.ps1`、`disable-muse-desktop-cdp.ps1`、`build-installer.ps1`、`web-install.ps1`、`deploy-new-pc.ps1`、`toolbox.ps1`、`install-plugin.ps1`、`install-autostart.ps1`、`uninstall-autostart.ps1`、`start-daemon.ps1`、`stop-daemon.ps1`、`doctor.ps1`、`login-agy.ps1`、`launch-daemon-hidden.vbs`、`muse-ctl.mjs`
- `tests/daemon.test.mjs`、`tests/agy-integration.test.mjs`、`tests/extension-logic.test.mjs`、`tests/muse-desktop-cdp.test.mjs`（60 项全量自动化单测、CDP 联调与回归测试，附带 `.github/workflows/ci.yml` Windows CI 构建与自检）
