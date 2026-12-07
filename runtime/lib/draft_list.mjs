import { evalAllRoots } from './ego_dom.mjs';

export const draftUrls = {
  x: 'https://x.com/compose/post/unsent/drafts',
  weixin_channels: 'https://channels.weixin.qq.com/platform/post/draftListManager',
};

export function uniqueNewDraft(before, after, expected, savedId = null) {
  if (savedId && after) {
    if (before?.some(row => row.id === savedId)) return null;
    const hits = after.filter(row => row.id === savedId);
    return hits.length === 1 && (!expected.some(Boolean) || expected.some(text => text && hits[0].text.includes(text))) ? hits[0] : null;
  }
  if (!before || !after || after.length !== before.length + 1) return null;
  const key = row => JSON.stringify(row.id ? ['id', row.id] : ['text', row.text]);
  const remaining = after.slice();
  for (const row of before) {
    const index = remaining.findIndex(other => key(other) === key(row));
    if (index < 0) return null;
    remaining.splice(index, 1);
  }
  const [added] = remaining;
  if (after.filter(other => key(other) === key(added)).length !== 1) return null;
  return expected.some(text => text && added.text.includes(text)) ? added : null;
}

// Only consume a draft ID explicitly attached to the post-save receipt.
export async function readSavedDraftId(page) {
  return evalAllRoots(page, roots => {
    const ids = new Set();
    for (const { root } of roots) {
      for (const el of root.querySelectorAll('[role="status"][data-draft-id], [role="alert"][data-draft-id]')) {
        if (el.offsetWidth && /^(draft saved|草稿已保存|保存草稿成功)[.!。]?$/i.test(el.innerText.trim())) {
          ids.add(el.dataset.draftId);
        }
      }
    }
    return ids.size === 1 ? [...ids][0] : null;
  });
}

/**
 * Self-contained DOM callback for `evalAllRoots(page, readDraftListFromRoots, platform)`.
 *
 * IMPORTANT: Must remain 100% self-contained (zero outer closure references) because `evalAllRoots`
 * serializes this function via `fn.toString()`.
 */
export function readDraftListFromRoots(roots, platform) {
  const x = platform === 'x';
  const rootRank = (name) => {
    if (name === 'wujie-shadow') return 0;
    if (name === 'wujie-iframe') return 1;
    if (name === 'top-iframe') return 2;
    if (name === 'document') return 3;
    return 2;
  };
  const orderedRoots = Array.from(roots || [])
    .map((entry, index) => ({ entry, index, r: x ? index : rootRank(entry?.name) }))
    .sort((a, b) => a.r - b.r || a.index - b.index)
    .map((item) => item.entry);

  const rows = [];
  let empty = false;
  for (const { root, offsetX = 0, offsetY = 0 } of orderedRoots) {
    if (!root || typeof root.querySelector !== 'function') continue;
    try {
      const scope = x ? root.querySelector('[role="dialog"]') : root.querySelector('.draft-list-wrapper');
      if (!scope) continue;

      const selector = x ? '[data-testid="unsentTweet"], [role="listitem"]' : '.post-draft-item';
      const box = (el) => {
        const r = el?.getBoundingClientRect?.();
        return r?.width && r.height
          ? { x: (r.x ?? r.left ?? 0) + offsetX, y: (r.y ?? r.top ?? 0) + offsetY, width: r.width, height: r.height }
          : null;
      };
      for (const el of scope.querySelectorAll(selector)) {
        const row = box(el);
        if (!row || el.parentElement?.closest?.(selector)) continue;
        const edit = x
          ? el
          : Array.from(el.querySelectorAll('.opr-item')).find(
              (e) => /icon-edit/.test(e.innerHTML || '') && !/delete/i.test(e.innerHTML || ''),
            );
        rows.push({
          id: el.dataset?.draftId || null,
          text: String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim(),
          row,
          edit: box(edit),
        });
      }

      const scopeText = String(scope.innerText || scope.textContent || '');
      const rootText = String(root.body?.innerText || root.textContent || '');
      empty ||=
        Boolean(scope.querySelector('[data-testid="emptyState"], .empty-tip, .empty-state, .empty')) ||
        /暂无草稿/.test(scopeText) ||
        (!x && /草稿箱\s*\(\s*0\s*\)/.test(rootText));

      // Wujie mounts the same WeChat Channels micro-app DOM in both `wujie-shadow` and `top-iframe`;
      // stop after the first authoritative root holding `.draft-list-wrapper` to avoid duplicating every row!
      if (!x && (rows.length > 0 || empty)) {
        break;
      }
    } catch {
      /* tolerate transient Wujie micro-frontend boot/teardown errors on individual roots */
    }
  }
  return rows.length || empty ? rows : null;
}

async function readList(page, platform) {
  if ((await page.url()).split(/[?#]/)[0] !== draftUrls[platform]) return null;
  return evalAllRoots(page, readDraftListFromRoots, platform).catch(() => null);
}

export async function inspectDraftList(page, platform, { navigate = true, maxAttempts = 30, pollMs = 500 } = {}) {
  if (navigate) await page.goto(draftUrls[platform], { waitUntil: 'domcontentloaded' });
  const attempts = Math.max(1, Number(maxAttempts) || 30);
  for (let i = 0; i < attempts; i++) {
    const rows = await readList(page, platform);
    if (rows) return rows;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  return null;
}

export function channelsContentMatches(roots, expected) {
  return roots.some(({root}) => {
    const title = root.querySelector('input[placeholder*="短标题"]');
    const body = root.querySelector('.post-desc-box [contenteditable="true"], .input-editor');
    return title?.value === expected.title && body && expected.body !== null &&
      body.innerText.trim() === expected.body && (!expected.post || expected.body.includes(expected.post));
  });
}

export function xContentMatches({text, video, imageCount}) {
  const dialog = document.querySelector('[role="dialog"]');
  const editor = dialog?.querySelector('[data-testid="tweetTextarea_0"]');
  const media = dialog?.querySelector('[data-testid="attachments"]');
  const hasVideo = Boolean(media?.querySelector('video'));
  return !!editor && editor.innerText.replace(/\s+/g, ' ').trim() === text &&
    hasVideo === video && (video || (media?.querySelectorAll('img').length || 0) === imageCount);
}
