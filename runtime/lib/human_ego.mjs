/**
 * CloakBrowser-inspired behavioral humanization engine adapted for Ego Lite (`ego-browser`).
 *
 * Implements:
 * - Stateful cursor tracking (never teleports from (0,0))
 * - Fitts' Law log-normal stroke duration + cubic Bezier arc + minimum-jerk velocity
 *   + low-frequency hand wobble + overshoot with corrective sub-movement
 * - Native CDP mouse press-hold (`mouse.down -> delay -> mouse.up`, isTrusted=true)
 * - Platform-authentic whole-notch mouse wheel scrolling (Win=100px, Mac=40px, Linux=120px)
 *   with flick bursts, replacing instant `window.scrollTo` / `scrollIntoView`
 * - CHI 2018 keystroke dynamics (log-normal gaps, hand alternation, word-start pauses)
 *   + Chinese phrase-chunk IME input, replacing `HTMLInputElement.prototype.value.set` / `innerHTML`
 * - Zero-DOM-mutation file attachment (read-only selectors or `waitForFileChooser` + real click)
 */

import { pickBestFileInputIndex } from './ego_dom.mjs';

export const HUMAN_PRESETS = {
  default: {
    // Keyboard (CHI 2018 136M Keystrokes inspired)
    typing_delay: 95,
    typing_delay_spread: 45,
    typing_pause_chance: 0.12,
    typing_pause_range: [220, 680],
    key_hold: [45, 130],
    phrase_pause_range: [110, 340],
    punct_pause_range: [280, 680],
    field_switch_delay: [450, 1050],
    // Mouse movement (Fitts' Law, tuned for IPC responsiveness)
    mouse_time_base: 140,
    mouse_time_per_bit: 62,
    mouse_time_spread: 0.28,
    mouse_min_steps: 4,
    mouse_max_steps: 26,
    mouse_wobble_max: 1.6,
    mouse_overshoot_chance: 0.35,
    mouse_overshoot_px: [2, 6],
    // Mouse clicks
    click_aim_delay_input: [55, 135],
    click_aim_delay_button: [75, 185],
    click_hold_input: [40, 95],
    click_hold_button: [55, 145],
    click_input_x_range: [0.08, 0.32],
    // Scroll (whole-notch Chrome physics)
    scroll_notch_px: 0,
    scroll_pause_fast: [28, 72],
    scroll_pause_slow: [85, 210],
    scroll_overshoot_chance: 0.1,
    scroll_settle_delay: [220, 460],
    scroll_target_zone: [0.16, 0.68],
    scroll_pre_move_delay: [80, 220],
    // Initial cursor position (below address bar)
    initial_cursor_x: [380, 720],
    initial_cursor_y: [45, 72],
  },
  careful: {
    typing_delay: 155,
    typing_delay_spread: 68,
    typing_pause_chance: 0.18,
    typing_pause_range: [320, 950],
    key_hold: [60, 165],
    phrase_pause_range: [180, 480],
    punct_pause_range: [420, 980],
    field_switch_delay: [750, 1500],
    mouse_time_base: 200,
    mouse_time_per_bit: 82,
    mouse_time_spread: 0.32,
    mouse_min_steps: 6,
    mouse_max_steps: 38,
    mouse_wobble_max: 1.9,
    mouse_overshoot_chance: 0.4,
    mouse_overshoot_px: [3, 8],
    click_aim_delay_input: [90, 200],
    click_aim_delay_button: [120, 270],
    click_hold_input: [55, 125],
    click_hold_button: [75, 175],
    click_input_x_range: [0.08, 0.30],
    scroll_notch_px: 0,
    scroll_pause_fast: [45, 105],
    scroll_pause_slow: [130, 310],
    scroll_overshoot_chance: 0.14,
    scroll_settle_delay: [320, 680],
    scroll_target_zone: [0.18, 0.66],
    scroll_pre_move_delay: [130, 320],
    initial_cursor_x: [380, 720],
    initial_cursor_y: [45, 72],
  },
};

export function resolveHumanConfig(preset = 'default', overrides = {}) {
  const key = String(preset || 'default').toLowerCase();
  const base = HUMAN_PRESETS[key] || HUMAN_PRESETS.default;
  return { ...base, ...overrides };
}

export function rand(min, max) {
  return min + Math.random() * (max - min);
}

export function randRange([min, max]) {
  return rand(min, max);
}

export function randIntRange([min, max]) {
  return Math.floor(rand(min, max + 1));
}

function randNormal() {
  let u = 0;
  let v = 0;
  while (u === 0) u = Math.random();
  while (v === 0) v = Math.random();
  return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
}

/** Log-normal sample with given median and log-space standard deviation sigma. */
export function randLognormal(median, sigma = 0.3) {
  const safeMedian = Math.max(1, Number(median) || 1);
  const safeSigma = Math.max(0, Number(sigma) || 0);
  if (safeSigma === 0) return safeMedian;
  return safeMedian * Math.exp(safeSigma * randNormal());
}

/** Log-normal sample whose ~5th..95th percentile spans [lo, hi]. */
export function randLog([lo, hi]) {
  const a = Math.max(1, lo);
  const b = Math.max(a + 1, hi);
  const median = Math.sqrt(a * b);
  const sigma = Math.log(b / a) / (2 * 1.645);
  const v = randLognormal(median, sigma);
  return Math.max(a * 0.6, Math.min(b * 1.4, v));
}

