/**
 * Shared Ego Lite TaskSpace & multi-tab lifecycle manager.
 *
 * Strictly follows ego-browser v2.2.1 ownership rules:
 * - Multiple platforms for one episode (or batch) can share a single named Space (`--space-name`).
 * - When claiming an existing user-owned Space, every previously kept non-blank tab is adopted
 *   and preserved so later runs NEVER accidentally close earlier platforms' ready tabs.
 * - On `handoffForUser: true` (login / CAPTCHA / 2FA), calls `task.handOff()` without `finish()`.
 */

import {
  isKeepaliveSpaceName,
  restoreMediaPausedUnmuted,
  spawnUnmutedPage,
} from './media_hygiene.mjs';

const emulatedFocusPages = new WeakSet();
const emulatedViewportPages = new WeakMap();

export const MIN_DESKTOP_VIEWPORT_WIDTH = 1280;
export const MIN_DESKTOP_VIEWPORT_HEIGHT = 760;
export const TARGET_DESKTOP_VIEWPORT_WIDTH = 1440;
export const TARGET_DESKTOP_VIEWPORT_HEIGHT = 900;

export function isPageFocusEmulated(page) {
  return Boolean(page && emulatedFocusPages.has(page));
}

export function isPageViewportEmulated(page) {
  return Boolean(page && emulatedViewportPages.has(page));
}

export function getPageViewportEmulationInfo(page) {
  return page ? emulatedViewportPages.get(page) || null : null;
}

/**
 * Ensure an Ego Lite publish tab has a usable desktop viewport (preventing display-sleep
 * 569x325 layout collapse that breaks Xiaohongshu draft save & Douyin bottom bar/schedule picker).
 *
 * Strategy:
 * 1. If current viewport already meets `minWidth x minHeight`, do nothing (`method: 'native'`).
 * 2. Attempt non-intrusive CDP `Browser.setWindowBounds` when windowState is `'normal'`.
 * 3. If OS/display sleep clamps the window below the desktop floor, apply CDP
 *    `Emulation.setDeviceMetricsOverride` (`mobile: false`) and clear it cleanly in `finalizePublishTab`.
 */
export async function ensureDesktopViewport(
  page,
  {
    minWidth = MIN_DESKTOP_VIEWPORT_WIDTH,
    minHeight = MIN_DESKTOP_VIEWPORT_HEIGHT,
    targetWidth = TARGET_DESKTOP_VIEWPORT_WIDTH,
    targetHeight = TARGET_DESKTOP_VIEWPORT_HEIGHT,
    allowDeviceMetricsFallback = true,
    settleMs = 350,
  } = {},
) {
  if (!page || typeof page.evaluate !== 'function') {
    return { ok: false, method: 'no_page', rescued: false, before: null, after: null };
  }

  const probe = async () =>
    page.evaluate(() => ({
      innerWidth: Number(window.innerWidth || 0),
      innerHeight: Number(window.innerHeight || 0),
      outerWidth: Number(window.outerWidth || 0),
      outerHeight: Number(window.outerHeight || 0),
      devicePixelRatio: Number(window.devicePixelRatio || 1),
      visibilityState: typeof document !== 'undefined' ? document.visibilityState : null,
    }));

  let before;
  try {
    before = await probe();
  } catch (err) {
    return { ok: false, method: 'probe_failed', rescued: false, before: null, after: null, error: String(err?.message || err) };
  }

  const meetsFloor = (vp) =>
    Boolean(vp && vp.innerWidth >= minWidth && vp.innerHeight >= minHeight);

  if (meetsFloor(before)) {
    return { ok: true, method: 'native', rescued: false, before, after: before };
  }

  if (typeof page.cdp !== 'function') {
    return { ok: false, method: 'no_cdp', rescued: false, before, after: before };
  }

  let after = before;
  // 1) Try native Browser.setWindowBounds when windowState is 'normal'
  try {
    const winInfo = await page.cdp('Browser.getWindowForTarget');
    const winState = winInfo?.bounds?.windowState || 'normal';
    if (winInfo?.windowId != null && winState === 'normal') {
      const nextW = Math.max(targetWidth, minWidth + 40);
      const nextH = Math.max(targetHeight, minHeight + 100);
      await page.cdp('Browser.setWindowBounds', {
        windowId: winInfo.windowId,
        bounds: { width: nextW, height: nextH, windowState: 'normal' },
      });
      if (settleMs > 0) await new Promise((r) => setTimeout(r, settleMs));
      after = await probe();
      if (meetsFloor(after)) {
        return { ok: true, method: 'window_bounds', rescued: true, before, after };
      }
    }
  } catch {
    /* fall through to device metrics override */
  }

  // 2) Display-sleep / OS-clamped fallback: CDP Emulation.setDeviceMetricsOverride
  if (allowDeviceMetricsFallback) {
    try {
      await page.cdp('Emulation.setDeviceMetricsOverride', {
        width: targetWidth,
        height: targetHeight,
        deviceScaleFactor: before.devicePixelRatio > 0 ? before.devicePixelRatio : 1,
        mobile: false,
      });
      emulatedViewportPages.set(page, { before, targetWidth, targetHeight });
      if (settleMs > 0) await new Promise((r) => setTimeout(r, Math.min(settleMs, 200)));
      after = await probe();
      return {
        ok: meetsFloor(after),
        method: 'device_metrics_override',
        rescued: true,
        before,
        after,
      };
    } catch (err) {
      return {
        ok: false,
        method: 'cdp_error',
        rescued: false,
        before,
        after,
        error: String(err?.message || err),
      };
    }
  }

  return { ok: false, method: 'narrow_unrescued', rescued: false, before, after };
}

