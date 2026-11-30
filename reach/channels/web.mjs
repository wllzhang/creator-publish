import { fetchPublicPage, searchDuckDuckGoHtml, searchSearxng } from '../lib/public_web.mjs';
import { ReachError } from '../lib/result.mjs';
import { assertPublicHttpUrl } from '../lib/security.mjs';

export default {
  name: 'web',
  description: '通用网页正文提取与公开搜索（Oracle SearXNG / DuckDuckGo / 直连 / Jina Reader / 本地 Ego 渲染兜底）',
  tier: 'hybrid',
  readOnly: true,
  liveTest: { action: 'read', params: { url: 'https://example.com' } },
  actions: {
    read: {
      description: '读取任意公开或需渲染/登录网页正文',
      paramOrder: ['url'],
      params: {
        url: { required: true, type: 'string' },
        max_chars: { required: false, type: 'int', default: 18000, min: 500, max: 100000 },
      },
      validate(params) {
        params.url = assertPublicHttpUrl(params.url);
      },
      backends: [
        {
          name: 'public_web',
          mode: 'public',
          async run({ params, timeoutMs }) {
            const res = await fetchPublicPage(params.url, { timeoutMs });
            if (res.item.text && res.item.text.length > params.max_chars) {
              res.item.text = `${res.item.text.slice(0, params.max_chars)}...`;
            }
            return { items: [res.item], meta: { access: res.access } };
          },
        },
        {
          name: 'ego',
          mode: 'ego',
          adapter: 'web_read',
        },
      ],
    },
    search: {
      description: '网页搜索（Oracle SearXNG 零限流优先，降级 DuckDuckGo / 本地 Ego 浏览器）',
      paramOrder: ['query'],
      isSearch: true,
      params: {
        query: { required: true, type: 'string' },
        limit: { required: false, type: 'int', default: 8, min: 1, max: 30 },
      },
      backends: [
        {
          name: 'searxng',
          mode: 'public',
          async run({ params, timeoutMs, config }) {
            const items = await searchSearxng(params.query, {
              limit: params.limit,
              timeoutMs,
              configUrl: config?.searxng_url || null,
            });
            return {
              items,
              meta: {
                access: { mode: 'public_searxng', completeness_verified: true, degraded: false },
              },
            };
          },
        },
        {
          name: 'duckduckgo',
          mode: 'public',
          async run({ params, timeoutMs }) {
            const items = await searchDuckDuckGoHtml(params.query, { limit: params.limit, timeoutMs });
            if (items.length === 0) {
              throw new ReachError('UPSTREAM_BROKEN', '公开搜索未返回结果，尝试切换渲染浏览器');
            }
            return { items, meta: { access: { mode: 'public_web', completeness_verified: false, degraded: false } } };
          },
        },
        {
          name: 'ego',
          mode: 'ego',
          adapter: 'web_read',
        },
      ],
    },
  },
};
