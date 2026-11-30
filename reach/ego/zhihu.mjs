import { stripHtmlTags } from '../lib/public_web.mjs';
import { cleanText, makeItem, unixToIso } from '../lib/result.mjs';
import { boundedScroll, humanPause, inspectPageGate, makeEgoError, runInEgoTaskSpace } from './_bootstrap.mjs';

async function checkZhihuGate(page) {
  await inspectPageGate(page, { loginUrlHints: ['/signin'], minTextForAuth: 120 });
  const blocked = await page.evaluate(() => {
    const txt = document.body?.innerText || '';
    if (document.querySelector('.SignFlow-submitButton') && txt.length < 600) return 'NEED_LOGIN';
    if (txt.includes('您当前请求存在异常') || txt.includes('40362')) return 'PLATFORM_BLOCKED';
    return null;
  });
  if (blocked === 'NEED_LOGIN') {
    throw makeEgoError('NEED_LOGIN', '知乎弹出登录拦截，请在本机 Ego Lite 对应 Profile 中登录知乎后重试');
  }
  if (blocked === 'PLATFORM_BLOCKED') {
    throw makeEgoError('PLATFORM_BLOCKED', '知乎触发安全校验 (40362/环境异常)');
  }
}

await runInEgoTaskSpace(async ({ page, req }) => {
  const { action, params } = req;

  if (action === 'search') {
    const q = String(params.query || '').trim();
    const limit = Number(params.limit || 10);
    await page.goto(`https://www.zhihu.com/search?type=content&q=${encodeURIComponent(q)}`, {
      waitUntil: 'domcontentloaded',
      timeout: 35000,
    });
    await page.waitForSelector('.SearchResult-Card, .List-item', { timeout: 12000 }).catch(() => {});
    await humanPause(page, 700, 1400);
    await checkZhihuGate(page);
    if (limit > 8) await boundedScroll(page, { steps: 2, deltaY: 900 });

    const rows = await page.evaluate((max) => {
      const out = [];
      for (const card of document.querySelectorAll('.SearchResult-Card, .List-item')) {
        if (out.length >= max) break;
        const a = card.querySelector('h2 a, .ContentItem-title a');
        if (!a) continue;
        const text = card.querySelector('.RichContent-inner, .CopyrightRichText-richText')?.innerText?.trim() || '';
        const author = card.querySelector('.AuthorInfo-name')?.innerText?.trim() || '';
        out.push({ title: a.innerText?.trim() || '', url: a.href || '', author, text });
      }
      return out;
    }, limit);
    if (!rows.length) throw makeEgoError('UPSTREAM_BROKEN', '知乎搜索未解析到内容');
    return { items: rows.map((r) => makeItem({ ...r, text: cleanText(r.text, 1500) })) };
  }

  if (action === 'read') {
    await page.goto(params.url, { waitUntil: 'domcontentloaded', timeout: 35000 });
    await page.waitForSelector('.Post-RichText, .RichContent-inner, .QuestionHeader-title', { timeout: 12000 }).catch(() => {});
    await humanPause(page, 700, 1400);
    await checkZhihuGate(page);

    const data = await page.evaluate(() => {
      const title =
        document.querySelector('.Post-Title, .QuestionHeader-title')?.innerText?.trim() || document.title || '';
      const author =
        document.querySelector('.AuthorInfo-name, .UserLink-link')?.innerText?.trim() || '';
      const time =
        document.querySelector('.ContentItem-time, .Post-time')?.innerText?.trim() || null;
      const body =
        document.querySelector('.Post-RichText, .AnswerCard .RichContent-inner, .RichContent-inner')?.innerText?.trim() ||
        document.querySelector('.QuestionRichText')?.innerText?.trim() ||
        document.body?.innerText?.slice(0, 8000) ||
        '';
      return { title, author, time, body, url: location.href };
    });

    return {
      items: [
        makeItem({
          title: data.title,
          url: data.url,
          author: data.author,
          published_at: data.time,
          text: cleanText(data.body, 18_000),
        }),
      ],
    };
  }

  if (action === 'answers') {
    const raw = String(params.target || '').trim();
    const qid = /^\d+$/.test(raw) ? raw : raw.match(/\/question\/(\d+)/)?.[1];
    if (!qid) throw makeEgoError('BAD_INPUT', '无效的知乎问题 ID');
    const limit = Number(params.limit || 10);

    await page.goto(`https://www.zhihu.com/question/${qid}`, { waitUntil: 'domcontentloaded', timeout: 35000 });
    await page.waitForSelector('.QuestionHeader-title, .AnswerItem', { timeout: 12000 }).catch(() => {});
    await humanPause(page, 700, 1300);
    await checkZhihuGate(page);

    try {
      const apiUrl = `https://www.zhihu.com/api/v4/questions/${qid}/answers?include=data[*].content,voteup_count,comment_count&limit=${limit}&offset=0&sort_by=default`;
      const resp = await page.fetch(apiUrl, { timeout: 15000 });
      if (resp.ok) {
        const json = JSON.parse(resp.body);
        const rows = Array.isArray(json?.data) ? json.data : [];
        if (rows.length > 0) {
          return {
            items: rows.slice(0, limit).map((ans) =>
              makeItem({
                title: `${ans.question?.title || `Question ${qid}`} — ${ans.author?.name || '匿名用户'}`,
                url: `https://www.zhihu.com/question/${qid}/answer/${ans.id}`,
                author: ans.author?.name || '匿名用户',
                published_at: unixToIso(ans.updated_time || ans.created_time),
                text: cleanText(stripHtmlTags(ans.content || ''), 8000),
                raw: { voteup_count: ans.voteup_count, comment_count: ans.comment_count },
              }),
            ),
          };
        }
      }
    } catch {
      /* fall through to DOM extraction */
    }

    if (limit > 3) await boundedScroll(page, { steps: 2, deltaY: 950 });
    const domRows = await page.evaluate((max) => {
      const qTitle = document.querySelector('.QuestionHeader-title')?.innerText?.trim() || document.title;
      const out = [];
      for (const item of document.querySelectorAll('.AnswerItem')) {
        if (out.length >= max) break;
        const author = item.querySelector('.AuthorInfo-name')?.innerText?.trim() || '匿名用户';
        const text = item.querySelector('.RichContent-inner')?.innerText?.trim() || '';
        const link = item.querySelector('meta[itemprop="url"]')?.getAttribute('content') || location.href;
        if (!text) continue;
        out.push({ title: `${qTitle} — ${author}`, url: link, author, text });
      }
      return out;
    }, limit);
    return { items: domRows.map((r) => makeItem({ ...r, text: cleanText(r.text, 8000) })) };
  }

  throw makeEgoError('BAD_INPUT', `zhihu Ego adapter 不支持动作 ${action}`);
});
