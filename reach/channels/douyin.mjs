import { searchPublicWeb } from '../lib/public_web.mjs';
import { assertPublicHttpUrl, hostMatches } from '../lib/security.mjs';

export default {
  name: 'douyin',
  description:
    '抖音视频搜索、详情文案与评论查看（本地 Ego 指定 Profile 读取，遇滑块严格熔断；正片下载/抽帧/转写可联动 captae MCP，见 reach/docs/video-captae.md）',
  tier: 'ego',
  readOnly: true,
  loginUrl: 'https://www.douyin.com',
  matchUrl(url) {
    return hostMatches(url, 'douyin.com', 'v.douyin.com', 'iesdouyin.com');
  },
  actions: {
    search: {
      description: '搜索抖音视频',
      paramOrder: ['query'],
      isSearch: true,
      params: {
        query: { required: true, type: 'string' },
        limit: { required: false, type: 'int', default: 10, min: 1, max: 30 },
      },
      backends: [
        { name: 'ego', mode: 'ego', adapter: 'douyin' },
        {
          name: 'public_search_fallback',
          mode: 'public_fallback',
          async run({ params, timeoutMs, config }) {
            const { items } = await searchPublicWeb(params.query, {
              siteFilter: 'douyin.com',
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
      description: '读取抖音视频标题、作者与文案详情',
      paramOrder: ['url'],
      params: {
        url: { required: true, type: 'string' },
      },
      validate(params) {
        params.url = assertPublicHttpUrl(params.url, {
          allowDomains: ['douyin.com', 'v.douyin.com', 'iesdouyin.com'],
        });
      },
      backends: [{ name: 'ego', mode: 'ego', adapter: 'douyin' }],
    },
    comments: {
      description: '读取抖音视频已加载热门评论',
      paramOrder: ['url'],
      params: {
        url: { required: true, type: 'string' },
        limit: { required: false, type: 'int', default: 20, min: 1, max: 50 },
      },
      validate(params) {
        params.url = assertPublicHttpUrl(params.url, {
          allowDomains: ['douyin.com', 'v.douyin.com', 'iesdouyin.com'],
        });
      },
      backends: [{ name: 'ego', mode: 'ego', adapter: 'douyin' }],
    },
  },
};
