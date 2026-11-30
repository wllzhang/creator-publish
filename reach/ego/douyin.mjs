import { cleanText, makeItem } from '../lib/result.mjs';
import { boundedScroll, humanPause, inspectPageGate, makeEgoError, runInEgoTaskSpace } from './_bootstrap.mjs';

async function checkDouyinGate(page) {
  await inspectPageGate(page, { minTextForAuth: 60 });
  const risk = await page.evaluate(() => {
    if (document.querySelector('#captcha_container, .captcha_verify_container, [class*="captcha-verify"]')) {
      return 'CAPTCHA_CONTAINER';
    }
    const txt = document.body?.innerText || '';
    if (txt.includes('拖动滑块') || txt.includes('完成拼图') || txt.includes('验证失败')) {
      return 'SLIDER_CAPTCHA';
    }
    return null;
  });
  if (risk) {
    throw makeEgoError(
      'PLATFORM_BLOCKED',
      `抖音触发验证码或滑块风控 (${risk})`,
      '已按零绕过规则立即熔断，请到本机 Ego Lite 对应 Profile 中手动通过验证后再试。',
    );
  }
}

await runInEgoTaskSpace(async ({ page, req }) => {
  const { action, params } = req;

  if (action === 'search') {
    const q = String(params.query || '').trim();
    const limit = Number(params.limit || 10);
    await page.goto(`https://www.douyin.com/search/${encodeURIComponent(q)}?type=video`, {
      waitUntil: 'domcontentloaded',
      timeout: 35000,
    });
    await page.waitForSelector('a[href*="/video/"]', { timeout: 15000 }).catch(() => {});
    await humanPause(page, 1500, 2200);
    await checkDouyinGate(page);
    if (limit > 8) await boundedScroll(page, { steps: 2, deltaY: 900 });

    const rows = await page.evaluate((max) => {
      const out = [];
      const seen = new Set();
      for (const a of document.querySelectorAll('a[href*="/video/"]')) {
        if (out.length >= max) break;
        const href = (a.href || '').split('?')[0];
        if (!href || seen.has(href)) continue;
        seen.add(href);
        const card = a.closest('li, [class*="search-result-card"], div') || a;
        const text = card.innerText?.replace(/\s+/g, ' ').trim() || '';
        if (!text) continue;
        out.push({ title: text.slice(0, 80), url: href, text });
      }
      return out;
    }, limit);

    if (!rows.length) throw makeEgoError('UPSTREAM_BROKEN', '抖音搜索页未提取到视频结果（可能需要登录或触发风控）');
    return { items: rows.map((r) => makeItem({ ...r, text: cleanText(r.text, 600) })) };
  }

  await page.goto(params.url, { waitUntil: 'domcontentloaded', timeout: 35000 });
  await page.waitForSelector('[data-e2e="video-desc"], [data-e2e="comment-list"], h1', { timeout: 12000 }).catch(() => {});
  await humanPause(page, 900, 1500);
  await checkDouyinGate(page);

  if (action === 'read') {
    const data = await page.evaluate(() => {
      const desc =
        document.querySelector('[data-e2e="video-desc"]')?.innerText?.trim() ||
        document.querySelector('h1')?.innerText?.trim() ||
        document.title ||
        '';
      const author =
        document.querySelector('[data-e2e="video-author-name"], [data-e2e="user-info"] a, .account-name')
          ?.innerText?.trim() || '';
      const publishTime = document.querySelector('[data-e2e="video-publish-time"]')?.innerText?.trim() || null;
      const likes = document.querySelector('[data-e2e="video-player-digg"]')?.innerText?.trim() || null;
      const comments = document.querySelector('[data-e2e="video-player-comment"]')?.innerText?.trim() || null;
      return { url: location.href, desc, author, publishTime, likes, comments };
    });
    return {
      items: [
        makeItem({
          title: data.desc.slice(0, 80) || data.url,
          url: data.url,
          author: data.author,
          published_at: data.publishTime,
          text: cleanText(data.desc, 4000),
          raw: { likes: data.likes, comments: data.comments },
        }),
      ],
    };
  }

  if (action === 'comments') {
    const limit = Number(params.limit || 20);
    await page.waitForSelector('[data-e2e="comment-item"]', { timeout: 10000 }).catch(() => {});
    if (limit > 8) await boundedScroll(page, { steps: 3, deltaY: 700 });
    const rows = await page.evaluate((max) => {
      const out = [];
      for (const el of document.querySelectorAll('[data-e2e="comment-item"]')) {
        if (out.length >= max) break;
        const lines = (el.innerText || '').split('\n').map((s) => s.trim()).filter(Boolean);
        if (lines.length === 0) continue;
        const author = lines[0] || '';
        const text = lines.slice(1).join(' ');
        out.push({ author, text, url: location.href });
      }
      return out;
    }, limit);
    return {
      items: rows.map((r) => makeItem({ title: `评论 @${r.author}`, url: r.url, author: r.author, text: cleanText(r.text, 1500) })),
      meta: { access: { mode: 'ego_authenticated', completeness_verified: false, degraded: false } },
    };
  }

  throw makeEgoError('BAD_INPUT', `douyin Ego adapter 不支持动作 ${action}`);
});
