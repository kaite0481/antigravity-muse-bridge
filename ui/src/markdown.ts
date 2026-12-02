/**
 * XSS-safe lightweight Markdown renderer with syntax-labeled code blocks & 1-click Copy buttons.
 * Adapted from poliucode/antigravity-codex-mcp (MIT License).
 */

import { t } from "./i18n.js";
import { ICONS } from "./icons.js";
import { escapeHtml } from "./shared.js";

function renderInline(raw: string): string {
  let html = escapeHtml(raw);
  html = html.replace(/`([^`]+)`/g, '<code class="md-code">$1</code>');
  html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  return html;
}

function encodeBase64Utf8(str: string): string {
  try {
    const bytes = new TextEncoder().encode(str);
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  } catch {
    return "";
  }
}

export function decodeBase64Utf8(b64: string): string {
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return "";
  }
}

export function renderCodeBlockHtml(lang: string, code: string): string {
  const cleanLang = (lang || "text").trim() || "text";
  const cleanCode = code.replace(/\r\n/g, "\n").trimEnd();
  const payloadB64 = encodeBase64Utf8(cleanCode);
  return `<div class="md-code-block">
    <div class="md-code-head">
      <span class="mono subtle">${escapeHtml(cleanLang)}</span>
      <button type="button" class="btn btn-subtle btn-xs" data-copy-b64="${escapeHtml(payloadB64)}">${ICONS.copy}<span>${escapeHtml(t("copyCode"))}</span></button>
    </div>
    <pre class="detail-pre md-pre">${escapeHtml(cleanCode)}</pre>
  </div>`;
}

export function renderLightMarkdown(source: string): string {
  const text = (source || "").replace(/\r\n/g, "\n").trim();
  if (!text) return "";

  const blocks = text.split(/```/);
  const parts: string[] = [];

  blocks.forEach((segment, idx) => {
    if (idx % 2 === 1) {
      const nl = segment.indexOf("\n");
      const lang = nl >= 0 ? segment.slice(0, nl).trim() : "text";
      const code = nl >= 0 ? segment.slice(nl + 1) : segment;
      parts.push(renderCodeBlockHtml(lang, code));
      return;
    }

    const lines = segment.split("\n");
    let listBuffer: string[] = [];
    let paraBuffer: string[] = [];

    const flushPara = () => {
      if (!paraBuffer.length) return;
      parts.push(`<p>${paraBuffer.map(renderInline).join("<br/>")}</p>`);
      paraBuffer = [];
    };
    const flushList = () => {
      if (!listBuffer.length) return;
      parts.push(`<ul>${listBuffer.map((item) => `<li>${renderInline(item)}</li>`).join("")}</ul>`);
      listBuffer = [];
    };

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) {
        flushPara();
        flushList();
        continue;
      }
      const heading = line.match(/^#{1,3}\s+(.+)$/);
      if (heading) {
        flushPara();
        flushList();
        parts.push(`<div class="md-h">${renderInline(heading[1])}</div>`);
        continue;
      }
      const bullet = line.match(/^(?:[-*+]|\d+\.)\s+(.+)$/);
      if (bullet) {
        flushPara();
        listBuffer.push(bullet[1]);
        continue;
      }
      flushList();
      paraBuffer.push(line);
    }
    flushPara();
    flushList();
  });

  return `<div class="md-body">${parts.join("")}</div>`;
}
