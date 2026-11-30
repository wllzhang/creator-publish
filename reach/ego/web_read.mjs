import { cleanText, makeItem } from '../lib/result.mjs';
import { assertPublicHttpUrl } from '../lib/security.mjs';
import { boundedScroll, humanPause, inspectPageGate, makeEgoError, runInEgoTaskSpace } from './_bootstrap.mjs';

await runInEgoTaskSpace(async ({ page, req }) => {
  const { action, params } = req;

  if (action === 'read') {
    const targetUrl = assertPublicHttpUrl(params.url);
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: Math.min(req.timeoutMs || 60000, 45000) });
    await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
    await humanPause(page, 400, 900);

    const gate = await inspectPageGate(page);
    const data = await page.evaluate((maxChars) => {
      const meta = (name) =>
        document.querySelector(`meta[name="${name}"], meta[property="${name}"]`)?.getAttribute('content') || null;
      const root =
        document.querySelector('article') ||
        document.querySelector('main') ||
        document.querySelector('[role="main"]') ||
        document.body;
      const rawText = root?.innerText || document.body?.innerText || '';
      return {
        title: document.title || meta('og:title') || '',
        url: location.href,
        author: meta('author') || meta('article:author'),
        published_at: meta('article:published_time') || meta('publish_time'),
        text: rawText.slice(0, maxChars),
      };
    }, params.max_chars || 18000);

    return {
      items: [
        makeItem({
          title: data.title || gate.title || targetUrl,
          url: data.url || targetUrl,
          author: data.author,
          published_at: data.published_at,
          text: cleanText(data.text, params.max_chars || 18000),
          raw: { via: 'ego_dom' },
        }),
      ],
      meta: { access: { mode: 'ego_authenticated', completeness_verified: true, degraded: false } },
    };
  }

  if (action === 'search') {
    const query = String(params.query || '').trim();
    const limit = Number(params.limit || 8);
    const searchUrl = `https://www.bing.com/search?q=${encodeURIComponent(query)}`;
    await page.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await humanPause(page, 600, 1200);
    await inspectPageGate(page);
    await boundedScroll(page, { steps: 1, deltaY: 500 });

    const rows = await page.evaluate((max) => {
      const out = [];
      for (const li of document.querySelectorAll('li.b_algo')) {
        if (out.length >= max) break;
        const a = li.querySelector('h2 a');
        if (!a) continue;
        const snip = li.querySelector('.b_caption p')?.innerText || li.querySelector('p')?.innerText || '';
        out.push({
          title: a.innerText?.trim() || '',
          url: a.href || '',
          text: snip.trim(),
        });
      }
      return out;
    }, limit);

    if (rows.length === 0) {
      throw makeEgoError('UPSTREAM_BROKEN', 'Ego 网页搜索未解析到结果');
    }
    return {
      items: rows.map((r) => makeItem({ title: r.title, url: r.url, text: r.text })),
      meta: { access: { mode: 'ego_authenticated', completeness_verified: false, degraded: false } },
    };
  }

  throw makeEgoError('BAD_INPUT', `web_read 不支持动作 ${action}`);
});
