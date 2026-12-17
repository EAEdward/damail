import { randomBytes } from 'node:crypto';
import render from 'dom-serializer';
import { isTag, isText, type AnyNode } from 'domhandler';
import { parseDocument } from 'htmlparser2';
import { config } from '../config.js';
import { L } from '../i18n/index.js';
import { signTgPreview } from '../lib/crypto.js';
import { categoryLabel } from './ai.js';
import { getAttachment, type MessageDetail } from './mail.js';

export const TG_PREVIEW_TTL_SEC = 7 * 24 * 3600;

const MAX_CID_BYTES = 512 * 1024;
const MAX_TOTAL_CID_BYTES = 2 * 1024 * 1024;

const DROP_TAGS = new Set([
  'script',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'form',
  'input',
  'button',
  'textarea',
  'select',
  'option',
  'base',
  'link',
  'meta',
  'noscript',
  'template',
  'title',
  'svg',
]);

const FORBIDDEN_ATTRS = new Set(['srcdoc', 'formaction', 'ping', 'autofocus']);
const MEDIA_URL_ATTRS = new Set(['src', 'poster', 'background', 'xlink:href']);

const FRAME_ANCESTORS = "frame-ancestors https://web.telegram.org https://*.telegram.org 'self'";

/** 仅当 PUBLIC_URL 为 HTTPS 时生成 Telegram WebApp 预览链接 */
export function tgPreviewUrl(messageId: number): string | null {
  if (!Number.isInteger(messageId) || messageId <= 0) return null;
  try {
    const u = new URL(config.publicUrl);
    if (u.protocol !== 'https:') return null;
  } catch {
    return null;
  }
  const token = signTgPreview({
    messageId,
    exp: Math.floor(Date.now() / 1000) + TG_PREVIEW_TTL_SEC,
  });
  return `${config.publicUrl}/api/tg/email/${token}`;
}

export function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function cleanUrlValue(raw: string): string {
  return raw.replace(/[\u0000-\u001f\u007f]+/g, '').trim();
}

function sanitizeStyleText(css: string): string {
  return css
    .replace(/<\/(?:style|template)/gi, '/* blocked */')
    .replace(/@import[^;\n]*(?:;|$)/gi, '/* blocked */')
    .replace(/javascript\s*:/gi, '/* blocked */')
    .replace(/expression\s*\(/gi, '/* blocked */(');
}

function sanitizeNodes(nodes: AnyNode[], cidMap?: Map<string, string>, headOnlyStyles = false): AnyNode[] {
  const out: AnyNode[] = [];
  for (const node of nodes) {
    if (isText(node)) {
      if (!headOnlyStyles) out.push(node);
      continue;
    }
    if (!isTag(node)) continue;
    const tag = node.name.toLowerCase();
    if (DROP_TAGS.has(tag)) continue;

    if (tag === 'html' || tag === 'body') {
      out.push(...sanitizeNodes(node.children, cidMap, headOnlyStyles));
      continue;
    }
    if (tag === 'head') {
      out.push(...sanitizeNodes(node.children, cidMap, true));
      continue;
    }
    if (headOnlyStyles && tag !== 'style') continue;

    for (const attr of Object.keys(node.attribs)) {
      const lower = attr.toLowerCase();
      const val = cleanUrlValue(node.attribs[attr] ?? '');
      if (lower.startsWith('on') || FORBIDDEN_ATTRS.has(lower)) {
        delete node.attribs[attr];
        continue;
      }
      if (lower === 'href') {
        if (/^(https?:|mailto:|tel:|#)/i.test(val)) {
          node.attribs[attr] = val;
        } else {
          delete node.attribs[attr];
        }
        continue;
      }
      if (MEDIA_URL_ATTRS.has(lower)) {
        if (/^cid:/i.test(val)) {
          const cid = val.slice(4).replace(/^<|>$/g, '').trim().toLowerCase();
          const dataUri = cidMap?.get(cid);
          if (dataUri) node.attribs[attr] = dataUri;
          else delete node.attribs[attr];
        } else if (/^https?:/i.test(val) || /^data:image\/(?!svg\+xml)/i.test(val)) {
          node.attribs[attr] = val;
        } else {
          delete node.attribs[attr];
        }
      }
    }

    if (tag === 'a' && node.attribs.href) {
      node.attribs.target = '_blank';
      node.attribs.rel = 'noopener noreferrer';
    }

    if (tag === 'style') {
      for (const child of node.children) {
        if (isText(child)) child.data = sanitizeStyleText(child.data);
      }
      out.push(node);
      continue;
    }

    node.children = sanitizeNodes(node.children, cidMap, false);
    out.push(node);
  }
  return out;
}

/** 清洗邮件 HTML：移除脚本/危险标签与事件属性，并替换可内联的 cid 图片 */
export function sanitizeEmailHtml(rawHtml: string, cidMap?: Map<string, string>): string {
  if (!rawHtml) return '';
  const doc = parseDocument(rawHtml);
  const cleaned = sanitizeNodes(doc.children, cidMap);
  return render(cleaned);
}

/** 解析并内联小型 cid 图片附件，避免预览时图片裂开 */
export async function resolveCidMap(msg: MessageDetail): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (!msg.html || !/cid:/i.test(msg.html) || !msg.attachments.some((a) => a.cid)) return map;

  let totalBytes = 0;
  for (const att of msg.attachments) {
    if (!att.cid) continue;
    const ct = (att.contentType || '').toLowerCase();
    if (!ct.startsWith('image/') || ct.includes('svg')) continue;
    if (att.size <= 0 || att.size > MAX_CID_BYTES || totalBytes + att.size > MAX_TOTAL_CID_BYTES) continue;
    try {
      const part = await getAttachment({ accountIds: null }, msg.id, att.index);
      if (!part || part.content.length > MAX_CID_BYTES || totalBytes + part.content.length > MAX_TOTAL_CID_BYTES) continue;
      totalBytes += part.content.length;
      const key = att.cid.replace(/^<|>$/g, '').trim().toLowerCase();
      const mime = (part.contentType || ct).split(';')[0]!.trim();
      map.set(key, `data:${mime};base64,${part.content.toString('base64')}`);
    } catch {
      // 单个内联图读取失败不影响预览渲染
    }
  }
  return map;
}

function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', { hour12: false });
}

