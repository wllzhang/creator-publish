import { spawn } from 'node:child_process';
import { decodeHtmlEntities, fetchWithTimeout } from '../lib/public_web.mjs';
import { cleanText, makeItem, ReachError } from '../lib/result.mjs';
import { assertPublicHttpUrl, hostMatches } from '../lib/security.mjs';

export function extractVideoId(raw) {
  const s = String(raw || '').trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
  const cleanUrl = assertPublicHttpUrl(s, { allowDomains: ['youtube.com', 'youtu.be', 'music.youtube.com'] });
  const u = new URL(cleanUrl);
  if (u.hostname === 'youtu.be') {
    const id = u.pathname.replace(/^\/+/, '').split('/')[0];
    if (/^[A-Za-z0-9_-]{11}$/.test(id)) return id;
  }
  const v = u.searchParams.get('v');
  if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return v;
  const m = u.pathname.match(/\/(?:shorts|live|embed)\/([A-Za-z0-9_-]{11})/);
  if (m) return m[1];
  throw new ReachError('BAD_INPUT', '请提供有效的 YouTube 视频链接或 11 位视频 ID');
}

export function extractJsonVar(html, varName) {
  const idx = html.indexOf(varName);
  if (idx === -1) return null;
  const braceStart = html.indexOf('{', idx + varName.length);
  if (braceStart === -1) return null;
  let depth = 0;
  let inStr = false;
  let escaped = false;
  for (let i = braceStart; i < html.length; i++) {
    const ch = html[i];
    if (inStr) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(braceStart, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function pickCaptionTrack(tracks, preferredLangs) {
  if (!Array.isArray(tracks) || tracks.length === 0) return null;
  const prefs = String(preferredLangs || 'zh-Hans,zh-CN,zh,en')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  for (const pref of prefs) {
    const manual = tracks.find(
      (t) => t.kind !== 'asr' && String(t.languageCode || '').toLowerCase().startsWith(pref),
    );
    if (manual) return manual;
    const any = tracks.find((t) => String(t.languageCode || '').toLowerCase().startsWith(pref));
    if (any) return any;
  }
  return tracks.find((t) => t.kind !== 'asr') || tracks[0];
}

export function parseTimedTextPayload(body) {
  const trimmed = String(body || '').trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed);
      const cues = [];
      for (const ev of obj.events || []) {
        const text = cleanText((ev.segs || []).map((s) => s.utf8 || '').join(''));
        if (!text) continue;
        cues.push({
          start_sec: Number(((ev.tStartMs || 0) / 1000).toFixed(2)),
          text,
        });
      }
      return cues;
    } catch {
      /* fall through to XML */
    }
  }
  const cues = [];
  const reText = /<text[^>]+start="([^"]+)"[^>]*>([\s\S]*?)<\/text>/gi;
  let m;
  while ((m = reText.exec(trimmed)) !== null) {
    const text = cleanText(decodeHtmlEntities(m[2].replace(/<[^>]+>/g, ' ')));
    if (!text) continue;
    cues.push({
      start_sec: Number(Number(m[1] || 0).toFixed(2)),
      text,
    });
  }
  if (cues.length > 0) return cues;

  const reP = /<p\b[^>]*\bt="(\d+)"[^>]*>([\s\S]*?)<\/p>/gi;
  while ((m = reP.exec(trimmed)) !== null) {
    const text = cleanText(decodeHtmlEntities(m[2].replace(/<[^>]+>/g, ' ')));
    if (!text) continue;
    cues.push({
      start_sec: Number((Number(m[1] || 0) / 1000).toFixed(2)),
      text,
    });
  }
  return cues;
}

