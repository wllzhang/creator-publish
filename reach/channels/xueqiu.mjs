import { searchPublicWeb } from '../lib/public_web.mjs';
import { hostMatches } from '../lib/security.mjs';

export default {
  name: 'xueqiu',
  description: '雪球实时行情、股票与讨论搜索、热门讨论与热股榜（本地 Ego 登录会话同源抓取）',
  tier: 'ego',
  readOnly: true,
  loginUrl: 'https://xueqiu.com',
  matchUrl(url) {
    return hostMatches(url, 'xueqiu.com');
  },
  actions: {
    quote: {
      description: '读取指定股票实时行情（如 SH600519、SZ000001、AAPL、00700）',
      paramOrder: ['symbol'],
      params: {
        symbol: { required: true, type: 'string' },
      },
      backends: [{ name: 'ego', mode: 'ego', adapter: 'xueqiu' }],
    },
    search: {
      description: '搜索雪球讨论帖与个股动态',
      paramOrder: ['query'],
      isSearch: true,
      params: {
        query: { required: true, type: 'string' },
        limit: { required: false, type: 'int', default: 10, min: 1, max: 30 },
      },
      backends: [
        { name: 'ego', mode: 'ego', adapter: 'xueqiu' },
        {
          name: 'public_search_fallback',
          mode: 'public_fallback',
          async run({ params, timeoutMs, config }) {
            const { items } = await searchPublicWeb(params.query, {
              siteFilter: 'xueqiu.com',
              limit: params.limit,
              timeoutMs,
              configUrl: config?.searxng_url || null,
            });
            return { items };
          },
        },
      ],
    },
    hot_posts: {
      description: '读取雪球热门社区讨论帖',
      paramOrder: [],
      params: {
        limit: { required: false, type: 'int', default: 10, min: 1, max: 30 },
      },
      backends: [{ name: 'ego', mode: 'ego', adapter: 'xueqiu' }],
    },
    hot_stocks: {
      description: '读取雪球热门关注股票榜',
      paramOrder: [],
      params: {
        limit: { required: false, type: 'int', default: 10, min: 1, max: 30 },
      },
      backends: [{ name: 'ego', mode: 'ego', adapter: 'xueqiu' }],
    },
  },
};
