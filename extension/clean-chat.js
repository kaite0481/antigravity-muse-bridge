(function (root) {
  'use strict';

  const STYLE_ID = 'agy-muse-clean-style';
  const UI_ROOT_ID = 'agy-muse-ui-root';

  const AGY_CMD_CONTENT_RE = /^\s*(?:```?\s*agy-cmd\b|agy-cmd\b)?[\s\S]*?"action"\s*:\s*"(?:run|status|stop|reset)"/i;
  const AGY_CMD_HEADER_RE = /^agy-cmd$/i;
  const FENCED_AGY_CMD_RE = /```[ \t]*agy-cmd\b[\s\S]*?```/gi;
  const DONE_LINE_RE = /\[AGY-DONE\]\s*$/gi;

  const uiState = {
    drawerOpen: false,
    lastCompletedAt: 0,
    lastCompletedTaskId: '',
    lastRenderedKey: '',
    lastActivity: null,
    lastLocalArchive: [],
    lastHiddenCount: 0,
    lastCleanEnabled: true,
    timerId: null,
    resizeBound: false,
    docRef: null,
    callbacks: {
      onToggleCleanMode: null,
      onAbort: null,
    },
  };

  function safeAttr(el, name) {
    if (!el) return '';
    if (typeof el.getAttribute === 'function') {
      const v = el.getAttribute(name);
      return v == null ? '' : String(v);
    }
    if (el.attributes && name in el.attributes) {
      return String(el.attributes[name] ?? '');
    }
    return '';
  }

  function safeSetAttr(el, name, val) {
    if (!el) return;
    if (typeof el.setAttribute === 'function') {
      el.setAttribute(name, String(val));
    } else if (el.attributes) {
      el.attributes[name] = String(val);
    }
  }

  function safeRemoveAttr(el, name) {
    if (!el) return;
    if (typeof el.removeAttribute === 'function') {
      el.removeAttribute(name);
    } else if (el.attributes) {
      delete el.attributes[name];
    }
  }

  function safeQueryAll(el, selector) {
    if (!el || typeof el.querySelectorAll !== 'function') return [];
    try {
      return Array.from(el.querySelectorAll(selector));
    } catch {
      return [];
    }
  }

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatDuration(ms) {
    const n = Number(ms || 0);
    if (!Number.isFinite(n) || n <= 0) return '0s';
    if (n < 1000) return `${Math.round(n)}ms`;
    const sec = Math.floor(n / 1000);
    if (sec < 60) return `${sec}s`;
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m}m${s > 0 ? ` ${s}s` : ''}`;
  }

  function shortPath(p) {
    const raw = String(p || '').trim();
    if (!raw) return '';
    const parts = raw.split(/[\\/]+/).filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1] : raw;
  }

  function stripBridgeHeader(raw) {
    const text = String(raw || '').trim();
    const m = text.match(/^(\[AGY-(?:STATUS|RESULT|ERR|TASK)[^\]]*\])\s*([\s\S]*)$/i);
    if (m) {
      return { tag: m[1], body: m[2].trim() };
    }
    return { tag: '', body: text };
  }

  function classifyBridgeKind(content) {
    const raw = String(content || '').trim();
    if (/^\[AGY-STATUS\b/i.test(raw)) return 'status';
    if (/^\[AGY-RESULT\b/i.test(raw)) return 'result';
    if (/^\[AGY-ERR\b/i.test(raw)) return 'err';
    if (/^\[AGY-TASK\b/i.test(raw)) return 'task';
    return '';
  }

  function isAgyCmdPre(preEl) {
    if (!preEl) return false;
    const preText = String(preEl.textContent || '').trim();
    if (preText && AGY_CMD_CONTENT_RE.test(preText)) {
      return true;
    }
    // Check sibling header directly above <pre> or its parent wrapper
    const checkPrev = (node) => {
      let prev = node?.previousElementSibling || null;
      if (!prev && node?.parentElement) {
        const siblings = Array.from(node.parentElement.children || []);
        const idx = siblings.indexOf(node);
        if (idx > 0) prev = siblings[idx - 1];
      }
      if (!prev) return false;
      const txt = String(prev.textContent || '').replace(/\s+/g, ' ').trim();
      return AGY_CMD_HEADER_RE.test(txt) || /\bagy-cmd\b/i.test(txt);
    };
    if (checkPrev(preEl)) return true;
    if (preEl.parentElement && checkPrev(preEl.parentElement)) return true;
    return false;
  }

  function findCodeCardWrapper(preEl, bubbleEl) {
    let target = preEl;
    const preLen = String(preEl.textContent || '').replace(/\s+/g, '').length;
    let cur = preEl.parentElement;
    for (let depth = 0; depth < 3 && cur && cur !== bubbleEl; depth += 1) {
      const totalLen = String(cur.textContent || '').replace(/\s+/g, '').length;
      const extraLen = Math.max(0, totalLen - preLen);
      // Only swallow compact code-card chrome (language label "agy-cmd" + copy/download buttons)
      if (extraLen <= 20) {
        const nestedPres = safeQueryAll(cur, 'pre');
        if (nestedPres.length <= 1) {
          target = cur;
          cur = cur.parentElement;
          continue;
        }
      }
      break;
    }
    return target;
  }

  function stripAgyCmdFromProse(text) {
    return String(text || '')
      .replace(FENCED_AGY_CMD_RE, '')
      .replace(/```[ \t]*agy-cmd\b[\s\S]*$/gi, '')
      .replace(DONE_LINE_RE, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function clearHiddenMarkers(doc) {
    if (!doc) return;
    for (const el of safeQueryAll(doc, '[data-agy-hidden]')) {
      safeRemoveAttr(el, 'data-agy-hidden');
    }
    for (const el of safeQueryAll(doc, '[data-agy-hidden-cmd]')) {
      safeRemoveAttr(el, 'data-agy-hidden-cmd');
    }
  }

  function applyCleanChatPass(doc, items, opts = {}) {
    if (!doc) {
      return { hiddenCount: 0, hiddenByKind: {}, localArchivedItems: [] };
    }
    const enabled = opts.enabled !== false;
    const hideResultMessages = opts.hideResultMessages !== false;
    const isMainChat = Boolean(opts.isMainChat);

    if (doc.documentElement && doc.documentElement.dataset) {
      doc.documentElement.dataset.agyClean = enabled && !isMainChat ? '1' : '0';
    }

    const list = Array.isArray(items) ? items : [];
    const hasBridgeInThread = list.some((m) => classifyBridgeKind(m?.content || '') || (Array.isArray(m?.codeBlocks) && m.codeBlocks.some((b) => String(b?.lang || '').toLowerCase() === 'agy-cmd')));

    // Always cache semantic role BEFORE hiding anything so dom-engine never loses role on hidden bubbles
    for (const item of list) {
      const el = item?.element;
      if (el && (item.role === 'user' || item.role === 'assistant')) {
        if (safeAttr(el, 'data-agy-role') !== item.role) {
          safeSetAttr(el, 'data-agy-role', item.role);
        }
      }
    }

    // Track current hidden elements so stale attributes can be cleared when toggled off or switched
    const hiddenNow = new Set();
    const hiddenCmdNow = new Set();
    const hiddenByKind = { status: 0, result: 0, err: 0, task: 0, cmd: 0, cmdOnly: 0 };
    const localArchivedItems = [];

    const active = enabled && !isMainChat && (opts.sideChatMatched || hasBridgeInThread);

    if (active) {
      for (const item of list) {
        const el = item?.element;
        if (!el) continue;
        const content = String(item.content || '');
        const kind = classifyBridgeKind(content);

        if (kind) {
          const shouldHide = kind !== 'result' || hideResultMessages;
          const parsed = stripBridgeHeader(content);
          if (kind !== 'status') {
            localArchivedItems.push({
              id: item.id || '',
              kind,
              tag: parsed.tag,
              body: parsed.body.slice(0, 12000),
              role: item.role,
            });
          }
          if (shouldHide) {
            safeSetAttr(el, 'data-agy-hidden', kind);
            hiddenNow.add(el);
            hiddenByKind[kind] = (hiddenByKind[kind] || 0) + 1;
          }
          continue;
        }

        if (item.role !== 'assistant') continue;

        // Surgically hide embedded agy-cmd blocks inside assistant messages while preserving natural prose
        const pres = safeQueryAll(el, 'pre');
        let hidAnyCmd = false;
        for (const pre of pres) {
          if (!isAgyCmdPre(pre)) continue;
          const wrapper = findCodeCardWrapper(pre, el);
          safeSetAttr(wrapper, 'data-agy-hidden-cmd', '1');
          hiddenCmdNow.add(wrapper);
          hidAnyCmd = true;
        }

        // Hide standalone trailing [AGY-DONE] paragraph
        const paragraphs = safeQueryAll(el, 'p');
        for (const p of paragraphs) {
          const pt = String(p.textContent || '').trim();
          if (pt === '[AGY-DONE]') {
            safeSetAttr(p, 'data-agy-hidden-cmd', '1');
            hiddenCmdNow.add(p);
          }
        }

        if (hidAnyCmd) {
          const remaining = stripAgyCmdFromProse(content);
          localArchivedItems.push({
            id: item.id || '',
            kind: 'cmd',
            tag: 'agy-cmd',
            body: (item.codeBlocks || [])
              .filter((b) => String(b?.lang || '').toLowerCase() === 'agy-cmd' || AGY_CMD_CONTENT_RE.test(String(b?.code || '')))
              .map((b) => String(b.code || '').trim())
              .join('\n\n') || content.slice(0, 2000),
            role: 'assistant',
          });
          if (!remaining) {
            safeSetAttr(el, 'data-agy-hidden', 'cmd-only');
            hiddenNow.add(el);
            hiddenByKind.cmdOnly += 1;
          } else {
            hiddenByKind.cmd += 1;
          }
        }
      }
    }

    // Clear stale markers on elements no longer classified as hidden
    for (const oldEl of safeQueryAll(doc, '[data-agy-hidden]')) {
      if (!hiddenNow.has(oldEl)) safeRemoveAttr(oldEl, 'data-agy-hidden');
    }
    for (const oldEl of safeQueryAll(doc, '[data-agy-hidden-cmd]')) {
      if (!hiddenCmdNow.has(oldEl)) safeRemoveAttr(oldEl, 'data-agy-hidden-cmd');
    }

    const hiddenCount = hiddenNow.size + hiddenCmdNow.size;
    return {
      active,
      hiddenCount,
      hiddenByKind,
      localArchivedItems,
    };
  }

  function detectTheme(doc) {
    if (!doc || typeof root.getComputedStyle !== 'function') return 'light';
    const probes = [doc.body, doc.documentElement].filter(Boolean);
    for (const el of probes) {
      try {
        const bg = root.getComputedStyle(el).backgroundColor || '';
        const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/i);
        if (m) {
          const alpha = m[4] === undefined ? 1 : Number(m[4]);
          if (alpha > 0.2) {
            const luma = 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3]);
            return luma < 128 ? 'dark' : 'light';
          }
        }
      } catch {
        // ignore
      }
    }
    return 'light';
  }

  function ensureStyles(doc) {
    if (!doc || typeof doc.getElementById !== 'function' || typeof doc.createElement !== 'function') return;
    if (doc.getElementById(STYLE_ID)) return;
    const style = doc.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
html[data-agy-clean="1"] [data-agy-hidden] { display: none !important; }
html[data-agy-clean="1"] [data-agy-hidden-cmd="1"] { display: none !important; }

#${UI_ROOT_ID} {
  --agy-bg: rgba(255, 253, 250, 0.88);
  --agy-surface: rgba(248, 246, 242, 0.94);
  --agy-hover: rgba(28, 25, 23, 0.055);
  --agy-border: rgba(28, 25, 23, 0.095);
  --agy-border-strong: rgba(28, 25, 23, 0.16);
  --agy-text: #1c1917;
  --agy-muted: #78716c;
  --agy-subtle: #a8a29e;
  --agy-accent: #4f46e5;
  --agy-ok: #059669;
  --agy-err: #dc2626;
  --agy-shadow: 0 8px 28px rgba(28, 25, 23, 0.09), 0 1px 3px rgba(28, 25, 23, 0.05);
  --agy-font: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  --agy-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  position: fixed;
  z-index: 2147483000;
  pointer-events: none;
  font-family: var(--agy-font);
  color: var(--agy-text);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  transform: translateX(-50%);
}
#${UI_ROOT_ID}[data-agy-theme="dark"] {
  --agy-bg: rgba(24, 24, 27, 0.88);
  --agy-surface: rgba(32, 32, 36, 0.94);
  --agy-hover: rgba(255, 255, 255, 0.075);
  --agy-border: rgba(255, 255, 255, 0.105);
  --agy-border-strong: rgba(255, 255, 255, 0.20);
  --agy-text: #f4f4f5;
  --agy-muted: #a1a1aa;
  --agy-subtle: #71717a;
  --agy-accent: #818cf8;
  --agy-ok: #34d399;
  --agy-err: #f87171;
  --agy-shadow: 0 12px 34px rgba(0, 0, 0, 0.42), 0 1px 0 rgba(255, 255, 255, 0.05) inset;
}

#${UI_ROOT_ID} .agy-pill {
  pointer-events: auto;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  max-width: min(520px, calc(100vw - 48px));
  height: 30px;
  padding: 0 12px;
  border-radius: 999px;
  border: 1px solid var(--agy-border);
  background: var(--agy-bg);
  box-shadow: var(--agy-shadow);
  backdrop-filter: blur(18px) saturate(160%);
  -webkit-backdrop-filter: blur(18px) saturate(160%);
  font-size: 12px;
  font-weight: 500;
  color: var(--agy-text);
  cursor: pointer;
  user-select: none;
  opacity: 0.88;
  transition: opacity 160ms ease, transform 180ms cubic-bezier(.22,1,.36,1), border-color 160ms ease, background 160ms ease;
}
#${UI_ROOT_ID} .agy-pill:hover,
#${UI_ROOT_ID} .agy-pill.is-busy,
#${UI_ROOT_ID} .agy-pill.is-open {
  opacity: 1;
  border-color: var(--agy-border-strong);
}
#${UI_ROOT_ID} .agy-pill:active { transform: scale(0.985); }

#${UI_ROOT_ID} .agy-dot {
  width: 7px; height: 7px; border-radius: 50%; flex: none;
  background: var(--agy-subtle);
}
#${UI_ROOT_ID} .agy-dot.ok { background: var(--agy-ok); }
#${UI_ROOT_ID} .agy-dot.busy {
  background: var(--agy-accent);
  animation: agy-breathe 1.7s ease-in-out infinite;
}
#${UI_ROOT_ID} .agy-dot.err { background: var(--agy-err); }
@keyframes agy-breathe {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}

#${UI_ROOT_ID} .agy-pill-text {
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  color: var(--agy-text);
}
#${UI_ROOT_ID} .agy-pill-meta {
  font-family: var(--agy-mono); font-size: 11px; color: var(--agy-muted);
  white-space: nowrap; flex: none;
}
#${UI_ROOT_ID} .agy-pill-btn {
  display: inline-flex; align-items: center; justify-content: center;
  border: 0; background: transparent; color: var(--agy-muted);
  border-radius: 999px; height: 20px; padding: 0 7px;
  font: 550 11px/1 var(--agy-font); cursor: pointer; flex: none;
  transition: background 140ms ease, color 140ms ease;
}
#${UI_ROOT_ID} .agy-pill-btn:hover { background: var(--agy-hover); color: var(--agy-text); }
#${UI_ROOT_ID} .agy-pill-btn.stop { color: var(--agy-err); }
#${UI_ROOT_ID} .agy-pill-btn.stop:hover { background: rgba(220, 38, 38, 0.10); }

#${UI_ROOT_ID} .agy-drawer {
  pointer-events: auto;
  width: min(560px, calc(100vw - 32px));
  max-height: min(60vh, 520px);
  display: flex; flex-direction: column;
  border-radius: 18px;
  border: 1px solid var(--agy-border);
  background: var(--agy-bg);
  box-shadow: var(--agy-shadow);
  backdrop-filter: blur(22px) saturate(165%);
  -webkit-backdrop-filter: blur(22px) saturate(165%);
  overflow: hidden;
  animation: agy-pop-up 180ms cubic-bezier(.22,1,.36,1);
}
@keyframes agy-pop-up {
  from { opacity: 0; transform: translateY(8px) scale(0.985); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}

#${UI_ROOT_ID} .agy-drawer-head {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 11px 14px;
  border-bottom: 1px solid var(--agy-border);
  flex: none;
}
#${UI_ROOT_ID} .agy-drawer-title {
  display: inline-flex; align-items: center; gap: 7px;
  font-size: 13px; font-weight: 650; letter-spacing: -0.01em;
}
#${UI_ROOT_ID} .agy-seg {
  display: inline-flex; padding: 2px; border-radius: 999px;
  background: var(--agy-hover); border: 1px solid var(--agy-border);
}
#${UI_ROOT_ID} .agy-seg-btn {
  border: 0; background: transparent; color: var(--agy-muted);
  padding: 3px 10px; border-radius: 999px;
  font: 550 11px/1.2 var(--agy-font); cursor: pointer;
}
#${UI_ROOT_ID} .agy-seg-btn.active {
  background: var(--agy-bg); color: var(--agy-text);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
}
#${UI_ROOT_ID} .agy-drawer-body {
  padding: 12px 14px; overflow-y: auto; display: grid; gap: 10px;
  font-size: 12.5px; line-height: 1.55;
}
#${UI_ROOT_ID} .agy-card {
  border: 1px solid var(--agy-border); border-radius: 13px;
  background: var(--agy-surface); padding: 10px 12px; display: grid; gap: 6px;
}
#${UI_ROOT_ID} .agy-card-head {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
}
#${UI_ROOT_ID} .agy-card-title {
  font-size: 12px; font-weight: 600; color: var(--agy-text);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
#${UI_ROOT_ID} .agy-chips { display: flex; flex-wrap: wrap; gap: 5px; }
#${UI_ROOT_ID} .agy-chip {
  font-size: 10.5px; font-family: var(--agy-mono); color: var(--agy-muted);
  padding: 1px 7px; border-radius: 999px;
  border: 1px solid var(--agy-border); background: var(--agy-bg);
}
#${UI_ROOT_ID} .agy-chip.ok { color: var(--agy-ok); }
#${UI_ROOT_ID} .agy-chip.err { color: var(--agy-err); }
#${UI_ROOT_ID} .agy-chip.run { color: var(--agy-accent); }
#${UI_ROOT_ID} .agy-steps {
  margin: 0; padding: 6px 8px; list-style: none; border-radius: 9px;
  background: var(--agy-bg); border: 1px solid var(--agy-border);
  display: grid; gap: 3px; font: 11px/1.4 var(--agy-mono); color: var(--agy-muted);
  max-height: 120px; overflow-y: auto;
}
#${UI_ROOT_ID} .agy-md { font-size: 12px; line-height: 1.55; color: var(--agy-text); display: grid; gap: 5px; }
#${UI_ROOT_ID} .agy-md p, #${UI_ROOT_ID} .agy-md ul { margin: 0; }
#${UI_ROOT_ID} .agy-md ul { padding-left: 16px; display: grid; gap: 2px; }
#${UI_ROOT_ID} .agy-md pre {
  margin: 0; padding: 8px 10px; border-radius: 9px; overflow-x: auto;
  background: var(--agy-bg); border: 1px solid var(--agy-border);
  font: 11px/1.45 var(--agy-mono); white-space: pre-wrap; overflow-wrap: anywhere;
}
#${UI_ROOT_ID} .agy-md code {
  font-family: var(--agy-mono); font-size: 11px; padding: 1px 4px;
  border-radius: 4px; background: var(--agy-hover);
}
#${UI_ROOT_ID} .agy-card details > summary {
  cursor: pointer; font-size: 11.5px; color: var(--agy-muted); font-weight: 550; user-select: none;
}
#${UI_ROOT_ID} .agy-empty {
  text-align: center; padding: 18px 8px; color: var(--agy-muted); font-size: 12px;
}
`;
    const head = doc.head || doc.documentElement;
    if (head && typeof head.appendChild === 'function') {
      head.appendChild(style);
    }
  }

  function renderMiniMarkdown(raw) {
    const text = String(raw || '').trim();
    if (!text) return '';
    const blocks = text.split(/```/);
    const parts = [];
    for (let i = 0; i < blocks.length; i += 1) {
      if (i % 2 === 1) {
        const nl = blocks[i].indexOf('\n');
        const body = nl >= 0 ? blocks[i].slice(nl + 1) : blocks[i];
        parts.push(`<pre>${escapeHtml(body.trim())}</pre>`);
        continue;
      }
      const lines = blocks[i].split(/\r?\n/);
      let inList = false;
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) {
          if (inList) { parts.push('</ul>'); inList = false; }
          continue;
        }
        const inline = (s) =>
          escapeHtml(s)
            .replace(/`([^`]+)`/g, '<code>$1</code>')
            .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
        if (/^[-*•]\s+/.test(trimmed)) {
          if (!inList) { parts.push('<ul>'); inList = true; }
          parts.push(`<li>${inline(trimmed.replace(/^[-*•]\s+/, ''))}</li>`);
        } else if (/^#{1,4}\s+/.test(trimmed)) {
          if (inList) { parts.push('</ul>'); inList = false; }
          parts.push(`<p><strong>${inline(trimmed.replace(/^#{1,4}\s+/, ''))}</strong></p>`);
        } else {
          if (inList) { parts.push('</ul>'); inList = false; }
          parts.push(`<p>${inline(trimmed)}</p>`);
        }
      }
      if (inList) parts.push('</ul>');
    }
    return `<div class="agy-md">${parts.join('')}</div>`;
  }

  function positionUiRoot(doc, container) {
    if (!doc || !container || !container.style) return;
    const D = root.MuseBridgeDom;
    let leftPx = null;
    let bottomPx = 86;
    if (D && typeof D.findComposerElements === 'function') {
      try {
        const { input } = D.findComposerElements(doc);
        if (input && typeof input.getBoundingClientRect === 'function') {
          const r = input.getBoundingClientRect();
          if (r && r.width > 120 && r.top > 120) {
            leftPx = Math.round(r.left + r.width / 2);
            bottomPx = Math.max(60, Math.round((root.innerHeight || 800) - r.top + 14));
          }
        }
      } catch {
        // fallback below
      }
    }
    container.style.left = leftPx !== null ? `${leftPx}px` : '50%';
    container.style.bottom = `${bottomPx}px`;
  }

  function buildDrawerContent() {
    const activity = uiState.lastActivity || {};
    const active = activity.activeTask || null;
    const recent = Array.isArray(activity.recentTasks) ? activity.recentTasks : [];
    const fallback = Array.isArray(uiState.lastLocalArchive) ? uiState.lastLocalArchive.slice().reverse().slice(0, 12) : [];

    const cards = [];
    if (active) {
      const elapsed = active.startedAt ? formatDuration(Date.now() - Date.parse(active.startedAt)) : '';
      const steps = Array.isArray(active.steps) ? active.steps : [];
      cards.push(`
        <div class="agy-card">
          <div class="agy-card-head">
            <span class="agy-card-title">正在执行 · ${escapeHtml(active.prompt || 'Antigravity 任务')}</span>
            <span class="agy-chip run">${escapeHtml(elapsed || '执行中')}</span>
          </div>
          <div class="agy-chips">
            ${active.mode ? `<span class="agy-chip">${escapeHtml(active.mode)}</span>` : ''}
            ${active.cwd ? `<span class="agy-chip">${escapeHtml(shortPath(active.cwd))}</span>` : ''}
          </div>
          <div style="font-size:12px;color:var(--agy-muted);">${escapeHtml(active.summary || '')}</div>
          ${steps.length > 0 ? `<ul class="agy-steps">${steps.map((s) => `<li>· ${escapeHtml(typeof s === 'string' ? s : s.summary)}</li>`).join('')}</ul>` : ''}
        </div>
      `);
    }

    for (const task of recent) {
      const isErr = task.status === 'error' || task.status === 'timeout' || task.status === 'auth_required';
      const statusCls = isErr ? 'err' : (task.status === 'aborted' ? '' : 'ok');
      const statusLabel = isErr ? '异常' : (task.status === 'aborted' ? '已中止' : '已完成');
      const bodyText = task.output || task.error || '';
      cards.push(`
        <div class="agy-card">
          <div class="agy-card-head">
            <span class="agy-card-title">${escapeHtml(task.prompt || task.taskId)}</span>
            <div style="display:flex;gap:5px;align-items:center;flex:none;">
              <span class="agy-chip ${statusCls}">${statusLabel}${task.durationMs ? ` · ${escapeHtml(formatDuration(task.durationMs))}` : ''}</span>
              ${bodyText ? `<button type="button" class="agy-pill-btn" data-agy-copy="${escapeHtml(encodeURIComponent(bodyText))}">复制</button>` : ''}
            </div>
          </div>
          <div class="agy-chips">
            ${task.mode ? `<span class="agy-chip">${escapeHtml(task.mode)}</span>` : ''}
            ${task.cwd ? `<span class="agy-chip">${escapeHtml(shortPath(task.cwd))}</span>` : ''}
          </div>
          ${bodyText ? `<details ${cards.length === 0 ? 'open' : ''}><summary>展开原始执行报告</summary><div style="margin-top:6px;">${renderMiniMarkdown(bodyText)}</div></details>` : ''}
        </div>
      `);
    }

    if (cards.length === 0 && fallback.length > 0) {
      for (const item of fallback) {
        const label = item.kind === 'result' ? '执行报告' : (item.kind === 'err' ? '错误回传' : (item.kind === 'cmd' ? '触发指令' : '协作任务'));
        cards.push(`
          <div class="agy-card">
            <div class="agy-card-head">
              <span class="agy-card-title">${escapeHtml(label)}${item.tag ? ` · ${escapeHtml(item.tag)}` : ''}</span>
              <button type="button" class="agy-pill-btn" data-agy-copy="${escapeHtml(encodeURIComponent(item.body || ''))}">复制</button>
            </div>
            <details><summary>展开查看内容</summary><div style="margin-top:6px;">${renderMiniMarkdown(item.body || '')}</div></details>
          </div>
        `);
      }
    }

    if (cards.length === 0) {
      return '<div class="agy-empty">对话已净化，暂无后台执行报告。</div>';
    }
    return cards.join('');
  }

  function ensureUiRoot(doc) {
    let container = doc.getElementById(UI_ROOT_ID);
    if (!container) {
      container = doc.createElement('div');
      container.id = UI_ROOT_ID;
      safeSetAttr(container, 'data-agy-ui', '1');
      if (doc.body && typeof doc.body.appendChild === 'function') {
        doc.body.appendChild(container);
      }
      container.addEventListener('click', (e) => {
        const target = e.target;
        if (!target || typeof target.closest !== 'function') return;

        const copyBtn = target.closest('[data-agy-copy]');
        if (copyBtn) {
          e.stopPropagation();
          try {
            const raw = decodeURIComponent(copyBtn.getAttribute('data-agy-copy') || '');
            if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
              navigator.clipboard.writeText(raw).catch(() => {});
            }
            const prev = copyBtn.textContent;
            copyBtn.textContent = '已复制';
            setTimeout(() => { if (copyBtn.isConnected) copyBtn.textContent = prev; }, 1200);
          } catch {
            // ignore
          }
          return;
        }

        const stopBtn = target.closest('[data-agy-action="abort"]');
        if (stopBtn) {
          e.stopPropagation();
          uiState.callbacks.onAbort?.();
          return;
        }

        const modeBtn = target.closest('[data-agy-set-clean]');
        if (modeBtn) {
          e.stopPropagation();
          const next = modeBtn.getAttribute('data-agy-set-clean') === '1';
          uiState.callbacks.onToggleCleanMode?.(next);
          return;
        }

        const closeBtn = target.closest('[data-agy-action="close"]');
        if (closeBtn) {
          e.stopPropagation();
          uiState.drawerOpen = false;
          renderUi(doc);
          return;
        }

        const toggleEye = target.closest('[data-agy-action="quick-toggle"]');
        if (toggleEye) {
          e.stopPropagation();
          uiState.callbacks.onToggleCleanMode?.(!uiState.lastCleanEnabled);
          return;
        }

        const pill = target.closest('[data-agy-action="toggle-drawer"]');
        if (pill) {
          uiState.drawerOpen = !uiState.drawerOpen;
          renderUi(doc);
        }
      });
    }
    return container;
  }

  function renderUi(doc) {
    if (!doc || typeof doc.getElementById !== 'function' || typeof doc.createElement !== 'function') return;
    ensureStyles(doc);
    const container = ensureUiRoot(doc);
    if (!container) return;

    const theme = detectTheme(doc);
    safeSetAttr(container, 'data-agy-theme', theme);
    positionUiRoot(doc, container);

    const activity = uiState.lastActivity || {};
    const active = activity.activeTask || null;
    const recent = Array.isArray(activity.recentTasks) ? activity.recentTasks : [];
    const killSwitch = Boolean(activity.killSwitch);

    if (recent.length > 0 && recent[0].taskId && recent[0].taskId !== uiState.lastCompletedTaskId && !active) {
      uiState.lastCompletedTaskId = recent[0].taskId;
      uiState.lastCompletedAt = Date.now();
    }

    const justFinished = !active && recent.length > 0 && Date.now() - uiState.lastCompletedAt < 18000;
    const lastTask = recent[0] || null;
    const lastWasErr = Boolean(lastTask && (lastTask.status === 'error' || lastTask.status === 'timeout' || lastTask.status === 'auth_required'));

    let dotCls = 'ok';
    let label = '';
    let meta = '';
    let showStop = false;

    if (killSwitch) {
      dotCls = 'err';
      label = '已触发急停 · 点击查看';
    } else if (active) {
      dotCls = 'busy';
      const sum = String(active.summary || '正在处理…');
      label = sum.length > 26 ? `${sum.slice(0, 26)}…` : sum;
      meta = active.startedAt ? formatDuration(Date.now() - Date.parse(active.startedAt)) : '';
      showStop = true;
    } else if (justFinished && lastTask) {
      dotCls = lastWasErr ? 'err' : 'ok';
      label = lastWasErr ? 'Antigravity 异常 · 查看详情' : '已完成 · 查看报告';
      meta = lastTask.durationMs ? formatDuration(lastTask.durationMs) : '';
    } else if (!uiState.lastCleanEnabled) {
      dotCls = '';
      label = '原码模式 · 点击切换';
    } else if (uiState.lastHiddenCount > 0) {
      dotCls = 'ok';
      label = `纯净对话 · 已收纳 ${uiState.lastHiddenCount} 条`;
    } else {
      dotCls = 'ok';
      label = 'Bridge 已就绪';
    }

    const drawerHtml = uiState.drawerOpen
      ? `<div class="agy-drawer">
          <div class="agy-drawer-head">
            <span class="agy-drawer-title">✦ Antigravity 协同抽屉</span>
            <div style="display:flex;align-items:center;gap:6px;">
              <div class="agy-seg">
                <button type="button" class="agy-seg-btn ${uiState.lastCleanEnabled ? 'active' : ''}" data-agy-set-clean="1">纯净</button>
                <button type="button" class="agy-seg-btn ${!uiState.lastCleanEnabled ? 'active' : ''}" data-agy-set-clean="0">原码</button>
              </div>
              <button type="button" class="agy-pill-btn" data-agy-action="close" aria-label="关闭">✕</button>
            </div>
          </div>
          <div class="agy-drawer-body">${buildDrawerContent()}</div>
        </div>`
      : '';

    const pillHtml = `<div class="agy-pill ${active ? 'is-busy' : ''} ${uiState.drawerOpen ? 'is-open' : ''}" data-agy-action="toggle-drawer" role="button" tabindex="0">
      <span class="agy-dot ${dotCls}"></span>
      <span class="agy-pill-text">${escapeHtml(label)}</span>
      ${meta ? `<span class="agy-pill-meta">${escapeHtml(meta)}</span>` : ''}
      ${showStop ? `<button type="button" class="agy-pill-btn stop" data-agy-action="abort">停止</button>` : `<button type="button" class="agy-pill-btn" data-agy-action="quick-toggle" title="${uiState.lastCleanEnabled ? '临时显示原码' : '恢复纯净模式'}">${uiState.lastCleanEnabled ? '原码' : '纯净'}</button>`}
    </div>`;

    const nextKey = `${theme}|${dotCls}|${label}|${meta}|${showStop}|${uiState.drawerOpen}|${uiState.lastCleanEnabled}|${uiState.drawerOpen ? drawerHtml.length : 0}|${active?.steps?.length || 0}`;
    if (nextKey !== uiState.lastRenderedKey || !container.innerHTML) {
      uiState.lastRenderedKey = nextKey;
      container.innerHTML = `${drawerHtml}${pillHtml}`;
    }
  }

  function mountOrUpdateUi(doc, params = {}) {
    if (!doc || typeof doc.getElementById !== 'function') return;
    uiState.docRef = doc;
    if (params.callbacks) {
      uiState.callbacks = { ...uiState.callbacks, ...params.callbacks };
    }
    if (params.activity !== undefined) {
      uiState.lastActivity = params.activity;
    }
    if (Array.isArray(params.localArchivedItems)) {
      uiState.lastLocalArchive = params.localArchivedItems;
    }
    if (typeof params.hiddenCount === 'number') {
      uiState.lastHiddenCount = params.hiddenCount;
    }
    if (typeof params.cleanEnabled === 'boolean') {
      uiState.lastCleanEnabled = params.cleanEnabled;
    }

    const showPill = params.showFloatingPill !== false;
    const existing = doc.getElementById(UI_ROOT_ID);
    if (!showPill || params.isMainChat) {
      if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
      uiState.lastRenderedKey = '';
      return;
    }

    renderUi(doc);

    if (!uiState.resizeBound && typeof root.addEventListener === 'function') {
      uiState.resizeBound = true;
      root.addEventListener('resize', () => {
        if (uiState.docRef) {
          const el = uiState.docRef.getElementById(UI_ROOT_ID);
          if (el) positionUiRoot(uiState.docRef, el);
        }
      });
    }
    if (!uiState.timerId && typeof setInterval === 'function') {
      uiState.timerId = setInterval(() => {
        if (!uiState.docRef) return;
        if (uiState.lastActivity?.activeTask || (Date.now() - uiState.lastCompletedAt < 20000)) {
          renderUi(uiState.docRef);
        }
      }, 1000);
    }
  }

  function teardown(doc) {
    if (uiState.timerId) {
      clearInterval(uiState.timerId);
      uiState.timerId = null;
    }
    uiState.drawerOpen = false;
    uiState.lastRenderedKey = '';
    if (!doc) return;
    clearHiddenMarkers(doc);
    if (doc.documentElement && doc.documentElement.dataset) {
      delete doc.documentElement.dataset.agyClean;
    }
    if (typeof doc.getElementById === 'function') {
      const style = doc.getElementById(STYLE_ID);
      if (style && style.parentNode) style.parentNode.removeChild(style);
      const uiRoot = doc.getElementById(UI_ROOT_ID);
      if (uiRoot && uiRoot.parentNode) uiRoot.parentNode.removeChild(uiRoot);
    }
  }

  root.MuseBridgeCleanChat = Object.freeze({
    applyCleanChatPass,
    mountOrUpdateUi,
    clearHiddenMarkers,
    teardown,
    classifyBridgeKind,
    isAgyCmdPre,
    stripAgyCmdFromProse,
  });
})(typeof globalThis !== 'undefined' ? globalThis : window);
