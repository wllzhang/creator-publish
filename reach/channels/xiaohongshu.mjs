import { fetchPublicPage, searchPublicWeb } from '../lib/public_web.mjs';
import { cleanText, makeItem } from '../lib/result.mjs';
import { assertPublicHttpUrl, hostMatches } from '../lib/security.mjs';

export default {
  name: 'xiaohongshu',
  description: '小红书笔记搜索、正文读取与评论查看（本地 Ego 指定 Profile 真实会话）',
  tier: 'ego',
  readOnly: true,
  loginUrl: 'https://www.xiaohongshu.com/explore',
  matchUrl(url) {
    return hostMatches(url, 'xiaohongshu.com', 'xhslink.com');
  },
  actions: {
    search: {
      description: '搜索小红书笔记（保留完整 xsec_token 链接）',
      paramOrder: ['query'],
      isSearch: true,
      params: {
        query: { required: true, type: 'string' },
        limit: { required: false, type: 'int', default: 10, min: 1, max: 30 },
      },
      backends: [
        { name: 'ego', mode: 'ego', adapter: 'xiaohongshu' },
        {
          name: 'public_search_fallback',
          mode: 'public_fallback',
          async run({ params, timeoutMs, config }) {
            const { items } = await searchPublicWeb(params.query, {
              siteFilter: 'xiaohongshu.com',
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
      description: '读取小红书笔记正文、标签与互动数据',
      paramOrder: ['target'],
      params: {
        target: { required: true, type: 'string' },
      },
      validate(params) {
        params.target = assertPublicHttpUrl(params.target, {
          allowDomains: ['xiaohongshu.com', 'xhslink.com'],
        });
      },
      backends: [
        { name: 'ego', mode: 'ego', adapter: 'xiaohongshu' },
        {
          name: 'public_web_fallback',
          mode: 'public_fallback',
          async run({ params, timeoutMs }) {
            const res = await fetchPublicPage(params.target, { timeoutMs });
            return {
              items: [
                makeItem({
                  title: res.item.title,
                  url: res.item.url,
                  author: res.item.author,
                  text: cleanText(res.item.text, 6000),
                  raw: { via: res.backend },
                }),
              ],
            };
          },
        },
      ],
    },
    comments: {
      description: '读取小红书笔记已加载的顶级评论与回复（只读，不保证全量）',
      paramOrder: ['target'],
      params: {
        target: { required: true, type: 'string' },
        limit: { required: false, type: 'int', default: 20, min: 1, max: 50 },
      },
      validate(params) {
        params.target = assertPublicHttpUrl(params.target, {
          allowDomains: ['xiaohongshu.com', 'xhslink.com'],
        });
      },
      backends: [{ name: 'ego', mode: 'ego', adapter: 'xiaohongshu' }],
    },
  },
};
