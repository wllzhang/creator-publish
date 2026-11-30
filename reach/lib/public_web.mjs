import http from 'node:http';
import { cleanText, makeItem, ReachError } from './result.mjs';
import { assertPublicHttpUrl, isPrivateOrLocalHost } from './security.mjs';

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const DEFAULT_SEARXNG_URL = 'http://100.126.182.29:40032/search?format=json';

export function resolveSearxngUrl(override = null, configUrl = null) {
  const firstNonEmpty = (...vals) => {
    for (const v of vals) {
      if (v !== undefined && v !== null && String(v).trim() !== '') {
        return String(v).trim();
      }
    }
    return DEFAULT_SEARXNG_URL;
  };
  const raw = firstNonEmpty(override, process.env.SEARXNG_URL, configUrl, DEFAULT_SEARXNG_URL);

  if (/^(off|none|false|0|disabled)$/i.test(raw)) return null;

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ReachError('BAD_INPUT', `无效的 SEARXNG_URL: ${raw}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ReachError('BAD_INPUT', `SEARXNG_URL 仅支持 http/https 协议: ${parsed.protocol}`);
  }
  if (!parsed.pathname || parsed.pathname === '/') {
    parsed.pathname = '/search';
  }
  if (!parsed.searchParams.has('format')) {
    parsed.searchParams.set('format', 'json');
  }
  return parsed.href;
}

function resolveTailscaleProxyUrl() {
  const override = String(process.env.MUSE_TAILSCALE_PROXY || '').trim();
  if (override) {
    try {
      return new URL(override);
    } catch {
      return null;
    }
  }
  if (process.platform === 'win32') return null;
  for (const k of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy']) {
    const raw = String(process.env[k] || '').trim();
    if (!raw) continue;
    try {
      const u = new URL(raw);
      if (u.hostname === 'hatch-egress-proxy') {
        u.port = '3130';
        return u;
      }
    } catch {
      /* ignore */
    }
  }
  return null;
}

function httpGetViaProxy(targetUrl, proxyUrl, { timeoutMs = 15_000, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const reqHeaders = {
      Host: targetUrl.host,
      'User-Agent': DEFAULT_UA,
      Accept: 'application/json',
      ...headers,
    };
    if (proxyUrl.username || proxyUrl.password) {
      const cred = Buffer.from(
        `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`,
      ).toString('base64');
      reqHeaders['Proxy-Authorization'] = `Basic ${cred}`;
    }
    const req = http.request(
      {
        hostname: proxyUrl.hostname,
        port: Number(proxyUrl.port) || 3130,
        method: 'GET',
        path: targetUrl.href,
        headers: reqHeaders,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode || 0;
          resolve({
            ok: status >= 200 && status < 300,
            status,
            text: async () => text,
            json: async () => JSON.parse(text),
          });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new ReachError('TIMEOUT', `SearXNG 请求超时 (${Math.round(timeoutMs / 1000)}s)`));
    });
    req.on('error', (err) => {
      reject(err instanceof ReachError ? err : new ReachError('UPSTREAM_BROKEN', `SearXNG 代理请求失败: ${err.message}`));
    });
    req.end();
  });
}

async function fetchSearxngEndpoint(urlStr, { timeoutMs = 15_000, headers = {} } = {}) {
  const target = new URL(urlStr);
  const proxy = resolveTailscaleProxyUrl();
  if (proxy && target.protocol === 'http:' && isPrivateOrLocalHost(target.hostname)) {
    return httpGetViaProxy(target, proxy, { timeoutMs, headers });
  }
  return fetchWithTimeout(target.href, {
    timeoutMs,
    headers: { Accept: 'application/json', ...headers },
  });
}

export function decodeHtmlEntities(str) {
  if (!str) return '';
  return String(str)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      const code = parseInt(h, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    });
}

export function stripHtmlTags(html) {
  if (!html) return '';
  return decodeHtmlEntities(
    String(html)
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<\/(p|div|li|h[1-6]|blockquote|section|article|tr|br)\b[^>]*>/gi, '\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  );
}

export function extractHtmlArticle(html, url = '') {
  const src = String(html || '');
  const titleMatch = src.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = cleanText(decodeHtmlEntities(titleMatch?.[1] || ''));

  const metaVal = (name) => {
    const m =
      src.match(new RegExp(`<meta[^>]+(?:name|property)=["']${name}["'][^>]+content=["']([^"']*)["']`, 'i')) ||
      src.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:name|property)=["']${name}["']`, 'i'));
    return m ? cleanText(decodeHtmlEntities(m[1])) : null;
  };

  const author = metaVal('author') || metaVal('og:article:author');
  const published = metaVal('article:published_time') || metaVal('publish_time') || metaVal('date');
  const desc = metaVal('description') || metaVal('og:description');

  // Prefer <article> or <main> if substantial, else clean full body.
  const strippedNoise = src
    .replace(/<(script|style|noscript|svg|header|footer|nav|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  const articleMatch =
    strippedNoise.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i) ||
    strippedNoise.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
  const targetHtml = articleMatch && articleMatch[1].length > 300 ? articleMatch[1] : strippedNoise;

  const text = cleanText(stripHtmlTags(targetHtml), 18_000) || desc || '';
  return { title, author, published_at: published, description: desc, text, url };
}

export function isThinOrBlockedShell(html, extractedText = '') {
  const lowHtml = String(html || '').toLowerCase();
  const textLen = String(extractedText || '').trim().length;
  const shellSignals = [
    'enable javascript',
    'please enable js',
    'just a moment...',
    'checking your browser',
    'verify you are human',
    '安全验证',
    '请开启javascript',
    '环境异常',
  ];
  if (shellSignals.some((s) => lowHtml.includes(s)) && textLen < 800) return true;
  if (textLen < 120 && (lowHtml.includes('id="app"') || lowHtml.includes('id="__next"'))) return true;
  return false;
}

export async function fetchWithTimeout(url, { timeoutMs = 20_000, headers = {}, redirect = 'follow' } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': DEFAULT_UA,
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        ...headers,
      },
      redirect,
      signal: controller.signal,
    });
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new ReachError('TIMEOUT', `HTTP 请求超时 (${Math.round(timeoutMs / 1000)}s): ${url}`);
    }
    throw new ReachError('UPSTREAM_BROKEN', `网络请求失败: ${err.message}`);
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchPublicPage(rawUrl, { timeoutMs = 20_000, allowJina = true } = {}) {
  const url = assertPublicHttpUrl(rawUrl);
  let directErr = null;
  try {
    const res = await fetchWithTimeout(url, { timeoutMs });
    if (res.url) assertPublicHttpUrl(res.url);
    const body = await res.text();
    const ctype = (res.headers.get('content-type') || '').toLowerCase();
    if (res.ok) {
      if (ctype.includes('application/json')) {
        return {
          backend: 'public_direct',
          item: makeItem({ title: url, url: res.url || url, text: cleanText(body, 18_000), raw: { status: res.status } }),
          access: { mode: 'public_http', completeness_verified: true, degraded: false },
        };
      }
      const parsed = extractHtmlArticle(body, res.url || url);
      if (!isThinOrBlockedShell(body, parsed.text) && parsed.text.length >= 120) {
        return {
          backend: 'public_direct',
          item: makeItem({
            title: parsed.title || url,
            url: res.url || url,
            author: parsed.author,
            published_at: parsed.published_at,
            text: parsed.text,
            raw: { status: res.status, content_type: ctype },
          }),
          access: { mode: 'public_http', completeness_verified: true, degraded: false },
        };
      }
      directErr = new ReachError('UPSTREAM_BROKEN', '直连网页内容过短或需要 JS 渲染');
    } else {
      directErr = new ReachError('UPSTREAM_BROKEN', `直连网页返回 HTTP ${res.status}`);
    }
  } catch (err) {
    directErr = err;
  }

  if (allowJina) {
    try {
      const jinaUrl = `https://r.jina.ai/${url}`;
      const jinaRes = await fetchWithTimeout(jinaUrl, {
        timeoutMs,
        headers: { Accept: 'text/plain' },
      });
      if (jinaRes.ok) {
        const md = await jinaRes.text();
        const cleaned = cleanText(md, 18_000);
        if (cleaned && cleaned.length >= 140 && !isThinOrBlockedShell(cleaned, cleaned)) {
          const titleLine = cleaned.match(/^Title:\s*(.+)$/m)?.[1]?.trim() || null;
          return {
            backend: 'jina_reader',
            item: makeItem({
              title: titleLine || url,
              url,
              text: cleaned,
              raw: { via: 'jina_reader' },
            }),
            access: { mode: 'public_reader', completeness_verified: false, degraded: false },
          };
        }
      }
    } catch {
      /* fall through to original error */
    }
  }

  throw directErr || new ReachError('UPSTREAM_BROKEN', `公开读取网页失败: ${url}`);
}