/**
 * Restore native viewport sizing before handing a tab back to the user.
 */
export async function clearDesktopViewportOverride(page) {
  if (!page || typeof page.cdp !== 'function') return false;
  if (!emulatedViewportPages.has(page)) return false;
  emulatedViewportPages.delete(page);
  try {
    await page.cdp('Emulation.clearDeviceMetricsOverride');
    return true;
  } catch {
    return false;
  }
}

/**
 * Enable Chromium Blink-level focus emulation (`Emulation.setFocusEmulationEnabled`) on an Ego Lite
 * tab WITHOUT popping up or stealing OS foreground focus.
 *
 * Guardrail: when `onlyWhenVisible` is true (default), refuses to enable focus emulation if the tab
 * is actually minimized/hidden (`document.visibilityState !== 'visible'`), avoiding an inconsistent
 * `hidden + hasFocus=true` fingerprint contradiction.
 */
export async function enablePageFocusEmulation(page, { onlyWhenVisible = true } = {}) {
  if (!page || typeof page.cdp !== 'function') {
    return { enabled: false, reason: 'no_cdp' };
  }

  let visibilityState = null;
  let beforeHasFocus = null;
  if (typeof page.evaluate === 'function') {
    try {
      const st = await page.evaluate(() => ({
        visibilityState: typeof document !== 'undefined' ? document.visibilityState : null,
        hasFocus: typeof document !== 'undefined' && typeof document.hasFocus === 'function' ? document.hasFocus() : null,
      }));
      visibilityState = st?.visibilityState ?? null;
      beforeHasFocus = st?.hasFocus ?? null;
    } catch {
      if (onlyWhenVisible) {
        return { enabled: false, reason: 'probe_failed' };
      }
    }
    if (onlyWhenVisible && visibilityState && visibilityState !== 'visible') {
      return { enabled: false, reason: 'not_visible', visibilityState, hasFocus: beforeHasFocus };
    }
  }

  try {
    await page.cdp('Emulation.setFocusEmulationEnabled', { enabled: true });
    emulatedFocusPages.add(page);
  } catch (err) {
    return {
      enabled: false,
      reason: 'cdp_error',
      visibilityState,
      hasFocus: beforeHasFocus,
      error: String(err?.message || err),
    };
  }

  let afterHasFocus = beforeHasFocus;
  if (typeof page.evaluate === 'function') {
    try {
      afterHasFocus = await page.evaluate(() =>
        typeof document !== 'undefined' && typeof document.hasFocus === 'function' ? document.hasFocus() : true,
      );
    } catch {
      /* ignore post-check errors */
    }
  }

  return {
    enabled: true,
    visibilityState,
    beforeHasFocus,
    hasFocus: afterHasFocus,
  };
}

/**
 * Cleanly restore native OS focus reporting on a tab before handing it back to the user.
 */