export function sleep(ms) {
  const safe = Math.max(0, Math.round(ms));
  return new Promise((r) => setTimeout(r, safe));
}

// ---------------------------------------------------------------------------
// Mouse trajectory math (Bezier + Fitts' Law + minimum-jerk + wobble)
// ---------------------------------------------------------------------------

export const FRAME_MS = 1000 / 60;
const PEAK_RANGE = [0.22, 0.38];

export function bezier(p0, p1, p2, p3, t) {
  const u = 1 - t;
  const uu = u * u;
  const uuu = uu * u;
  const tt = t * t;
  const ttt = tt * t;
  return {
    x: uuu * p0.x + 3 * uu * t * p1.x + 3 * u * tt * p2.x + ttt * p3.x,
    y: uuu * p0.y + 3 * uu * t * p1.y + 3 * u * tt * p2.y + ttt * p3.y,
  };
}

export function randomControlPoints(start, end, curvature = 0.14) {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const dist = Math.hypot(dx, dy);
  const px = -dy / (dist || 1);
  const py = dx / (dist || 1);
  const bias1 = rand(-curvature, curvature) * dist;
  // Most hand arcs bend on one side rather than forming an S-curve.
  const bias2 = Math.random() < 0.8 ? bias1 * rand(0.2, 1.2) : rand(-curvature, curvature) * dist;
  return [
    { x: start.x + dx * 0.25 + px * bias1, y: start.y + dy * 0.25 + py * bias1 },
    { x: start.x + dx * 0.75 + px * bias2, y: start.y + dy * 0.75 + py * bias2 },
  ];
}

function progressCurve(peak) {
  const k = Math.log(0.5) / Math.log(peak);
  return (t) => {
    const u = Math.pow(Math.max(0, Math.min(1, t)), k);
    return u * u * u * (10 - 15 * u + 6 * u * u);
  };
}

export function strokeDuration(dist, cfg) {
  const median = cfg.mouse_time_base + cfg.mouse_time_per_bit * Math.log2(1 + dist / 8);
  return Math.max(FRAME_MS * 2, randLognormal(median, cfg.mouse_time_spread));
}

/**
 * Plan pointer waypoints `[x, y, dtMs]` from (sx, sy) to (ex, ey).
 * Always ends on exact (ex, ey).
 */