export async function checkSearxngHealth({ searxngUrl = null, configUrl = null, timeoutMs = 3000 } = {}) {
  let resolved;
  try {
    resolved = resolveSearxngUrl(searxngUrl, configUrl);
  } catch (err) {
    return { configured: false, url: null, reachable: false, error: err.message };
  }
  if (!resolved) {
    return { configured: false, url: null, reachable: false, error: 'disabled' };
  }
  try {
    const u = new URL(resolved);
    const probeUrl = `${u.origin}/healthz`;
    const res = await fetchSearxngEndpoint(probeUrl, { timeoutMs, headers: { Accept: 'text/plain,*/*' } });
    return {
      configured: true,
      url: resolved,
      reachable: res.ok,
      status: res.status,
    };
  } catch (err) {
    return {
      configured: true,
      url: resolved,
      reachable: false,
      error: err.message,
    };
  }
}

export async function searchSearxng(
  query,
  { limit = 8, siteFilter = null, timeoutMs = 15_000, searxngUrl = null, configUrl = null } = {},
) {
  const resolved = resolveSearxngUrl(searxngUrl, configUrl);
  if (!resolved) {
    throw new ReachError('NEED_SETUP', 'SearXNG 已禁用 (SEARXNG_URL=off)');
  }
  const q = siteFilter ? `site:${siteFilter} ${query}` : String(query || '').trim();
  if (!q) throw new ReachError('BAD_INPUT', '搜索关键词不能为空');

  const u = new URL(resolved);
  u.searchParams.set('q', q);
  u.searchParams.set('format', 'json');

  const res = await fetchSearxngEndpoint(u.href, { timeoutMs });
  if (res.status === 429) {
    throw new ReachError('RATE_LIMITED', `SearXNG 返回限流状态 HTTP ${res.status}`);
  }
  if (!res.ok) {
    throw new ReachError('UPSTREAM_BROKEN', `SearXNG 返回 HTTP ${res.status}`);
  }
  let data;
  try {
    data = await res.json();
  } catch (err) {
    throw new ReachError('UPSTREAM_BROKEN', `SearXNG 响应非合法 JSON: ${err.message}`);
  }
  const rows = Array.isArray(data?.results) ? data.results : [];
  const items = [];
  for (const r of rows) {
    if (items.length >= limit) break;
    const href = r?.url ? String(r.url).trim() : null;
    const title = cleanText(r?.title || href);
    if (!title && !href) continue;
    const snippet = cleanText(r?.content || r?.snippet || '', 1500);
    items.push(
      makeItem({
        title: title || href,
        url: href,
        author: cleanText(r?.author || null),
        published_at: r?.publishedDate || r?.pubdate || null,
        text: snippet,
        raw: {
          engine: r?.engine || null,
          engines: Array.isArray(r?.engines) ? r.engines : null,
          score: typeof r?.score === 'number' ? r.score : null,
          category: r?.category || null,
        },
      }),
    );
  }
  if (items.length === 0) {
    throw new ReachError('UPSTREAM_BROKEN', 'SearXNG 未返回有效搜索结果');
  }
  return items;
}

