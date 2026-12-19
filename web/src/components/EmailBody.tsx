import { ExclamationCircleOutlined, PictureOutlined } from '@ant-design/icons';
import { App, Button, Typography, theme } from 'antd';
import DOMPurify from 'dompurify';
import { useEffect, useMemo, useRef, useState } from 'react';
import { attachmentUrl, type MessageDetail } from '../api';
import { t } from '../i18n';
import { rewriteCids } from '../lib/cid';
import { checkLinkClick, splitUrlHighlight } from '../lib/securityLink';
import scrollbarStyles from '../scrollbars.css?inline';

const REMOTE_PATTERN = /(?:src|background|srcset)\s*=\s*["']?\s*(?:https?:)?\/\/|url\(\s*["']?\s*(?:https?:)?\/\//i;

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function textToHtml(text: string) {
  const escaped = escapeHtml(text);
  const linked = escaped.replace(/(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])/g, '<a href="$1">$1</a>');
  return `<pre style="white-space:pre-wrap;word-break:break-word;font-family:inherit;margin:0">${linked}</pre>`;
}

/**
 * 构建 iframe srcdoc：
 * - DOMPurify 清洗（去脚本、事件属性等）
 * - cid: 内嵌图片改写为同源附件地址
 * - 用 CSP 拦截远程资源（追踪像素），用户点击后才放行
 * - iframe 不给 allow-scripts，即使清洗遗漏也无法执行脚本
 */
