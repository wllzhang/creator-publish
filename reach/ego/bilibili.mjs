import { stripHtmlTags } from '../lib/public_web.mjs';
import { cleanText, makeItem, unixToIso } from '../lib/result.mjs';
import { humanPause, inspectPageGate, makeEgoError, runInEgoTaskSpace } from './_bootstrap.mjs';

function extractBvidOrAid(raw) {
  const s = String(raw || '').trim();
  const bv = s.match(/\b(BV[0-9A-Za-z]{10})\b/)?.[1];
  const av = s.match(/\bav(\d+)\b/i)?.[1];
  return { bvid: bv || null, aid: av || null };
}

await runInEgoTaskSpace(async ({ page, req }) => {
  const { action, params } = req;

  if (action === 'hot') {
    await page.goto('https://www.bilibili.com/v/popular/all', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await humanPause(page, 600, 1200);
    await inspectPageGate(page);
    const resp = await page.fetch(
      `https://api.bilibili.com/x/web-interface/popular?ps=${params.limit || 10}&pn=1`,
      { timeout: 15000 },
    );
    if (!resp.ok) throw makeEgoError('UPSTREAM_BROKEN', `B站 popular 接口失败 HTTP ${resp.status}`);
    const data = JSON.parse(resp.body);
    const items = (data?.data?.list || []).slice(0, params.limit || 10).map((v) =>
      makeItem({
        title: v.title,
        url: `https://www.bilibili.com/video/${v.bvid}`,
        author: v.owner?.name,
        published_at: unixToIso(v.pubdate),
        text: cleanText(v.desc, 1000),
        raw: { bvid: v.bvid, aid: v.aid, stat: v.stat },
      }),
    );
    return { items };
  }

  if (action === 'search') {
    const q = String(params.query || '').trim();
    const limit = Number(params.limit || 10);
    await page.goto(`https://search.bilibili.com/all?keyword=${encodeURIComponent(q)}`, {
      waitUntil: 'domcontentloaded',
      timeout: 35000,
    });
    await page.waitForSelector('.bili-video-card', { timeout: 10000 }).catch(() => {});
    await humanPause(page, 700, 1300);
    await inspectPageGate(page);

    const rows = await page.evaluate((max) => {
      const out = [];
      for (const card of document.querySelectorAll('.bili-video-card')) {
        if (out.length >= max) break;
        const link = card.querySelector('a[href*="/video/"]');
        const titleEl = card.querySelector('.bili-video-card__info--tit') || link;
        const authorEl = card.querySelector('.bili-video-card__info--author');
        const dateEl = card.querySelector('.bili-video-card__info--date');
        if (!link) continue;
        out.push({
          title: titleEl?.textContent?.trim() || '',
          url: link.href.split('?')[0],
          author: authorEl?.textContent?.trim() || '',
          text: dateEl?.textContent?.trim() || '',
        });
      }
      return out;
    }, limit);

    return {
      items: rows.map((r) => makeItem({ title: stripHtmlTags(r.title), url: r.url, author: r.author, text: r.text })),
    };
  }

  let { bvid, aid } = extractBvidOrAid(params.target);
  const videoUrl = bvid ? `https://www.bilibili.com/video/${bvid}` : String(params.target);
  await page.goto(videoUrl, { waitUntil: 'domcontentloaded', timeout: 35000 });
  await humanPause(page, 800, 1400);
  await inspectPageGate(page);

  if (!bvid) {
    const cur = await page.url();
    const m = cur.match(/\b(BV[0-9A-Za-z]{10})\b/);
    if (m) bvid = m[1];
  }

  const stateMeta = await page.evaluate(() => {
    const st = window.__INITIAL_STATE__ || {};
    const vd = st.videoData || {};
    return {
      bvid: vd.bvid || st.bvid || null,
      aid: vd.aid || st.aid || null,
      cid: vd.cid || st.cid || vd.pages?.[0]?.cid || null,
      title: vd.title || document.title || '',
      desc: vd.desc || '',
      author: vd.owner?.name || '',
      pubdate: vd.pubdate || null,
      stat: vd.stat || null,
    };
  });

  bvid = bvid || stateMeta.bvid;
  aid = aid || stateMeta.aid;
  const cid = stateMeta.cid;

  if (action === 'read') {
    return {
      items: [
        makeItem({
          title: stateMeta.title,
          url: bvid ? `https://www.bilibili.com/video/${bvid}` : videoUrl,
          author: stateMeta.author,
          published_at: unixToIso(stateMeta.pubdate),
          text: cleanText(stateMeta.desc, 6000),
          raw: { bvid, aid, cid, stat: stateMeta.stat },
        }),
      ],
    };
  }

  if (action === 'comments') {
    if (!aid) throw makeEgoError('NOT_FOUND', '未能解析 B站视频 aid');
    const resp = await page.fetch(
      `https://api.bilibili.com/x/v2/reply?type=1&oid=${aid}&sort=2&ps=${params.limit || 20}&pn=1`,
      { timeout: 15000 },
    );
    const data = JSON.parse(resp.body);
    if (data.code === -101) throw makeEgoError('NEED_LOGIN', '读取 B 站评论需要登录');
    const replies = data?.data?.replies || [];
    return {
      items: replies.slice(0, params.limit || 20).map((r) =>
        makeItem({
          title: `评论 @${r.member?.uname || ''}`,
          url: `https://www.bilibili.com/video/${bvid || `av${aid}`}#reply${r.rpid}`,
          author: r.member?.uname,
          published_at: unixToIso(r.ctime),
          text: cleanText(r.content?.message, 2000),
          raw: { rpid: r.rpid, like: r.like, rcount: r.rcount },
        }),
      ),
    };
  }

  if (action === 'subtitle') {
    if (!bvid || !cid) throw makeEgoError('NOT_FOUND', '未能获取视频 bvid/cid，无法读取字幕');
    const pResp = await page.fetch(
      `https://api.bilibili.com/x/player/wbi/v2?bvid=${bvid}&cid=${cid}`,
      { timeout: 15000 },
    );
    const pData = JSON.parse(pResp.body);
    if (pData.code === -101) throw makeEgoError('NEED_LOGIN', '读取 B 站字幕需要在 Ego 中登录 B 站账号');
    const subs = pData?.data?.subtitle?.subtitles || [];
    if (!subs.length) {
      throw makeEgoError('NOT_FOUND', `该视频暂未提供 CC/AI 字幕 (${bvid})`, '部分视频未开启 AI 字幕或无外挂字幕轨道。');
    }
    const chosen = subs.find((s) => String(s.lan || '').startsWith('zh')) || subs[0];
    let subUrl = String(chosen.subtitle_url || '');
    if (subUrl.startsWith('//')) subUrl = `https:${subUrl}`;
    const subRes = await fetch(subUrl);
    if (!subRes.ok) throw makeEgoError('UPSTREAM_BROKEN', `字幕下载失败 HTTP ${subRes.status}`);
    const subJson = await subRes.json();
    const cues = (subJson.body || []).map((row) => ({
      from: row.from,
      to: row.to,
      content: cleanText(row.content),
    })).filter((c) => c.content);
    return {
      items: [
        makeItem({
          title: stateMeta.title,
          url: `https://www.bilibili.com/video/${bvid}`,
          author: stateMeta.author,
          text: cues.map((c) => c.content).join('\n'),
          raw: {
            bvid,
            cid,
            lan: chosen.lan,
            lan_doc: chosen.lan_doc,
            cues_count: cues.length,
            cues: cues.slice(0, 300),
          },
        }),
      ],
    };
  }

  throw makeEgoError('BAD_INPUT', `bilibili Ego adapter 不支持动作 ${action}`);
});
