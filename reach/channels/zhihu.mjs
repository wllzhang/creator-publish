import { fetchPublicPage, searchPublicWeb } from '../lib/public_web.mjs';
import { cleanText, makeItem, ReachError } from '../lib/result.mjs';
import { assertPublicHttpUrl, hostMatches } from '../lib/security.mjs';

export function extractZhihuQuestionId(target) {
  const s = String(target || '').trim();
  if (/^\d+$/.test(s)) return s;
  const cleanUrl = assertPublicHttpUrl(s, { allowDomains: ['zhihu.com'] });
  const m = cleanUrl.match(/\/question\/(\d+)/);
  if (!m) throw new ReachError('BAD_INPUT', '请提供有效的知乎问题链接或数字 ID');
  return m[1];
}

export default {
  name: 'zhihu',
  description: '知乎问答、专栏文章、搜索与高赞回答（本地 Ego 登录态提取）',
  tier: 'ego',
  readOnly: true,
  loginUrl: 'https://www.zhihu.com/signin',
  matchUrl(url) {
    return hostMatches(url, 'zhihu.com', 'zhuanlan.zhihu.com');
  },
  actions: {
    search: {
      description: '搜索知乎问答与文章',
      paramOrder: ['query'],
      isSearch: true,
      params: {
        query: { required: true, type: 'string' },
        limit: { required: false, type: 'int', default: 10, min: 1, max: 30 },
      },
      backends: [
        { name: 'ego', mode: 'ego', adapter: 'zhihu' },
        {
          name: 'public_search_fallback',
          mode: 'public_fallback',
          async run({ params, timeoutMs, config }) {
            const { items } = await searchPublicWeb(params.query, {
              siteFilter: 'zhihu.com',
              limit: params.limit,
              timeoutMs,
              configUrl: config?.searxng_url || null,
            });
            return { items };
          },
        },
      ],
    },
    read: {
      description: '读取知乎专栏文章、具体回答或问题概览',
      paramOrder: ['url'],
      params: {
        url: { required: true, type: 'string' },
      },
      validate(params) {
        params.url = assertPublicHttpUrl(params.url, { allowDomains: ['zhihu.com', 'zhuanlan.zhihu.com'] });
      },
      backends: [
        { name: 'ego', mode: 'ego', adapter: 'zhihu' },
        {
          name: 'public_web_fallback',
          mode: 'public_fallback',
          async run({ params, timeoutMs }) {
            const res = await fetchPublicPage(params.url, { timeoutMs });
            return {
              items: [makeItem({ ...res.item, text: cleanText(res.item.text, 8000) })],
            };
          },
        },
      ],
    },
    answers: {
      description: '读取知乎问题下的高赞回答列表',
      paramOrder: ['target'],
      params: {
        target: { required: true, type: 'string' },
        limit: { required: false, type: 'int', default: 10, min: 1, max: 30 },
      },
      validate(params) {
        extractZhihuQuestionId(params.target);
      },
      backends: [{ name: 'ego', mode: 'ego', adapter: 'zhihu' }],
    },
  },
};
