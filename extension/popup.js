'use strict';

const els = {
  badgeWs: document.getElementById('badge-ws'),
  valWs: document.getElementById('val-ws'),
  valTab: document.getElementById('val-tab'),
  valSidechat: document.getElementById('val-sidechat'),
  valCalibrated: document.getElementById('val-calibrated'),
  btnKillSwitch: document.getElementById('btn-kill-switch'),
  btnPicker: document.getElementById('btn-picker'),
  btnInspect: document.getElementById('btn-inspect'),
  btnDashboard: document.getElementById('btn-dashboard'),
  btnFocusMuse: document.getElementById('btn-focus-muse'),
  btnBindThread: document.getElementById('btn-bind-thread'),
  inputDaemonUrl: document.getElementById('input-daemon-url'),
  inputToken: document.getElementById('input-token'),
  btnToggleToken: document.getElementById('btn-toggle-token'),
  inputSidechat: document.getElementById('input-sidechat'),
  chkStrictSidechat: document.getElementById('chk-strict-sidechat'),
  chkCleanChat: document.getElementById('chk-clean-chat'),
  btnSave: document.getElementById('btn-save'),
  btnTest: document.getElementById('btn-test'),
  btnBootstrap: document.getElementById('btn-bootstrap'),
  outputBox: document.getElementById('output-box'),
  btnSupportAuthor: document.getElementById('btn-support-author'),
  supportOverlay: document.getElementById('support-overlay'),
  btnSupportClose: document.getElementById('btn-support-close'),
  btnSupportBack: document.getElementById('btn-support-back'),
  btnSupportPoke: document.getElementById('btn-support-poke'),
  supportPokeText: document.getElementById('support-poke-text'),
  petCanvas: document.getElementById('pet-canvas'),
  petBubble: document.getElementById('pet-bubble')
};

let currentKillSwitch = false;
let petPlayground = null;

function showOutput(text, kind = '') {
  els.outputBox.className = `output-box ${kind}`.trim();
  els.outputBox.textContent = text;
}

function sendBg(msg) {
  if (typeof chrome === 'undefined' || !chrome.runtime || typeof chrome.runtime.sendMessage !== 'function') {
    if (msg?.type === 'popup.get_state' && new URLSearchParams(window.location.search).get('demo') === '1') {
      return Promise.resolve({
        ok: true,
        state: {
          daemonUrl: 'http://127.0.0.1:18790',
          hasToken: true,
          token: 'demo-local-token-preview',
          wsStatus: 'connected',
          killSwitch: false,
          config: { boundSideChat: 'AGY-Bridge', strictSideChat: true },
          selectors: { input: 'textarea', messageList: '.chat-list', source: 'picker' },
          tabState: { connected: true, tabId: 1, sideChatName: 'AGY-Bridge', sideChatMatched: true, calibrated: true, busy: false }
        }
      });
    }
    return Promise.resolve({ ok: false, error: 'Extension runtime unavailable' });
  }
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (resp) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
      } else {
        resolve(resp || { ok: false, error: 'Empty response' });
      }
    });
  });
}

function renderState(s) {
  if (!s) return;

  currentKillSwitch = Boolean(s.killSwitch);

  if (s.wsStatus === 'connected') {
    els.badgeWs.className = 'badge badge-ok';
    els.badgeWs.textContent = '已连接';
    els.valWs.className = 'value val-ok';
    els.valWs.textContent = 'WS 在线';
  } else if (s.wsStatus === 'connecting') {
    els.badgeWs.className = 'badge badge-warn';
    els.badgeWs.textContent = '连接中…';
    els.valWs.className = 'value val-warn';
    els.valWs.textContent = '正在重连';
  } else if (s.wsStatus === 'auth_error') {
    els.badgeWs.className = 'badge badge-off';
    els.badgeWs.textContent = 'Token 无效';
    els.valWs.className = 'value val-err';
    els.valWs.textContent = '认证失败';
  } else {
    els.badgeWs.className = 'badge badge-off';
    els.badgeWs.textContent = '未连接';
    els.valWs.className = 'value val-err';
    els.valWs.textContent = s.hasToken ? '已断开' : '待填 Token';
  }

  const tab = s.tabState || {};
  if (tab.connected && tab.tabId) {
    els.valTab.className = 'value val-ok';
    els.valTab.textContent = tab.busy ? '在线 (生成中)' : '已就绪';
  } else {
    els.valTab.className = 'value val-warn';
    els.valTab.textContent = '未找到 muse.ai';
  }

  const boundName = s.config?.boundSideChat || 'AGY-Bridge';
  if (tab.connected) {
    if (tab.sideChatMatched) {
      els.valSidechat.className = 'value val-ok';
      els.valSidechat.textContent = `✔ ${tab.sideChatName || boundName}`;
      els.valSidechat.title = `已匹配旁聊「${tab.sideChatName || boundName}」`;
    } else {
      els.valSidechat.className = 'value val-warn';
      els.valSidechat.textContent = `⚠ ${tab.sideChatName || '主聊天'}`;
      els.valSidechat.title = `当前会话「${tab.sideChatName || '未知'}」未匹配目标旁聊「${boundName}」；若已在旁聊中可点击「绑定当前页为旁聊」`;
    }
  } else {
    els.valSidechat.className = 'value';
    els.valSidechat.textContent = `目标: ${boundName}`;
    els.valSidechat.title = '';
  }

  if (tab.calibrated || (s.selectors?.input && s.selectors?.messageList)) {
    els.valCalibrated.className = 'value val-ok';
    els.valCalibrated.textContent = `已校准 (${s.selectors?.source || 'custom'})`;
  } else {
    els.valCalibrated.className = 'value';
    els.valCalibrated.textContent = '自动启发式';
  }

  if (currentKillSwitch) {
    els.btnKillSwitch.classList.add('is-active');
    els.btnKillSwitch.textContent = '▶ 紧急停止已开启 · 点击恢复';
  } else {
    els.btnKillSwitch.classList.remove('is-active');
    els.btnKillSwitch.textContent = '🛑 紧急停止 (Kill Switch)';
  }

  if (document.activeElement !== els.inputDaemonUrl) {
    els.inputDaemonUrl.value = s.daemonUrl || 'http://127.0.0.1:18790';
  }
  if (document.activeElement !== els.inputToken && s.token) {
    els.inputToken.value = s.token;
  }
  if (document.activeElement !== els.inputSidechat) {
    els.inputSidechat.value = boundName;
  }
  els.chkStrictSidechat.checked = s.config?.strictSideChat !== false;
  if (els.chkCleanChat) els.chkCleanChat.checked = s.config?.ui?.cleanChatMode !== false;

  if (s.wsLastError && s.wsStatus !== 'connected') {
    showOutput(s.wsLastError, 'err');
  }
}