export async function disablePageFocusEmulation(page) {
  if (!page || typeof page.cdp !== 'function') return false;
  if (!emulatedFocusPages.has(page)) return false;
  emulatedFocusPages.delete(page);
  try {
    await page.cdp('Emulation.setFocusEmulationEnabled', { enabled: false });
    return true;
  } catch {
    return false;
  }
}

export function sanitizeSpaceName(raw, fallback = 'cp-publish') {
  const s = String(raw || '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 64);
  return s || fallback;
}

/**
 * Open or claim an Ego TaskSpace and obtain a clean Page tab for the current platform.
 * Must be executed inside Ego Lite's Node.js environment (globals: listTaskSpaces, taskSpace,
 * claimTaskSpace, takeOverTaskSpace).
 */
export async function openPublishTab({
  spaceName = null,
  spaceId = null,
  profileId = 'Profile 2',
  platform = 'publish',
  emulateFocus = true,
  ensureViewport = true,
  unmutedTab = false,
} = {}) {
  const resolvedName = sanitizeSpaceName(spaceName || `cp-${platform}-${Date.now()}`);
  const spaces = typeof listTaskSpaces === 'function' ? await listTaskSpaces() : [];

  let entry = null;
  if (spaceId != null && spaceId !== '') {
    const numId = Number(spaceId);
    entry = spaces.find((s) => s.id === numId) || null;
  }
  if (!entry && spaceName) {
    entry = spaces.find((s) => s.name === resolvedName) || null;
  }
  if (entry && isKeepaliveSpaceName(entry.name) && spaceId == null && !spaceName) {
    entry = null;
  }

  let task;
  let reusedSpace = false;
  if (!entry) {
    task = await taskSpace(resolvedName, { profileId });
  } else {
    reusedSpace = true;
    if (entry.ownership === 'user') {
      task = await claimTaskSpace(entry.id);
    } else if (entry.ownership === 'agentDelegatedToUser') {
      task = await takeOverTaskSpace(entry.id);
    } else {
      task = await taskSpace(entry.id);
    }
  }

  const existingLabels = [];
  let blankReusablePage = null;

  if (reusedSpace) {
    const tabs = await task.tabs();
    for (const tab of tabs) {
      const url = String(tab.url || '').trim();
      const isBlank = !url || url === 'about:blank' || url.startsWith('chrome://newtab');
      if (isBlank && !blankReusablePage) {
        blankReusablePage = tab.label ? task.page(tab.label) : await task.adopt(tab.page);
        continue;
      }
      // Adopt previously kept non-blank tabs so `finish()` preserves them explicitly.
      const managed = tab.label ? task.page(tab.label) : await task.adopt(tab.page);
      if (managed?.label) existingLabels.push(managed.label);
    }
  }

  let page;
  if (!reusedSpace) {
    // Brand-new space starts with managed Page `p1`.
    const p1 = task.page('p1');
    if (unmutedTab) {
      const spawned = await spawnUnmutedPage(task, p1);
      if (spawned && spawned !== p1) {
        await p1.close?.().catch(() => {});
        page = spawned;
      } else {
        page = p1;
      }
    } else {
      page = p1;
    }
  } else if (blankReusablePage) {
    if (unmutedTab) {
      const spawned = await spawnUnmutedPage(task, blankReusablePage);
      if (spawned && spawned !== blankReusablePage) {
        await blankReusablePage.close?.().catch(() => {});
        page = spawned;
      } else {
        page = blankReusablePage;
      }
    } else {
      page = blankReusablePage;
    }
  } else {
    page = await task.newPage();
  }

  let focusEmulation = { enabled: false, reason: 'disabled' };
  if (emulateFocus) {
    focusEmulation = await enablePageFocusEmulation(page, { onlyWhenVisible: true });
  }

  let viewportSafeguard = { ok: true, method: 'disabled', rescued: false, before: null, after: null };
  if (ensureViewport) {
    viewportSafeguard = await ensureDesktopViewport(page);
  }

  console.log(
    `[space] ${reusedSpace ? 'reused' : 'created'} spaceId=${task.spaceId} name="${task.name || resolvedName}" page=${page.label || 'p1'} preservedTabs=${existingLabels.length} focusEmulation=${focusEmulation.enabled ? 'on' : focusEmulation.reason} viewport=${viewportSafeguard.method}${viewportSafeguard.after ? `(${viewportSafeguard.after.innerWidth}x${viewportSafeguard.after.innerHeight})` : ''}`,
  );

  return {
    task,
    page,
    reusedSpace,
    spaceId: task.spaceId,
    spaceName: task.name || resolvedName,
    pageLabel: page.label || 'p1',
    existingLabels,
    focusEmulation,
    viewportSafeguard,
  };
}

/**
 * Conclude an Ego publish tab cleanly:
 * - Always disables CDP focus emulation and clears any viewport override before handing the tab back.
 * - `handoffForUser`: hands Space control directly to the user (login/CAPTCHA) and skips `finish()`.
 * - `keepCurrent`: finishes Space with `keep: 'all'`, handing all tabs (old + new) to user ownership.
 * - `!keepCurrent`: closes ONLY this run's tab while protecting any `existingLabels` from earlier runs.
 */
export async function finalizePublishTab({
  task,
  page,
  keepCurrent = true,
  existingLabels = [],
  handoffForUser = false,
} = {}) {
  if (page) {
    if (keepCurrent && !handoffForUser) {
      await restoreMediaPausedUnmuted(page);
    }
    await disablePageFocusEmulation(page);
    await clearDesktopViewportOverride(page);
  }
  if (!task) return { action: 'noop' };

  if (handoffForUser) {
    if (typeof task.handOff === 'function') {
      await task.handOff();
      console.log(`[space] handOff spaceId=${task.spaceId} (等待用户在浏览器中完成登录或人机校验)`);
      return { action: 'handoff', spaceId: task.spaceId };
    }
    return { action: 'handoff_skipped', spaceId: task.spaceId };
  }

  if (keepCurrent) {
    await task.finish({ keep: 'all' });
    console.log(
      `[space] kept open spaceId=${task.spaceId} page=${page?.label || 'p1'} (已移交用户态，等待手动核对并点击发布)`,
    );
    return { action: 'finish_keep_all', spaceId: task.spaceId };
  }

  const keepList = Array.isArray(existingLabels) ? [...new Set(existingLabels.filter(Boolean))] : [];
  await task.finish({ keep: keepList });
  console.log(
    `[space] closed current tab spaceId=${task.spaceId} preservedTabs=${keepList.length}`,
  );
  return { action: 'finish_close_current', spaceId: task.spaceId, kept: keepList };
}

/**
 * Snapshot currently open tab targetIds in a TaskSpace before clicking a link/button
 * that might open a new popup tab (`target="_blank"` or `window.open`).
 * Note: Ego Lite returns a fresh `tab.page` proxy per `task.tabs()` call, so we MUST
 * key by stable `tab.targetId` (falling back to `tab.label` if absent).
 */
export async function snapshotSpaceTabs(task) {
  if (!task || typeof task.tabs !== 'function') return new Set();
  const tabs = await task.tabs();
  return new Set(tabs.map((t) => t.targetId || t.page?.targetId || t.label).filter(Boolean));
}

/**
 * Poll briefly for a newly opened tab in `task` after clicking a draft edit trigger.
 * If a popup tab appeared, adopts it cleanly and returns it; otherwise returns null.
 */
export async function adoptNewTabIfOpened(
  task,
  beforeSet,
  { waitMs = 3500, pollMs = 300, emulateFocus = true, ensureViewport = true } = {},
) {
  if (!task || typeof task.tabs !== 'function' || !(beforeSet instanceof Set) || beforeSet.size === 0) return null;
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const tabs = await task.tabs();
    for (const tab of tabs) {
      const tid = tab.targetId || tab.page?.targetId || tab.label;
      if (tid && !beforeSet.has(tid)) {
        const adopted = tab.label ? task.page(tab.label) : await task.adopt(tab.page);
        if (emulateFocus && adopted) {
          await enablePageFocusEmulation(adopted, { onlyWhenVisible: true });
        }
        if (ensureViewport && adopted) {
          await ensureDesktopViewport(adopted);
        }
        console.log(`[space] adopted popup tab targetId=${tid} label=${adopted?.label || '?'} url=${tab.url || ''}`);
        return adopted;
      }
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return null;
}
