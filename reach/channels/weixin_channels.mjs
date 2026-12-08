import { fetchWithTimeout } from '../lib/public_web.mjs';
import { cleanText, makeItem, ReachError } from '../lib/result.mjs';
import { assertPublicHttpUrl, hostMatches } from '../lib/security.mjs';

const DATE_LINE_RE = /^(?:\d{4}年\d{1,2}月\d{1,2}日|\d{4}-\d{1,2}-\d{1,2}|今天|昨天|前天|\d+\s*(?:分钟|小时|天|周|个月)前)$/;
const METRIC_LINE_RE = /^(?:\d+(?:\.\d+)?\s*[万亿wWkK]?\+?|赞|推荐|转发|分享|喜欢|收藏|评论)$/;
const IMAGE_MD_RE = /^!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)$/;

export function isWeixinChannelsUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    return false;
  }
  if (hostMatches(u.href, 'weixin.qq.com') && /^\/sph\/[A-Za-z0-9_-]+(?:\/.*)?$/i.test(u.pathname)) {
    return true;
  }
  if (hostMatches(u.href, 'channels.weixin.qq.com') && u.pathname.includes('/finder-preview/pages/sph')) {
    return true;
  }
  return false;
}

export function extractSphFeedId(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    const fromPath = u.pathname.match(/^\/sph\/([A-Za-z0-9_-]+)/i)?.[1];
    if (fromPath) return fromPath;
    const fromQuery = u.searchParams.get('id');
    if (fromQuery && /^[A-Za-z0-9_-]+$/.test(fromQuery)) return fromQuery;
  } catch {
    /* ignore */
  }
  return null;
}

export function parseMetricToken(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return Number(s);
  const wan = s.match(/^(\d+(?:\.\d+)?)\s*万(\+?)$/);
  if (wan) {
    return wan[2] ? s : Math.round(Number(wan[1]) * 10_000);
  }
  const yi = s.match(/^(\d+(?:\.\d+)?)\s*亿(\+?)$/);
  if (yi) {
    return yi[2] ? s : Math.round(Number(yi[1]) * 100_000_000);
  }
  if (/^(?:赞|推荐|转发|分享|喜欢|收藏|评论)$/.test(s)) return 0;
  return s;
}

export function parseChineseDate(raw) {
  const s = String(raw || '').trim();
  const m = s.match(/^(\d{4})年(\d{1,2})月(\d{1,2})日$/);
  if (m) {
    return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  }
  return s || null;
}

