/**
 * 拟人随机停顿与兼容层（委托给 CloakBrowser 级行为引擎 human_ego.mjs）。
 */
import {
  getHumanSession,
  randLog,
  sleep,
  splitHumanPhrases,
} from './human_ego.mjs';

export function humanPause(minMs, maxMs, label = '', tag = 'pace') {
  const ms = Math.round(randLog([Math.max(10, minMs), Math.max(minMs + 10, maxMs)]));
  if (label) console.log(`[${tag}] ${label} → ${ms}ms`);
  return sleep(ms);
}

/** Small random offset around a point (pixels). */
export function jitterXY(x, y, radius = 6) {
  const ang = Math.random() * Math.PI * 2;
  const r = Math.random() * radius;
  return {
    x: Math.round(x + Math.cos(ang) * r),
    y: Math.round(y + Math.sin(ang) * r),
  };
}

/**
 * Stateful curved mouse move + realistic press-hold click (isTrusted=true).
 */
export async function humanMouseClick(page, x, y, { radius = 5, tag = 'pace', kind = 'button', preset = 'default' } = {}) {
  const human = getHumanSession(page, { preset, tag });
  await human.clickPoint(x, y, { radius, kind });
}

/**
 * Scroll element into viewport via physical wheel notches, then click near its visual box.
 */
export async function humanClickSelector(page, selector, { radius = 4, tag = 'pace', kind = 'button', preset = 'default' } = {}) {
  const human = getHumanSession(page, { preset, tag });
  const getBox = () =>
    page.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return { x: r.left, y: r.top, width: r.width, height: r.height };
    }, selector);

  const res = await human.clickWithScroll(getBox, { kind, step: `selector:${selector}` });
  if (res.ok) return true;
  await page.click(selector);
  return false;
}

export function splitHumanChunks(text, { min = 4, max = 12 } = {}) {
  return splitHumanPhrases(text, { min, max });
}

export async function humanInsertText(
  page,
  text,
  { tag = 'pace', minChunk = 4, maxChunk = 12, preset = 'default' } = {},
) {
  const human = getHumanSession(page, { preset, tag });
  await human.insertText(text, { minChunk, maxChunk });
}
