import { cleanText, makeItem } from '../lib/result.mjs';
import { humanPause, inspectPageGate, makeEgoError, runInEgoTaskSpace } from './_bootstrap.mjs';

await runInEgoTaskSpace(async ({ page, req }) => {
  const { action, params } = req;

  if (action === 'search') {
    const q = String(params.query || '').trim();
    const limit = Number(params.limit || 10);
    const subPrefix = params.subreddit ? `r/${encodeURIComponent(params.subreddit)}/` : '';
    await page.goto(`https://www.reddit.com/${subPrefix}search/?q=${encodeURIComponent(q)}`, {
      waitUntil: 'domcontentloaded',
      timeout: 35000,
    });
    await humanPause(page, 800, 1400);
    await inspectPageGate(page);
    const rows = await page.evaluate((max) => {
      const out = [];
      for (const el of document.querySelectorAll('shreddit-post, [data-testid="post-title"], a[href*="/comments/"]')) {
        if (out.length >= max) break;
        const title = el.getAttribute('post-title') || el.innerText?.trim() || '';
        const href = el.getAttribute('permalink')
          ? `https://www.reddit.com${el.getAttribute('permalink')}`
          : el.href || '';
        if (!title || !href.includes('/comments/')) continue;
        out.push({ title, url: href });
      }
      return out;
    }, limit);
    return { items: rows.map((r) => makeItem(r)) };
  }

  if (action === 'subreddit') {
    const name = String(params.name || '').replace(/^r\//i, '');
    const sort = params.sort || 'hot';
    const limit = Number(params.limit || 10);
    await page.goto(`https://www.reddit.com/r/${encodeURIComponent(name)}/${sort}/`, {
      waitUntil: 'domcontentloaded',
      timeout: 35000,
    });
    await humanPause(page, 800, 1400);
    await inspectPageGate(page);
    const rows = await page.evaluate((max) => {
      const out = [];
      for (const post of document.querySelectorAll('shreddit-post')) {
        if (out.length >= max) break;
        const title = post.getAttribute('post-title') || '';
        const permalink = post.getAttribute('permalink') || '';
        const author = post.getAttribute('author') || '';
        if (!title) continue;
        out.push({
          title,
          url: permalink ? `https://www.reddit.com${permalink}` : location.href,
          author: author ? `u/${author}` : null,
        });
      }
      return out;
    }, limit);
    return { items: rows.map((r) => makeItem(r)) };
  }

  if (action === 'read') {
    await page.goto(params.url, { waitUntil: 'domcontentloaded', timeout: 35000 });
    await humanPause(page, 800, 1400);
    await inspectPageGate(page);
    const data = await page.evaluate((limit) => {
      const post = document.querySelector('shreddit-post');
      const title = post?.getAttribute('post-title') || document.querySelector('h1')?.innerText?.trim() || document.title;
      const author = post?.getAttribute('author') || '';
      const body =
        document.querySelector('[slot="text-body"]')?.innerText?.trim() ||
        document.querySelector('.md')?.innerText?.trim() ||
        '';
      const comments = [...document.querySelectorAll('shreddit-comment')]
        .slice(0, limit)
        .map((c) => {
          const u = c.getAttribute('author') || 'anon';
          const t = c.querySelector('[slot="comment"]')?.innerText?.trim() || '';
          return t ? `u/${u}: ${t}` : null;
        })
        .filter(Boolean);
      return { title, author, body, comments, url: location.href };
    }, Number(params.limit || 20));
    const text = [cleanText(data.body, 8000), data.comments.length ? `--- COMMENTS ---\n${data.comments.join('\n\n')}` : null]
      .filter(Boolean)
      .join('\n\n');
    return {
      items: [makeItem({ title: data.title, url: data.url, author: data.author ? `u/${data.author}` : null, text })],
    };
  }

  throw makeEgoError('BAD_INPUT', `reddit Ego adapter 不支持动作 ${action}`);
});