function looksLikeLocation(line) {
  const s = String(line || '').trim();
  if (!s || s.length > 20) return false;
  if (/[。！？!?.|｜#：:\n]/.test(s)) return false;
  if (/https?:\/\//i.test(s)) return false;
  return true;
}

export function buildWeixinChannelsItem({
  sourceUrl,
  finalUrl = null,
  author = null,
  location = null,
  publishedAt = null,
  description = '',
  coverUrl = null,
  avatarUrl = null,
  metrics = [],
  via = 'sph_public_preview',
}) {
  const cleanDesc = cleanText(description, 10_000) || '';
  const firstLine = cleanDesc.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
  const titleBase = firstLine ? firstLine.slice(0, 120) : author ? `${author} 的视频号内容` : sourceUrl;
  const feedId = extractSphFeedId(finalUrl || sourceUrl) || extractSphFeedId(sourceUrl);
  const parsedStats = {
    likes: metrics[0] !== undefined ? parseMetricToken(metrics[0]) : null,
    shares: metrics[1] !== undefined ? parseMetricToken(metrics[1]) : null,
    favorites: metrics[2] !== undefined ? parseMetricToken(metrics[2]) : null,
    comments: metrics[3] !== undefined ? parseMetricToken(metrics[3]) : null,
  };

  return makeItem({
    title: titleBase,
    url: sourceUrl,
    author: cleanText(author) || null,
    published_at: parseChineseDate(publishedAt),
    text: cleanDesc || titleBase,
    raw: {
      via,
      feed_id: feedId,
      final_url: finalUrl || sourceUrl,
      location: cleanText(location) || null,
      cover_url: coverUrl || null,
      avatar_url: avatarUrl || null,
      stats: parsedStats,
      playback_requires_wechat_client: true,
      desktop_workflow_doc: 'reach/docs/weixin-channels-desktop.md',
      hint: 'Web 预览页仅开放封面、文案与四维互动数据（播放需微信客户端，请勿绕过扫码限制）。如需观看正片动态画面/烧录字幕或浏览作者主页作品列表，请按 reach/docs/weixin-channels-desktop.md 在本机已登录微信桌面端通过 cua-driver 只读查看。',
    },
  });
}

export function parseSphPreviewMarkdown(md, sourceUrl) {
  const rawText = String(md || '');
  const finalUrl = rawText.match(/^Final URL:\s*(https?:\/\/\S+)/im)?.[1]?.trim() || sourceUrl;
  const marker = rawText.indexOf('Markdown Content:');
  const body = marker !== -1 ? rawText.slice(marker + 'Markdown Content:'.length) : rawText;

  const blocks = body
    .split(/\r?\n\s*\r?\n/)
    .map((b) => b.trim())
    .filter(Boolean);

  let coverUrl = null;
  let avatarUrl = null;
  let author = null;
  let publishedAt = null;
  let location = null;
  const descBlocks = [];
  const metrics = [];

  let seenCover = false;
  let seenAvatar = false;
  let seenAuthor = false;

  for (const block of blocks) {
    if (block === '视频号' || block.includes('可扫码前往微信观看此内容')) continue;

    const imgMatch = block.match(IMAGE_MD_RE);
    if (imgMatch) {
      const imgUrl = imgMatch[1];
      if (imgUrl.includes('finderhead') || imgUrl.includes('wx.qlogo.cn')) {
        avatarUrl = imgUrl;
        seenAvatar = true;
      } else if (!coverUrl) {
        coverUrl = imgUrl;
        seenCover = true;
      }
      continue;
    }

    if (seenAvatar && !seenAuthor) {
      author = block;
      seenAuthor = true;
      continue;
    }

    if (seenAuthor) {
      if (METRIC_LINE_RE.test(block) && metrics.length < 4) {
        metrics.push(block);
      }
      continue;
    }

    if (!publishedAt && DATE_LINE_RE.test(block)) {
      publishedAt = block;
      continue;
    }

    if (seenCover || !coverUrl) {
      descBlocks.push(block);
    }
  }

  if (descBlocks.length >= 2 && looksLikeLocation(descBlocks[0])) {
    location = descBlocks.shift();
  }
  const description = descBlocks.join('\n').trim();

  if (!author && !description && !coverUrl) {
    throw new ReachError('UPSTREAM_BROKEN', '视频号公开预览页未解析到有效内容，尝试切换本地 Ego 浏览器');
  }

  return buildWeixinChannelsItem({
    sourceUrl,
    finalUrl,
    author,
    location,
    publishedAt,
    description,
    coverUrl,
    avatarUrl,
    metrics,
    via: 'sph_public_preview',
  });
}

export default {
  name: 'weixin_channels',
  description:
    '微信视频号只读解析（公开预览页提取标题/正文/作者/日期/属地/四维互动数据与封面；看正片与主页见 reach/docs/weixin-channels-desktop.md）',
  tier: 'hybrid',
  readOnly: true,
  matchUrl(url) {
    return isWeixinChannelsUrl(url);
  },
  actions: {
    read: {
      description: '读取微信视频号分享短链（weixin.qq.com/sph/*）或预览页的结构化元数据与四维互动数据',
      paramOrder: ['url'],
      params: {
        url: { required: true, type: 'string' },
      },
      validate(params) {
        const clean = assertPublicHttpUrl(params.url, {
          allowDomains: ['weixin.qq.com', 'channels.weixin.qq.com'],
        });
        if (!isWeixinChannelsUrl(clean)) {
          throw new ReachError(
            'BAD_INPUT',
            '仅支持微信视频号分享短链 (https://weixin.qq.com/sph/<id>) 或预览页 (https://channels.weixin.qq.com/finder-preview/pages/sph?id=<id>)',
          );
        }
        params.url = clean;
      },
      backends: [
        {
          name: 'sph_public_preview',
          mode: 'public',
          async run({ params, timeoutMs }) {
            const jinaUrl = `https://r.jina.ai/${params.url}`;
            const res = await fetchWithTimeout(jinaUrl, {
              timeoutMs,
              headers: { Accept: 'text/plain' },
            });
            if (!res.ok) {
              throw new ReachError('UPSTREAM_BROKEN', `视频号公开预览读取返回 HTTP ${res.status}`);
            }
            const md = await res.text();
            const item = parseSphPreviewMarkdown(md, params.url);
            return {
              items: [item],
              meta: {
                access: {
                  mode: 'public_reader',
                  completeness_verified: false,
                  degraded: false,
                  playback_requires_wechat_client: true,
                },
              },
            };
          },
        },
        { name: 'ego', mode: 'ego', adapter: 'weixin_channels' },
      ],
    },
  },
};
