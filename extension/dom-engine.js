(function (root) {
  'use strict';

  const PROTOCOL = root.MuseBridgeProtocol;

  const DEFAULT_SELECTORS = Object.freeze({
    input: '',
    sendButton: '',
    messageList: '',
    messageItem: '',
    stopButton: '',
    sideChatTitle: '',
    quickReplyContainer: '',
    toolActivity: '',
    updatedAt: null,
    source: 'heuristic'
  });

  const INPUT_PLACEHOLDER_RE = /(消息|message|ask|输入|发送|发消息|chat|reply)/i;
  const SEND_LABEL_RE = /(发送|提交|\bsend\b|\bsubmit\b)/i;
  const STOP_LABEL_RE = /(停止|中止|取消生成|\bstop\b|\bcancel\b|\babort\b)/i;
  const NON_SEND_BUTTON_RE = /(语音|麦克风|通话|附件|上传|图片|文件|搜索|关闭|更多|\bvoice\b|\bmic\b|\bmicrophone\b|\bcall\b|\battach\b|\bupload\b)/i;
  const TOOL_ACTIVITY_RE = /(正在|思考中|运行中|执行中|检查.*文件|搜索中|thinking|running|working|searching|checking|executing|generating|tool)/i;
  const MAIN_CHAT_LABEL_RE = /^(主聊天|main\s*chat)$/i;
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const ASSISTANT_MSG_ID_RE = /^assistant-msg-/i;
  const SPEAKER_PREFIX_RE = /^(?:你|You|Muse|Assistant)\s*[：:]\s*/i;
  const USER_SPEAKER_PREFIX_RE = /^(?:你|You)\s*[：:]/i;
  const ASSISTANT_SPEAKER_PREFIX_RE = /^(?:Muse|Assistant)\s*[：:]/i;
  const GENERIC_SR_SPEAKER_RE = /^[^：:\r\n]{1,32}\s*[：:]\s*$/;
  const SR_ONLY_CLASS_RE = /(?:^|\s)(?:sr-only|visually-hidden|screen-reader-only)(?:\s|$)/i;
  const RELATIVE_TIME_SUFFIX_RE = /(?:\s*(?:\d+\s*(?:ms|s|m|h|d|w|秒前?|分钟前?|分|小时前?|时|天前?|周前?)|(?:\d{4}年)?\d{1,2}月\d{1,2}日?|\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[-/]\d{1,2}|刚刚|刚才|昨天|前天|今天|周[一二三四五六日天]|星期[一二三四五六日天]|\d{1,2}:\d{2}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}))+$/i;
  const THREAD_PATH_RE = /^\/(?:thread|chat)\/[^/\s?#]+$/i;

  function cleanSideChatName(raw) {
    const normalized = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!normalized) return '';
    const stripped = normalized.replace(RELATIVE_TIME_SUFFIX_RE, '').trim();
    return stripped || normalized;
  }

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

  function safeMatches(el, selector) {
    if (!el || !selector || typeof selector !== 'string') return false;
    try {
      if (typeof el.matches === 'function') return el.matches(selector);
    } catch {
      return false;
    }
    return false;
  }

  function safeQuery(rootEl, selector) {
    if (!rootEl || !selector || typeof selector !== 'string') return null;
    try {
      return typeof rootEl.querySelector === 'function' ? rootEl.querySelector(selector) : null;
    } catch {
      return null;
    }
  }

  function safeQueryAll(rootEl, selector) {
    if (!rootEl || !selector || typeof selector !== 'string') return [];
    try {
      return typeof rootEl.querySelectorAll === 'function'
        ? Array.from(rootEl.querySelectorAll(selector))
        : [];
    } catch {
      return [];
    }
  }

  function getClassString(el) {
    if (!el) return '';
    if (typeof el.className === 'string') return el.className;
    if (el.className && typeof el.className.baseVal === 'string') return el.className.baseVal;
    return safeAttr(el, 'class');
  }

  function isInsideAgyUi(el) {
    let cur = el;
    for (let depth = 0; depth < 8 && cur; depth += 1) {
      if (safeAttr(cur, 'data-agy-ui') === '1') return true;
      cur = cur.parentElement;
    }
    return false;
  }

  function isHiddenByAncestor(el, maxDepth = 5) {
    let cur = el;
    for (let depth = 0; depth < maxDepth && cur; depth += 1) {
      if (cur.hidden) return true;
      if (safeAttr(cur, 'aria-hidden') === 'true') return true;
      if (typeof root.getComputedStyle === 'function' && cur.ownerDocument) {
        try {
          const st = root.getComputedStyle(cur);
          if (st && (st.display === 'none' || st.visibility === 'hidden')) {
            return true;
          }
        } catch {
          // ignore mock elements
        }
      }
      cur = cur.parentElement;
    }
    return false;
  }

  function isPointerBlocked(el) {
    if (!el || el.nodeType !== 1) return false;
    if (typeof root.getComputedStyle === 'function' && el.ownerDocument) {
      try {
        const st = root.getComputedStyle(el);
        if (st && st.pointerEvents === 'none') return true;
      } catch {
        // ignore mock elements
      }
    }
    return false;
  }

  function isVisibleElement(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.hidden) return false;
    if (isInsideAgyUi(el)) return false;
    if (isHiddenByAncestor(el, 5)) return false;
    if (typeof el.getBoundingClientRect === 'function') {
      const rect = el.getBoundingClientRect();
      if (rect && rect.width === 0 && rect.height === 0) return false;
    }
    if (typeof root.getComputedStyle === 'function' && el.ownerDocument) {
      try {
        const style = root.getComputedStyle(el);
        if (style && (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')) {
          return false;
        }
      } catch {
        // Ignore non-DOM mock elements
      }
    }
    return true;
  }

  function isQuickReplyNode(el, customQuickReplySelector) {
    if (!el || el.nodeType !== 1) return false;
    const tag = (el.tagName || '').toUpperCase();
    const role = safeAttr(el, 'role').toLowerCase();
    const cls = getClassString(el);

    if (customQuickReplySelector && safeMatches(el, customQuickReplySelector)) {
      return true;
    }

    if (safeAttr(el, 'data-quick-reply') === 'true' || /quick[-_]?repl|suggestion[-_]?btn|choice[-_]?btn|option[-_]?btn/i.test(cls)) {
      return true;
    }

    if (tag === 'BUTTON' || role === 'button') {
      const text = (el.textContent || '').trim();
      if (!text) return true; // icon-only utility button (copy/like/etc.) — exclude from body text
      const aria = safeAttr(el, 'aria-label');
      if (/(copy|复制|点赞|踩|重新生成|regenerate|share|分享|朗读|speak|edit|编辑)/i.test(aria || text)) {
        return true;
      }
      // Dashed-border or choice-row buttons inside Muse assistant bubbles
      if (text.length <= 100 && !text.includes('\n\n')) {
        return true;
      }
    }
    return false;
  }

  function isUtilityButtonLabel(label) {
    const t = (label || '').trim();
    if (!t) return true;
    return /^(copy|copied|复制|已复制|点赞|踩|重新生成|regenerate|share|分享|朗读|edit|编辑|展开|收起|more|更多)$/i.test(t);
  }

  function detectCodeLang(codeEl, preEl) {
    const cls = `${getClassString(codeEl)} ${getClassString(preEl)}`;
    const m = cls.match(/(?:language|lang)-([a-zA-Z0-9_+-]+)/i);
    if (m) return m[1].toLowerCase();
    const dataLang = safeAttr(codeEl, 'data-language') || safeAttr(preEl, 'data-language');
    return dataLang ? dataLang.trim().toLowerCase() : '';
  }

  const CODE_LANG_TOKEN_RE = /^[a-zA-Z][a-zA-Z0-9_+#-]{0,23}$/;
  const KNOWN_CODE_LANGS = new Set([
    'agy-cmd', 'python', 'py', 'json', 'jsonc', 'javascript', 'js', 'mjs', 'cjs',
    'typescript', 'ts', 'jsx', 'tsx', 'bash', 'sh', 'shell', 'zsh', 'powershell',
    'ps1', 'cmd', 'bat', 'html', 'css', 'scss', 'less', 'sql', 'yaml', 'yml',
    'toml', 'xml', 'markdown', 'md', 'c', 'cpp', 'c++', 'csharp', 'cs', 'c#',
    'java', 'go', 'golang', 'rust', 'rs', 'ruby', 'rb', 'php', 'swift', 'kotlin',
    'kt', 'r', 'lua', 'perl', 'zig', 'dart', 'scala', 'groovy', 'dockerfile',
    'docker', 'makefile', 'graphql', 'ini', 'csv', 'diff', 'txt', 'text',
    'plaintext', 'vue', 'svelte', 'http', 'nginx', 'proto', 'protobuf', 'prisma',
    'hcl', 'terraform'
  ]);

  function extractCodeHeaderLang(el) {
    if (!el || el.nodeType !== 1) return '';
    if ((el.tagName || '').toUpperCase() === 'PRE') return '';

    function collectNonButtonText(node) {
      if (!node) return '';
      if (node.nodeType === 3) return node.textContent || '';
      if (node.nodeType !== 1) return '';
      const tag = (node.tagName || '').toUpperCase();
      const role = safeAttr(node, 'role').toLowerCase();
      if (tag === 'BUTTON' || role === 'button' || tag === 'SVG' || tag === 'SCRIPT' || tag === 'STYLE') {
        return '';
      }
      const cls = getClassString(node);
      if (SR_ONLY_CLASS_RE.test(cls)) return '';
      const children = Array.from(node.childNodes || []);
      return children.map(collectNonButtonText).join(' ');
    }

    const raw = collectNonButtonText(el)
      .replace(/\b(?:copy|copied)\b/gi, '')
      .replace(/(?:已?复制)/g, '')
      .replace(/\s+/g, ' ')
      .trim();

    if (!raw || raw.includes(' ')) return '';
    if (!CODE_LANG_TOKEN_RE.test(raw)) return '';
    return raw.toLowerCase();
  }

  function findWrappedPre(el) {
    if (!el || el.nodeType !== 1) return null;
    if ((el.tagName || '').toUpperCase() === 'PRE') return el;
    const pre = safeQuery(el, 'pre');
    if (!pre) return null;
    // Ensure wrapper is dedicated to the <pre> (no substantial prose outside <pre>)
    const totalLen = (el.textContent || '').trim().length;
    const preLen = (pre.textContent || '').trim().length;
    if (totalLen - preLen <= 32) return pre;
    return null;
  }

  function formatPreNode(preNode, fallbackLang = '') {
    const codeEl = safeQuery(preNode, 'code') || preNode;
    const lang = detectCodeLang(codeEl, preNode) || fallbackLang || '';
    let codeText = '';
    if (codeEl !== preNode) {
      codeText = codeEl.textContent || '';
    } else {
      const children = Array.from(preNode.childNodes || []);
      codeText = children
        .filter((c) => c.nodeType === 3 || ((c.tagName || '').toUpperCase() !== 'BUTTON'))
        .map((c) => c.textContent || '')
        .join('');
    }
    codeText = codeText.replace(/^\n+|\n+$/g, '');
    return `\n\`\`\`${lang}\n${codeText}\n\`\`\`\n`;
  }

  function foldSplitCodeBlockHeaders(markdown) {
    if (!markdown) return '';
    return markdown.replace(
      /(^|\n)([a-zA-Z][a-zA-Z0-9_+#-]{0,23})[ \t]*\n{1,2}```[ \t]*\n([\s\S]*?\n?[ \t]*```)/g,
      (full, leading, rawLang, bodyAndClose) => {
        const lang = rawLang.toLowerCase();
        if (!KNOWN_CODE_LANGS.has(lang)) return full;
        return `${leading}\`\`\`${lang}\n${bodyAndClose}`;
      }
    );
  }

  function extractElementMarkdown(rootNode, options = {}) {
    const customQuickReplySelector = options.quickReplySelector || '';
    const quickReplies = [];
    const seenQuickReplies = new Set();
    let detectedSpeakerRole = null;

    function pushQuickReply(label) {
      const cleaned = (label || '').replace(/\s+/g, ' ').trim();
      if (!cleaned || cleaned.length > 120) return;
      if (isUtilityButtonLabel(cleaned)) return;
      if (seenQuickReplies.has(cleaned)) return;
      seenQuickReplies.add(cleaned);
      quickReplies.push(cleaned);
    }

    function walk(node, inPre) {
      if (!node) return '';
      if (node.nodeType === 3) {
        return node.textContent || '';
      }
      if (node.nodeType !== 1) return '';

      const tag = (node.tagName || '').toUpperCase();
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'SVG') {
        return '';
      }
      if (safeAttr(node, 'data-agy-ui') === '1') {
        return '';
      }
      if (tag === 'INPUT' && safeAttr(node, 'type').toLowerCase() === 'password') {
        return '';
      }

      // Skip screen-reader-only speaker prefix spans (e.g. <span class="sr-only">你：</span>)
      if (!inPre && SR_ONLY_CLASS_RE.test(getClassString(node))) {
        const srText = (node.textContent || '').trim();
        if (USER_SPEAKER_PREFIX_RE.test(srText)) {
          detectedSpeakerRole = detectedSpeakerRole || 'user';
          return '';
        }
        if (ASSISTANT_SPEAKER_PREFIX_RE.test(srText) || GENERIC_SR_SPEAKER_RE.test(srText)) {
          detectedSpeakerRole = detectedSpeakerRole || 'assistant';
          return '';
        }
      }

      // Check quick-reply / embedded choice buttons inside assistant bubbles
      if (!inPre && isQuickReplyNode(node, customQuickReplySelector)) {
        // If this is a container holding multiple buttons, harvest each button label
        const buttons = safeQueryAll(node, 'button, [role="button"]');
        if (buttons.length > 0 && tag !== 'BUTTON' && safeAttr(node, 'role').toLowerCase() !== 'button') {
          for (const btn of buttons) {
            pushQuickReply(btn.textContent || '');
          }
        } else {
          pushQuickReply(node.textContent || '');
        }
        return '';
      }

      if (tag === 'BR') return '\n';

      if (tag === 'PRE') {
        return formatPreNode(node);
      }

      if (tag === 'CODE' && !inPre) {
        const inlineText = (node.textContent || '').trim();
        if (!inlineText) return '';
        return `\`${inlineText}\``;
      }

      const children = Array.from(node.childNodes || []);
      // Detect Muse code-block containers where language label sits in a sibling header above <pre>
      const parts = [];
      for (let i = 0; i < children.length; i++) {
        const child = children[i];
        if (!inPre && child && child.nodeType === 1) {
          // Find next non-whitespace sibling
          let nextIdx = i + 1;
          while (
            nextIdx < children.length &&
            children[nextIdx].nodeType === 3 &&
            !(children[nextIdx].textContent || '').trim()
          ) {
            nextIdx++;
          }
          if (nextIdx < children.length && children[nextIdx].nodeType === 1) {
            const preNode = findWrappedPre(children[nextIdx]);
            if (preNode) {
              const headerLang = extractCodeHeaderLang(child);
              if (headerLang) {
                parts.push(formatPreNode(preNode, headerLang));
                i = nextIdx;
                continue;
              }
            }
          }
        }
        parts.push(walk(child, inPre));
      }
      const inner = parts.join('');

      if (/^H[1-6]$/.test(tag)) {
        const level = Number(tag[1]);
        const heading = inner.trim();
        return heading ? `\n${'#'.repeat(level)} ${heading}\n` : '';
      }
      if (tag === 'LI') {
        const item = inner.trim();
        return item ? `\n- ${item}` : '';
      }
      if (tag === 'BLOCKQUOTE') {
        const quoted = inner.trim().split('\n').map((l) => `> ${l}`).join('\n');
        return quoted ? `\n${quoted}\n` : '';
      }
      if (tag === 'P' || tag === 'DIV' || tag === 'SECTION' || tag === 'ARTICLE' || tag === 'UL' || tag === 'OL') {
        if (!inner.trim()) return '';
        return `\n${inner.trim()}\n`;
      }

      return inner;
    }

    const raw = walk(rootNode, false);
    let cleaned = raw
      .replace(/\r\n?/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    if (USER_SPEAKER_PREFIX_RE.test(cleaned)) {
      detectedSpeakerRole = detectedSpeakerRole || 'user';
    } else if (ASSISTANT_SPEAKER_PREFIX_RE.test(cleaned)) {
      detectedSpeakerRole = detectedSpeakerRole || 'assistant';
    }
    cleaned = cleaned.replace(SPEAKER_PREFIX_RE, '').trim();
    cleaned = foldSplitCodeBlockHeaders(cleaned).trim();

    return {
      markdown: cleaned,
      quickReplies,
      detectedSpeakerRole
    };
  }

  function isHashedClassToken(token) {
    if (!token || token.length > 40) return true;
    if (/^(css|sc|emotion|tw|jsx)-[a-z0-9]+$/i.test(token)) return true;
    if (/^_[a-zA-Z0-9]{5,}$/.test(token)) return true;
    if (/[0-9a-f]{6,}/i.test(token)) return true;
    if (/[:/\[\]!]/.test(token)) return true;
    return false;
  }

  function escapeAttrValue(val) {
    return String(val || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  function buildStableSelector(el) {
    if (!el || el.nodeType !== 1) return '';
    const tag = (el.tagName || 'div').toLowerCase();

    const testId = safeAttr(el, 'data-testid') || safeAttr(el, 'data-test-id') || safeAttr(el, 'data-cy');
    if (testId) return `[data-testid="${escapeAttrValue(testId)}"]`;

    const id = safeAttr(el, 'id');
    if (id && !/[0-9]{4,}|^radix-|^:r/i.test(id)) {
      return `#${id.replace(/([^\w-])/g, '\\$1')}`;
    }

    const ariaLabel = safeAttr(el, 'aria-label');
    if (ariaLabel && ariaLabel.length <= 48) {
      return `${tag}[aria-label="${escapeAttrValue(ariaLabel)}"]`;
    }

    const placeholder = safeAttr(el, 'placeholder');
    if (placeholder && placeholder.length <= 48) {
      return `${tag}[placeholder="${escapeAttrValue(placeholder)}"]`;
    }

    const role = safeAttr(el, 'role');
    if (role && (role === 'textbox' || role === 'log' || role === 'main')) {
      return `${tag}[role="${escapeAttrValue(role)}"]`;
    }

    // Build short structural path using stable classes or nth-of-type
    const segments = [];
    let curr = el;
    let depth = 0;
    while (curr && curr.nodeType === 1 && depth < 4) {
      const cTag = (curr.tagName || 'div').toLowerCase();
      if (cTag === 'body' || cTag === 'html') break;
      const cTestId = safeAttr(curr, 'data-testid');
      if (cTestId) {
        segments.unshift(`[data-testid="${escapeAttrValue(cTestId)}"]`);
        break;
      }
      const cRole = safeAttr(curr, 'role');
      const stableClasses = getClassString(curr)
        .split(/\s+/)
        .filter((t) => t && !isHashedClassToken(t))
        .slice(0, 2);

      let seg = cTag;
      if (cRole) seg += `[role="${escapeAttrValue(cRole)}"]`;
      else if (stableClasses.length > 0) seg += '.' + stableClasses.join('.');
      else if (curr.parentElement) {
        const siblings = Array.from(curr.parentElement.children || []).filter(
          (s) => (s.tagName || '').toLowerCase() === cTag
        );
        if (siblings.length > 1) {
          const idx = siblings.indexOf(curr) + 1;
          if (idx > 0) seg += `:nth-of-type(${idx})`;
        }
      }
      segments.unshift(seg);
      curr = curr.parentElement;
      depth++;
    }
    return segments.join(' > ');
  }

  function isInsideSidebarRegion(el) {
    let curr = el;
    let depth = 0;
    while (curr && curr.nodeType === 1 && depth < 14) {
      const tag = (curr.tagName || '').toUpperCase();
      const role = safeAttr(curr, 'role').toLowerCase();
      if (tag === 'NAV' || tag === 'ASIDE' || role === 'navigation' || role === 'complementary') {
        return true;
      }
      curr = curr.parentElement;
      depth++;
    }
    return false;
  }

  function isInsideExcludedRegion(el) {
    let curr = el;
    let depth = 0;
    while (curr && curr.nodeType === 1 && depth < 14) {
      const tag = (curr.tagName || '').toUpperCase();
      const role = safeAttr(curr, 'role').toLowerCase();
      if (tag === 'NAV' || tag === 'ASIDE' || role === 'log' || role === 'navigation' || role === 'complementary') {
        return true;
      }
      curr = curr.parentElement;
      depth++;
    }
    return false;
  }

  function isComposerActionButton(btn, inputEl) {
    if (!isVisibleElement(btn)) return false;
    if (isInsideExcludedRegion(btn)) return false;

    const btnText = (btn.textContent || '').replace(/\s+/g, ' ').trim();
    if (btnText.length > 24) return false;

    const br = typeof btn.getBoundingClientRect === 'function' ? btn.getBoundingClientRect() : null;
    if (br && (br.width > 120 || br.height > 80)) {
      return false;
    }

    if (inputEl && br && br.width > 0 && typeof inputEl.getBoundingClientRect === 'function') {
      const ir = inputEl.getBoundingClientRect();
      if (ir && ir.width > 0) {
        const brRight = br.right ?? (br.left + br.width);
        const irRight = ir.right ?? (ir.left + ir.width);
        const brCenterY = br.top + br.height / 2;
        const irCenterY = ir.top + ir.height / 2;
        const nearY = Math.abs(brCenterY - irCenterY) <= 120;
        const nearX = brRight >= ir.left - 80 && br.left <= irRight + 160;
        if (!nearY || !nearX) {
          return false;
        }
      }
    }

    return true;
  }

  function findComposerElements(doc, customSelectors = {}) {
    if (!doc) return { input: null, sendButton: null, stopButton: null };

    let input = customSelectors.input ? safeQuery(doc, customSelectors.input) : null;
    if (!input || !isVisibleElement(input)) {
      const candidates = safeQueryAll(
        doc,
        'textarea, [contenteditable="true"], [role="textbox"]'
      ).filter((el) => {
        if (!isVisibleElement(el)) return false;
        const placeholder = safeAttr(el, 'placeholder') + ' ' + safeAttr(el, 'aria-label');
        if (/搜索|search/i.test(placeholder)) return false;
        return true;
      });

      // Score candidates: prefer bottom of viewport + matching Muse placeholder
      let best = null;
      let bestScore = -1;
      for (const el of candidates) {
        let score = 0;
        const meta = `${safeAttr(el, 'placeholder')} ${safeAttr(el, 'aria-label')} ${safeAttr(el, 'data-placeholder')}`;
        if (INPUT_PLACEHOLDER_RE.test(meta)) score += 50;
        if ((el.tagName || '').toUpperCase() === 'TEXTAREA') score += 15;
        if (typeof el.getBoundingClientRect === 'function') {
          const rect = el.getBoundingClientRect();
          if (rect.top > 250) score += 30;
          if (rect.width > 180) score += 20;
        }
        if (score > bestScore) {
          bestScore = score;
          best = el;
        }
      }
      input = best;
    }

    const composerScope = input?.closest
      ? (input.closest('form') || input.parentElement?.parentElement || doc)
      : (input?.parentElement?.parentElement || doc);

    const matchSendLabel = (btn) => {
      if (isPointerBlocked(btn)) return false;
      const meta = `${safeAttr(btn, 'aria-label')} ${safeAttr(btn, 'title')} ${btn.textContent || ''}`;
      if (STOP_LABEL_RE.test(meta) || NON_SEND_BUTTON_RE.test(meta)) return false;
      return SEND_LABEL_RE.test(meta);
    };
    const matchSendFallback = (btn) => {
      if (isPointerBlocked(btn)) return false;
      const meta = `${safeAttr(btn, 'aria-label')} ${safeAttr(btn, 'title')} ${btn.textContent || ''}`;
      if (STOP_LABEL_RE.test(meta) || NON_SEND_BUTTON_RE.test(meta)) return false;
      return safeAttr(btn, 'type') === 'submit';
    };
    const matchStop = (btn) => {
      if (isPointerBlocked(btn)) return false;
      const meta = `${safeAttr(btn, 'aria-label')} ${safeAttr(btn, 'title')} ${btn.textContent || ''}`;
      return STOP_LABEL_RE.test(meta);
    };

    let sendButton = customSelectors.sendButton ? safeQuery(doc, customSelectors.sendButton) : null;
    if (!sendButton || !isVisibleElement(sendButton) || isPointerBlocked(sendButton)) {
      const scopedBtns = safeQueryAll(composerScope, 'button, [role="button"]').filter((b) => isComposerActionButton(b, input));
      sendButton = scopedBtns.find(matchSendLabel) || scopedBtns.find(matchSendFallback) || null;
      if (!sendButton && composerScope !== doc) {
        const docBtns = safeQueryAll(doc, 'button, [role="button"]').filter((b) => isComposerActionButton(b, input));
        sendButton = docBtns.find(matchSendLabel) || docBtns.find(matchSendFallback) || null;
      }
    }

    let stopButton = customSelectors.stopButton ? safeQuery(doc, customSelectors.stopButton) : null;
    if (!stopButton || !isVisibleElement(stopButton) || isPointerBlocked(stopButton)) {
      const scopedBtns = safeQueryAll(composerScope, 'button, [role="button"]').filter((b) => isComposerActionButton(b, input));
      stopButton = scopedBtns.find(matchStop) || null;
      if (!stopButton && composerScope !== doc) {
        const docBtns = safeQueryAll(doc, 'button, [role="button"]').filter((b) => isComposerActionButton(b, input));
        stopButton = docBtns.find(matchStop) || null;
      }
    }

    return { input, sendButton, stopButton };
  }

  function collectCandidateIds(el) {
    const ids = [];
    const own = safeAttr(el, 'id');
    if (own) ids.push(own);
    const ownMsgId = safeAttr(el, 'data-message-id');
    if (ownMsgId) ids.push(ownMsgId);
    // Check immediate children / descendants for assistant-msg- or UUID ids
    const nested = safeQueryAll(el, '[id]').slice(0, 6);
    for (const child of nested) {
      const cid = safeAttr(child, 'id');
      if (cid) ids.push(cid);
    }
    return ids;
  }

  function hasRightAlignClass(el) {
    const selfCls = getClassString(el);
    if (/(?:^|\s)(?:justify-end|items-end|ml-auto|self-end)(?:\s|$)/.test(selfCls)) return true;
    const children = Array.from(el?.children || []).slice(0, 3);
    for (const c of children) {
      if (/(?:^|\s)(?:justify-end|items-end|ml-auto|self-end)(?:\s|$)/.test(getClassString(c))) {
        return true;
      }
    }
    return false;
  }

  function classifyMessageRole(el, containerRect, detectedSpeakerRole = null) {
    const cachedRole = safeAttr(el, 'data-agy-role');
    if (cachedRole === 'user' || cachedRole === 'assistant') {
      return cachedRole;
    }
    const explicit = (
      safeAttr(el, 'data-message-role') ||
      safeAttr(el, 'data-role') ||
      safeAttr(el, 'data-message-author-role') ||
      safeAttr(el, 'data-author') ||
      safeAttr(el, 'data-sender')
    ).toLowerCase();

    if (/user|human|self|me|outgoing/.test(explicit)) return 'user';
    if (/assistant|agent|bot|ai|muse|incoming/.test(explicit)) return 'assistant';

    // Live muse.ai DOM convention:
    // - Assistant messages have id="assistant-msg-<uuid>"
    // - User messages have bare UUID id="<uuid>"
    const ids = collectCandidateIds(el);
    if (ids.some((id) => ASSISTANT_MSG_ID_RE.test(id))) {
      return 'assistant';
    }
    if (ids.some((id) => UUID_RE.test(id))) {
      return 'user';
    }

    // Accessible speaker prefix detected during extraction (e.g. "你：\n" / "You:")
    if (detectedSpeakerRole === 'user' || detectedSpeakerRole === 'assistant') {
      return detectedSpeakerRole;
    }

    if (hasRightAlignClass(el)) {
      return 'user';
    }

    const clsAndAria = `${getClassString(el)} ${safeAttr(el, 'aria-label')} ${safeAttr(el, 'data-testid')}`.toLowerCase();
    if (/(?:^|[\s_-])(user|human|self|outgoing|sent|right)(?:$|[\s_-])/.test(clsAndAria)) {
      return 'user';
    }
    if (/(?:^|[\s_-])(assistant|agent|bot|muse|incoming|received|left)(?:$|[\s_-])/.test(clsAndAria)) {
      return 'assistant';
    }

    // Visual alignment heuristic (Muse user bubbles align right, assistant bubbles align left)
    if (containerRect && typeof el.getBoundingClientRect === 'function') {
      const r = el.getBoundingClientRect();
      if (r && r.width > 0 && containerRect.width > 0) {
        const leftGap = r.left - containerRect.left;
        const rightGap = (containerRect.right ?? (containerRect.left + containerRect.width)) - (r.right ?? (r.left + r.width));
        if (leftGap > rightGap + 40 && r.width < containerRect.width * 0.85) {
          return 'user';
        }
      }
    }

    return 'assistant';
  }

  function findMessageListAndItems(doc, customSelectors = {}) {
    if (!doc) return { list: null, items: [] };

    let list = customSelectors.messageList ? safeQuery(doc, customSelectors.messageList) : null;

    if (!list) {
      const roleLog = safeQuery(doc, '[role="log"], [data-testid*="message-list" i], [data-testid*="chat-messages" i]');
      if (roleLog && isVisibleElement(roleLog)) {
        list = roleLog;
      }
    }

    if (!list) {
      // Heuristic: widest scrollable middle pane containing multiple text blocks
      const candidates = safeQueryAll(doc, 'main, [role="main"], section, div').filter((el) => {
        if (!isVisibleElement(el)) return false;
        if (typeof el.getBoundingClientRect !== 'function') return false;
        const rect = el.getBoundingClientRect();
        if (rect.width < 280 || rect.height < 200) return false;
        const overflowY = typeof root.getComputedStyle === 'function'
          ? root.getComputedStyle(el).overflowY
          : '';
        return overflowY === 'auto' || overflowY === 'scroll' || el.scrollHeight > el.clientHeight + 20;
      });

      let best = null;
      let bestScore = -1;
      for (const el of candidates) {
        const rect = el.getBoundingClientRect();
        const childCount = el.children ? el.children.length : 0;
        const textLen = (el.textContent || '').trim().length;
        if (textLen < 10) continue;
        // Favor center column (not left sidebar, not right inspector)
        const score = rect.width + Math.min(childCount * 20, 200) + (rect.left > 120 ? 120 : 0);
        if (score > bestScore) {
          bestScore = score;
          best = el;
        }
      }
      list = best;
    }

    if (!list) return { list: null, items: [] };

    let rawItems = [];
    if (customSelectors.messageItem) {
      rawItems = safeQueryAll(list, customSelectors.messageItem);
    } else {
      rawItems = safeQueryAll(
        list,
        '[data-message-id], [data-role], [data-message-author-role], [data-testid*="message" i], article'
      );
      if (rawItems.length === 0 && list.children) {
        // Unwrap single inner wrapper div if the scroll container wraps all messages in one flex column
        let parent = list;
        if (parent.children.length === 1 && parent.children[0].children && parent.children[0].children.length > 1) {
          parent = parent.children[0];
        }
        rawItems = Array.from(parent.children || []);
      }
    }

    const containerRect = typeof list.getBoundingClientRect === 'function' ? list.getBoundingClientRect() : null;
    const items = [];

    for (let idx = 0; idx < rawItems.length; idx++) {
      const el = rawItems[idx];
      if (!el || el.nodeType !== 1) continue;
      const extracted = extractElementMarkdown(el, {
        quickReplySelector: customSelectors.quickReplyContainer
      });
      const content = extracted.markdown;
      if (!content) continue;

      // Skip standalone timestamp divider nodes like "10:29", "11:30", "今天"
      if (/^(\d{1,2}:\d{2}|今天|昨天|today|yesterday|[A-Z][a-z]{2}\s+\d{1,2})$/i.test(content)) {
        continue;
      }

      const role = classifyMessageRole(el, containerRect, extracted.detectedSpeakerRole);
      const domId = safeAttr(el, 'data-message-id') || safeAttr(el, 'id');
      const id = domId || `${role}:${idx}:${PROTOCOL ? PROTOCOL.sha256Hex(content).slice(0, 16) : idx}`;
      const codeBlocks = PROTOCOL ? PROTOCOL.extractCodeBlocks(content) : [];

      items.push({
        id,
        role,
        content,
        codeBlocks,
        quickReplies: extracted.quickReplies,
        isBridgeMessage: PROTOCOL ? PROTOCOL.hasBridgePrefix(content) : false,
        element: el
      });
    }

    return { list, items };
  }

  function normalizePathname(loc) {
    if (!loc || !loc.pathname) return '';
    return String(loc.pathname).trim().replace(/\/+$/, '');
  }

  function extractThreadPathFromHref(href) {
    if (!href || typeof href !== 'string') return '';
    const raw = href.trim();
    if (!raw || raw.startsWith('#') || /^javascript:/i.test(raw)) return '';
    try {
      const u = new URL(raw, 'https://muse.ai');
      if (u.origin !== 'https://muse.ai') return '';
      const p = u.pathname.replace(/\/+$/, '');
      return THREAD_PATH_RE.test(p) ? p : '';
    } catch {
      const p = raw.split(/[?#]/)[0].replace(/\/+$/, '');
      return THREAD_PATH_RE.test(p) ? p : '';
    }
  }

  function getTextExcludingSrOnly(el) {
    if (!el) return '';
    if (el.nodeType === 3) return el.textContent || '';
    if (el.nodeType !== 1) return '';
    const tag = (el.tagName || '').toUpperCase();
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'SVG') {
      return '';
    }
    if (SR_ONLY_CLASS_RE.test(getClassString(el))) {
      return '';
    }
    const children = Array.from(el.childNodes || []);
    return children.map(getTextExcludingSrOnly).join(' ');
  }

  function findTopBarCandidates(doc) {
    if (!doc) return [];
    const raw = safeQueryAll(
      doc,
      'header h1, header h2, header h3, header h4, header span, header p, header div, header button, header a, h1, h2, h3, h4, span, p, div, button, a'
    );
    const seen = new Set();
    const out = [];
    for (const el of raw) {
      if (!el || seen.has(el)) continue;
      seen.add(el);
      if (!isVisibleElement(el)) continue;
      if (isInsideExcludedRegion(el)) continue;
      const elId = safeAttr(el, 'id');
      if (elId && elId.startsWith('agy-muse-')) continue;
      if (safeQuery(el, '[role="log"], textarea, input, nav, aside')) continue;

      if (typeof el.getBoundingClientRect === 'function') {
        const r = el.getBoundingClientRect();
        if (r && r.height > 0 && (r.top < -4 || r.top > 115 || r.height > 64)) {
          continue;
        }
      }

      const rawText = String(el.textContent || '').trim();
      if (!rawText || rawText.includes('\n') || rawText.includes('\r')) continue;
      const cleaned = cleanSideChatName(rawText);
      if (!cleaned || cleaned.length > 80) continue;
      if (/预定任务|今天|昨天|heartbeat/i.test(cleaned)) continue;

      out.push({ el, text: cleaned });
    }
    return out;
  }

  function detectSideChatState(doc, loc, config = {}, customSelectors = {}) {
    const boundName = (config.boundSideChat || 'AGY-Bridge').trim();
    const lowerBound = boundName.toLowerCase();
    const pathname = normalizePathname(loc);
    const threadPath = THREAD_PATH_RE.test(pathname) ? pathname : '';
    let sideChatName = '';
    let source = 'none';

    // Layer 1: Explicit user-calibrated selector
    if (customSelectors.sideChatTitle && doc) {
      const el = safeQuery(doc, customSelectors.sideChatTitle);
      if (el && (el.textContent || '').trim()) {
        sideChatName = cleanSideChatName(el.textContent || '');
        source = 'custom_selector';
      }
    }

    // Layer 1.5: Muse top-bar chat switcher trigger (accurate even when sidebar is collapsed)
    if (!sideChatName && doc) {
      const switcherEl = safeQuery(doc, '[data-testid="hatch-chat-switcher-trigger"]');
      if (switcherEl && isVisibleElement(switcherEl)) {
        const text = cleanSideChatName(getTextExcludingSrOnly(switcherEl));
        if (text && text.length <= 80) {
          sideChatName = text;
          source = 'chat_switcher';
        }
      }
    }

    // Layer 2: Visible active sidebar item
    if (!sideChatName && doc) {
      const activeNav = safeQueryAll(
        doc,
        '[aria-current="page"], [aria-selected="true"], [data-active="true"], [data-state="active"]'
      ).filter(isVisibleElement);

      for (const el of activeNav) {
        const text = cleanSideChatName(el.textContent || '');
        if (!text || text.length > 80) continue;
        if (MAIN_CHAT_LABEL_RE.test(text) || (lowerBound && text.toLowerCase().includes(lowerBound))) {
          sideChatName = text;
          source = 'active_nav';
          break;
        }
        if (!sideChatName) {
          sideChatName = text;
          source = 'active_nav';
        }
      }
    }

    // Layer 3: Collapsed/hidden sidebar link matching current /thread/... URL path
    if ((!sideChatName || (lowerBound && !sideChatName.toLowerCase().includes(lowerBound))) && doc && threadPath) {
      const lowerThreadPath = threadPath.toLowerCase();
      const links = safeQueryAll(doc, 'a');
      for (const a of links) {
        const hrefPath = extractThreadPathFromHref(safeAttr(a, 'href'));
        if (!hrefPath || hrefPath.toLowerCase() !== lowerThreadPath) continue;
        const text = cleanSideChatName(a.textContent || '');
        if (!text || text.length > 80) continue;
        if (!sideChatName || (lowerBound && text.toLowerCase().includes(lowerBound))) {
          sideChatName = text;
          source = 'href_match';
          if (!lowerBound || text.toLowerCase().includes(lowerBound)) break;
        }
      }
    }

    // Layer 4a: Visible main-area headings
    if (!sideChatName && doc) {
      const headers = safeQueryAll(doc, 'header h1, header h2, [role="heading"]').filter(
        (h) => isVisibleElement(h) && !isInsideExcludedRegion(h)
      );
      for (const h of headers) {
        const text = cleanSideChatName(h.textContent || '');
        if (text && text.length <= 80 && !/预定任务|今天|昨天|heartbeat/i.test(text)) {
          sideChatName = text;
          source = 'header';
          break;
        }
      }
    }

    // Layer 4b: Top-bar scan (covers collapsed sidebar where `← [icon] AGY-Bridge` sits in non-heading nodes)
    if (
      doc &&
      source !== 'custom_selector' &&
      !MAIN_CHAT_LABEL_RE.test(sideChatName) &&
      (!sideChatName || (lowerBound && !sideChatName.toLowerCase().includes(lowerBound)))
    ) {
      const topCandidates = findTopBarCandidates(doc);
      if (lowerBound) {
        const matching = topCandidates.filter((c) => c.text.toLowerCase().includes(lowerBound));
        if (matching.length > 0) {
          matching.sort((a, b) => {
            const lenDiff = a.text.length - b.text.length;
            if (lenDiff !== 0) return lenDiff;
            return (a.el.children?.length || 0) - (b.el.children?.length || 0);
          });
          sideChatName = matching[0].text;
          source = 'top_bar';
        }
      }
    }

    // Layer 5: Fallback to document.title
    if (!sideChatName && doc && doc.title) {
      sideChatName = cleanSideChatName(doc.title);
      source = 'document_title';
    }

    sideChatName = cleanSideChatName(sideChatName);

    const isMainChat = MAIN_CHAT_LABEL_RE.test(sideChatName);
    const urlText = loc ? `${loc.pathname || ''} ${loc.hash || ''} ${loc.search || ''}` : '';

    let sideChatMatched = false;
    if (!boundName) {
      sideChatMatched = !isMainChat;
    } else if (!isMainChat) {
      if (sideChatName.toLowerCase().includes(lowerBound)) {
        sideChatMatched = true;
      } else if (decodeURIComponentSafe(urlText).toLowerCase().includes(lowerBound)) {
        sideChatMatched = true;
        if (!sideChatName) {
          sideChatName = boundName;
          source = 'url';
        }
      }
    }

    // Layer 6: Persisted boundThreadPaths URL fallback when DOM title/header gives no thread name
    const boundPaths = config.boundThreadPaths && typeof config.boundThreadPaths === 'object'
      ? config.boundThreadPaths
      : {};
    const rememberedPath = lowerBound && typeof boundPaths[lowerBound] === 'string'
      ? boundPaths[lowerBound].trim().replace(/\/+$/, '')
      : '';
    if (
      !sideChatMatched &&
      !isMainChat &&
      rememberedPath &&
      threadPath &&
      threadPath.toLowerCase() === rememberedPath.toLowerCase() &&
      (source === 'none' || source === 'document_title')
    ) {
      sideChatMatched = true;
      sideChatName = boundName;
      source = 'bound_thread_url';
    }

    return {
      sideChatName: sideChatName || '未知聊天',
      boundSideChat: boundName,
      threadPath,
      isMainChat,
      sideChatMatched,
      source
    };
  }

  function decodeURIComponentSafe(str) {
    try {
      return decodeURIComponent(str);
    } catch {
      return str;
    }
  }

  function detectBusyState(doc, customSelectors = {}) {
    if (!doc) return { busy: false, toolActivity: false, reason: 'no_doc' };

    const { stopButton } = findComposerElements(doc, customSelectors);
    if (stopButton && isVisibleElement(stopButton) && !isPointerBlocked(stopButton)) {
      return { busy: true, toolActivity: false, reason: 'stop_button_visible' };
    }

    const ariaBusyNodes = safeQueryAll(doc, '[aria-busy="true"]');
    for (const ariaBusy of ariaBusyNodes) {
      if (isVisibleElement(ariaBusy) && !isInsideSidebarRegion(ariaBusy)) {
        return { busy: true, toolActivity: true, reason: 'aria_busy' };
      }
    }

    let toolEl = customSelectors.toolActivity ? safeQuery(doc, customSelectors.toolActivity) : null;
    if (toolEl && isVisibleElement(toolEl)) {
      return { busy: true, toolActivity: true, reason: 'custom_tool_selector' };
    }

    const statusNodes = safeQueryAll(doc, '[role="status"], [data-testid*="thinking" i], [data-testid*="tool" i], [data-testid*="loading" i]');
    for (const node of statusNodes) {
      if (!isVisibleElement(node) || isInsideSidebarRegion(node)) continue;
      const text = (node.textContent || '').trim();
      if (text && TOOL_ACTIVITY_RE.test(text)) {
        return { busy: false, toolActivity: true, reason: 'tool_status_widget' };
      }
    }

    return { busy: false, toolActivity: false, reason: 'idle' };
  }

  function summarizeNodeSanitized(el) {
    if (!el || el.nodeType !== 1) return null;
    const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
    const textPreview = (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 32);
    return {
      tag: (el.tagName || '').toLowerCase(),
      role: safeAttr(el, 'role') || undefined,
      ariaLabel: safeAttr(el, 'aria-label').slice(0, 48) || undefined,
      placeholder: safeAttr(el, 'placeholder').slice(0, 48) || undefined,
      testId: safeAttr(el, 'data-testid').slice(0, 48) || undefined,
      classHint: getClassString(el).split(/\s+/).filter((t) => t && !isHashedClassToken(t)).slice(0, 3).join(' ') || undefined,
      selector: buildStableSelector(el),
      rect: rect ? {
        x: Math.round(rect.left || 0),
        y: Math.round(rect.top || 0),
        w: Math.round(rect.width || 0),
        h: Math.round(rect.height || 0)
      } : undefined,
      textHint: textPreview ? `${textPreview}${textPreview.length >= 32 ? '…' : ''}` : undefined
    };
  }

  function inspectDomStructure(doc, loc, config = {}, customSelectors = {}) {
    const composer = findComposerElements(doc, customSelectors);
    const { list, items } = findMessageListAndItems(doc, customSelectors);
    const sideChat = detectSideChatState(doc, loc, config, customSelectors);
    const busyState = detectBusyState(doc, customSelectors);

    const suggestedSelectors = {
      input: customSelectors.input || buildStableSelector(composer.input),
      sendButton: customSelectors.sendButton || buildStableSelector(composer.sendButton),
      messageList: customSelectors.messageList || buildStableSelector(list),
      messageItem: customSelectors.messageItem || '',
      stopButton: customSelectors.stopButton || buildStableSelector(composer.stopButton),
      sideChatTitle: customSelectors.sideChatTitle || '',
      quickReplyContainer: customSelectors.quickReplyContainer || '',
      toolActivity: customSelectors.toolActivity || '',
      updatedAt: new Date().toISOString(),
      source: 'auto'
    };

    const candidateInputs = safeQueryAll(doc, 'textarea, [contenteditable="true"], [role="textbox"]')
      .filter(isVisibleElement)
      .slice(0, 6)
      .map(summarizeNodeSanitized);

    const candidateButtons = safeQueryAll(doc, 'button, [role="button"]')
      .filter((b) => isComposerActionButton(b, composer.input))
      .filter((b) => {
        const meta = `${safeAttr(b, 'aria-label')} ${b.textContent || ''}`;
        return SEND_LABEL_RE.test(meta) || STOP_LABEL_RE.test(meta);
      })
      .slice(0, 8)
      .map(summarizeNodeSanitized);

    const topBarElements = findTopBarCandidates(doc)
      .slice(0, 10)
      .map((c) => summarizeNodeSanitized(c.el));

    const snapshot = {
      url: loc ? `${loc.origin || ''}${loc.pathname || ''}` : '',
      title: doc ? String(doc.title || '').slice(0, 80) : '',
      sideChat,
      busyState,
      detected: {
        input: summarizeNodeSanitized(composer.input),
        sendButton: summarizeNodeSanitized(composer.sendButton),
        stopButton: summarizeNodeSanitized(composer.stopButton),
        messageList: summarizeNodeSanitized(list),
        messageCount: items.length,
        userMessageCount: items.filter((m) => m.role === 'user').length,
        assistantMessageCount: items.filter((m) => m.role === 'assistant').length,
        quickReplyTotal: items.reduce((acc, m) => acc + (m.quickReplies?.length || 0), 0)
      },
      candidates: {
        inputs: candidateInputs,
        actionButtons: candidateButtons,
        topBarElements
      },
      inspectedAt: new Date().toISOString()
    };

    return { snapshot, suggestedSelectors };
  }

  function setInputValueReactSafe(inputEl, text) {
    if (!inputEl) return false;
    const tag = (inputEl.tagName || '').toUpperCase();
    const str = String(text ?? '');

    if (typeof inputEl.focus === 'function') {
      inputEl.focus();
    }

    if (tag === 'TEXTAREA' || tag === 'INPUT') {
      const proto = tag === 'TEXTAREA'
        ? (root.HTMLTextAreaElement && root.HTMLTextAreaElement.prototype)
        : (root.HTMLInputElement && root.HTMLInputElement.prototype);
      const descriptor = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
      if (descriptor && typeof descriptor.set === 'function') {
        descriptor.set.call(inputEl, str);
      } else {
        inputEl.value = str;
      }

      if (typeof root.InputEvent === 'function') {
        inputEl.dispatchEvent(new root.InputEvent('input', { bubbles: true, inputType: 'insertText', data: str }));
      } else if (typeof root.Event === 'function') {
        inputEl.dispatchEvent(new root.Event('input', { bubbles: true }));
      }
      if (typeof root.Event === 'function') {
        inputEl.dispatchEvent(new root.Event('change', { bubbles: true }));
      }
      return true;
    }

    // ContentEditable composer (Lexical / ProseMirror / Slate / generic)
    if (safeAttr(inputEl, 'contenteditable') === 'true' || inputEl.isContentEditable) {
      const doc = inputEl.ownerDocument;
      try {
        if (doc && typeof doc.getSelection === 'function' && typeof doc.createRange === 'function') {
          const range = doc.createRange();
          range.selectNodeContents(inputEl);
          const sel = doc.getSelection();
          if (sel) {
            sel.removeAllRanges();
            sel.addRange(range);
          }
        }
      } catch {
        // Fallback below
      }

      let inserted = false;
      if (doc && typeof doc.execCommand === 'function') {
        try {
          inserted = doc.execCommand('insertText', false, str);
        } catch {
          inserted = false;
        }
      }
      if (!inserted) {
        inputEl.textContent = str;
      }

      if (typeof root.InputEvent === 'function') {
        inputEl.dispatchEvent(new root.InputEvent('input', { bubbles: true, inputType: 'insertText', data: str }));
      } else if (typeof root.Event === 'function') {
        inputEl.dispatchEvent(new root.Event('input', { bubbles: true }));
      }
      return true;
    }

    return false;
  }

  function triggerSendAction(inputEl, sendButton) {
    if (sendButton && isVisibleElement(sendButton) && !sendButton.disabled && safeAttr(sendButton, 'aria-disabled') !== 'true') {
      sendButton.click();
      return 'button_click';
    }
    if (inputEl && typeof root.KeyboardEvent === 'function') {
      const opts = {
        key: 'Enter',
        code: 'Enter',
        keyCode: 13,
        which: 13,
        bubbles: true,
        cancelable: true
      };
      inputEl.dispatchEvent(new root.KeyboardEvent('keydown', opts));
      inputEl.dispatchEvent(new root.KeyboardEvent('keypress', opts));
      inputEl.dispatchEvent(new root.KeyboardEvent('keyup', opts));
      return 'enter_key';
    }
    return 'none';
  }

  function findSideChatRow(doc, targetName) {
    const target = String(targetName || '').trim().toLowerCase();
    if (!doc || !target) return null;

    const candidateGroups = [
      safeQueryAll(doc, '[data-testid="hatch-thread-row"]'),
      safeQueryAll(doc, 'a[href*="/thread/"], a[href*="/chat/"]')
    ];

    let partialMatch = null;
    for (const group of candidateGroups) {
      for (const el of group) {
        if (!el || !isVisibleElement(el)) continue;
        const label = cleanSideChatName(getTextExcludingSrOnly(el) || el.textContent || '');
        if (!label || MAIN_CHAT_LABEL_RE.test(label)) continue;
        const lower = label.toLowerCase();
        if (lower === target) return el;
        if (!partialMatch && lower.includes(target)) {
          partialMatch = el;
        }
      }
    }
    return partialMatch;
  }

  function findNewSideChatButton(doc) {
    if (!doc) return null;
    const direct = safeQuery(doc, '[data-testid="hatch-chat-compose"]');
    if (direct && isVisibleElement(direct)) return direct;
    const candidates = safeQueryAll(doc, 'button, [role="button"]');
    for (const btn of candidates) {
      if (!btn || !isVisibleElement(btn)) continue;
      const aria = `${safeAttr(btn, 'aria-label')} ${safeAttr(btn, 'title')}`.trim();
      if (/^(?:新旁聊|新建旁聊|new side\s*chat|create side\s*chat)$/i.test(aria)) {
        return btn;
      }
    }
    return null;
  }

  function findActiveSideChatRow(doc) {
    if (!doc) return null;
    const rows = safeQueryAll(doc, '[data-testid="hatch-thread-row"]');
    for (const row of rows) {
      if (!row || !isVisibleElement(row)) continue;
      if (safeAttr(row, 'aria-current').toLowerCase() === 'page') {
        const label = cleanSideChatName(getTextExcludingSrOnly(row) || row.textContent || '');
        if (!MAIN_CHAT_LABEL_RE.test(label)) return row;
      }
    }
    for (const row of rows) {
      if (!row || !isVisibleElement(row)) continue;
      const label = cleanSideChatName(getTextExcludingSrOnly(row) || row.textContent || '');
      if (label && !MAIN_CHAT_LABEL_RE.test(label)) return row;
    }
    return null;
  }

  function hasSideChatInSidebar(doc, targetName) {
    return Boolean(findSideChatRow(doc, targetName));
  }

  function switchToSideChat(doc, targetName) {
    const name = String(targetName || '').trim();
    const row = findSideChatRow(doc, name);
    if (!row) {
      return { ok: false, error: `未在侧栏找到旁聊「${name}」` };
    }
    if (typeof row.click === 'function') {
      row.click();
    }
    return {
      ok: true,
      clicked: true,
      label: cleanSideChatName(getTextExcludingSrOnly(row) || row.textContent || '')
    };
  }

  root.MuseBridgeDom = {
    DEFAULT_SELECTORS,
    cleanSideChatName,
    extractElementMarkdown,
    buildStableSelector,
    findComposerElements,
    findMessageListAndItems,
    detectSideChatState,
    detectBusyState,
    findSideChatRow,
    findNewSideChatButton,
    findActiveSideChatRow,
    hasSideChatInSidebar,
    switchToSideChat,
    inspectDomStructure,
    setInputValueReactSafe,
    triggerSendAction
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
