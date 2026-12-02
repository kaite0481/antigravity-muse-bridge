#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_PORT = 18790;
const DEFAULT_HOST = '127.0.0.1';
const PLUGIN_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'muse-bridge');
const AGY_DEFAULT_PATH = path.join(os.homedir(), '.gemini', 'bin', 'agy.exe');

function getHomeDir() {
  return process.env.MUSE_BRIDGE_HOME || path.join(os.homedir(), '.antigravity-muse-bridge');
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function readToken(homeDir) {
  if (process.env.MUSE_BRIDGE_TOKEN) {
    return process.env.MUSE_BRIDGE_TOKEN.trim();
  }
  const tokenPath = path.join(homeDir, 'token');
  if (!fs.existsSync(tokenPath)) return '';
  return fs.readFileSync(tokenPath, 'utf8').trim();
}

function getBaseUrl(homeDir) {
  if (process.env.MUSE_BRIDGE_URL) {
    return process.env.MUSE_BRIDGE_URL.replace(/\/+$/, '');
  }
  const cfg = readJsonSafe(path.join(homeDir, 'config.json'));
  const port = cfg?.port || DEFAULT_PORT;
  const host = cfg?.host || DEFAULT_HOST;
  return `http://${host}:${port}`;
}

async function apiRequest(baseUrl, token, method, apiPath, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const res = await fetch(`${baseUrl}${apiPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }

  if (!res.ok) {
    const msg = data?.error || data?.message || `HTTP ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function parseFlags(args) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function printHelp() {
  console.log(`Antigravity <-> Muse Bridge CLI (muse-ctl)

用法:
  node scripts/muse-ctl.mjs <command> [options]

命令:
  status                          查看守护进程、Edge扩展、旁聊、agy.exe 与锁状态
  token                           打印本地 Bearer Token 与控制台 URL
  stop | kill                     紧急停止：中断任务并开启 Kill Switch
  abort                           中断当前进行中的任务（不开启 Kill Switch）
  resume | reset                  复位锁状态并关闭 Kill Switch
  doctor                          运行完整环境与连通性体检（含中文修复建议）
  send "<prompt>"                 发送正向任务到 Muse 并等待回复
  reverse "<prompt>" [options]    派发反向任务给 Antigravity (--cwd <dir> --mode <mode>)
  inspect                         触发一次 Muse DOM 结构体检
  help                            显示此帮助信息
`);
}

async function cmdStatus(baseUrl, token) {
  let health;
  try {
    health = await apiRequest(baseUrl, '', 'GET', '/api/v1/health');
  } catch (err) {
    console.error(`[离线] 无法连接到 Bridge Daemon (${baseUrl}): ${err.message}`);
    console.error('提示: 请先运行 powershell -ExecutionPolicy Bypass -File scripts/start-daemon.ps1');
    process.exitCode = 1;
    return;
  }

  if (!token) {
    console.error('[错误] 未找到本地 Token，无法查询 /api/v1/status');
    process.exitCode = 1;
    return;
  }

  const st = await apiRequest(baseUrl, token, 'GET', '/api/v1/status');
  const ext = st.extension || {};
  const agy = st.agyHealth || {};
  const relay = st.desktopRelay || {};

  console.log('=== Antigravity <-> Muse Bridge 状态 ===');
  console.log(`Daemon       : 运行中 (v${health.version || '?'}, ${baseUrl})`);
  console.log(`锁状态       : ${st.lockState} | KillSwitch: ${st.killSwitch ? '开启 (已拦截)' : '关闭'}`);
  console.log(`Edge 扩展    : ${ext.connected ? '已连接' : '未连接'}${ext.tabId ? ` (Tab ${ext.tabId})` : ''}`);
  console.log(`绑定旁聊     : ${ext.sideChatName || st.config?.boundSideChat || 'AGY-Bridge'} | 匹配: ${ext.sideChatMatched ? '是' : '否'} | DOM已校准: ${ext.calibrated ? '是' : '否'}`);
  console.log(`Desktop Relay: ${relay.connected ? `已连接 (${relay.projectId || relay.lsAddress || 'ready'})` : '未连接'} | 当前反向后端: ${st.activeBackend || (relay.connected ? 'desktop' : 'agy-cli')}`);
  if (!relay.connected) {
    console.log('  ↳ 提示: 在 Antigravity 桌面版打开 sidecar://dashboard 启用 muse-bridge/desktop_relay 即可让远程任务直接出现在左侧对话栏；未启用时自动回退到 agy.exe');
  }
  console.log(`agy.exe      : ${agy.installed ? `已安装 (v${agy.version || '?'})` : '未找到'} | 登录: ${agy.authenticated ? '已登录' : '未登录'}`);
  if (!agy.authenticated && agy.message) {
    console.log(`  ↳ 提示: ${agy.message}`);
  }
  console.log(`正向会话     : ${st.activeForwardSession ? `${st.activeForwardSession.sessionId} (R${st.activeForwardSession.round}/${st.activeForwardSession.maxRounds})` : '无'}`);
  console.log(`反向任务     : ${st.activeReverseTask ? `${st.activeReverseTask.taskId} (${st.activeReverseTask.status})` : '无'}`);
}

function cmdToken(homeDir, baseUrl) {
  const tokenPath = path.join(homeDir, 'token');
  const token = readToken(homeDir);
  console.log(`Dashboard URL : ${baseUrl}/`);
  console.log(`Token 文件    : ${tokenPath}`);
  if (!token) {
    console.log('Token 内容    : (未生成 — 请先启动 Daemon)');
    process.exitCode = 1;
    return;
  }
  console.log(`Bearer Token  : ${token}`);
}

async function cmdAbort(baseUrl, token, enableKillSwitch) {
  const res = await apiRequest(baseUrl, token, 'POST', '/api/v1/control/abort', {
    enableKillSwitch,
    reason: enableKillSwitch ? 'muse-ctl stop/kill' : 'muse-ctl abort',
  });
  console.log(enableKillSwitch
    ? '🛑 已发送紧急停止信号，并开启 Kill Switch。'
    : '⏹ 已中断当前任务。');
  if (res.lockState) console.log(`当前锁状态: ${res.lockState}`);
}

async function cmdReset(baseUrl, token) {
  const res = await apiRequest(baseUrl, token, 'POST', '/api/v1/control/reset', {});
  console.log('🔄 已复位锁状态并关闭 Kill Switch。');
  if (res.lockState) console.log(`当前锁状态: ${res.lockState}`);
}

async function cmdDoctor(homeDir, baseUrl, token) {
  console.log('=== Antigravity <-> Muse Bridge 环境体检 (Doctor) ===\n');
  let failures = 0;

  const pass = (name, detail) => console.log(`[PASS] ${name}: ${detail}`);
  const warn = (name, detail, fix) => {
    console.log(`[WARN] ${name}: ${detail}`);
    if (fix) console.log(`       修复: ${fix}`);
  };
  const fail = (name, detail, fix) => {
    failures += 1;
    console.log(`[FAIL] ${name}: ${detail}`);
    if (fix) console.log(`       修复: ${fix}`);
  };

  // 1. Node version
  const major = Number(process.versions.node.split('.')[0]);
  if (major >= 20) {
    pass('Node.js 版本', `${process.version} (${process.execPath})`);
  } else {
    fail('Node.js 版本', `${process.version} 过旧`, '请安装 Node.js >= 20');
  }

  // 2. Token file
  const tokenPath = path.join(homeDir, 'token');
  if (token && fs.existsSync(tokenPath)) {
    pass('本地 Token', `已就绪 (${tokenPath})`);
  } else if (token) {
    pass('本地 Token', '已通过环境变量 MUSE_BRIDGE_TOKEN 提供');
  } else {
    fail('本地 Token', `未找到 ${tokenPath}`, '运行 scripts/start-daemon.ps1 启动守护进程以自动生成 Token');
  }

  // 3. Plugin installed (v2.0 complete bundle)
  const pluginFiles = [
    'plugin.json',
    'mcp_config.json',
    path.join('assets', 'logo.svg'),
    path.join('agents', 'muse.md'),
    path.join('rules', 'AGENTS.md'),
    path.join('skills', 'muse-loop', 'SKILL.md'),
    path.join('sidecars', 'desktop_relay', 'sidecar.json'),
    path.join('sidecars', 'desktop_relay', 'relay.mjs'),
    path.join('sidecars', 'desktop_relay', 'transcript-reader.mjs'),
  ];
  const missingPlugin = pluginFiles.filter((f) => !fs.existsSync(path.join(PLUGIN_DIR, f)));
  if (missingPlugin.length === 0) {
    pass('Antigravity 插件 (v2.0)', `已安装至 ${PLUGIN_DIR}`);
  } else {
    warn('Antigravity 插件 (v2.0)', `缺少文件: ${missingPlugin.join(', ')}`, '运行 powershell -ExecutionPolicy Bypass -File scripts/install-plugin.ps1');
  }

  // 3b. MCP App 3-view UI bundles
  const uiFiles = ['sidebar.html', 'dashboard.html', 'card.html'];
  const missingUi = uiFiles.filter((f) => !fs.existsSync(path.join(ROOT_DIR, 'ui', 'dist', f)));
  if (missingUi.length === 0) {
    pass('MCP App 视图构建 (ui/dist)', 'sidebar.html, dashboard.html, card.html 已就绪');
  } else {
    warn('MCP App 视图构建 (ui/dist)', `缺少文件: ${missingUi.join(', ')}`, '运行 npm.cmd run build:ui');
  }

  // 4. Daemon reachable + status
  let status = null;
  try {
    const health = await apiRequest(baseUrl, '', 'GET', '/api/v1/health');
    pass('Bridge Daemon', `在线 (${baseUrl}, v${health.version || '?'})`);
    if (token) {
      status = await apiRequest(baseUrl, token, 'GET', '/api/v1/status');
    }
  } catch (err) {
    fail('Bridge Daemon', `未运行或不可达 (${err.message})`, '运行 powershell -ExecutionPolicy Bypass -File scripts/start-daemon.ps1');
  }

  if (status) {
    const ext = status.extension || {};
    if (ext.connected) {
      pass('Edge 扩展连接', `已连接 (Tab ${ext.tabId || '?'})`);
    } else {
      warn('Edge 扩展连接', '尚未连接', '在 Edge 加载 extension/ 目录，打开 https://muse.ai 并粘贴 Token（运行 muse-ctl.mjs token 获取）');
    }

    if (ext.connected && ext.sideChatMatched) {
      pass('绑定旁聊匹配', `已匹配 "${ext.sideChatName || 'AGY-Bridge'}"`);
    } else if (ext.connected) {
      warn('绑定旁聊匹配', `当前未处于 "${status.config?.boundSideChat || 'AGY-Bridge'}"`, '在 Muse 左侧「旁聊」点 + 新建并切换到 AGY-Bridge');
    }

    if (ext.connected && ext.calibrated) {
      pass('Muse DOM 校准', '已校准');
    } else if (ext.connected) {
      warn('Muse DOM 校准', '尚未校准（将使用启发式定位）', '在控制台或扩展弹窗点击「DOM 体检」或「点选校准」');
    }

    const relay = status.desktopRelay || {};
    const activeBackend = status.activeBackend || (relay.connected ? 'desktop' : 'agy-cli');
    if (relay.connected) {
      pass('Desktop Relay (sidecars/desktop_relay)', `已连接 | 当前反向后端: ${activeBackend}`);
    } else {
      warn(
        'Desktop Relay (sidecars/desktop_relay)',
        `未连接 | 当前反向后端: ${activeBackend}`,
        '在 Antigravity 桌面版打开 sidecar://dashboard 启用 muse-bridge/desktop_relay 即可让远程任务直接出现在左侧对话栏；未启用时自动回退到 agy.exe'
      );
    }

    const agy = status.agyHealth || {};
    if (agy.installed && agy.authenticated) {
      pass('agy.exe (Goal 2)', `已安装 (v${agy.version || '?'}) 且已登录`);
    } else if (agy.installed) {
      warn('agy.exe (Goal 2)', '已安装但尚未完成登录（Goal 2 反向控制需要）', '运行 powershell -ExecutionPolicy Bypass -File scripts/login-agy.ps1 完成一次 OAuth 登录');
    } else {
      fail('agy.exe (Goal 2)', '未检测到 agy.exe', `确认 ${AGY_DEFAULT_PATH} 是否存在`);
    }
  } else {
    if (fs.existsSync(AGY_DEFAULT_PATH)) {
      pass('agy.exe 文件', `存在 (${AGY_DEFAULT_PATH})，待 Daemon 启动后检测登录态`);
    } else {
      warn('agy.exe 文件', `未在默认路径找到 ${AGY_DEFAULT_PATH}`, '请确认 Antigravity CLI 已安装');
    }
  }

  console.log('');
  if (failures === 0) {
    console.log('体检完成：核心服务无阻塞错误。');
  } else {
    console.log(`体检完成：发现 ${failures} 项错误，请按上方提示修复。`);
    process.exitCode = 1;
  }
}

async function cmdSend(baseUrl, token, prompt) {
  if (!prompt) {
    console.error('用法: node scripts/muse-ctl.mjs send "<prompt>"');
    process.exitCode = 1;
    return;
  }
  console.log(`正在发送正向任务到 Muse...\n`);
  const res = await apiRequest(baseUrl, token, 'POST', '/api/v1/forward/send', {
    prompt,
    waitForReply: true,
  });
  console.log(`Session: ${res.sessionId} | Round: ${res.round}/${res.maxRounds} | Status: ${res.status}`);
  if (res.reply?.content) {
    console.log('\n--- Muse 回复 ---');
    console.log(res.reply.content);
  } else {
    console.log(JSON.stringify(res, null, 2));
  }
}

async function cmdReverse(baseUrl, token, prompt, flags) {
  if (!prompt) {
    console.error('用法: node scripts/muse-ctl.mjs reverse "<prompt>" [--cwd <dir>] [--mode <mode>]');
    process.exitCode = 1;
    return;
  }
  const payload = {
    source: 'api',
    prompt,
    ...(flags.cwd ? { cwd: flags.cwd } : {}),
    ...(flags.mode ? { mode: flags.mode } : {}),
  };
  const dispatch = await apiRequest(baseUrl, token, 'POST', '/api/v1/reverse/dispatch', payload);
  console.log(`已派发反向任务: ${dispatch.taskId} (${dispatch.status})`);

  const terminal = new Set(['completed', 'failed', 'error', 'aborted', 'timeout', 'auth_required']);
  while (true) {
    await new Promise((r) => setTimeout(r, 1500));
    const task = await apiRequest(baseUrl, token, 'GET', `/api/v1/reverse/tasks/${encodeURIComponent(dispatch.taskId)}`);
    if (terminal.has(task.status)) {
      console.log(`\n任务结束: ${task.status} (${task.durationMs || 0}ms)`);
      if (task.output) {
        console.log('\n--- Antigravity 输出 ---');
        console.log(task.output);
      }
      if (task.error) {
        console.error(`\n错误: ${task.error}`);
      }
      if (task.status !== 'completed') process.exitCode = 1;
      break;
    }
  }
}

async function cmdInspect(baseUrl, token) {
  const res = await apiRequest(baseUrl, token, 'POST', '/api/v1/forward/inspect-dom', {});
  console.log('=== Muse DOM 体检结果 ===');
  console.log('建议选择器:', JSON.stringify(res.suggestedSelectors || {}, null, 2));
  if (res.snapshot) {
    console.log('快照摘要:', JSON.stringify({
      url: res.snapshot.url,
      title: res.snapshot.title,
      sideChatTitle: res.snapshot.sideChat?.sideChatName || res.snapshot.sideChatTitle,
      candidates: res.snapshot.candidates ? Object.keys(res.snapshot.candidates) : undefined,
    }, null, 2));
  }
}

async function main() {
  const { positional, flags } = parseFlags(process.argv.slice(2));
  const cmd = positional[0];
  if (!cmd || cmd === 'help' || flags.help || flags.h) {
    printHelp();
    return;
  }

  const homeDir = getHomeDir();
  const baseUrl = getBaseUrl(homeDir);
  const token = readToken(homeDir);

  switch (cmd) {
    case 'status':
      await cmdStatus(baseUrl, token);
      break;
    case 'token':
      cmdToken(homeDir, baseUrl);
      break;
    case 'stop':
    case 'kill':
      await cmdAbort(baseUrl, token, true);
      break;
    case 'abort':
      await cmdAbort(baseUrl, token, false);
      break;
    case 'resume':
    case 'reset':
      await cmdReset(baseUrl, token);
      break;
    case 'doctor':
      await cmdDoctor(homeDir, baseUrl, token);
      break;
    case 'send':
      await cmdSend(baseUrl, token, positional.slice(1).join(' '));
      break;
    case 'reverse':
      await cmdReverse(baseUrl, token, positional.slice(1).join(' '), flags);
      break;
    case 'inspect':
      await cmdInspect(baseUrl, token);
      break;
    default:
      console.error(`未知命令: ${cmd}`);
      printHelp();
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`执行失败: ${err.message}`);
  process.exitCode = 1;
});