/** 渲染 Telegram Mini App 只读邮件预览页面（包含 Declarative Shadow DOM 与一键复制脚本） */
export function renderTgEmailPage(msg: MessageDetail, cidMap?: Map<string, string>): { html: string; csp: string } {
  const nonce = randomBytes(16).toString('base64');
  const csp = [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    `script-src 'nonce-${nonce}'`,
    'img-src data: https: http:',
    'font-src data:',
    "base-uri 'none'",
    "form-action 'none'",
    "object-src 'none'",
    "frame-src 'none'",
    FRAME_ANCESTORS,
  ].join('; ');

  const subject = msg.subject || L('（无主题）', '(no subject)');
  const from = msg.from.name && msg.from.address ? `${msg.from.name} <${msg.from.address}>` : msg.from.name || msg.from.address || L('未知发件人', 'Unknown sender');
  const verdict = msg.security?.verdict;
  const dangerous = verdict === 'dangerous';
  const codes = dangerous ? [] : (msg.insight?.extracted.codes ?? []);
  const threadUrl = `${config.publicUrl.replace(/\/+$/, '')}/mail?thread=${encodeURIComponent(msg.threadId)}`;
  const sanitizedHtml = msg.html ? sanitizeEmailHtml(msg.html, cidMap) : '';

  const securityBanner =
    verdict && verdict !== 'safe'
      ? `<div class="alert ${dangerous ? 'alert-danger' : 'alert-warn'}">${
          dangerous
            ? L('⚠️ 高风险钓鱼邮件：请勿点击正文中的可疑链接或输入凭据。', '⚠️ High-risk phishing email: do not click links or enter credentials.')
            : L('⚠️ 疑似钓鱼邮件：请核实发件人身份后再进行操作。', '⚠️ Suspected phishing email: verify the sender before taking action.')
        }</div>`
      : '';

  const codesBar = codes.length
    ? `<div class="codes-bar">
        <span class="codes-label">${escapeHtml(L('识别到验证码（点击复制）', 'Verification code (tap to copy)'))}</span>
        <div class="codes-list">
          ${codes
            .map(
              (c) =>
                `<button type="button" class="code-btn" data-copy="${escapeHtml(c)}"><span class="code-val">${escapeHtml(c)}</span><span class="code-hint">${escapeHtml(L('复制', 'Copy'))}</span></button>`,
            )
            .join('')}
        </div>
      </div>`
    : '';

  const summaryText = !dangerous && msg.insight?.summary ? msg.insight.summary.trim() : '';
  const summaryBar = summaryText
    ? `<div class="summary-bar">
        ${msg.insight?.category ? `<span class="summary-tag">${escapeHtml(categoryLabel(msg.insight.category))}</span>` : ''}
        <span class="summary-text"><b>${escapeHtml(L('AI 摘要：', 'AI Summary: '))}</b>${escapeHtml(summaryText)}</span>
      </div>`
    : '';

  const bodyBlock = msg.html
    ? `<div id="email-host" class="email-host"><template shadowrootmode="open"><style>:host{display:block;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;font-size:15px;line-height:1.65;color:#1a1a1a;word-break:break-word;overflow-wrap:anywhere;}img{max-width:100%;height:auto;}table{max-width:100%;}pre{overflow-x:auto;}</style>${sanitizedHtml}</template></div>`
    : `<pre class="plain-body">${escapeHtml(msg.text || L('（无正文）', '(no content)'))}</pre>`;

  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <meta name="referrer" content="no-referrer" />
  <title>${escapeHtml(subject)} - DaMail</title>
  <style>
    :root {
      color-scheme: light;
      --canvas: #f7f0dd;
      --paper: #fffdf7;
      --paper-alt: #faf4e4;
      --ink: #1a1a1a;
      --muted: #5c574d;
      --yellow-l: #fff0a8;
      --danger-bg: #ffe3e3;
      --warn-bg: #fff3cd;
      --accent: #0077b6;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 12px;
      background: var(--canvas);
      color: var(--ink);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      line-height: 1.5;
    }
    .wrap { max-width: 780px; margin: 0 auto; display: flex; flex-direction: column; gap: 12px; }
    .card {
      background: var(--paper);
      border: 2px solid var(--ink);
      border-radius: 12px;
      box-shadow: 3px 3px 0 var(--ink);
      padding: 14px 16px;
    }
    .subject { margin: 0 0 8px; font-size: 18px; font-weight: 800; line-height: 1.35; word-break: break-word; }
    .meta { font-size: 13px; color: var(--muted); display: flex; flex-direction: column; gap: 3px; word-break: break-all; }
    .meta b { color: var(--ink); font-weight: 600; }
    .actions { margin-top: 10px; display: flex; flex-wrap: wrap; gap: 8px; }
    .open-link {
      display: inline-flex; align-items: center; gap: 6px;
      padding: 6px 12px; font-size: 13px; font-weight: 700;
      color: #fff; background: var(--accent);
      border: 2px solid var(--ink); border-radius: 8px;
      box-shadow: 2px 2px 0 var(--ink); text-decoration: none;
    }
    .alert {
      padding: 10px 12px; border: 2px solid var(--ink); border-radius: 10px;
      font-size: 13px; font-weight: 700; box-shadow: 2px 2px 0 var(--ink);
    }
    .alert-danger { background: var(--danger-bg); }
    .alert-warn { background: var(--warn-bg); }
    .codes-bar {
      background: var(--paper-alt);
      border: 2px solid var(--ink); border-radius: 12px;
      box-shadow: 3px 3px 0 var(--ink);
      padding: 10px 14px;
      display: flex; flex-direction: column; gap: 8px;
    }
    .codes-label { font-size: 12px; font-weight: 700; color: var(--muted); }
    .codes-list { display: flex; flex-wrap: wrap; gap: 8px; }
    .code-btn {
      appearance: none; cursor: pointer;
      display: inline-flex; align-items: center; gap: 8px;
      padding: 8px 14px;
      background: var(--yellow-l); color: var(--ink);
      border: 2px solid var(--ink); border-radius: 10px;
      box-shadow: 2px 2px 0 var(--ink);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    }
    .code-btn:active { transform: translate(1px, 1px); box-shadow: 1px 1px 0 var(--ink); }
    .code-val { font-size: 20px; font-weight: 800; letter-spacing: 1px; }
    .code-hint { font-size: 12px; font-weight: 700; opacity: 0.8; font-family: sans-serif; }
    .summary-bar {
      background: var(--paper-alt);
      border: 2px solid var(--ink); border-radius: 12px;
      box-shadow: 3px 3px 0 var(--ink);
      padding: 10px 14px;
      font-size: 13px; line-height: 1.5;
      display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px;
    }
    .summary-tag {
      display: inline-block; padding: 1px 8px; font-size: 12px; font-weight: 700;
      background: var(--yellow-l); border: 1.5px solid var(--ink); border-radius: 6px;
    }
    .summary-text { color: var(--ink); word-break: break-word; }
    .body-card { overflow-x: auto; }
    .plain-body {
      margin: 0; white-space: pre-wrap; word-break: break-word;
      font-family: inherit; font-size: 15px; line-height: 1.65;
    }
  </style>
</head>
<body>
  <main class="wrap">
    <header class="card">
      <h1 class="subject">${escapeHtml(subject)}</h1>
      <div class="meta">
        <div><b>${escapeHtml(L('发件人：', 'From: '))}</b>${escapeHtml(from)}</div>
        <div><b>${escapeHtml(L('收件箱：', 'Mailbox: '))}</b>${escapeHtml(msg.accountEmail)}</div>
        <div><b>${escapeHtml(L('时间：', 'Date: '))}</b>${escapeHtml(formatDate(msg.date))}</div>
      </div>
      <div class="actions">
        <a class="open-link" href="${escapeHtml(threadUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(L('在 DaMail 中打开', 'Open in DaMail'))}</a>
      </div>
    </header>
    ${securityBanner}
    ${summaryBar}
    ${codesBar}
    <section class="card body-card">
      ${bodyBlock}
    </section>
  </main>
  <script nonce="${nonce}">
    (function () {
      var host = document.getElementById('email-host');
      if (host && !host.shadowRoot) {
        var tpl = host.querySelector('template[shadowrootmode]');
        if (tpl && tpl.content) {
          var sr = host.attachShadow({ mode: 'open' });
          sr.appendChild(tpl.content.cloneNode(true));
          tpl.remove();
        }
      }
      var copiedText = ${JSON.stringify(L('已复制', 'Copied'))};
      var copyText = ${JSON.stringify(L('复制', 'Copy'))};
      document.addEventListener('click', function (ev) {
        var btn = ev.target && ev.target.closest ? ev.target.closest('[data-copy]') : null;
        if (!btn) return;
        var val = btn.getAttribute('data-copy');
        if (!val) return;
        var done = function () {
          var hint = btn.querySelector('.code-hint');
          if (!hint) return;
          hint.textContent = copiedText;
          setTimeout(function () { hint.textContent = copyText; }, 1600);
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(val).then(done).catch(function () {});
        } else {
          var ta = document.createElement('textarea');
          ta.value = val;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          try { document.execCommand('copy'); done(); } catch (e) {}
          ta.remove();
        }
      });
    })();
  </script>
</body>
</html>`;

  return { html, csp };
}

/** 渲染链接失效或邮件不存在提示页 */
export function renderTgErrorPage(title: string, message: string): { html: string; csp: string } {
  const csp = [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    "base-uri 'none'",
    "form-action 'none'",
    "object-src 'none'",
    FRAME_ANCESTORS,
  ].join('; ');
  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)} - DaMail</title>
  <style>
    body {
      margin: 0; min-height: 100vh; padding: 24px;
      display: grid; place-items: center;
      background: #f7f0dd; color: #1a1a1a;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    .box {
      max-width: 420px; width: 100%; padding: 20px;
      background: #fffdf7; border: 2px solid #1a1a1a; border-radius: 12px;
      box-shadow: 3px 3px 0 #1a1a1a; text-align: center;
    }
    h1 { margin: 0 0 8px; font-size: 18px; }
    p { margin: 0; font-size: 14px; color: #5c574d; }
  </style>
</head>
<body>
  <div class="box">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
  </div>
</body>
</html>`;
  return { html, csp };
}
