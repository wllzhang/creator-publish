import { cleanText, makeItem } from '../lib/result.mjs';
import { boundedScroll, humanPause, inspectPageGate, makeEgoError, runInEgoTaskSpace } from './_bootstrap.mjs';

async function checkXGate(page) {
  await inspectPageGate(page, { loginUrlHints: ['/i/flow/login', 'login.x.com'], minTextForAuth: 100 });
  const rateMsg = await page.evaluate(() => {
    const txt = (document.body?.innerText || '').toLowerCase();
    if (txt.includes('rate limit exceeded') || txt.includes('something went wrong. try reloading')) {
      return txt.slice(0, 300);
    }
    if (document.querySelector('[data-testid="loginButton"], a[href="/i/flow/login"]') && !document.querySelector('article[data-testid="tweet"]')) {
      return 'NEED_LOGIN_OVERLAY';
    }
    return null;
  });
  if (rateMsg === 'NEED_LOGIN_OVERLAY') {
    throw makeEgoError('NEED_LOGIN', 'X/Twitter 当前 Profile 未登录或登录弹窗阻挡', '请在本机 Ego Lite 对应 Profile 中登录 x.com 后重试。');
  }
  if (rateMsg && rateMsg.includes('rate limit')) {
    throw makeEgoError('RATE_LIMITED', 'X/Twitter 提示 Rate limit exceeded');
  }
}

async function extractTweetsFromDom(page, max) {
  return page.evaluate((limit) => {
    const out = [];
    const seen = new Set();
    for (const art of document.querySelectorAll('article[data-testid="tweet"]')) {
      if (out.length >= limit) break;
      const timeEl = art.querySelector('time');
      const statusLink = timeEl?.closest('a')?.href || art.querySelector('a[href*="/status/"]')?.href || '';
      const key = statusLink || art.innerText.slice(0, 80);
      if (seen.has(key)) continue;
      seen.add(key);
      const userBlock = art.querySelector('[data-testid="User-Name"]')?.innerText || '';
      const userLines = userBlock.split('\n').map((s) => s.trim()).filter(Boolean);
      const authorName = userLines[0] || '';
      const handle = userLines.find((s) => s.startsWith('@')) || '';
      const text = art.querySelector('[data-testid="tweetText"]')?.innerText || '';
      const imgs = [...art.querySelectorAll('[data-testid="tweetPhoto"] img')].map((i) => i.src).filter(Boolean);
      const stats = ['reply', 'retweet', 'like', 'bookmark']
        .map((k) => {
          const val = art.querySelector(`[data-testid="${k}"]`)?.getAttribute('aria-label') || '';
          return val ? `${k}:${val}` : null;
        })
        .filter(Boolean);
      out.push({
        title: `${handle || authorName}: ${text.slice(0, 60)}`,
        url: statusLink,
        author: handle ? `${authorName} (${handle})` : authorName,
        published_at: timeEl?.getAttribute('datetime') || null,
        text,
        raw: { imgs, stats },
      });
    }
    return out;
  }, max);
}

await runInEgoTaskSpace(async ({ page, req }) => {
  const { action, params } = req;

  if (action === 'search') {
    const q = String(params.query || '').trim();
    const limit = Number(params.limit || 10);
    await page.goto(`https://x.com/search?q=${encodeURIComponent(q)}&src=typed_query&f=live`, {
      waitUntil: 'domcontentloaded',
      timeout: 35000,
    });
    await page.waitForSelector('article[data-testid="tweet"]', { timeout: 14000 }).catch(() => {});
    await humanPause(page, 700, 1400);
    await checkXGate(page);
    if (limit > 5) await boundedScroll(page, { steps: 2, deltaY: 900 });
    const rows = await extractTweetsFromDom(page, limit);
    if (!rows.length) throw makeEgoError('UPSTREAM_BROKEN', 'X 搜索页未读取到推文');
    return { items: rows.map((r) => makeItem(r)) };
  }

  if (action === 'profile') {
    const handle = String(params.username || '').replace(/^@/, '').trim();
    const url = `https://x.com/${handle}`;
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 35000 });
    await page.waitForSelector('[data-testid="UserName"]', { timeout: 12000 }).catch(() => {});
    await humanPause(page, 600, 1200);
    await checkXGate(page);
    const prof = await page.evaluate(() => {
      const name = document.querySelector('[data-testid="UserName"]')?.innerText?.replace(/\n+/g, ' ') || '';
      const bio = document.querySelector('[data-testid="UserDescription"]')?.innerText || '';
      const loc = document.querySelector('[data-testid="UserLocation"]')?.innerText || '';
      const join = document.querySelector('[data-testid="UserJoinDate"]')?.innerText || '';
      const followers = document.querySelector('a[href$="/verified_followers"], a[href$="/followers"]')?.innerText || '';
      const following = document.querySelector('a[href$="/following"]')?.innerText || '';
      return { name, bio, loc, join, followers, following, url: location.href };
    });
    return {
      items: [
        makeItem({
          title: prof.name || `@${handle}`,
          url: prof.url || url,
          author: `@${handle}`,
          text: [prof.bio, prof.loc, prof.join, prof.following, prof.followers].filter(Boolean).join('\n'),
          raw: prof,
        }),
      ],
    };
  }

  if (action === 'tweets') {
    const handle = String(params.username || '').replace(/^@/, '').trim();
    const limit = Number(params.limit || 10);
    await page.goto(`https://x.com/${handle}`, { waitUntil: 'domcontentloaded', timeout: 35000 });
    await page.waitForSelector('article[data-testid="tweet"]', { timeout: 14000 }).catch(() => {});
    await humanPause(page, 700, 1300);
    await checkXGate(page);
    if (limit > 5) await boundedScroll(page, { steps: 2, deltaY: 950 });
    const rows = await extractTweetsFromDom(page, limit);
    return { items: rows.map((r) => makeItem(r)) };
  }

  if (action === 'read' || action === 'thread') {
    const raw = String(params.target || '').trim();
    const targetUrl = /^\d+$/.test(raw) ? `https://x.com/i/status/${raw}` : raw;
    const limit = action === 'read' ? 1 : Number(params.limit || 15);
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 35000 });
    await page.waitForSelector('article[data-testid="tweet"]', { timeout: 14000 }).catch(() => {});
    await humanPause(page, 700, 1300);
    await checkXGate(page);
    if (action === 'thread' && limit > 4) {
      await boundedScroll(page, { steps: 2, deltaY: 850 });
    }
    const rows = await extractTweetsFromDom(page, limit);
    if (!rows.length) throw makeEgoError('NOT_FOUND', '未读取到推文正文');
    return {
      items: rows.map((r) => makeItem({ ...r, text: cleanText(r.text, 8000) })),
    };
  }

  throw makeEgoError('BAD_INPUT', `x Ego adapter 不支持动作 ${action}`);
});
