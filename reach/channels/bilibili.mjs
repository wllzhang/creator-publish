import { fetchWithTimeout, stripHtmlTags } from '../lib/public_web.mjs';
import { cleanText, makeItem, ReachError, unixToIso } from '../lib/result.mjs';
import { assertPublicHttpUrl, hostMatches } from '../lib/security.mjs';

const BILI_HEADERS = {
  Referer: 'https://www.bilibili.com/',
  Origin: 'https://www.bilibili.com',
  Accept: 'application/json, text/plain, */*',
};

export async function resolveBilibiliId(target, timeoutMs = 15_000) {
  let s = String(target || '').trim();
  const bvDirect = s.match(/\b(BV[0-9A-Za-z]{10})\b/);
  if (bvDirect) return { bvid: bvDirect[1] };
  const avDirect = s.match(/\bav(\d+)\b/i);
  if (avDirect) return { aid: avDirect[1] };

  const cleanUrl = assertPublicHttpUrl(s, { allowDomains: ['bilibili.com', 'b23.tv'] });
  if (hostMatches(cleanUrl, 'b23.tv')) {
    const res = await fetchWithTimeout(cleanUrl, { timeoutMs, redirect: 'follow' });
    s = res.url || cleanUrl;
  } else {
    s = cleanUrl;
  }
  const bv = s.match(/\b(BV[0-9A-Za-z]{10})\b/);
  if (bv) return { bvid: bv[1] };
  const av = s.match(/\bav(\d+)\b/i);
  if (av) return { aid: av[1] };
  throw new ReachError('BAD_INPUT', '请提供有效的 B 站 BV/av 号或视频链接');
}

async function fetchBiliJson(url, timeoutMs = 15_000) {
  const res = await fetchWithTimeout(url, { timeoutMs, headers: BILI_HEADERS });
  if (res.status === 412 || res.status === 403) {
    throw new ReachError('UPSTREAM_BROKEN', `B站公开接口返回 HTTP ${res.status}，需要浏览器会话`);
  }
  if (res.status === 429) throw new ReachError('RATE_LIMITED', 'B站请求过于频繁 (HTTP 429)');
  if (!res.ok) throw new ReachError('UPSTREAM_BROKEN', `B站接口返回 HTTP ${res.status}`);
  const data = await res.json();
  if (data.code === -412 || data.code === -352) {
    throw new ReachError('UPSTREAM_BROKEN', `B站公开风控拦截 (code=${data.code})，需要 Ego 浏览器`);
  }
  if (data.code === -404 || data.code === 62002) {
    throw new ReachError('NOT_FOUND', data.message || '视频不存在或已删除');
  }
  if (data.code === -101) {
    throw new ReachError('NEED_LOGIN', '该操作需要 B 站登录态');
  }
  if (data.code !== 0) {
    throw new ReachError('UPSTREAM_BROKEN', `B站接口错误 code=${data.code}: ${data.message || ''}`);
  }
  return data.data;
}

