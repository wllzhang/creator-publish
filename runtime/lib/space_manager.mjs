/**
 * Shared Ego Lite TaskSpace & multi-tab lifecycle manager.
 *
 * Strictly follows ego-browser v2.2.1 ownership rules:
 * - Multiple platforms for one episode (or batch) can share a single named Space (`--space-name`).
 * - When claiming an existing user-owned Space, every previously kept non-blank tab is adopted
 *   and preserved so later runs NEVER accidentally close earlier platforms' ready tabs.
 * - On `handoffForUser: true` (login / CAPTCHA / 2FA), calls `task.handOff()` without `finish()`.
 */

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
    page = task.page('p1');
  } else if (blankReusablePage) {
    page = blankReusablePage;
  } else {
    page = await task.newPage();
  }

  console.log(
    `[space] ${reusedSpace ? 'reused' : 'created'} spaceId=${task.spaceId} name="${task.name || resolvedName}" page=${page.label || 'p1'} preservedTabs=${existingLabels.length}`,
  );

  return {
    task,
    page,
    reusedSpace,
    spaceId: task.spaceId,
    spaceName: task.name || resolvedName,
    pageLabel: page.label || 'p1',
    existingLabels,
  };
}

/**
 * Conclude an Ego publish tab cleanly:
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
export async function adoptNewTabIfOpened(task, beforeSet, { waitMs = 3500, pollMs = 300 } = {}) {
  if (!task || typeof task.tabs !== 'function' || !(beforeSet instanceof Set) || beforeSet.size === 0) return null;
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const tabs = await task.tabs();
    for (const tab of tabs) {
      const tid = tab.targetId || tab.page?.targetId || tab.label;
      if (tid && !beforeSet.has(tid)) {
        const adopted = tab.label ? task.page(tab.label) : await task.adopt(tab.page);
        console.log(`[space] adopted popup tab targetId=${tid} label=${adopted?.label || '?'} url=${tab.url || ''}`);
        return adopted;
      }
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return null;
}