async function refresh() {
  const res = await sendBg({ type: 'popup.get_state' });
  if (res.ok) {
    renderState(res.state);
  } else {
    showOutput(res.error || '无法读取扩展状态', 'err');
  }
}

els.btnToggleToken.addEventListener('click', () => {
  els.inputToken.type = els.inputToken.type === 'password' ? 'text' : 'password';
});

els.btnSave.addEventListener('click', async () => {
  const res = await sendBg({
    type: 'popup.save_settings',
    daemonUrl: els.inputDaemonUrl.value.trim(),
    token: els.inputToken.value.trim(),
    boundSideChat: els.inputSidechat.value.trim() || 'AGY-Bridge',
    strictSideChat: els.chkStrictSidechat.checked,
    cleanChatMode: els.chkCleanChat ? els.chkCleanChat.checked : true
  });
  if (res.ok) {
    showOutput('配置已保存，正在连接本地 Bridge Daemon…', 'ok');
    setTimeout(refresh, 500);
  } else {
    showOutput(res.error || '保存失败', 'err');
  }
});

els.btnTest.addEventListener('click', async () => {
  showOutput('正在测试本地 Daemon 连接…');
  await sendBg({
    type: 'popup.save_settings',
    daemonUrl: els.inputDaemonUrl.value.trim(),
    token: els.inputToken.value.trim(),
    boundSideChat: els.inputSidechat.value.trim() || 'AGY-Bridge',
    strictSideChat: els.chkStrictSidechat.checked,
    cleanChatMode: els.chkCleanChat ? els.chkCleanChat.checked : true
  });
  const res = await sendBg({ type: 'popup.test_connection' });
  if (res.ok) {
    const st = res.status || {};
    showOutput(
      `连接成功！\n锁状态: ${st.lockState || 'IDLE'}\nKill Switch: ${st.killSwitch ? '开启' : '关闭'}\nagy.exe: ${st.agyHealth?.authenticated ? '已登录' : (st.agyHealth?.message || '未检查')}`,
      'ok'
    );
  } else {
    showOutput(res.error || '连接测试失败', 'err');
  }
  setTimeout(refresh, 400);
});

els.btnBootstrap.addEventListener('click', async () => {
  showOutput('正在尝试从本地服务读取 Token…');
  const res = await sendBg({ type: 'popup.bootstrap_token' });
  if (res.ok && res.token) {
    els.inputToken.value = res.token;
    showOutput('已自动获取并保存 Token，正在建立 WebSocket 连接！', 'ok');
    setTimeout(refresh, 400);
  } else {
    showOutput(res.error || '自动获取失败，请从 Dashboard 复制 Token。', 'err');
  }
});

els.btnKillSwitch.addEventListener('click', async () => {
  const next = !currentKillSwitch;
  const res = await sendBg({ type: 'popup.toggle_kill_switch', enabled: next });
  if (res.ok) {
    showOutput(next ? '已触发紧急停止！所有任务与生成已中止。' : '已解除紧急停止，桥接恢复待命。', next ? 'err' : 'ok');
    refresh();
  } else {
    showOutput(res.error || '操作失败', 'err');
  }
});

