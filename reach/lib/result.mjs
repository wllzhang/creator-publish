export const FINAL_CODES = new Set([
  'BAD_INPUT',
  'NOT_FOUND',
  'NEED_LOGIN',
  'NEED_LOCAL_EGO',
  'PLATFORM_BLOCKED',
  'RATE_LIMITED',
  'BUSY',
]);

export const RECOVERABLE_CODES = new Set([
  'TIMEOUT',
  'UPSTREAM_BROKEN',
  'NEED_SETUP',
]);

export const DEFAULT_HINTS = {
  BAD_INPUT: '请检查命令参数、目标链接或配置文件格式后重试。',
  NOT_FOUND: '未找到目标内容，可能已被删除或链接无效。',
  NEED_LOGIN: '请在本地 Ego Lite 对应 Profile 中完成该平台登录，不要由脚本代登或导出密码/Cookie。',
  NEED_LOCAL_EGO:
    '当前节点无本地 Ego Lite，无法执行需登录态渠道。请在 T3 Code 中使用 delegate_task 将该检索任务派发给具备本地 Ego Lite 的节点 zwl-pc-1 原生执行（公开资料请使用 web/github/v2ex/youtube/bilibili/reddit）。',
  PLATFORM_BLOCKED: '触发了平台滑块、验证码或环境安全校验。已立即熔断停止，请到浏览器中手动确认或稍后再试。',
  RATE_LIMITED: '请求频率过快或触发 429 限流，已开启 1 小时冷却保护，请稍后再试。',
  BUSY: '共享浏览器并发槽位已满，请稍后重试。',
  TIMEOUT: '请求或页面加载超时，可尝试增大 --timeout 或稍后重试。',
  UPSTREAM_BROKEN: '上游页面结构或公开接口返回异常，请检查网络或运行 node reach/cli.mjs check 确认渠道健康度。',
  NEED_SETUP: '运行环境缺少必要组件或依赖配置，请先运行 node reach/cli.mjs doctor 检查。',
};

export class ReachError extends Error {
  constructor(code, message, { hint = null, details = null, status = null } = {}) {
    super(String(message || code));
    this.name = 'ReachError';
    this.code = String(code || 'UPSTREAM_BROKEN');
    this.hint = hint || DEFAULT_HINTS[this.code] || null;
    this.details = details || null;
    this.status = status;
  }

  get isFinal() {
    return FINAL_CODES.has(this.code);
  }
}

export function cleanText(value, maxLen = 0) {
  if (value == null) return null;
  const text = String(value)
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!text) return null;
  if (maxLen > 0 && text.length > maxLen) {
    return `${text.slice(0, maxLen).trimEnd()}...`;
  }
  return text;
}

export function unixToIso(ts) {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return null;
  const ms = ts > 1e12 ? ts : ts * 1000;
  try {
    return new Date(ms).toISOString();
  } catch {
    return null;
  }
}

export function makeItem({
  title = null,
  url = null,
  author = null,
  published_at = null,
  text = null,
  raw = null,
} = {}) {
  return {
    title: cleanText(title),
    url: url ? String(url).trim() : null,
    author: cleanText(author),
    published_at: published_at ? String(published_at).trim() : null,
    text: cleanText(text),
    raw: raw ?? null,
  };
}

export function makeEnvelope({
  ok,
  channel,
  action,
  backend = null,
  items = [],
  meta = {},
  error = null,
} = {}) {
  return {
    ok: Boolean(ok),
    channel: channel ?? null,
    action: action ?? null,
    backend: backend ?? null,
    items: Array.isArray(items) ? items : [],
    meta: {
      read_only: true,
      ...meta,
    },
    error: error
      ? {
          code: error.code || 'UPSTREAM_BROKEN',
          message: String(error.message || error),
          hint: error.hint || DEFAULT_HINTS[error.code] || null,
          ...(error.details ? { details: error.details } : {}),
        }
      : null,
  };
}

export function classifyHttpStatus(status, bodyText = '', { loginHint = null } = {}) {
  const low = String(bodyText || '').toLowerCase();
  if (status === 429 || low.includes('too many requests') || low.includes('访问过于频繁')) {
    return new ReachError('RATE_LIMITED', `HTTP ${status}: rate limited`);
  }
  if (status === 401 || low.includes('请先登录') || low.includes('login required')) {
    return new ReachError('NEED_LOGIN', `HTTP ${status}: authentication required`, { hint: loginHint });
  }
  if (
    status === 403 &&
    (low.includes('captcha') || low.includes('验证码') || low.includes('安全验证') || low.includes('环境异常'))
  ) {
    return new ReachError('PLATFORM_BLOCKED', `HTTP ${status}: anti-bot challenge`);
  }
  if (status === 404) {
    return new ReachError('NOT_FOUND', `HTTP 404: resource not found`);
  }
  return new ReachError('UPSTREAM_BROKEN', `HTTP ${status || 'error'}: upstream request failed`);
}
