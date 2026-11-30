import { decodeHtmlEntities } from '../lib/public_web.mjs';
import { cleanText, makeItem } from '../lib/result.mjs';
import { humanPause, inspectPageGate, makeEgoError, runInEgoTaskSpace } from './_bootstrap.mjs';

function extractVid(raw) {
  const s = String(raw || '').trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
  const u = new URL(s);
  if (u.hostname === 'youtu.be') return u.pathname.replace(/^\/+/, '').split('/')[0];
  return u.searchParams.get('v') || u.pathname.match(/\/(?:shorts|live|embed)\/([A-Za-z0-9_-]{11})/)?.[1] || '';
}

await runInEgoTaskSpace(async ({ page, req }) => {
  const { action, params } = req;

  if (action === 'search') {
    const q = String(params.query || '').trim();
    const limit = Number(params.limit || 8);
    await page.goto(`https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`, {
      waitUntil: 'domcontentloaded',
      timeout: 35000,
    });
    await page.waitForSelector('ytd-video-renderer', { timeout: 12000 }).catch(() => {});
    await humanPause(page, 600, 1200);
    await inspectPageGate(page);

    const rows = await page.evaluate((max) => {
      const out = [];
      for (const card of document.querySelectorAll('ytd-video-renderer')) {
        if (out.length >= max) break;
        const a = card.querySelector('a#video-title');
        if (!a) continue;
        const channel = card.querySelector('ytd-channel-name a')?.innerText?.trim() || '';
        const meta = [...card.querySelectorAll('#metadata-line span')].map((s) => s.innerText.trim()).filter(Boolean);
        out.push({
          title: a.innerText?.trim() || a.getAttribute('title') || '',
          url: a.href || '',
          author: channel,
          text: meta.join(' | '),
        });
      }
      return out;
    }, limit);

    return { items: rows.map((r) => makeItem(r)) };
  }

  const videoId = extractVid(params.url);
  if (!videoId) throw makeEgoError('BAD_INPUT', '无效 YouTube 视频 ID');
  const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
  await page.goto(watchUrl, { waitUntil: 'domcontentloaded', timeout: 35000 });
  await humanPause(page, 800, 1500);
  await inspectPageGate(page);

  const info = await page.evaluate(() => {
    const pr = window.ytInitialPlayerResponse || null;
    const vd = pr?.videoDetails || {};
    const tracks = pr?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
    return {
      title: vd.title || document.title || '',
      author: vd.author || '',
      description: vd.shortDescription || '',
      length_seconds: Number(vd.lengthSeconds || 0),
      tracks: tracks.map((t) => ({ lang: t.languageCode, kind: t.kind || 'manual', baseUrl: t.baseUrl })),
    };
  });

  if (action === 'read') {
    return {
      items: [
        makeItem({
          title: info.title,
          url: watchUrl,
          author: info.author,
          text: cleanText(info.description, 12000),
          raw: {
            video_id: videoId,
            length_seconds: info.length_seconds,
            caption_tracks: info.tracks.map((t) => ({ lang: t.lang, kind: t.kind })),
          },
        }),
      ],
    };
  }

  if (action === 'subtitle') {
    if (!info.tracks.length) throw makeEgoError('NOT_FOUND', `该视频暂无可用字幕 (${videoId})`);
    const prefs = String(params.lang || 'zh-Hans,zh-CN,zh,en').split(',').map((s) => s.trim().toLowerCase());
    let chosen = null;
    for (const p of prefs) {
      chosen = info.tracks.find((t) => String(t.lang).toLowerCase().startsWith(p));
      if (chosen) break;
    }
    chosen ||= info.tracks[0];
    const resp = await page.fetch(`${chosen.baseUrl}&fmt=json3`, { timeout: 15000 });
    if (!resp.ok) throw makeEgoError('UPSTREAM_BROKEN', `Ego 拉取字幕失败 HTTP ${resp.status}`);
    let lines = [];
    try {
      const data = JSON.parse(resp.body);
      lines = (data.events || [])
        .map((e) => cleanText((e.segs || []).map((s) => s.utf8 || '').join('')))
        .filter(Boolean);
    } catch {
      const m = [...resp.body.matchAll(/<text[^>]*>([\s\S]*?)<\/text>/gi)];
      lines = m.map((x) => cleanText(decodeHtmlEntities(x[1]))).filter(Boolean);
    }
    if (!lines.length) throw makeEgoError('UPSTREAM_BROKEN', 'Ego 获取字幕内容为空');
    return {
      items: [
        makeItem({
          title: info.title,
          url: watchUrl,
          author: info.author,
          text: lines.join('\n'),
          raw: { video_id: videoId, lang: chosen.lang, kind: chosen.kind, cues_count: lines.length },
        }),
      ],
    };
  }

  throw makeEgoError('BAD_INPUT', `youtube Ego adapter 不支持动作 ${action}`);
});
