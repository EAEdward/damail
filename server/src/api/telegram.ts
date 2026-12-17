import { Hono, type Context } from 'hono';
import { L } from '../i18n/index.js';
import { skipRequestAudit } from '../lib/audit.js';
import { verifyTgPreview } from '../lib/crypto.js';
import { getMessage } from '../services/mail.js';
import { renderTgEmailPage, renderTgErrorPage, resolveCidMap } from '../services/telegram-preview.js';

export const telegramPreviewRoutes = new Hono();

function sendSecureHtml(c: Context, body: string, csp: string, status: 200 | 403 | 404) {
  c.header('Cache-Control', 'private, no-store');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('X-Robots-Tag', 'noindex, nofollow');
  c.header('Content-Security-Policy', csp);
  return c.html(body, status);
}

telegramPreviewRoutes.get('/email/:token', async (c) => {
  // 跳过审计日志，避免将带签名的访问令牌写入 audit_logs
  skipRequestAudit();

  const token = c.req.param('token');
  const payload = verifyTgPreview(token);
  if (!payload) {
    const { html, csp } = renderTgErrorPage(
      L('预览链接无效或已过期', 'Preview link invalid or expired'),
      L('请回到 DaMail 查看这封邮件。', 'Please open DaMail to view this message.'),
    );
    return sendSecureHtml(c, html, csp, 403);
  }

  const msg = await getMessage({ accountIds: null }, payload.messageId);
  if (!msg) {
    const { html, csp } = renderTgErrorPage(
      L('邮件不存在', 'Message not found'),
      L('这封邮件可能已被删除或移除。', 'This message may have been deleted or removed.'),
    );
    return sendSecureHtml(c, html, csp, 404);
  }

  const cidMap = await resolveCidMap(msg);
  const { html, csp } = renderTgEmailPage(msg, cidMap);
  return sendSecureHtml(c, html, csp, 200);
});
