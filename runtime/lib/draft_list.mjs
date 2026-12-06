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

async function readList(page, platform) {
  if ((await page.url()).split(/[?#]/)[0] !== draftUrls[platform]) return null;
  return evalAllRoots(page, (roots, platform) => {
    const x = platform === 'x';
    const rows = [];
    let empty = false;
    for (const { root, offsetX, offsetY } of roots) {
      const scope = x ? root.querySelector('[role="dialog"]') : root.querySelector('.draft-list-wrapper');
      if (!scope) continue;
      empty ||= Boolean(scope.querySelector('[data-testid="emptyState"], .empty-tip, .empty-state')) ||
        /暂无草稿/.test(scope.innerText || '');
      const selector = x ? '[data-testid="unsentTweet"], [role="listitem"]' : '.post-draft-item';
      const box = el => {
        const r = el?.getBoundingClientRect();
        return r?.width && r.height ? { x: r.x + offsetX, y: r.y + offsetY, width: r.width, height: r.height } : null;
      };
      for (const el of scope.querySelectorAll(selector)) {
        const row = box(el);
        if (!row || el.parentElement?.closest(selector)) continue;
        const edit = x ? el : Array.from(el.querySelectorAll('.opr-item')).find(e => /icon-edit/.test(e.innerHTML) && !/delete/i.test(e.innerHTML));
        rows.push({ id: el.dataset.draftId || null, text: el.innerText.replace(/\s+/g, ' ').trim(), row, edit: box(edit) });
      }
    }
    return rows.length || empty ? rows : null;
  }, platform);
}

export async function inspectDraftList(page, platform, { navigate = true } = {}) {
  if (navigate) await page.goto(draftUrls[platform], { waitUntil: 'domcontentloaded' });
  for (let i = 0; i < 15; i++) {
    const rows = await readList(page, platform);
    if (rows) return rows;
    await new Promise(resolve => setTimeout(resolve, 500));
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