els.btnPicker.addEventListener('click', async () => {
  const res = await sendBg({ type: 'popup.start_picker' });
  if (res.ok) {
    showOutput('已在 Muse 页面开启点选校准浮层，请按页面提示依次点击目标元素。', 'ok');
    window.close();
  } else {
    showOutput(res.error || '无法开启点选校准', 'err');
  }
});

els.btnInspect.addEventListener('click', async () => {
  showOutput('正在对 muse.ai 页面运行结构体检…');
  const res = await sendBg({ type: 'popup.inspect_dom' });
  if (res.ok && res.data) {
    const d = res.data.snapshot?.detected || {};
    const side = res.data.snapshot?.sideChat || {};
    const lines = [
      `会话: ${side.sideChatName || '未知'} (${side.sideChatMatched ? '✔ 匹配' : '⚠ 未匹配'})`,
      `输入框: ${d.input?.selector || '未检测到'}`,
      `发送按钮: ${d.sendButton?.selector || '将使用 Enter 回退'}`,
      `消息列表: ${d.messageList?.selector || '未检测到'} (共 ${d.messageCount ?? 0} 条)`,
      `用户气泡: ${d.userMessageCount ?? 0} | 助手气泡: ${d.assistantMessageCount ?? 0} | 快捷按钮: ${d.quickReplyTotal ?? 0}`
    ];
    showOutput(lines.join('\n'), d.input && d.messageList ? 'ok' : 'err');
    refresh();
  } else {
    showOutput(res.error || 'DOM 体检失败', 'err');
  }
});

els.btnDashboard.addEventListener('click', async () => {
  await sendBg({ type: 'popup.open_dashboard' });
});

els.btnFocusMuse.addEventListener('click', async () => {
  await sendBg({ type: 'popup.focus_muse_tab' });
});

if (els.btnBindThread) {
  els.btnBindThread.addEventListener('click', async () => {
    showOutput('正在绑定当前 Muse 页面 URL 为专用旁聊…');
    const res = await sendBg({ type: 'popup.bind_current_thread' });
    if (res.ok) {
      showOutput(
        `已绑定旁聊「${res.boundSideChat}」-> ${res.threadPath}${res.syncedToDaemon ? '\n已同步并持久化到本地 Daemon！' : '\n已保存在本地扩展（Daemon 上线后自动同步）。'}`,
        'ok'
      );
      refresh();
    } else {
      showOutput(res.error || '绑定当前旁聊失败', 'err');
    }
  });
}

// ===== 支持作者 · 像素萌宠互动弹层 =====
function ensurePetPlayground() {
  if (!petPlayground && els.petCanvas && globalThis.MusePixelPets) {
    petPlayground = globalThis.MusePixelPets.createPixelPetPlayground(
      els.petCanvas,
      els.petBubble
    );
  }
  return petPlayground;
}

function openSupportModal() {
  if (!els.supportOverlay) return;
  els.supportOverlay.classList.remove('hidden');
  const pg = ensurePetPlayground();
  if (pg) {
    pg.start();
    setTimeout(() => pg.celebrate(null, null, '欢迎光临~ 点我贴贴 ♥'), 140);
  }
}

function closeSupportModal() {
  if (!els.supportOverlay || els.supportOverlay.classList.contains('hidden')) return;
  if (petPlayground) {
    petPlayground.playTap();
    petPlayground.stop();
  }
  els.supportOverlay.classList.add('hidden');
}

if (els.btnSupportAuthor) {
  els.btnSupportAuthor.addEventListener('click', openSupportModal);
}
if (els.btnSupportClose) {
  els.btnSupportClose.addEventListener('click', closeSupportModal);
}
if (els.btnSupportBack) {
  els.btnSupportBack.addEventListener('click', closeSupportModal);
}
if (els.supportOverlay) {
  els.supportOverlay.addEventListener('click', (ev) => {
    if (ev.target === els.supportOverlay) {
      closeSupportModal();
    }
  });
}
if (els.btnSupportPoke) {
  els.btnSupportPoke.addEventListener('click', () => {
    if (els.supportPokeText) {
      els.supportPokeText.textContent = '收到超多爱心 ♥ 再戳一下!';
    }
    const pg = ensurePetPlayground();
    if (pg) pg.celebrate();
  });
}

document.querySelectorAll('.treat-pill').forEach((pill) => {
  pill.addEventListener('click', () => {
    document.querySelectorAll('.treat-pill').forEach((p) => p.classList.remove('active'));
    pill.classList.add('active');
    const quote = pill.getAttribute('data-quote') || '';
    const pg = ensurePetPlayground();
    if (pg) pg.celebrate(null, null, quote);
  });
});

document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && els.supportOverlay && !els.supportOverlay.classList.contains('hidden')) {
    ev.preventDefault();
    closeSupportModal();
  }
});

// Support preview query `?view=support` for headless screenshot capture
if (new URLSearchParams(window.location.search).get('view') === 'support') {
  openSupportModal();
}

refresh();
