import { cleanText, makeItem } from '../lib/result.mjs';
import { humanPause, inspectPageGate, makeEgoError, runInEgoTaskSpace } from './_bootstrap.mjs';

await runInEgoTaskSpace(async ({ page, req }) => {
  const { action, params } = req;

  if (action === 'read') {
    await page.goto(params.url, { waitUntil: 'domcontentloaded', timeout: 35000 });
    await page.waitForSelector('#js_content, #activity-name', { timeout: 10000 }).catch(() => {});
    await humanPause(page, 600, 1200);
    await inspectPageGate(page, { minTextForAuth: 60 });

    const data = await page.evaluate(() => {
      const title = document.querySelector('#activity-name')?.innerText?.trim() || document.title || '';
      const author = document.querySelector('#js_name')?.innerText?.trim() || '';
      const published = document.querySelector('#publish_time')?.innerText?.trim() || '';
      const contentEl = document.querySelector('#js_content');
      const text = contentEl?.innerText?.trim() || '';
      const images = [...(contentEl?.querySelectorAll('img') || [])]
        .map((img) => img.getAttribute('data-src') || img.src)
        .filter((s) => s && s.startsWith('http'));
      return { title, author, published, text, images, url: location.href };
    });

    if (!data.text || data.text.length < 20) {
      throw makeEgoError('UPSTREAM_BROKEN', 'Ego 未能提取微信公众号正文内容');
    }

    return {
      items: [
        makeItem({
          title: data.title,
          url: data.url,
          author: data.author,
          published_at: data.published || null,
          text: cleanText(data.text, 25_000),
          raw: { images_count: data.images.length, images: data.images.slice(0, 30) },
        }),
      ],
    };
  }

  if (action === 'search') {
    const q = String(params.query || '').trim();
    const limit = Number(params.limit || 10);
    await page.goto(`https://weixin.sogou.com/weixin?type=2&query=${encodeURIComponent(q)}`, {
      waitUntil: 'domcontentloaded',
      timeout: 30000,
    });
    await humanPause(page, 700, 1300);
    await inspectPageGate(page);
    const rows = await page.evaluate((max) => {
      const out = [];
      for (const li of document.querySelectorAll('.news-list li')) {
        if (out.length >= max) break;
        const a = li.querySelector('h3 a');
        if (!a) continue;
        const snip = li.querySelector('p.txt-info')?.innerText?.trim() || '';
        const account = li.querySelector('.s-p a, .all-time-y2')?.innerText?.trim() || '';
        out.push({ title: a.innerText?.trim() || '', url: a.href || '', author: account, text: snip });
      }
      return out;
    }, limit);
    if (!rows.length) throw makeEgoError('UPSTREAM_BROKEN', '搜狗微信在 Ego 中未解析到文章');
    return { items: rows.map((r) => makeItem(r)) };
  }

  throw makeEgoError('BAD_INPUT', `wechat Ego adapter 不支持动作 ${action}`);
});
