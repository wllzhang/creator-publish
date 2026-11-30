import { stripHtmlTags } from '../lib/public_web.mjs';
import { cleanText, makeItem, unixToIso } from '../lib/result.mjs';
import { humanPause, inspectPageGate, makeEgoError, runInEgoTaskSpace } from './_bootstrap.mjs';

await runInEgoTaskSpace(async ({ page, req }) => {
  const { action, params } = req;

  if (action === 'quote') {
    const sym = String(params.symbol || '').trim().toUpperCase();
    const targetUrl = `https://xueqiu.com/S/${encodeURIComponent(sym)}`;
    await page.goto(targetUrl, {
      waitUntil: 'domcontentloaded',
      timeout: 30000,
    });
    await page.waitForSelector('.stock-current, .stock-name', { timeout: 10000 }).catch(() => {});
    await humanPause(page, 600, 1200);
    await inspectPageGate(page);

    const dom = await page.evaluate(() => {
      const name = document.querySelector('.stock-name')?.innerText?.trim() || '';
      const price = document.querySelector('.stock-current')?.innerText?.trim() || '';
      const change = document.querySelector('.stock-change')?.innerText?.trim() || '';
      const rows = [...document.querySelectorAll('.quote-info td, .quote-info li')]
        .map((el) => el.innerText?.replace(/\s+/g, ' ').trim())
        .filter(Boolean);
      const statusTime = document.querySelector('.quote-time, .stock-time')?.innerText?.trim() || null;
      return { name, price, change, rows, statusTime, url: location.href, title: document.title };
    });

    if (!dom.name && !dom.price) {
      throw makeEgoError('NOT_FOUND', `未在雪球页面找到标的行情: ${sym}`);
    }

    const summary = [
      `现价: ${dom.price || 'N/A'}`,
      `涨跌: ${dom.change || 'N/A'}`,
      dom.statusTime ? `时间: ${dom.statusTime}` : null,
      dom.rows.length ? dom.rows.slice(0, 12).join(' | ') : null,
    ]
      .filter(Boolean)
      .join('\n');

    return {
      items: [
        makeItem({
          title: dom.name || dom.title || sym,
          url: dom.url || targetUrl,
          text: summary,
          raw: {
            symbol: sym,
            price: dom.price,
            change: dom.change,
            metrics: dom.rows.slice(0, 16),
          },
        }),
      ],
    };
  }

  await page.goto('https://xueqiu.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await humanPause(page, 600, 1200);
  await inspectPageGate(page);

  if (action === 'search') {
    const q = String(params.query || '').trim();
    const limit = Number(params.limit || 10);
    const resp = await page.fetch(
      `https://xueqiu.com/query/v1/search/status.json?q=${encodeURIComponent(q)}&count=${limit}&page=1&sortId=1`,
      { timeout: 15000 },
    );
    if (!resp.ok) throw makeEgoError('UPSTREAM_BROKEN', `雪球搜索返回 HTTP ${resp.status}`);
    const data = JSON.parse(resp.body);
    const list = Array.isArray(data?.list) ? data.list : [];
    if (!list.length) {
      throw makeEgoError('NEED_LOGIN', '雪球搜索未返回结果，可能需要登录雪球会话');
    }
    return {
      items: list.slice(0, limit).map((s) =>
        makeItem({
          title: cleanText(s.title || stripHtmlTags(s.text || ''), 80),
          url: s.target ? `https://xueqiu.com${s.target}` : `https://xueqiu.com/statuses/${s.id}`,
          author: s.user?.screen_name || null,
          published_at: unixToIso(s.created_at),
          text: cleanText(stripHtmlTags(s.text || s.description || ''), 3000),
          raw: { id: s.id, like_count: s.like_count, reply_count: s.reply_count },
        }),
      ),
    };
  }

  if (action === 'hot_posts') {
    const limit = Number(params.limit || 10);
    const resp = await page.fetch(
      `https://xueqiu.com/statuses/hot/listV2.json?since_id=-1&max_id=-1&size=${limit}`,
      { timeout: 15000 },
    );
    if (!resp.ok) throw makeEgoError('UPSTREAM_BROKEN', `雪球热帖接口返回 HTTP ${resp.status}`);
    const data = JSON.parse(resp.body);
    const itemsList = data?.items || [];
    if (!itemsList.length) throw makeEgoError('NEED_LOGIN', '雪球热帖需要有效登录态，请在本机 Ego 登录雪球后重试');
    return {
      items: itemsList.slice(0, limit).map((entry) => {
        const st = entry.original_status || entry;
        return makeItem({
          title: cleanText(st.title || stripHtmlTags(st.text || ''), 80),
          url: st.target ? `https://xueqiu.com${st.target}` : 'https://xueqiu.com',
          author: st.user?.screen_name || null,
          published_at: unixToIso(st.created_at),
          text: cleanText(stripHtmlTags(st.text || st.description || ''), 3000),
          raw: { id: st.id, like_count: st.like_count, reply_count: st.reply_count },
        });
      }),
    };
  }

  if (action === 'hot_stocks') {
    const limit = Number(params.limit || 10);
    const rows = await page.evaluate((max) => {
      const out = [];
      const seen = new Set();
      for (const a of document.querySelectorAll('a[href*="/S/"]')) {
        if (out.length >= max) break;
        const href = a.href || '';
        const m = href.match(/\/S\/([A-Za-z0-9._-]+)/);
        if (!m || seen.has(m[1])) continue;
        seen.add(m[1]);
        const rowText = (a.closest('tr, li, div')?.innerText || a.innerText || '').replace(/\s+/g, ' ').trim();
        out.push({ symbol: m[1], title: a.innerText?.trim() || m[1], url: href, text: rowText });
      }
      return out;
    }, limit);
    if (!rows.length) {
      throw makeEgoError('UPSTREAM_BROKEN', '雪球首页未解析到热股列表');
    }
    return {
      items: rows.map((r) => makeItem({ title: `${r.title} (${r.symbol})`, url: r.url, text: r.text, raw: { symbol: r.symbol } })),
    };
  }

  throw makeEgoError('BAD_INPUT', `xueqiu Ego adapter 不支持动作 ${action}`);
});
