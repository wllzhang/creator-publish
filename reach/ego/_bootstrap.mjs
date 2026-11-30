import fs from 'node:fs';
import { cleanInlineText, looksLikeLoginPage, looksLikeRiskBlock } from '../lib/ego_helpers.mjs';

export function makeEgoError(code, message, hint = null) {
  const err = new Error(String(message || code));
  err.reachCode = code;
  err.reachHint = hint;
  return err;
}

export async function humanPause(page, minMs = 450, maxMs = 1100) {
  const ms = Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
  await page.waitForTimeout(ms);
}

export async function boundedScroll(page, { steps = 3, deltaY = 720, minWaitMs = 500, maxWaitMs = 1100 } = {}) {
  for (let i = 0; i < steps; i++) {
    try {
      await page.mouse.wheel(0, deltaY, { label: 'scroll feed content' });
    } catch {
      await page.evaluate((y) => window.scrollBy(0, y), deltaY);
    }
    await humanPause(page, minWaitMs, maxWaitMs);
  }
}

export async function inspectPageGate(page, { loginUrlHints = [], minTextForAuth = 200 } = {}) {
  const info = await page.evaluate(() => ({
    url: location.href,
    title: document.title || '',
    bodyText: (document.body?.innerText || '').slice(0, 6000),
  }));
  const riskKw = looksLikeRiskBlock({ url: info.url, title: info.title, text: info.bodyText });
  if (riskKw) {
    throw makeEgoError(
      'PLATFORM_BLOCKED',
      `页面触发平台安全验证或风控提示 (${riskKw})`,
      '请在本地 Ego Lite 对应 Profile 中手动打开页面确认状态；脚本绝不自动绕过验证码。',
    );
  }
  const lowBody = info.bodyText.toLowerCase();
  if (
    looksLikeLoginPage({ url: info.url, title: info.title, text: info.bodyText }, loginUrlHints) ||
    ((lowBody.includes('扫码登录') || lowBody.includes('登录后查看') || lowBody.includes('登录后即可')) &&
      cleanInlineText(info.bodyText).length < minTextForAuth)
  ) {
    throw makeEgoError(
      'NEED_LOGIN',
      `当前 Profile 未登录或登录已过期 (${info.url})`,
      '请在本机 Ego Lite 对应 Profile 中登录该平台后重试。',
    );
  }
  return info;
}

export async function runInEgoTaskSpace(adapterFn) {
  const reqFile = process.env.EGO_REACH_REQ_FILE;
  const resFile = process.env.EGO_REACH_RES_FILE;
  if (!reqFile || !resFile) {
    throw new Error('Missing EGO_REACH_REQ_FILE or EGO_REACH_RES_FILE');
  }
  const req = JSON.parse(fs.readFileSync(reqFile, 'utf8'));
  const spaceName = `er-${req.channel || 'web'}-${Date.now()}`;
  const createOpts = req.profileId ? { profileId: req.profileId } : undefined;
  const task = await taskSpace(spaceName, createOpts);
  let page = null;
  let payload;
  try {
    page = task.page('p1');
    const out = await adapterFn({ task, page, req });
    payload = {
      ok: true,
      items: Array.isArray(out?.items) ? out.items : [],
      meta: {
        ...(out?.meta || {}),
        profile_id: req.profileId || null,
      },
      error: null,
    };
  } catch (err) {
    const code = err?.reachCode || 'UPSTREAM_BROKEN';
    payload = {
      ok: false,
      items: [],
      meta: { profile_id: req.profileId || null },
      error: {
        code,
        message: String(err?.message || err),
        hint: err?.reachHint || null,
      },
    };
  } finally {
    try {
      const keep = req.keepOpen && page?.label ? [page.label] : [];
      await task.finish({ keep });
    } catch {
      /* ignore cleanup errors if already closed by user */
    }
  }
  fs.writeFileSync(resFile, JSON.stringify(payload), 'utf8');
}
