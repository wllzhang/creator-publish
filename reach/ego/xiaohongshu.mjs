import { cleanText, makeItem, unixToIso } from '../lib/result.mjs';
import { boundedScroll, humanPause, inspectPageGate, makeEgoError, runInEgoTaskSpace } from './_bootstrap.mjs';

await runInEgoTaskSpace(async ({ page, req }) => {
  const { action, params } = req;

  if (action === 'search') {
    const q = String(params.query || '').trim();
    const limit = Number(params.limit || 10);
    const searchUrl = `https://www.xiaohongshu.com/search_result?keyword=${encodeURIComponent(q)}&source=web_search_result_notes`;
    await page.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 35000 });
    await page.waitForSelector('section.note-item, .feeds-container a', { timeout: 12000 }).catch(() => {});
    await humanPause(page, 800, 1500);
    await inspectPageGate(page, { loginUrlHints: ['login'], minTextForAuth: 120 });

    if (limit > 8) {
      await boundedScroll(page, { steps: 2, deltaY: 850, minWaitMs: 700, maxWaitMs: 1300 });
    }

    const rows = await page.evaluate((max) => {
      const out = [];
      const seen = new Set();
      const cards = document.querySelectorAll('section.note-item, .note-item');
      for (const card of cards) {
        if (out.length >= max) break;
        const linkEl =
          card.querySelector('a.cover[href]') ||
          card.querySelector('a[href*="/search_result/"]') ||
          card.querySelector('a[href*="/explore/"]');
        const href = linkEl?.href || '';
        if (!href || seen.has(href)) continue;
        seen.add(href);
        const title =
          card.querySelector('.title span, .title')?.textContent?.trim() ||
          card.querySelector('a.title')?.textContent?.trim() ||
          '';
        const author = card.querySelector('.author-wrapper .name, .author .name, .name')?.textContent?.trim() || '';
        const likes = card.querySelector('.like-wrapper .count, .count')?.textContent?.trim() || '';
        out.push({ title, url: href, author, likes });
      }
      return out;
    }, limit);

    if (rows.length === 0) {
      throw makeEgoError('UPSTREAM_BROKEN', '小红书搜索页未提取到笔记，可能需要重新登录或页面改版');
    }

    return {
      items: rows.map((r) =>
        makeItem({
          title: r.title || r.url,
          url: r.url,
          author: r.author,
          text: r.likes ? `点赞: ${r.likes}` : null,
          raw: { likes: r.likes || null },
        }),
      ),
    };
  }

  const targetUrl = String(params.target || '').trim();
  await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 35000 });
  await page.waitForSelector('#detail-title, #detail-desc, .note-content', { timeout: 12000 }).catch(() => {});
  await humanPause(page, 700, 1400);
  await inspectPageGate(page, { loginUrlHints: ['login'], minTextForAuth: 80 });

  if (action === 'read') {
    const note = await page.evaluate(() => {
      const state = window.__INITIAL_STATE__;
      let detail = null;
      const detailMap = state?.note?.noteDetailMap;
      if (detailMap && typeof detailMap === 'object') {
        const first = Object.values(detailMap).find((v) => v && v.note);
        if (first?.note) detail = first.note;
      }
      const domTitle = document.querySelector('#detail-title, .note-content .title')?.textContent?.trim() || '';
      const domDesc = document.querySelector('#detail-desc, .note-content .desc')?.textContent?.trim() || '';
      const domAuthor = document.querySelector('.author-container .username, .user-name, .author .name')?.textContent?.trim() || '';
      const domDate = document.querySelector('.bottom-container .date, .date')?.textContent?.trim() || '';

      if (detail) {
        const tags = (detail.tagList || []).map((t) => `#${t.name}`).join(' ');
        const images = (detail.imageList || []).map((img) => img.urlDefault || img.url).filter(Boolean);
        return {
          url: location.href,
          title: detail.title || domTitle,
          desc: [detail.desc || domDesc, tags].filter(Boolean).join('\n\n'),
          author: detail.user?.nickname || domAuthor,
          time: detail.time || null,
          domDate,
          ipLocation: detail.ipLocation || null,
          interactInfo: detail.interactInfo || null,
          images,
        };
      }
      return {
        url: location.href,
        title: domTitle || document.title,
        desc: domDesc || document.body?.innerText?.slice(0, 4000) || '',
        author: domAuthor,
        time: null,
        domDate,
        ipLocation: null,
        interactInfo: null,
        images: [],
      };
    });

    return {
      items: [
        makeItem({
          title: note.title || note.url,
          url: note.url,
          author: note.author,
          published_at: unixToIso(note.time) || note.domDate || null,
          text: cleanText(note.desc, 12_000),
          raw: {
            ip_location: note.ipLocation,
            interact_info: note.interactInfo,
            images_count: note.images.length,
            images: note.images.slice(0, 20),
          },
        }),
      ],
    };
  }

  if (action === 'comments') {
    const limit = Number(params.limit || 20);
    await page.waitForSelector('.comment-item, .parent-comment', { timeout: 10000 }).catch(() => {});
    if (limit > 10) {
      await boundedScroll(page, { steps: 3, deltaY: 650, minWaitMs: 600, maxWaitMs: 1100 });
    }
    const comments = await page.evaluate((max) => {
      const out = [];
      const nodes = document.querySelectorAll('.parent-comment, .comment-item');
      const seen = new Set();
      for (const el of nodes) {
        if (out.length >= max) break;
        const author = el.querySelector('.author-wrapper .name, .name')?.textContent?.trim() || '';
        const content = el.querySelector('.content .note-text, .content')?.textContent?.trim() || '';
        const date = el.querySelector('.info .date, .date')?.textContent?.trim() || '';
        const like = el.querySelector('.like .count, .like-wrapper .count')?.textContent?.trim() || '';
        if (!content) continue;
        const key = `${author}::${content}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ author, content, date, like, url: location.href });
      }
      return out;
    }, limit);

    return {
      items: comments.map((c) =>
        makeItem({
          title: `评论 @${c.author || '用户'}`,
          url: c.url,
          author: c.author,
          published_at: c.date || null,
          text: cleanText(c.content, 2000),
          raw: { like: c.like || null },
        }),
      ),
      meta: { access: { mode: 'ego_authenticated', completeness_verified: false, degraded: false } },
    };
  }

  throw makeEgoError('BAD_INPUT', `xiaohongshu Ego adapter 不支持动作 ${action}`);
});
