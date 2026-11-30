import { decodeHtmlEntities, fetchWithTimeout, stripHtmlTags } from '../lib/public_web.mjs';
import { cleanText, makeItem, ReachError, unixToIso } from '../lib/result.mjs';
import { assertPublicHttpUrl, hostMatches } from '../lib/security.mjs';

export function parseWechatArticleHtml(html, url) {
  const src = String(html || '');
  const low = src.toLowerCase();
  if (
    low.includes('secitptpage') ||
    low.includes('wappoc_appmsgcaptcha') ||
    (low.includes('环境异常') && !src.includes('id="js_content"'))
  ) {
    throw new ReachError('UPSTREAM_BROKEN', '微信文章直连触发环境校验，切换 Ego 渲染');
  }

  const title =
    cleanText(
      decodeHtmlEntities(
        src.match(/<h1[^>]*id=["']activity-name["'][^>]*>([\s\S]*?)<\/h1>/i)?.[1] ||
          src.match(/var\s+msg_title\s*=\s*['"]([^'"]+)['"]/)?.[1] ||
          src.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']*)["']/i)?.[1] ||
          '',
      ),
    ) || null;
  const account =
    cleanText(
      decodeHtmlEntities(
        src.match(/<a[^>]*id=["']js_name["'][^>]*>([\s\S]*?)<\/a>/i)?.[1] ||
          src.match(/var\s+nickname\s*=\s*htmlDecode\(["']([^"']*)["']\)/)?.[1] ||
          '',
      ),
    ) || null;
  const ctMatch = src.match(/var\s+ct\s*=\s*["'](\d+)["']/);
  const published = ctMatch ? unixToIso(Number(ctMatch[1])) : null;

  const contentMatch = src.match(/<div[^>]*id=["']js_content["'][^>]*>([\s\S]*?)<\/div>\s*(?:<script|<div[^>]*class=["']rich_media_tool)/i) ||
    src.match(/<div[^>]*id=["']js_content["'][^>]*>([\s\S]*?)<\/div>/i);
  const contentHtml = contentMatch?.[1] || '';
  const text = cleanText(stripHtmlTags(contentHtml), 25_000);
  if (!text || text.length < 40) {
    throw new ReachError('UPSTREAM_BROKEN', '微信公众号正文为空，尝试通过 Ego 加载');
  }
  const images = [...contentHtml.matchAll(/data-src=["'](https?:\/\/[^"']+)["']/gi)].map((m) => m[1]);
  return makeItem({
    title: title || url,
    url,
    author: account,
    published_at: published,
    text,
    raw: { images_count: images.length, images: images.slice(0, 30) },
  });
}

export default {
  name: 'wechat',
  description: '微信公众号文章全文提取与搜狗微信文章搜索（公开直连优先，校验页转 Ego）',
  tier: 'hybrid',
  readOnly: true,
  matchUrl(url) {
    return hostMatches(url, 'mp.weixin.qq.com');
  },
  actions: {
    read: {
      description: '读取微信公众号文章正文与图片列表',
      paramOrder: ['url'],
      params: {
        url: { required: true, type: 'string' },
      },
      validate(params) {
        params.url = assertPublicHttpUrl(params.url, { allowDomains: ['mp.weixin.qq.com'] });
      },
      backends: [
        {
          name: 'wechat_html',
          mode: 'public',
          async run({ params, timeoutMs }) {
            const res = await fetchWithTimeout(params.url, { timeoutMs });
            if (!res.ok) throw new ReachError('UPSTREAM_BROKEN', `微信文章返回 HTTP ${res.status}`);
            const item = parseWechatArticleHtml(await res.text(), res.url || params.url);
            return { items: [item] };
          },
        },
        { name: 'ego', mode: 'ego', adapter: 'wechat' },
      ],
    },
    search: {
      description: '通过搜狗微信搜索公众号文章',
      paramOrder: ['query'],
      isSearch: true,
      params: {
        query: { required: true, type: 'string' },
        limit: { required: false, type: 'int', default: 10, min: 1, max: 20 },
      },
      backends: [
        {
          name: 'sogou_wechat',
          mode: 'public',
          async run({ params, timeoutMs }) {
            const url = `https://weixin.sogou.com/weixin?type=2&query=${encodeURIComponent(params.query)}`;
            const res = await fetchWithTimeout(url, { timeoutMs });
            if (!res.ok) throw new ReachError('UPSTREAM_BROKEN', `搜狗微信返回 HTTP ${res.status}`);
            const html = await res.text();
            if (html.includes('antispider') || html.includes('seccode')) {
              throw new ReachError('UPSTREAM_BROKEN', '搜狗微信公开请求触发验证码，转 Ego 浏览器');
            }
            const items = [];
            const re = /<li\b[^>]*id=["']sogou_vr_[^"']*["'][^>]*>([\s\S]*?)<\/li>/gi;
            let m;
            while ((m = re.exec(html)) !== null && items.length < params.limit) {
              const seg = m[1];
              const a = seg.match(/<h3[^>]*>[\s\S]*?<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
              if (!a) continue;
              const href = a[1].startsWith('http') ? a[1] : `https://weixin.sogou.com${decodeHtmlEntities(a[1])}`;
              const title = cleanText(stripHtmlTags(a[2]));
              const snip = cleanText(stripHtmlTags(seg.match(/<p[^>]*class=["']txt-info["'][^>]*>([\s\S]*?)<\/p>/i)?.[1] || ''));
              const account = cleanText(stripHtmlTags(seg.match(/class=["'][^"']*all-time-y2[^"']*["'][^>]*>([\s\S]*?)<\//i)?.[1] || ''));
              items.push(makeItem({ title, url: href, author: account, text: snip }));
            }
            if (!items.length) throw new ReachError('UPSTREAM_BROKEN', '搜狗微信公开页未匹配到文章');
            return { items };
          },
        },
        { name: 'ego', mode: 'ego', adapter: 'wechat' },
      ],
    },
  },
};