export async function searchDuckDuckGoHtml(query, { limit = 8, siteFilter = null, timeoutMs = 15_000 } = {}) {
  const q = siteFilter ? `site:${siteFilter} ${query}` : String(query || '').trim();
  if (!q) throw new ReachError('BAD_INPUT', '搜索关键词不能为空');
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`;
  const res = await fetchWithTimeout(url, { timeoutMs });
  if (res.status === 429) {
    throw new ReachError('RATE_LIMITED', `搜索引擎返回限流状态 HTTP ${res.status}`);
  }
  if (res.status === 202 || !res.ok) {
    throw new ReachError('UPSTREAM_BROKEN', `公开搜索返回 HTTP ${res.status}`);
  }
  const html = await res.text();
  const items = [];
  const blockRe = /<div[^>]*class="[^"]*result__body[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/gi;
  let match;
  while ((match = blockRe.exec(html)) !== null && items.length < limit) {
    const seg = match[1];
    const linkMatch = seg.match(/<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!linkMatch) continue;
    let href = decodeHtmlEntities(linkMatch[1]);
    const uddg = href.match(/[?&]uddg=([^&]+)/);
    if (uddg) {
      try {
        href = decodeURIComponent(uddg[1]);
      } catch {
        /* keep original */
      }
    }
    const title = cleanText(stripHtmlTags(linkMatch[2]));
    const snipMatch = seg.match(/<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/i) ||
      seg.match(/<div[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
    const snippet = cleanText(stripHtmlTags(snipMatch?.[1] || ''));
    if (title || href) {
      items.push(makeItem({ title: title || href, url: href, text: snippet }));
    }
  }
  return items;
}

export async function searchPublicWeb(
  query,
  { limit = 8, siteFilter = null, timeoutMs = 15_000, searxngUrl = null, configUrl = null } = {},
) {
  try {
    const items = await searchSearxng(query, { limit, siteFilter, timeoutMs, searxngUrl, configUrl });
    if (items.length > 0) return { backend: 'searxng', items };
  } catch {
    /* fall back to DuckDuckGo HTML */
  }
  const items = await searchDuckDuckGoHtml(query, { limit, siteFilter, timeoutMs });
  return { backend: 'duckduckgo', items };
}
