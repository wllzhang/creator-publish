import { fetchWithTimeout, searchPublicWeb } from '../lib/public_web.mjs';
import { cleanText, makeItem, ReachError } from '../lib/result.mjs';
import { assertPublicHttpUrl, hostMatches } from '../lib/security.mjs';

export function extractTweetTarget(raw) {
  const s = String(raw || '').trim();
  if (/^\d{5,25}$/.test(s)) return { tweetId: s, url: `https://x.com/i/status/${s}` };
  const cleanUrl = assertPublicHttpUrl(s, { allowDomains: ['x.com', 'twitter.com'] });
  const m = cleanUrl.match(/\/status\/(\d+)/);
  if (!m) throw new ReachError('BAD_INPUT', '请提供有效的 X/Twitter 推文链接或数字 ID');
  return { tweetId: m[1], url: cleanUrl };
}

async function fetchFxTwitterFallback(tweetId, timeoutMs = 12_000) {
  const res = await fetchWithTimeout(`https://api.fxtwitter.com/i/status/${tweetId}`, {
    timeoutMs,
    headers: { Accept: 'application/json' },
  });
  if (res.status === 404) throw new ReachError('NOT_FOUND', `推文 ${tweetId} 不存在或不可见`);
  if (!res.ok) throw new ReachError('UPSTREAM_BROKEN', `fxtwitter 返回 HTTP ${res.status}`);
  const data = await res.json();
  const tw = data?.tweet;
  if (!tw) throw new ReachError('UPSTREAM_BROKEN', 'fxtwitter 未返回推文数据');
  return makeItem({
    title: `@${tw.author?.screen_name || 'user'}: ${(tw.text || '').slice(0, 60)}`,
    url: tw.url || `https://x.com/i/status/${tweetId}`,
    author: tw.author?.name ? `${tw.author.name} (@${tw.author.screen_name})` : tw.author?.screen_name,
    published_at: tw.created_at || null,
    text: cleanText(tw.text, 8000),
    raw: {
      likes: tw.likes,
      retweets: tw.retweets,
      replies: tw.replies,
      views: tw.views,
      via: 'fxtwitter',
    },
  });
}

export default {
  name: 'x',
  description: 'X / Twitter 推文搜索、用户资料、个人推文与推文串（Ego 真实登录态优先）',
  tier: 'ego',
  readOnly: true,
  loginUrl: 'https://x.com/i/flow/login',
  matchUrl(url) {
    return hostMatches(url, 'x.com', 'twitter.com');
  },
  actions: {
    search: {
      description: '搜索 X / Twitter 推文',
      paramOrder: ['query'],
      isSearch: true,
      params: {
        query: { required: true, type: 'string' },
        limit: { required: false, type: 'int', default: 10, min: 1, max: 30 },
      },
      backends: [
        { name: 'ego', mode: 'ego', adapter: 'x' },
        {
          name: 'public_search_fallback',
          mode: 'public_fallback',
          async run({ params, timeoutMs, config }) {
            const { items } = await searchPublicWeb(params.query, {
              siteFilter: 'x.com',
              limit: params.limit,
              timeoutMs,
              configUrl: config?.searxng_url || null,
            });
            return { items };
          },
        },
      ],
    },
    profile: {
      description: '读取 X 用户主页信息',
      paramOrder: ['username'],
      params: {
        username: { required: true, type: 'string' },
      },
      backends: [{ name: 'ego', mode: 'ego', adapter: 'x' }],
    },
    tweets: {
      description: '读取指定 X 用户的近期推文',
      paramOrder: ['username'],
      params: {
        username: { required: true, type: 'string' },
        limit: { required: false, type: 'int', default: 10, min: 1, max: 30 },
      },
      backends: [{ name: 'ego', mode: 'ego', adapter: 'x' }],
    },
    read: {
      description: '读取单条 X 推文正文及上下文',
      paramOrder: ['target'],
      params: {
        target: { required: true, type: 'string' },
      },
      validate(params) {
        extractTweetTarget(params.target);
      },
      backends: [
        { name: 'ego', mode: 'ego', adapter: 'x' },
        {
          name: 'fxtwitter_fallback',
          mode: 'public_fallback',
          async run({ params, timeoutMs }) {
            const { tweetId } = extractTweetTarget(params.target);
            const item = await fetchFxTwitterFallback(tweetId, timeoutMs);
            return { items: [item] };
          },
        },
      ],
    },
    thread: {
      description: '读取 X 推文串与可见回复流',
      paramOrder: ['target'],
      params: {
        target: { required: true, type: 'string' },
        limit: { required: false, type: 'int', default: 15, min: 1, max: 40 },
      },
      validate(params) {
        extractTweetTarget(params.target);
      },
      backends: [
        { name: 'ego', mode: 'ego', adapter: 'x' },
        {
          name: 'fxtwitter_fallback',
          mode: 'public_fallback',
          async run({ params, timeoutMs }) {
            const { tweetId } = extractTweetTarget(params.target);
            const item = await fetchFxTwitterFallback(tweetId, timeoutMs);
            return { items: [item] };
          },
        },
      ],
    },
  },
};
