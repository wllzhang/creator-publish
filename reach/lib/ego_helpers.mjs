export function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

export function cleanInlineText(s) {
  if (s == null) return '';
  return String(s).replace(/\s+/g, ' ').trim();
}

export function extractUrls(text) {
  if (!text) return [];
  const hits = String(text).match(/https?:\/\/[^\s"'<>()]+/gi) || [];
  return [...new Set(hits)];
}

export function looksLikeLoginPage({ url = '', title = '', text = '' } = {}, extraPatterns = []) {
  const lowUrl = String(url).toLowerCase();
  const lowTitle = String(title).toLowerCase();
  const lowText = String(text).toLowerCase();
  const urlPatterns = [
    '/login',
    '/signin',
    '/sign-in',
    '/passport',
    '/i/flow/login',
    'login.x.com',
    'account/login',
    ...extraPatterns,
  ];
  if (urlPatterns.some((p) => lowUrl.includes(p))) return true;
  if (
    (lowTitle.includes('登录') || lowTitle.includes('sign in') || lowTitle.includes('log in')) &&
    lowText.length < 1500
  ) {
    return true;
  }
  return false;
}

export function looksLikeRiskBlock({ url = '', title = '', text = '' } = {}) {
  const combined = `${url}\n${title}\n${text}`.toLowerCase();
  const keywords = [
    '安全验证',
    '滑动验证',
    '滑块验证',
    '环境异常',
    '环境存在异常',
    '验证码',
    '请完成验证',
    '人机验证',
    '访问过于频繁',
    '请求过于频繁',
    'verify you are human',
    'unusual traffic',
    'are you a robot',
    'captcha',
    'turnstile',
    'sec_check',
  ];
  return keywords.find((kw) => combined.includes(kw)) || null;
}

export function safeJsonParse(raw) {
  if (typeof raw !== 'string') return raw ?? null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
