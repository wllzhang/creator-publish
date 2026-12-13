/**
 * Ego Lite media audio hygiene & unmuted tab helpers.
 *
 * Addresses three live-verified Ego Lite quirks without mutating page DOM structure:
 * 1. Kernel-level tab mute on `createTaskSpace(p1)` / `task.newPage()`: spawning a tab via a
 *    transient `<a target="_blank">` launcher + `waitForEvent('popup')` produces a natively
 *    unmuted tab (gracefully falling back to `task.newPage()` if popup is unsupported).
 * 2. Auto-playing video/audio previews during automation: `muteAndPauseMedia(page)` pauses
 *    and sets `muted = true` (NEVER modifying `volume`) across document, iframes, and
 *    `wujie-app` shadowRoot.
 * 3. Silent handed-off tabs: `restoreMediaPausedUnmuted(page)` keeps `paused = true` and
 *    restores `muted = false` before `finish()` handoff so clicking Play yields sound immediately.
 * 4. Dedicated keepalive Space protection: `isKeepaliveSpaceName()` prevents accidental takeover
 *    or cleanup of user background login-keepalive spaces.
 */

const UNMUTED_SPAWN_URL =
  'data:text/html,<a id="ego-unmuted-spawn" href="about:blank" target="_blank">open</a>';

/**
 * Identify dedicated background keepalive spaces (e.g. "保活" / "keepalive")
 * that must never be implicitly claimed or closed by publish automation.
 */
export function isKeepaliveSpaceName(name) {
  const s = String(name || '').trim();
  if (!s) return false;
  return /保活|keep[-_\s]?alive/i.test(s);
}

/**
 * Spawn a natively unmuted tab via a transient `<a target="_blank">` popup from `launcherPage`,
 * working around Ego Lite's kernel-level `SetTabAudioMuted(true)` on `p1` and `task.newPage()`.
 * Falls back cleanly to `task.newPage()` whenever popup spawning is unsupported or times out.
 */
export async function spawnUnmutedPage(task, launcherPage, { timeoutMs = 6000 } = {}) {
  if (
    !launcherPage ||
    typeof launcherPage.goto !== 'function' ||
    typeof launcherPage.waitForEvent !== 'function' ||
    typeof launcherPage.click !== 'function'
  ) {
    return typeof task?.newPage === 'function' ? task.newPage() : launcherPage;
  }
  try {
    const ready = await launcherPage
      .evaluate(() => Boolean(document.querySelector('#ego-unmuted-spawn')))
      .catch(() => false);
    if (!ready) {
      await launcherPage.goto(UNMUTED_SPAWN_URL, { timeout: Math.min(timeoutMs, 8000) });
    }
    const popupPromise = launcherPage.waitForEvent('popup', { timeout: timeoutMs });
    await launcherPage.click('#ego-unmuted-spawn', { label: 'spawn unmuted publish tab' });
    return await popupPromise;
  } catch {
    return typeof task?.newPage === 'function' ? task.newPage() : launcherPage;
  }
}

/**
 * Mute and pause every `<video>` and `<audio>` element across document, same-origin iframes,
 * and `wujie-app` shadowRoot (never modifies `volume`).
 */
export async function muteAndPauseMedia(page) {
  if (!page || typeof page.evaluate !== 'function') return 0;
  return page
    .evaluate(() => {
      const seen = new Set();
      const visit = (root) => {
        if (!root || seen.has(root)) return 0;
        seen.add(root);
        let count = 0;
        if (typeof root.querySelectorAll === 'function') {
          for (const m of root.querySelectorAll('video, audio')) {
            m.muted = true;
            try {
              m.pause();
            } catch {
              /* ignore */
            }
            count++;
          }
          const wj = root.querySelector('wujie-app');
          if (wj?.shadowRoot) {
            count += visit(wj.shadowRoot);
            const wjIfr = wj.shadowRoot.querySelector('iframe');
            if (wjIfr) {
              try {
                count += visit(wjIfr.contentDocument || wjIfr.contentWindow?.document);
              } catch {
                /* cross-origin */
              }
            }
          }
          for (const ifr of root.querySelectorAll('iframe')) {
            try {
              count += visit(ifr.contentDocument || ifr.contentWindow?.document);
            } catch {
              /* cross-origin */
            }
          }
        }
        return count;
      };
      return visit(document);
    })
    .catch(() => 0);
}

/**
 * Before handing a ready tab to the user, keep every `<video>`/`<audio>` paused while
 * restoring `muted = false` (never modifies `volume`) so manual preview plays audio immediately.
 */
export async function restoreMediaPausedUnmuted(page) {
  if (!page || typeof page.evaluate !== 'function') return [];
  return page
    .evaluate(() => {
      const seen = new Set();
      const list = [];
      const visit = (root) => {
        if (!root || seen.has(root)) return;
        seen.add(root);
        if (typeof root.querySelectorAll !== 'function') return;
        for (const m of root.querySelectorAll('video, audio')) {
          try {
            m.pause();
          } catch {
            /* ignore */
          }
          m.muted = false;
          list.push({ tag: m.tagName, paused: Boolean(m.paused), muted: Boolean(m.muted), volume: m.volume });
        }
        const wj = root.querySelector('wujie-app');
        if (wj?.shadowRoot) {
          visit(wj.shadowRoot);
          const wjIfr = wj.shadowRoot.querySelector('iframe');
          if (wjIfr) {
            try {
              visit(wjIfr.contentDocument || wjIfr.contentWindow?.document);
            } catch {
              /* cross-origin */
            }
          }
        }
        for (const ifr of root.querySelectorAll('iframe')) {
          try {
            visit(ifr.contentDocument || ifr.contentWindow?.document);
          } catch {
            /* cross-origin */
          }
        }
      };
      visit(document);
      return list;
    })
    .catch(() => []);
}

/**
 * Gently bring an Ego Lite page to the front via CDP `Page.bringToFront`
 * (safe wrapper because Ego Lite pages do not expose `page.bringToFront()`).
 */
export async function gentleBringToFront(page, settleMs = 200) {
  if (!page || typeof page.cdp !== 'function') return false;
  try {
    await page.cdp('Page.bringToFront');
    if (settleMs > 0) await new Promise((r) => setTimeout(r, settleMs));
    return true;
  } catch {
    return false;
  }
}