export function planStroke(sx, sy, ex, ey, cfg, duration) {
  const dist = Math.hypot(ex - sx, ey - sy);
  if (dist < 0.5) return [];
  const total = duration ?? strokeDuration(dist, cfg);
  const n = Math.max(
    1,
    Math.trunc(
      Math.max(cfg.mouse_min_steps, Math.min(cfg.mouse_max_steps, Math.round(total / (FRAME_MS * 1.25)))),
    ),
  );
  const start = { x: sx, y: sy };
  const end = { x: ex, y: ey };
  const [cp1, cp2] = randomControlPoints(start, end, 0.13);
  const curve = progressCurve(rand(PEAK_RANGE[0], PEAK_RANGE[1]));
  const ux = (ex - sx) / dist;
  const uy = (ey - sy) / dist;
  const amp = Math.min(cfg.mouse_wobble_max, dist * 0.02) * rand(-1, 1);
  const waves = rand(0.5, 1.5);
  const phase = rand(0, Math.PI);
  const out = [];
  let lx = sx;
  let ly = sy;
  let tPrev = 0;

  for (let i = 1; i <= n; i++) {
    const t = Math.min(1, (i + (i < n ? rand(-0.18, 0.18) : 0)) / n);
    let x;
    let y;
    if (i === n) {
      x = Math.round(ex);
      y = Math.round(ey);
      if (Math.abs(x - lx) < 1 && Math.abs(y - ly) < 1) {
        if (!out.length) break;
        const [, , pdt] = out.pop();
        out.push([x, y, Math.max(8, pdt + (t - tPrev) * total)]);
        break;
      }
    } else {
      const p = bezier(start, cp1, cp2, end, curve(t));
      const w = amp * Math.sin(Math.PI * t) * Math.sin(phase + 2 * Math.PI * waves * t);
      x = Math.round(p.x - uy * w);
      y = Math.round(p.y + ux * w);
      if (Math.abs(x - lx) < 1 && Math.abs(y - ly) < 1) continue;
    }
    const dt = Math.max(8, (t - tPrev) * total);
    out.push([x, y, dt]);
    lx = x;
    ly = y;
    tPrev = t;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Wheel physics (whole-notch matching Windows/macOS/Linux Chrome)
// ---------------------------------------------------------------------------

export function notchPxFor(platform = '', cfg = HUMAN_PRESETS.default) {
  if (cfg?.scroll_notch_px && cfg.scroll_notch_px > 0) return cfg.scroll_notch_px;
  const p = String(platform || '').toLowerCase();
  if (p.includes('mac')) return 40;
  if (p.includes('win')) return 100;
  return 120;
}

// ---------------------------------------------------------------------------
// Keyboard timing (CHI 2018 136M Keystrokes inspired)
// ---------------------------------------------------------------------------

const LEFT_HAND = new Set('qwertasdfgzxcvb`12345~!@#$%');

function handOf(ch) {
  const c = String(ch || '').toLowerCase();
  if (!c || c.length !== 1 || c.charCodeAt(0) > 127 || /\s/.test(c)) return null;
  return LEFT_HAND.has(c) ? 'L' : 'R';
}

export function gapFactor(prev, ch) {
  if (!prev) return 1;
  if (prev === ' ') return 1.3;
  if (ch === ' ') return 0.9;
  if (prev.toLowerCase() === ch.toLowerCase()) return 1.05;
  const hp = handOf(prev);
  const hc = handOf(ch);
  if (hp && hc) return hp !== hc ? 0.85 : 1.1;
  return 1;
}

export function keyGap(cfg, prev, ch) {
  const median = Math.max(1, cfg.typing_delay * gapFactor(prev, ch));
  const spread = Math.max(0, cfg.typing_delay_spread);
  const sigma = cfg.typing_delay > 0 ? Math.log1p(spread / cfg.typing_delay) : 0;
  let gap = randLognormal(median, sigma);
  const wordStart = prev === ' ' || prev === '';
  const chance = cfg.typing_pause_chance * (wordStart ? 1 : 0.1);
  if (chance > 0 && Math.random() < chance) gap += randRange(cfg.typing_pause_range);
  return Math.max(18, gap);
}

export function keyHold(cfg) {
  return Math.max(15, Math.round(randLog(cfg.key_hold)));
}

/**
 * Split mixed Chinese/ASCII text into natural IME/phrase chunks while keeping punctuation attached.
 */
export function splitHumanPhrases(text, { min = 3, max = 10 } = {}) {
  const s = String(text || '');
  if (!s) return [];
  if (s.length <= min) return [s];

  const tokens = s.split(/([，。！？；：、,.!?;:\n\r]+|\s+)/).filter((p) => p.length > 0);
  const chunks = [];
  let buf = '';
  const nextLim = () => randIntRange([min, max]);
  let lim = nextLim();

  for (const tok of tokens) {
    if (/^[，。！？；：、,.!?;:]+$/.test(tok)) {
      buf += tok;
      chunks.push(buf);
      buf = '';
      lim = nextLim();
      continue;
    }
    if (tok.length > lim && !buf) {
      // Slice long CJK runs without punctuation into phrase chunks
      let idx = 0;
      while (idx < tok.length) {
        const step = randIntRange([min, max]);
        chunks.push(tok.slice(idx, idx + step));
        idx += step;
      }
      lim = nextLim();
      continue;
    }
    if (!buf || (buf + tok).length <= lim) {
      buf += tok;
      if (buf.length >= lim) {
        chunks.push(buf);
        buf = '';
        lim = nextLim();
      }
    } else {
      chunks.push(buf);
      buf = tok;
      lim = nextLim();
    }
  }
  if (buf) chunks.push(buf);
  return chunks;
}

// ---------------------------------------------------------------------------
// Stateful HumanSession bound to an Ego Lite Page
// ---------------------------------------------------------------------------

const SESSION_MAP = new WeakMap();

export function getHumanSession(page, opts = {}) {
  let existing = SESSION_MAP.get(page);
  if (!existing) {
    existing = createHumanSession(page, opts);
    SESSION_MAP.set(page, existing);
  } else if (opts.telemetry && !existing.telemetry) {
    existing.telemetry = opts.telemetry;
  }
  return existing;
}

export function createHumanSession(page, { preset = 'default', telemetry = null, tag = 'human', overrides = {} } = {}) {
  const cfg = resolveHumanConfig(preset, overrides);
  const state = {
    x: Math.round(randRange(cfg.initial_cursor_x)),
    y: Math.round(randRange(cfg.initial_cursor_y)),
    notchPx: null,
    viewport: null,
  };

  async function pause(minMs, maxMs, label = '') {
    const ms = Math.round(randLog([Math.max(10, minMs), Math.max(minMs + 10, maxMs)]));
    if (label) console.log(`[${tag}] ${label} → ${ms}ms`);
    await sleep(ms);
    return ms;
  }

  async function getViewportAndNotch() {
    const info = await page
      .evaluate(() => ({
        width: window.innerWidth || 1280,
        height: window.innerHeight || 800,
        platform: navigator.platform || '',
      }))
      .catch(() => ({ width: state.viewport?.width || 1280, height: state.viewport?.height || 800, platform: 'Win32' }));
    state.viewport = { width: info.width || 1280, height: info.height || 800 };
    if (!state.notchPx) {
      state.notchPx = notchPxFor(info.platform, cfg);
    }
    return { viewport: state.viewport, notchPx: state.notchPx };
  }

  async function runStroke(pts) {
    for (const [x, y, dt] of pts) {
      const t0 = Date.now();
      await page.mouse.move(x, y);
      state.x = x;
      state.y = y;
      const elapsed = Date.now() - t0;
      if (dt > elapsed + 4) {
        await sleep(dt - elapsed);
      }
    }
  }

  async function moveTo(targetX, targetY) {
    const ex = Math.round(targetX);
    const ey = Math.round(targetY);
    const dist = Math.hypot(ex - state.x, ey - state.y);
    if (dist < 1) return;

    const shouldOvershoot = dist > 60 && Math.random() < cfg.mouse_overshoot_chance;
    if (shouldOvershoot) {
      const ux = (ex - state.x) / dist;
      const uy = (ey - state.y) / dist;
      const miss = Math.min(24, dist * rand(0.02, 0.05) + randRange(cfg.mouse_overshoot_px));
      const perp = rand(-0.35, 0.35) * miss;
      const ox = Math.round(ex + ux * miss - uy * perp);
      const oy = Math.round(ey + uy * miss + ux * perp);
      await runStroke(planStroke(state.x, state.y, ox, oy, cfg));
      await sleep(randRange([28, 75]));
      const corrDur = Math.max(55, randLognormal(115, 0.25));
      await runStroke(planStroke(state.x, state.y, ex, ey, cfg, corrDur));
      return;
    }

    await runStroke(planStroke(state.x, state.y, ex, ey, cfg));
  }

  async function clickPoint(x, y, { radius = 4, kind = 'button', button = 'left', clickCount = 1 } = {}) {
    const ang = Math.random() * Math.PI * 2;
    const r = Math.random() * radius;
    const tx = Math.round(x + Math.cos(ang) * r);
    const ty = Math.round(y + Math.sin(ang) * r);

    await moveTo(tx, ty);
    const aimRange = kind === 'input' ? cfg.click_aim_delay_input : cfg.click_aim_delay_button;
    const holdRange = kind === 'input' ? cfg.click_hold_input : cfg.click_hold_button;
    await sleep(randLog(aimRange));

    if (typeof page.mouse?.down === 'function' && typeof page.mouse?.up === 'function') {
      for (let c = 1; c <= clickCount; c++) {
        await page.mouse.down({ button, clickCount: c });
        await sleep(randLog(holdRange));
        await page.mouse.up({ button, clickCount: c });
        if (c < clickCount) await sleep(randRange([45, 95]));
      }
    } else {
      await page.mouse.click(tx, ty, { button, clickCount, delay: Math.round(randLog(holdRange)) });
    }
    state.x = tx;
    state.y = ty;
  }

  async function clickBox(box, { kind = 'button', button = 'left', clickCount = 1 } = {}) {
    if (!box || box.width <= 0 || box.height <= 0) {
      throw new Error('clickBox requires positive width/height box');
    }
    let tx;
    if (kind === 'input') {
      tx = box.x + box.width * randRange(cfg.click_input_x_range);
    } else {
      tx = box.x + box.width * rand(0.32, 0.68);
    }
    const ty = box.y + box.height * rand(0.32, 0.68);
    await clickPoint(tx, ty, { radius: 2, kind, button, clickCount });
  }

  async function findPrimaryScrollContainerBox() {
    return page
      .evaluate(() => {
        const roots = [document];
        const wj = document.querySelector('wujie-app');
        if (wj?.shadowRoot) roots.push(wj.shadowRoot);
        let best = null;
        let bestScore = 0;
        for (const root of roots) {
          for (const el of Array.from(root.querySelectorAll('div, main, section, article'))) {
            try {
              const st = getComputedStyle(el);
              if (!/(auto|scroll)/.test(st.overflowY)) continue;
              const overflow = el.scrollHeight - el.clientHeight;
              if (overflow < 40 || el.clientHeight < 180) continue;
              const r = el.getBoundingClientRect();
              if (r.width < 220 || r.height < 180) continue;
              const score = r.width * r.height + overflow * 20;
              if (score > bestScore) {
                bestScore = score;
                best = {
                  x: r.left,
                  y: r.top,
                  width: r.width,
                  height: r.height,
                  scrollTop: el.scrollTop,
                  maxScroll: overflow,
                };
              }
            } catch {
              /* ignore */
            }
          }
        }
        return best;
      })
      .catch(() => null);
  }

  async function smoothWheel(deltaY, { axis = 'y', targetBox = null } = {}) {
    const { viewport, notchPx } = await getViewportAndNotch();
    // Ensure mouse sits inside the target scrollable container (or viewport center) before wheeling
    if (targetBox && targetBox.width > 20 && targetBox.height > 20) {
      const left = Math.max(8, targetBox.x);
      const top = Math.max(8, targetBox.y);
      const right = Math.min(viewport.width - 8, targetBox.x + targetBox.width);
      const bottom = Math.min(viewport.height - 8, targetBox.y + targetBox.height);
      const w = Math.max(10, right - left);
      const h = Math.max(10, bottom - top);
      if (
        state.x < left + w * 0.12 ||
        state.x > right - w * 0.12 ||
        state.y < top + h * 0.12 ||
        state.y > bottom - h * 0.12
      ) {
        const sx = Math.round(left + w * rand(0.32, 0.68));
        const sy = Math.round(top + h * rand(0.32, 0.68));
        await moveTo(sx, sy);
        await sleep(randRange(cfg.scroll_pre_move_delay));
      }
    } else if (
      state.x < viewport.width * 0.12 ||
      state.x > viewport.width * 0.88 ||
      state.y < viewport.height * 0.12 ||
      state.y > viewport.height * 0.88
    ) {
      const sx = Math.round(viewport.width * rand(0.32, 0.68));
      const sy = Math.round(viewport.height * rand(0.32, 0.68));
      await moveTo(sx, sy);
      await sleep(randRange(cfg.scroll_pre_move_delay));
    }

    const sign = deltaY >= 0 ? 1 : -1;
    const notches = Math.max(1, Math.round(Math.abs(deltaY) / notchPx));
    let flick = randIntRange([2, 5]);
    for (let i = 0; i < notches; i++) {
      const step = notchPx * sign;
      if (axis === 'x') await page.mouse.wheel(step, 0);
      else await page.mouse.wheel(0, step);
      if (i === notches - 1) break;
      if (--flick <= 0) {
        flick = randIntRange([2, 5]);
        await sleep(randRange(cfg.scroll_pause_slow) + rand(30, 100));
      } else {
        await sleep(randRange(cfg.scroll_pause_fast));
      }
    }
    return notches * notchPx * sign;
  }

  /**
   * Scroll page (or nested scrollable container) via authentic mouse wheel until `getBoxFn()`
   * sits inside comfortable visible zone.
   */
  async function scrollToBox(getBoxFn, { maxAttempts = 14, scrollContainerBox = null } = {}) {
    const { viewport, notchPx } = await getViewportAndNotch();

    let box = await getBoxFn();
    if (!box) return null;

    let activeContainer = scrollContainerBox || box.containerBox || null;
    let triedAutoContainer = Boolean(activeContainer);

    let attempts = 0;
    while (attempts < maxAttempts) {
      const cTop = activeContainer ? Math.max(0, activeContainer.y) : 0;
      const cBot = activeContainer
        ? Math.min(viewport.height, activeContainer.y + activeContainer.height)
        : viewport.height;
      const cHeight = Math.max(80, cBot - cTop);
      const zoneTop = activeContainer ? cTop + cHeight * 0.12 : viewport.height * cfg.scroll_target_zone[0];
      const zoneBottom = activeContainer ? cBot - cHeight * 0.12 : viewport.height * cfg.scroll_target_zone[1];

      const top = box.y;
      const bottom = box.y + box.height;
      const left = box.x;
      const right = box.x + box.width;
      const winScrollX = !activeContainer
        ? await page.evaluate(() => window.scrollX || document.documentElement.scrollLeft || 0).catch(() => 0)
        : 0;
      // Most creator backends have a ~200px fixed left sidebar; if the window was scrolled
      // horizontally right, elements at x < 240 are occluded under that sidebar until we scroll left!
      const occludedByLeftSidebar = !activeContainer && winScrollX > 8 && left < 240;
      const visLeft = Math.max(occludedByLeftSidebar ? 240 : 4, left);
      const visRight = Math.min(viewport.width - 4, right);
      const visW = Math.max(0, visRight - visLeft);
      const inVert = top >= zoneTop && bottom <= zoneBottom;
      // Wide inputs/fields may overhang a narrow window slightly while >70% is comfortably visible;
      // narrow/medium controls (like modal confirm buttons) still require full horizontal visibility.
      const wideEnoughVisible =
        !occludedByLeftSidebar && box.width > viewport.width * 0.45 && visW >= Math.min(box.width * 0.7, 160);
      const inHoriz = !occludedByLeftSidebar && ((left >= 4 && right <= viewport.width - 4) || wideEnoughVisible);
      if (inVert && inHoriz) {
        return box;
      }
      if (!inHoriz) {
        const horizDelta = occludedByLeftSidebar
          ? -Math.max(notchPx, Math.min(winScrollX, 280 - left))
          : right > viewport.width - 4
            ? right - viewport.width * 0.72
            : left - viewport.width * 0.28;
        await smoothWheel(horizDelta, { axis: 'x', targetBox: activeContainer });
        await sleep(randRange(cfg.scroll_settle_delay));
      }
      if (!inVert) {
        const center = top + box.height / 2;
        const targetCenter = cTop + cHeight * rand(0.38, 0.56);
        const rawDelta = center - targetCenter;
        const clampedDelta =
          Math.sign(rawDelta) * Math.min(Math.abs(rawDelta), Math.max(notchPx * 6, cHeight * 0.8));
        await smoothWheel(clampedDelta, { targetBox: activeContainer });
        await sleep(randRange(cfg.scroll_settle_delay));
      }

      const nextBox = await getBoxFn();
      if (!nextBox) return null;
      if (nextBox.containerBox && !scrollContainerBox) {
        activeContainer = nextBox.containerBox;
      }
      if (Math.abs(nextBox.y - box.y) < 2 && Math.abs(nextBox.x - box.x) < 2) {
        // If window wheel didn't move the element, auto-probe for an inner scrollable container once!
        if (!triedAutoContainer) {
          triedAutoContainer = true;
          const probed = await findPrimaryScrollContainerBox();
          if (probed) {
            activeContainer = probed;
            box = nextBox;
            attempts++;
            continue;
          }
        }
        box = nextBox;
        break;
      }
      box = nextBox;
      attempts++;
    }

    // Small overshoot realism if we scrolled significantly
    if (attempts >= 2 && Math.random() < cfg.scroll_overshoot_chance) {
      await smoothWheel(-notchPx, { targetBox: activeContainer });
      await sleep(randRange([120, 260]));
      await smoothWheel(notchPx, { targetBox: activeContainer });
      await sleep(randRange([140, 280]));
      box = (await getBoxFn()) || box;
    }

    return box;
  }

  async function scrollToTop({ maxFlicks = 16, containerBox = null } = {}) {
    let targetBox = containerBox;
    let prevPos = -1;
    for (let i = 0; i < maxFlicks; i++) {
      const winY = await page
        .evaluate(() => window.scrollY || document.documentElement.scrollTop || 0)
        .catch(() => 0);
      let inner = null;
      if (winY <= 8) {
        inner = await findPrimaryScrollContainerBox();
        if (!inner || inner.scrollTop <= 8) break;
        targetBox = targetBox || inner;
      }
      const curPos = winY > 8 ? winY : inner?.scrollTop || 0;
      if (curPos <= 8 || curPos === prevPos) break;
      prevPos = curPos;
      await smoothWheel(-Math.min(curPos, 600), { targetBox: winY > 8 ? null : targetBox });
      await sleep(randRange([100, 220]));
    }
    const winX = await page.evaluate(() => window.scrollX || document.documentElement.scrollLeft || 0).catch(() => 0);
    if (winX > 8) {
      await smoothWheel(-winX, { axis: 'x', targetBox: null });
      await sleep(randRange([100, 220]));
    }
  }

  async function scrollToBottom({ maxFlicks = 14, containerBox = null } = {}) {
    let targetBox = containerBox;
    let prevPos = -1;
    for (let i = 0; i < maxFlicks; i++) {
      const st = await page
        .evaluate(() => ({
          y: window.scrollY || document.documentElement.scrollTop || 0,
          maxY: Math.max(
            0,
            (document.documentElement.scrollHeight || document.body.scrollHeight || 0) - window.innerHeight,
          ),
        }))
        .catch(() => ({ y: 0, maxY: 0 }));

      const inner = await findPrimaryScrollContainerBox();
      // Prefer the inner container if it has substantially more scroll range than window
      const useInner = Boolean(inner && (st.maxY < 80 || inner.maxScroll > st.maxY + 120));
      let curPos = st.y;
      let rem = st.maxY - st.y;
      if (useInner) {
        targetBox = targetBox || inner;
        curPos = inner.scrollTop;
        rem = inner.maxScroll - inner.scrollTop;
      }
      if (rem <= 12 || curPos === prevPos) break;
      prevPos = curPos;
      await smoothWheel(Math.min(rem, 600), { targetBox: useInner ? targetBox : null });
      await sleep(randRange([110, 240]));
    }
  }

  async function clickWithScroll(
    getBoxFn,
    { kind = 'button', step = 'click', fallbackFn = null, scrollContainerBox = null } = {},
  ) {
    const box = await scrollToBox(getBoxFn, { scrollContainerBox });
    const { viewport } = await getViewportAndNotch();
    if (box && box.width > 0 && box.height > 0) {
      const visLeft = Math.max(4, box.x);
      const visRight = Math.min(viewport.width - 4, box.x + box.width);
      const visTop = Math.max(4, box.y);
      const visBottom = Math.min(viewport.height - 4, box.y + box.height);
      const visW = visRight - visLeft;
      const visH = visBottom - visTop;
      const minW = Math.min(18, box.width * 0.55);
      const minH = Math.min(14, box.height * 0.55);
      if (visW >= minW && visH >= minH) {
        const clippedBox = { x: visLeft, y: visTop, width: visW, height: visH };
        await clickBox(clippedBox, { kind });
        return { ok: true, via: 'human_mouse', box: clippedBox };
      }
    }
    if (typeof fallbackFn === 'function') {
      telemetry?.recordFallback({
        code: 'FALLBACK_DOM_CLICK',
        severity: 'high',
        step,
        message: `步骤「${step}」未能通过视口坐标完成原生拟人点击，已降级为 DOM click（isTrusted=false）`,
        recommendation: '建议保持 Ego Lite 窗口可见且不要被遮挡，或检查对应平台控件是否改版进入不可达容器',
      });
      const res = await fallbackFn();
      return { ok: Boolean(res), via: 'fallback_dom_click', result: res };
    }
    return { ok: false, via: 'not_found' };
  }

  async function pressKey(key) {
    const hold = keyHold(cfg);
    if (typeof page.keyboard?.press === 'function') {
      await page.keyboard.press(key, { delay: hold });
    } else {
      await page.keyboard.down(key);
      await sleep(hold);
      await page.keyboard.up(key);
    }
  }

  async function typeAscii(text) {
    const str = String(text || '');
    let prev = '';
    for (const ch of str) {
      if (prev) await sleep(keyGap(cfg, prev, ch));
      if (/^[\x20-\x7e]$/.test(ch)) {
        await page.keyboard.type(ch, { delay: keyHold(cfg) });
      } else {
        await page.keyboard.insertText(ch);
      }
      prev = ch;
    }
  }

  async function insertText(text, { minChunk = 3, maxChunk = 10 } = {}) {
    const s = String(text || '');
    if (!s) return;
    // Pure short ASCII (e.g. hashtags/dates/English tags): use true per-key timing
    if (/^[\x20-\x7e]{1,28}$/.test(s)) {
      await typeAscii(s);
      return;
    }
    const chunks = splitHumanPhrases(s, { min: minChunk, max: maxChunk });
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      if (chunk === '\n' || chunk === '\r\n') {
        await pressKey('Enter');
      } else {
        await page.keyboard.insertText(chunk);
      }
      if (i < chunks.length - 1) {
        const endsPunct = /[，。！？；：、,.!?;:]$/.test(chunk);
        await sleep(randLog(endsPunct ? cfg.punct_pause_range : cfg.phrase_pause_range));
      }
    }
  }

  async function clearFocused() {
    await page.keyboard.press('Control+a');
    await sleep(randRange([90, 190]));
    await pressKey('Backspace');
    await sleep(randRange([120, 260]));
  }

  /**
   * Humanized fill for <input> / <textarea> without touching HTMLInputElement.prototype.value.
   */
  async function fillInput(getBoxFn, value, { clearFirst = true, step = 'fillInput', readBackFn = null } = {}) {
    const clicked = await clickWithScroll(getBoxFn, { kind: 'input', step });
    if (!clicked.ok) return { ok: false, reason: 'input_not_found' };
    await sleep(randRange([120, 260]));
    if (clearFirst) {
      await clearFocused();
    }
    if (value) {
      await insertText(String(value));
      await sleep(randRange([180, 360]));
    }
    if (typeof readBackFn === 'function') {
      const actual = await readBackFn();
      return { ok: true, actual };
    }
    return { ok: true };
  }

  /**
   * Humanized fill for rich-text editors (ProseMirror / TipTap / Draft.js / contenteditable)
   * without overwriting `innerHTML`.
   */
  async function fillRichText(getBoxFn, text, { clearFirst = true, step = 'fillRichText' } = {}) {
    const clicked = await clickWithScroll(getBoxFn, { kind: 'input', step });
    if (!clicked.ok) return { ok: false, reason: 'editor_not_found' };
    await sleep(randRange([150, 300]));
    if (clearFirst) {
      await clearFocused();
    }
    const clean = String(text || '').replace(/\r\n/g, '\n').trim();
    if (!clean) return { ok: true };
    const lines = clean.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (lines[i]) {
        await insertText(lines[i]);
      }
      if (i < lines.length - 1) {
        await sleep(randRange([140, 300]));
        await pressKey('Enter');
        await sleep(randRange([140, 320]));
      }
    }
    return { ok: true };
  }

  /**
   * Zero-DOM-mutation file upload:
   * 1) If a read-only CSS selector resolves `<input type="file">`, inspect visibility/disabled state across
   *    all matches (disambiguating `1 visible, 1 hidden` duplicates after reload) and attach directly.
   * 2) Otherwise intercept file chooser via CDP and perform a real humanized click on the upload area/button.
   * 3) Multi-match fallback uses `locator.nth(bestIdx)` or read-only CDP `DOM.setFileInputFiles` (never throws
   *    strict-mode `ElementResolutionError` and never mutates DOM ids).
   */
  async function attachFiles({
    files,
    readOnlyInputSelectors = [],
    getUploadTriggerBox = null,
    step = 'attachFiles',
    chooserTimeoutMs = 15_000,
  }) {
    const inspectMatches = (sel) =>
      page
        .evaluate((s) => {
          const isDocRoot = (node) =>
            node === document.documentElement ||
            node === document.body ||
            (typeof node?.tagName === 'string' && /^(HTML|BODY)$/i.test(node.tagName));
          const isZeroOpacity = (st) => {
            const raw = st?.opacity;
            if (raw == null) return false;
            const trimmed = String(raw).trim();
            if (!trimmed) return false;
            const num = Number(trimmed);
            return Number.isFinite(num) && num <= 0;
          };
          const isOverflowClipped = (st) =>
            /(hidden|clip)/i.test(String(st?.overflow || '')) ||
            /(hidden|clip)/i.test(String(st?.overflowX || '')) ||
            /(hidden|clip)/i.test(String(st?.overflowY || ''));
          const isCssClipZero = (st) => {
            const clip = String(st?.clip || '').trim();
            if (/^rect\(\s*0(?:px)?\s*,\s*0(?:px)?\s*,\s*0(?:px)?\s*,\s*0(?:px)?\s*\)$/i.test(clip)) return true;
            const clipPath = String(st?.clipPath || '').trim();
            if (/^inset\(\s*(?:50|100)%/i.test(clipPath)) return true;
            return false;
          };
          const isCollapsedClipped = (node, st) => {
            if (!isOverflowClipped(st)) return false;
            const cr = node.getBoundingClientRect();
            return cr.width <= 2 || cr.height <= 2;
          };
          const isElVisible = (el, checkSelfContainer = false) => {
            if (!el) return false;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return false;
            for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
              const st = window.getComputedStyle(cur);
              if (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse') {
                return false;
              }
              const checkContainer = cur !== el || checkSelfContainer;
              if (checkContainer && !isDocRoot(cur)) {
                if (isZeroOpacity(st) || isCollapsedClipped(cur, st) || isCssClipZero(st)) {
                  return false;
                }
              }
            }
            return true;
          };
          const collect = (root) =>
            Array.from(root.querySelectorAll(s)).map((el, index) => {
              const st = window.getComputedStyle(el);
              const hiddenSelf = st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse';
              const rect = el.getBoundingClientRect();
              const visible = !hiddenSelf && rect.width > 0 && rect.height > 0 && isElVisible(el, false);
              const parent = el.parentElement;
              const parentVisible = Boolean(parent && isElVisible(parent, true));
              return {
                index,
                visible,
                parentVisible,
                disabled: Boolean(el.disabled),
              };
            });

          const docMatches = collect(document);
          if (docMatches.length > 0) return { root: 'document', matches: docMatches };
          const wj = document.querySelector('wujie-app');
          if (wj?.shadowRoot) {
            const shadowMatches = collect(wj.shadowRoot);
            if (shadowMatches.length > 0) return { root: 'wujie-shadow', matches: shadowMatches };
          }
          return { root: 'none', matches: [] };
        }, sel)
        .catch(() => ({ root: 'none', matches: [] }));

    const list = Array.isArray(files) ? files : [files];
    const payload = list.length === 1 ? list[0] : list;

    const attachToSelectorIndex = async (sel, info) => {
      const count = info.matches.length;
      const bestIdx = pickBestFileInputIndex(info.matches);
      if (count === 1) {
        if (typeof page.locator === 'function') {
          await page.locator(sel).first().setInputFiles(payload);
        } else {
          await page.setInputFiles(sel, payload);
        }
        return { ok: true, via: `setInputFiles:${sel}` };
      }
      if (typeof page.locator === 'function') {
        await page.locator(sel).nth(bestIdx).setInputFiles(payload);
        return { ok: true, via: `setInputFiles:${sel}[${bestIdx}]` };
      }
      // Prefer read-only CDP DOM.setFileInputFiles when multiple inputs exist in document (avoids strict ElementResolutionError)
      if (info.root === 'document' && typeof page.cdp === 'function') {
        try {
          const doc = await page.cdp('DOM.getDocument', { depth: 1, pierce: true });
          const rootNodeId = doc?.root?.nodeId;
          if (rootNodeId) {
            const q = await page.cdp('DOM.querySelectorAll', { nodeId: rootNodeId, selector: sel });
            const nodeIds = Array.isArray(q?.nodeIds) ? q.nodeIds : [];
            const targetNodeId = nodeIds[bestIdx] ?? nodeIds[0];
            if (targetNodeId) {
              await page.cdp('DOM.setFileInputFiles', { nodeId: targetNodeId, files: list });
              return { ok: true, via: `cdp_setFileInputFiles:${sel}[${bestIdx}]` };
            }
          }
        } catch {
          /* fall through to nth selector */
        }
      }
      await page.setInputFiles(`${sel} >> nth=${bestIdx}`, payload);
      return { ok: true, via: `setInputFiles:${sel}[${bestIdx}]` };
    };

    for (const sel of readOnlyInputSelectors) {
      const info = await inspectMatches(sel);
      if (info.matches.length === 1) {
        await pause(550, 1200, `${step}(选文件前)`);
        return attachToSelectorIndex(sel, info);
      }
      const isBareGeneric = sel.replace(/\s+/g, '').toLowerCase() === 'input[type="file"]';
      const visibleEnabled = info.matches.filter((m) => !m.disabled && m.visible);
      const hasSafeMultiBackend =
        typeof page.locator === 'function' || (info.root === 'document' && typeof page.cdp === 'function');
      if (!isBareGeneric && visibleEnabled.length === 1 && hasSafeMultiBackend) {
        await pause(550, 1200, `${step}(选文件前)`);
        try {
          return await attachToSelectorIndex(sel, info);
        } catch {
          /* fall through to fileChooser_human_click or last-resort */
        }
      }
    }

    if (typeof getUploadTriggerBox === 'function') {
      const box = await scrollToBox(getUploadTriggerBox);
      if (box && box.width > 0 && box.height > 0) {
        await pause(550, 1200, `${step}(点击上传区前)`);
        let chooserErr = null;
        const chooserPromise = page
          .waitForFileChooser({ timeout: chooserTimeoutMs })
          .catch((e) => {
            chooserErr = e;
            return null;
          });
        await clickBox(box, { kind: 'button' });
        const chooser = await chooserPromise;
        if (chooser) {
          await chooser.setFiles(payload);
          return { ok: true, via: 'fileChooser_human_click' };
        }
        // Only fall through to multi-input setInputFiles if we have a matching file input
        const hasFallbackInput = await Promise.all(
          readOnlyInputSelectors.map((sel) => inspectMatches(sel)),
        ).then((infos) => infos.some((i) => i.matches.length > 0));
        if (!hasFallbackInput && chooserErr) throw chooserErr;
      }
    }

    // Last-resort: pick best visible/enabled file input without mutating DOM
    for (const sel of readOnlyInputSelectors) {
      const info = await inspectMatches(sel);
      if (info.matches.length >= 1) {
        await pause(450, 950, `${step}(选文件前)`);
        return attachToSelectorIndex(sel, info);
      }
    }

    throw new Error(`ATTACH_FILES_TARGET_NOT_FOUND:${step}`);
  }

  return {
    cfg,
    state,
    telemetry,
    pause,
    moveTo,
    clickPoint,
    clickBox,
    clickWithScroll,
    smoothWheel,
    scrollToBox,
    scrollToTop,
    scrollToBottom,
    pressKey,
    typeAscii,
    insertText,
    clearFocused,
    fillInput,
    fillRichText,
    attachFiles,
  };
}