function buildSrcDoc(message: MessageDetail, allowRemote: boolean) {
  const html = rewriteCids(message.html ?? textToHtml(message.text ?? ''), message.attachments, (index) => attachmentUrl(message.id, index, true));
  const clean = DOMPurify.sanitize(html, {
    FORCE_BODY: true,
    WHOLE_DOCUMENT: false,
    FORBID_TAGS: ['form', 'input', 'button', 'textarea', 'select'],
  });
  const remote = allowRemote ? ' https: http:' : '';
  const csp = `default-src 'none'; img-src 'self' data:${remote}; style-src 'unsafe-inline'${remote}; font-src data:${remote}; media-src 'self'${remote}`;
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<base target="_blank">
<style>
  html{box-sizing:border-box}
  *,*::before,*::after{box-sizing:inherit}
  ${scrollbarStyles}
  html,body{margin:0;padding:0;background:#fff}
  html{overflow-y:hidden}
  body{padding:16px;font:14px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;color:#1f1f1f;word-break:break-word;overflow-wrap:anywhere}
  img{max-width:100%;height:auto}
  table{max-width:100%}
  pre{max-width:100%;overflow-x:auto}
  blockquote{margin:0 0 0 8px;padding-left:12px;border-left:3px solid #ddd;color:#555}
  a{color:#1677ff}
  @media (max-width: 520px){body{padding:10px 8px}}
</style></head><body>${clean}</body></html>`;
}

export function EmailBody({ message }: { message: MessageDetail }) {
  const { modal } = App.useApp();
  const { token } = theme.useToken();
  const [allowRemote, setAllowRemote] = useState(false);
  const [height, setHeight] = useState(120);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const roRef = useRef<ResizeObserver | null>(null);
  const clickCleanupRef = useRef<(() => void) | null>(null);
  const securityRef = useRef(message.security);
  securityRef.current = message.security;

  const hasRemote = useMemo(() => Boolean(message.html && REMOTE_PATTERN.test(message.html)), [message.html]);
  const srcDoc = useMemo(() => buildSrcDoc(message, allowRemote), [message, allowRemote]);

  useEffect(
    () => () => {
      roRef.current?.disconnect();
      clickCleanupRef.current?.();
    },
    [],
  );

  // allow-same-origin 让父页面能读取高度、监听链接点击并携带登录态加载内嵌图片；不开 allow-scripts，邮件内容无法执行任何脚本
  const onLoad = () => {
    const frame = frameRef.current;
    const doc = frame?.contentDocument;
    if (!frame || !doc) return;
    let lastFrameWidth = -1;
    let lastScrollWidth = -1;
    let lastScrollHeight = -1;
    const fitAndMeasure = () => {
      const frameWidth = frame.clientWidth;
      if (frameWidth <= 0) return;
      if (frameWidth === lastFrameWidth && doc.body.scrollWidth === lastScrollWidth && doc.body.scrollHeight === lastScrollHeight) {
        return;
      }
      doc.body.style.transform = '';
      doc.body.style.transformOrigin = '';
      doc.body.style.width = '';
      doc.documentElement.style.overflowX = '';
      const contentWidth = Math.max(doc.documentElement.scrollWidth, doc.body.scrollWidth);
      if (contentWidth > frameWidth + 8) {
        // 固定宽度 HTML 邮件（如 600px 营销排版）在手机上等比缩放到视口宽度
        const scale = Math.max(0.45, frameWidth / contentWidth);
        doc.body.style.transformOrigin = 'top left';
        doc.body.style.transform = `scale(${scale})`;
        doc.body.style.width = `${Math.ceil(contentWidth)}px`;
        doc.documentElement.style.overflowX = contentWidth * scale > frameWidth + 2 ? 'auto' : 'hidden';
        setHeight(Math.max(60, Math.ceil(doc.body.scrollHeight * scale) + 4));
      } else {
        setHeight(Math.max(60, doc.documentElement.scrollHeight));
      }
      lastFrameWidth = frame.clientWidth;
      lastScrollWidth = doc.body.scrollWidth;
      lastScrollHeight = doc.body.scrollHeight;
    };
    fitAndMeasure();
    roRef.current?.disconnect();
    roRef.current = new ResizeObserver(fitAndMeasure);
    roRef.current.observe(doc.body);
    roRef.current.observe(frame);

    clickCleanupRef.current?.();
    const renderHighlightedUrl = (href: string) => {
      const parts = splitUrlHighlight(href);
      return (
        <div
          style={{
            padding: '8px 10px',
            borderRadius: token.borderRadius,
            background: token.colorFillTertiary,
            fontFamily: token.fontFamilyCode,
            fontSize: 12,
            wordBreak: 'break-all',
            marginBottom: 10,
          }}
        >
          <span>{parts.before}</span>
          <span>{parts.sub}</span>
          <strong
            style={{
              color: token.colorError,
              background: token.colorErrorBg,
              padding: '0 3px',
              borderRadius: 3,
            }}
          >
            {parts.main}
          </strong>
          <span>{parts.after}</span>
        </div>
      );
    };

    const handleLink = (e: MouseEvent) => {
      // 跨 iframe 边界不能用 instanceof Element，按 nodeType 判断元素节点
      const rawTarget = e.target as Node | null;
      const el = rawTarget?.nodeType === 1 ? (rawTarget as Element) : (rawTarget?.parentElement ?? null);
      const anchor = el?.closest('a[href], area[href]');
      if (!anchor) return;
      const rawHref = anchor.getAttribute('href')?.trim() ?? '';
      if (!rawHref) return;
      const linkText = anchor.tagName.toLowerCase() === 'area' ? (anchor.getAttribute('alt') ?? '') : (anchor.textContent ?? '');

      const info = checkLinkClick(rawHref, linkText, securityRef.current);
      if (!info) return;

      e.preventDefault();
      e.stopPropagation();

      const reasons: string[] = [];
      if (info.isDangerousMail) reasons.push(t.security.linkConfirmDangerous);
      for (const flag of info.flags) {
        if (flag === 'mismatch') reasons.push(t.security.linkFlags.mismatch(info.shownHost ?? '', info.host));
        else reasons.push(t.security.linkFlags[flag]);
      }

      modal.confirm({
        title: t.security.linkConfirmTitle,
        icon: <ExclamationCircleOutlined style={{ color: token.colorError }} />,
        okText: t.security.linkConfirmOk,
        cancelText: t.security.linkConfirmCancel,
        okButtonProps: { danger: true },
        content: (
          <div>
            <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>
              {t.security.linkConfirmUrl}
            </Typography.Text>
            {renderHighlightedUrl(info.href)}
            {info.target && (
              <>
                <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>
                  {t.security.linkConfirmTarget}
                </Typography.Text>
                {renderHighlightedUrl(info.target)}
              </>
            )}
            {reasons.length > 0 && (
              <>
                <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>
                  {t.security.linkConfirmReasons}
                </Typography.Text>
                <ul style={{ margin: 0, paddingInlineStart: 18 }}>
                  {reasons.map((r) => (
                    <li key={r}>{r}</li>
                  ))}
                </ul>
              </>
            )}
          </div>
        ),
        onOk: () => {
          window.open(info.href, '_blank', 'noopener,noreferrer');
        },
      });
    };
    // 中键点击（auxclick button === 1）同样需要拦截确认
    const onAuxClick = (e: MouseEvent) => {
      if (e.button === 1) handleLink(e);
    };
    doc.addEventListener('click', handleLink, true);
    doc.addEventListener('auxclick', onAuxClick, true);
    clickCleanupRef.current = () => {
      doc.removeEventListener('click', handleLink, true);
      doc.removeEventListener('auxclick', onAuxClick, true);
    };
  };

  const onShowImages = () => {
    if (message.security?.verdict === 'dangerous') {
      modal.confirm({
        title: t.security.imagesConfirmTitle,
        icon: <ExclamationCircleOutlined style={{ color: token.colorError }} />,
        content: t.security.imagesConfirmContent,
        okText: t.security.imagesConfirmOk,
        cancelText: t.security.linkConfirmCancel,
        okButtonProps: { danger: true },
        onOk: () => setAllowRemote(true),
      });
      return;
    }
    setAllowRemote(true);
  };

  return (
    <div>
      {hasRemote && !allowRemote && (
        <div className="remote-blocked">
          <PictureOutlined />
          <span>{t.editor.imagesBlocked}</span>
          <Button type="link" size="small" onClick={onShowImages}>
            {t.editor.showImages}
          </Button>
        </div>
      )}
      <iframe
        ref={frameRef}
        title={`message-${message.id}`}
        className="email-frame"
        sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
        srcDoc={srcDoc}
        onLoad={onLoad}
        style={{ height }}
      />
    </div>
  );
}