async function fetchInnertubePlayer(videoId, timeoutMs = 20_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'com.google.android.youtube/20.10.38 (Linux; U; Android 14)',
      },
      body: JSON.stringify({
        videoId,
        context: {
          client: {
            clientName: 'ANDROID',
            clientVersion: '20.10.38',
            hl: 'en',
            gl: 'US',
          },
        },
      }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchWatchPlayer(videoId, timeoutMs = 20_000) {
  const url = `https://www.youtube.com/watch?v=${videoId}&hl=en&bpctr=9999999999`;
  const res = await fetchWithTimeout(url, {
    timeoutMs,
    headers: {
      Cookie: 'CONSENT=YES+cb.20210328-17-p0.en+FX+999',
    },
  });
  if (!res.ok) throw new ReachError('UPSTREAM_BROKEN', `YouTube 返回 HTTP ${res.status}`);
  const html = await res.text();
  const player = extractJsonVar(html, 'ytInitialPlayerResponse');
  if (!player || !player.videoDetails) {
    throw new ReachError('UPSTREAM_BROKEN', '未能解析 YouTube 页面视频元数据（可能需要浏览器渲染）');
  }
  return { html, player, url: `https://www.youtube.com/watch?v=${videoId}` };
}

function runYtDlpJson(args, timeoutMs = 25_000) {
  return new Promise((resolve, reject) => {
    const child = spawn('yt-dlp', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new ReachError('TIMEOUT', 'yt-dlp 执行超时'));
    }, timeoutMs);
    child.stdout.on('data', (d) => (stdout += d.toString('utf8')));
    child.stderr.on('data', (d) => (stderr += d.toString('utf8')));
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new ReachError('NEED_SETUP', `yt-dlp 不可用: ${err.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new ReachError('UPSTREAM_BROKEN', `yt-dlp 失败: ${stderr.trim().slice(0, 200)}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch (err) {
        reject(new ReachError('UPSTREAM_BROKEN', `yt-dlp 输出非 JSON: ${err.message}`));
      }
    });
  });
}

function walkVideoRenderers(node, out, limit) {
  if (!node || typeof node !== 'object' || out.length >= limit) return;
  if (node.videoRenderer && node.videoRenderer.videoId) {
    const v = node.videoRenderer;
    const title = (v.title?.runs || []).map((r) => r.text).join('') || v.title?.simpleText || '';
    const author = (v.ownerText?.runs || []).map((r) => r.text).join('') || '';
    const snippet = (v.detailedMetadataSnippets?.[0]?.snippetText?.runs || []).map((r) => r.text).join('') || '';
    out.push(
      makeItem({
        title,
        url: `https://www.youtube.com/watch?v=${v.videoId}`,
        author,
        published_at: v.publishedTimeText?.simpleText || null,
        text: [
          snippet,
          v.lengthText?.simpleText ? `Duration: ${v.lengthText.simpleText}` : null,
          v.viewCountText?.simpleText ? `Views: ${v.viewCountText.simpleText}` : null,
        ]
          .filter(Boolean)
          .join(' | '),
        raw: { video_id: v.videoId },
      }),
    );
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) walkVideoRenderers(item, out, limit);
    return;
  }
  for (const val of Object.values(node)) {
    if (typeof val === 'object') walkVideoRenderers(val, out, limit);
  }
}

