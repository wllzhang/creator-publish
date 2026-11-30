import { fetchWithTimeout } from '../lib/public_web.mjs';
import { cleanText, classifyHttpStatus, makeItem, ReachError, unixToIso } from '../lib/result.mjs';
import { assertPublicHttpUrl, hostMatches } from '../lib/security.mjs';

function parseV2exTopicId(target) {
  const s = String(target || '').trim();
  if (/^\d+$/.test(s)) return s;
  const cleanUrl = assertPublicHttpUrl(s, { allowDomains: ['v2ex.com'] });
  const m = cleanUrl.match(/\/t\/(\d+)/);
  if (!m) throw new ReachError('BAD_INPUT', '请提供有效的 V2EX 帖子链接或数字 ID');
  return m[1];
}

async function fetchV2exJson(endpoint, timeoutMs = 15_000) {
  const res = await fetchWithTimeout(`https://www.v2ex.com/api/${endpoint}`, {
    timeoutMs,
    headers: { Accept: 'application/json' },
  });
  const text = await res.text();
  if (!res.ok) throw classifyHttpStatus(res.status, text);
  try {
    return JSON.parse(text);
  } catch {
    throw new ReachError('UPSTREAM_BROKEN', 'V2EX API 返回非 JSON');
  }
}

function topicToItem(t, replies = null) {
  const body = cleanText(t.content, 10_000) || '';
  const repliesText = Array.isArray(replies) && replies.length
    ? `\n\n--- REPLIES (${replies.length}) ---\n` +
      replies
        .slice(0, 50)
        .map((r, i) => `[#${i + 1} @${r.member?.username || 'anon'}] ${cleanText(r.content, 1000)}`)
        .join('\n')
    : '';
  return makeItem({
    title: t.title,
    url: t.url || `https://www.v2ex.com/t/${t.id}`,
    author: t.member?.username,
    published_at: unixToIso(t.created),
    text: `${body}${repliesText}`.trim(),
    raw: { id: t.id, node: t.node?.name, replies: t.replies },
  });
}

export default {
  name: 'v2ex',
  description: 'V2EX 热门主题、节点主题、帖子正文与公开回复',
  tier: 'public',
  readOnly: true,
  liveTest: { action: 'hot', params: { limit: 2 } },
  matchUrl(url) {
    return hostMatches(url, 'v2ex.com');
  },
  actions: {
    hot: {
      description: '获取 V2EX 当前热门主题',
      paramOrder: [],
      params: {
        limit: { required: false, type: 'int', default: 10, min: 1, max: 30 },
      },
      backends: [
        {
          name: 'v2ex_api',
          mode: 'public',
          async run({ params, timeoutMs }) {
            const rows = await fetchV2exJson('topics/hot.json', timeoutMs);
            if (!Array.isArray(rows)) throw new ReachError('UPSTREAM_BROKEN', 'V2EX hot 返回格式异常');
            return { items: rows.slice(0, params.limit).map((t) => topicToItem(t)) };
          },
        },
      ],
    },
    node: {
      description: '读取指定节点主题列表',
      paramOrder: ['name'],
      params: {
        name: { required: true, type: 'string' },
        limit: { required: false, type: 'int', default: 10, min: 1, max: 30 },
      },
      backends: [
        {
          name: 'v2ex_api',
          mode: 'public',
          async run({ params, timeoutMs }) {
            const rows = await fetchV2exJson(`topics/show.json?node_name=${encodeURIComponent(params.name)}`, timeoutMs);
            if (!Array.isArray(rows) || rows.length === 0) {
              throw new ReachError('NOT_FOUND', `未找到节点 "${params.name}" 或暂无主题`);
            }
            return { items: rows.slice(0, params.limit).map((t) => topicToItem(t)) };
          },
        },
      ],
    },
    read: {
      description: '读取 V2EX 帖子正文及回复',
      paramOrder: ['target'],
      params: {
        target: { required: true, type: 'string' },
      },
      backends: [
        {
          name: 'v2ex_api',
          mode: 'public',
          async run({ params, timeoutMs }) {
            const id = parseV2exTopicId(params.target);
            const topicArr = await fetchV2exJson(`topics/show.json?id=${id}`, timeoutMs);
            const topic = Array.isArray(topicArr) ? topicArr[0] : null;
            if (!topic) throw new ReachError('NOT_FOUND', `V2EX 主题 ${id} 不存在`);
            let replies = [];
            try {
              const r = await fetchV2exJson(`replies/show.json?topic_id=${id}`, timeoutMs);
              if (Array.isArray(r)) replies = r;
            } catch {
              replies = [];
            }
            return { items: [topicToItem(topic, replies)] };
          },
        },
      ],
    },
    user: {
      description: '读取 V2EX 用户资料与近期主题',
      paramOrder: ['username'],
      params: {
        username: { required: true, type: 'string' },
      },
      backends: [
        {
          name: 'v2ex_api',
          mode: 'public',
          async run({ params, timeoutMs }) {
            const user = await fetchV2exJson(`members/show.json?username=${encodeURIComponent(params.username)}`, timeoutMs);
            if (!user || user.status === 'notfound') {
              throw new ReachError('NOT_FOUND', `V2EX 用户 ${params.username} 不存在`);
            }
            let topics = [];
            try {
              const t = await fetchV2exJson(`topics/show.json?username=${encodeURIComponent(params.username)}`, timeoutMs);
              if (Array.isArray(t)) topics = t;
            } catch {
              topics = [];
            }
            const summary = [
              user.bio ? `Bio: ${user.bio}` : null,
              user.website ? `Website: ${user.website}` : null,
              topics.length ? `\n--- RECENT TOPICS (${topics.length}) ---\n` + topics.slice(0, 10).map((x) => `- ${x.title} (https://www.v2ex.com/t/${x.id})`).join('\n') : null,
            ]
              .filter(Boolean)
              .join('\n');
            return {
              items: [
                makeItem({
                  title: user.username,
                  url: user.url || `https://www.v2ex.com/member/${user.username}`,
                  author: user.username,
                  published_at: unixToIso(user.created),
                  text: summary,
                  raw: { id: user.id, topics_count: topics.length },
                }),
              ],
            };
          },
        },
      ],
    },
  },
};
