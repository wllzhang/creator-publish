import { fetchWithTimeout } from '../lib/public_web.mjs';
import { cleanText, classifyHttpStatus, makeItem, ReachError, unixToIso } from '../lib/result.mjs';
import { assertPublicHttpUrl, hostMatches } from '../lib/security.mjs';

const REDDIT_UA = 'ego-reach:0.1.0 (read-only research cli)';

async function fetchRedditJson(url, timeoutMs = 15_000) {
  const res = await fetchWithTimeout(url, {
    timeoutMs,
    headers: { 'User-Agent': REDDIT_UA, Accept: 'application/json' },
  });
  const txt = await res.text();
  if (res.status === 403) {
    throw new ReachError('UPSTREAM_BROKEN', 'Reddit 公开接口返回 403，尝试切换 Ego 浏览器');
  }
  if (!res.ok) throw classifyHttpStatus(res.status, txt);
  try {
    return JSON.parse(txt);
  } catch {
    throw new ReachError('UPSTREAM_BROKEN', 'Reddit 返回非 JSON');
  }
}

function postToItem(p) {
  return makeItem({
    title: p.title,
    url: p.permalink ? `https://www.reddit.com${p.permalink}` : p.url,
    author: p.author ? `u/${p.author}` : null,
    published_at: unixToIso(p.created_utc),
    text: cleanText(p.selftext || p.url, 8000),
    raw: {
      subreddit: p.subreddit,
      score: p.score,
      num_comments: p.num_comments,
    },
  });
}

export default {
  name: 'reddit',
  description: 'Reddit 帖子搜索、版块浏览与帖子正文/评论（公开 JSON 优先，403 时转 Ego）',
  tier: 'hybrid',
  readOnly: true,
  loginUrl: 'https://www.reddit.com/login',
  matchUrl(url) {
    return hostMatches(url, 'reddit.com', 'old.reddit.com', 'redd.it');
  },
  actions: {
    search: {
      description: '搜索 Reddit 帖子',
      paramOrder: ['query'],
      isSearch: true,
      params: {
        query: { required: true, type: 'string' },
        limit: { required: false, type: 'int', default: 10, min: 1, max: 30 },
        subreddit: { required: false, type: 'string' },
      },
      backends: [
        {
          name: 'reddit_json',
          mode: 'public',
          async run({ params, timeoutMs }) {
            const base = params.subreddit
              ? `https://www.reddit.com/r/${encodeURIComponent(params.subreddit)}/search.json?restrict_sr=1&`
              : 'https://www.reddit.com/search.json?';
            const data = await fetchRedditJson(
              `${base}q=${encodeURIComponent(params.query)}&limit=${params.limit}&raw_json=1`,
              timeoutMs,
            );
            const children = data?.data?.children || [];
            return { items: children.slice(0, params.limit).map((c) => postToItem(c.data || {})) };
          },
        },
        { name: 'ego', mode: 'ego', adapter: 'reddit' },
      ],
    },
    subreddit: {
      description: '读取指定 Subreddit 热门/最新帖子',
      paramOrder: ['name'],
      params: {
        name: { required: true, type: 'string' },
        sort: { required: false, type: 'string', enum: ['hot', 'new', 'top'], default: 'hot' },
        limit: { required: false, type: 'int', default: 10, min: 1, max: 30 },
      },
      backends: [
        {
          name: 'reddit_json',
          mode: 'public',
          async run({ params, timeoutMs }) {
            const name = params.name.replace(/^r\//i, '');
            const data = await fetchRedditJson(
              `https://www.reddit.com/r/${encodeURIComponent(name)}/${params.sort}.json?limit=${params.limit}&raw_json=1`,
              timeoutMs,
            );
            const children = data?.data?.children || [];
            return { items: children.slice(0, params.limit).map((c) => postToItem(c.data || {})) };
          },
        },
        { name: 'ego', mode: 'ego', adapter: 'reddit' },
      ],
    },
    read: {
      description: '读取 Reddit 帖子正文及高赞评论',
      paramOrder: ['url'],
      params: {
        url: { required: true, type: 'string' },
        limit: { required: false, type: 'int', default: 20, min: 1, max: 50 },
      },
      validate(params) {
        params.url = assertPublicHttpUrl(params.url, { allowDomains: ['reddit.com', 'old.reddit.com', 'redd.it'] });
      },
      backends: [
        {
          name: 'reddit_json',
          mode: 'public',
          async run({ params, timeoutMs }) {
            const u = new URL(params.url);
            const cleanPath = u.pathname.replace(/\/+$/, '');
            const jsonUrl = `https://www.reddit.com${cleanPath}.json?limit=${params.limit}&raw_json=1`;
            const data = await fetchRedditJson(jsonUrl, timeoutMs);
            if (!Array.isArray(data) || !data[0]?.data?.children?.[0]) {
              throw new ReachError('NOT_FOUND', '未找到 Reddit 帖子内容');
            }
            const post = data[0].data.children[0].data;
            const comments = (data[1]?.data?.children || [])
              .filter((c) => c.kind === 't1' && c.data?.body)
              .slice(0, params.limit)
              .map((c, idx) => `[#${idx + 1} u/${c.data.author} ↑${c.data.score}] ${cleanText(c.data.body, 1200)}`)
              .join('\n\n');
            const item = postToItem(post);
            if (comments) {
              item.text = [item.text, `--- COMMENTS ---\n${comments}`].filter(Boolean).join('\n\n');
            }
            return { items: [item] };
          },
        },
        { name: 'ego', mode: 'ego', adapter: 'reddit' },
      ],
    },
  },
};