export default {
  name: 'youtube',
  description: 'YouTube 视频搜索、详情元数据与字幕文本提取（公开解析优先，yt-dlp / Ego 兜底）',
  tier: 'hybrid',
  readOnly: true,
  liveTest: { action: 'read', params: { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' } },
  matchUrl(url) {
    return hostMatches(url, 'youtube.com', 'youtu.be', 'music.youtube.com');
  },
  actions: {
    search: {
      description: '搜索 YouTube 视频',
      paramOrder: ['query'],
      isSearch: true,
      params: {
        query: { required: true, type: 'string' },
        limit: { required: false, type: 'int', default: 8, min: 1, max: 30 },
      },
      backends: [
        {
          name: 'youtube_html',
          mode: 'public',
          async run({ params, timeoutMs }) {
            const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(params.query)}&hl=en`;
            const res = await fetchWithTimeout(url, {
              timeoutMs,
              headers: { Cookie: 'CONSENT=YES+cb.20210328-17-p0.en+FX+999' },
            });
            if (!res.ok) throw new ReachError('UPSTREAM_BROKEN', `YouTube 搜索返回 HTTP ${res.status}`);
            const html = await res.text();
            const data = extractJsonVar(html, 'ytInitialData');
            const items = [];
            walkVideoRenderers(data, items, params.limit);
            if (items.length === 0) throw new ReachError('UPSTREAM_BROKEN', '未解析到 YouTube 搜索结果');
            return { items };
          },
        },
        {
          name: 'ego',
          mode: 'ego',
          adapter: 'youtube',
        },
      ],
    },
    read: {
      description: '读取 YouTube 视频元信息、简介与可用字幕轨道',
      paramOrder: ['url'],
      params: {
        url: { required: true, type: 'string' },
      },
      backends: [
        {
          name: 'youtube_html',
          mode: 'public',
          async run({ params, timeoutMs }) {
            const videoId = extractVideoId(params.url);
            const { player, url } = await fetchWatchPlayer(videoId, timeoutMs);
            const vd = player.videoDetails;
            const micro = player.microformat?.playerMicroformatRenderer || {};
            const tracks = (player.captions?.playerCaptionsTracklistRenderer?.captionTracks || []).map((t) => ({
              lang: t.languageCode,
              name: t.name?.simpleText || t.name?.runs?.[0]?.text || t.languageCode,
              kind: t.kind || 'manual',
            }));
            return {
              items: [
                makeItem({
                  title: vd.title,
                  url,
                  author: vd.author,
                  published_at: micro.publishDate || micro.uploadDate || null,
                  text: cleanText(vd.shortDescription, 12_000),
                  raw: {
                    video_id: videoId,
                    channel_id: vd.channelId,
                    length_seconds: Number(vd.lengthSeconds || 0),
                    view_count: Number(vd.viewCount || 0),
                    caption_tracks: tracks,
                  },
                }),
              ],
            };
          },
        },
        {
          name: 'yt_dlp',
          mode: 'public',
          async run({ params, timeoutMs }) {
            const videoId = extractVideoId(params.url);
            const info = await runYtDlpJson(
              ['--dump-single-json', '--no-warnings', '--skip-download', `https://www.youtube.com/watch?v=${videoId}`],
              timeoutMs,
            );
            return {
              items: [
                makeItem({
                  title: info.title,
                  url: info.webpage_url || `https://www.youtube.com/watch?v=${videoId}`,
                  author: info.uploader || info.channel,
                  published_at: info.upload_date || null,
                  text: cleanText(info.description, 12_000),
                  raw: {
                    video_id: videoId,
                    duration: info.duration,
                    view_count: info.view_count,
                  },
                }),
              ],
            };
          },
        },
        {
          name: 'ego',
          mode: 'ego',
          adapter: 'youtube',
        },
      ],
    },
    subtitle: {
      description: '读取 YouTube 视频字幕正文',
      paramOrder: ['url'],
      params: {
        url: { required: true, type: 'string' },
        lang: { required: false, type: 'string', default: 'zh-Hans,zh-CN,zh,en' },
      },
      backends: [
        {
          name: 'youtube_timedtext',
          mode: 'public',
          async run({ params, timeoutMs }) {
            const videoId = extractVideoId(params.url);
            const inner = await fetchInnertubePlayer(videoId, timeoutMs);
            let player = inner && inner.captions ? inner : null;
            if (!player) {
              player = (await fetchWatchPlayer(videoId, timeoutMs)).player;
            }
            const url = `https://www.youtube.com/watch?v=${videoId}`;
            const tracks = player.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
            if (tracks.length === 0) {
              throw new ReachError('NOT_FOUND', `该视频暂无可用字幕轨道 (${videoId})`, {
                hint: '该视频无官方字幕轨道。若当前会话已接入 captae MCP，可调用 captae.share_video 或 captae.subtitle 自动走本机 faster-whisper 转写（详见 reach/docs/video-captae.md）。',
              });
            }
            const track = pickCaptionTrack(tracks, params.lang);
            let cues = [];
            for (const candidateUrl of [track.baseUrl, `${track.baseUrl}&fmt=json3`]) {
              const subRes = await fetchWithTimeout(candidateUrl, { timeoutMs });
              if (!subRes.ok) continue;
              cues = parseTimedTextPayload(await subRes.text());
              if (cues.length > 0) break;
            }
            if (cues.length === 0) throw new ReachError('UPSTREAM_BROKEN', '字幕文件解析为空');
            return {
              items: [
                makeItem({
                  title: player.videoDetails?.title || videoId,
                  url,
                  author: player.videoDetails?.author,
                  text: cues.map((c) => c.text).join('\n'),
                  raw: {
                    video_id: videoId,
                    lang: track.languageCode,
                    kind: track.kind || 'manual',
                    cues_count: cues.length,
                    cues: cues.slice(0, 300),
                  },
                }),
              ],
            };
          },
        },
        {
          name: 'ego',
          mode: 'ego',
          adapter: 'youtube',
        },
      ],
    },
  },
};