export default {
  name: 'bilibili',
  description:
    'B站热门、搜索、视频详情（公开 API 优先）与字幕/评论（Ego 登录态；正片抽帧/无字幕 ASR/下载可联动 captae MCP，见 reach/docs/video-captae.md）',
  tier: 'hybrid',
  readOnly: true,
  loginUrl: 'https://www.bilibili.com',
  liveTest: { action: 'hot', params: { limit: 2 } },
  matchUrl(url) {
    return hostMatches(url, 'bilibili.com', 'b23.tv');
  },
  actions: {
    hot: {
      description: '获取 B站当前热门视频',
      paramOrder: [],
      params: {
        limit: { required: false, type: 'int', default: 10, min: 1, max: 30 },
      },
      backends: [
        {
          name: 'bilibili_api',
          mode: 'public',
          async run({ params, timeoutMs }) {
            const data = await fetchBiliJson(
              `https://api.bilibili.com/x/web-interface/popular?ps=${params.limit}&pn=1`,
              timeoutMs,
            );
            const items = (data?.list || []).slice(0, params.limit).map((v) =>
              makeItem({
                title: v.title,
                url: `https://www.bilibili.com/video/${v.bvid}`,
                author: v.owner?.name,
                published_at: unixToIso(v.pubdate),
                text: cleanText(v.desc || v.rcmd_reason?.content, 1000),
                raw: {
                  bvid: v.bvid,
                  aid: v.aid,
                  duration: v.duration,
                  stat: v.stat,
                },
              }),
            );
            return { items };
          },
        },
        { name: 'ego', mode: 'ego', adapter: 'bilibili' },
      ],
    },
    search: {
      description: '搜索 B站视频（公开优先，412 自动转 Ego）',
      paramOrder: ['query'],
      isSearch: true,
      params: {
        query: { required: true, type: 'string' },
        limit: { required: false, type: 'int', default: 10, min: 1, max: 30 },
      },
      backends: [
        {
          name: 'bilibili_public',
          mode: 'public',
          async run({ params, timeoutMs }) {
            const data = await fetchBiliJson(
              `https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=${encodeURIComponent(params.query)}&page=1&page_size=${params.limit}`,
              timeoutMs,
            );
            const rows = Array.isArray(data?.result) ? data.result : [];
            if (rows.length === 0) throw new ReachError('UPSTREAM_BROKEN', 'B站公开搜索无结果或被拦截');
            return {
              items: rows.slice(0, params.limit).map((v) =>
                makeItem({
                  title: stripHtmlTags(v.title),
                  url: `https://www.bilibili.com/video/${v.bvid}`,
                  author: v.author,
                  published_at: unixToIso(v.pubdate),
                  text: cleanText(v.description, 800),
                  raw: { bvid: v.bvid, aid: v.aid, play: v.play, duration: v.duration },
                }),
              ),
            };
          },
        },
        { name: 'ego', mode: 'ego', adapter: 'bilibili' },
      ],
    },
    read: {
      description: '读取 B站视频详情与分P信息',
      paramOrder: ['target'],
      params: {
        target: { required: true, type: 'string' },
      },
      backends: [
        {
          name: 'bilibili_api',
          mode: 'public',
          async run({ params, timeoutMs }) {
            const id = await resolveBilibiliId(params.target, timeoutMs);
            const qs = id.bvid ? `bvid=${id.bvid}` : `aid=${id.aid}`;
            const v = await fetchBiliJson(`https://api.bilibili.com/x/web-interface/view?${qs}`, timeoutMs);
            return {
              items: [
                makeItem({
                  title: v.title,
                  url: `https://www.bilibili.com/video/${v.bvid}`,
                  author: v.owner?.name,
                  published_at: unixToIso(v.pubdate),
                  text: cleanText(v.desc, 6000),
                  raw: {
                    bvid: v.bvid,
                    aid: v.aid,
                    cid: v.cid,
                    duration: v.duration,
                    stat: v.stat,
                    pages: (v.pages || []).map((p) => ({ page: p.page, cid: p.cid, part: p.part, duration: p.duration })),
                  },
                }),
              ],
            };
          },
        },
        { name: 'ego', mode: 'ego', adapter: 'bilibili' },
      ],
    },
    comments: {
      description: '读取 B站视频热门评论（Ego 登录态优先）',
      paramOrder: ['target'],
      params: {
        target: { required: true, type: 'string' },
        limit: { required: false, type: 'int', default: 20, min: 1, max: 50 },
      },
      backends: [
        { name: 'ego', mode: 'ego', adapter: 'bilibili' },
        {
          name: 'bilibili_public',
          mode: 'public_fallback',
          async run({ params, timeoutMs }) {
            const id = await resolveBilibiliId(params.target, timeoutMs);
            let aid = id.aid;
            if (!aid && id.bvid) {
              const v = await fetchBiliJson(`https://api.bilibili.com/x/web-interface/view?bvid=${id.bvid}`, timeoutMs);
              aid = v.aid;
            }
            const data = await fetchBiliJson(
              `https://api.bilibili.com/x/v2/reply?type=1&oid=${aid}&sort=2&ps=${params.limit}&pn=1`,
              timeoutMs,
            );
            const items = (data?.replies || []).slice(0, params.limit).map((r) =>
              makeItem({
                title: `评论 @${r.member?.uname || ''}`,
                url: `https://www.bilibili.com/video/${id.bvid || `av${aid}`}#reply${r.rpid}`,
                author: r.member?.uname,
                published_at: unixToIso(r.ctime),
                text: cleanText(r.content?.message, 2000),
                raw: { rpid: r.rpid, like: r.like, rcount: r.rcount },
              }),
            );
            return { items };
          },
        },
      ],
    },
    subtitle: {
      description: '读取 B站视频 AI/CC 字幕正文（需 Ego 登录态）',
      paramOrder: ['target'],
      params: {
        target: { required: true, type: 'string' },
      },
      backends: [{ name: 'ego', mode: 'ego', adapter: 'bilibili' }],
    },
  },
};
