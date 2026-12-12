/**
 * Locate the unique Douyin suspended-draft ("上次未发布的视频") discard button
 * or its optional confirmation modal button.
 *
 * Self-contained DOM helper exported for unit tests and executed via `page.evaluate`.
 */
export function findDouyinStashControlBox(confirm) {
  const isVisible = (el) => {
    if (!el) return false;
    if (typeof el.offsetWidth === 'number' && el.offsetWidth <= 0) return false;
    if (typeof el.getBoundingClientRect === 'function') {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
    }
    return true;
  };
  const leafMost = (els) =>
    els.filter((el) => !els.some((other) => other !== el && typeof el.contains === 'function' && el.contains(other)));
  const normText = (el) => String(el?.innerText || '').replace(/\s+/g, ' ').trim();
  const labels = confirm ? /^(确认|确定|放弃)$/ : /^放弃$/;
  const getTargetButtons = (scope) =>
    leafMost(
      Array.from(scope.querySelectorAll('button, a, [role="button"], span')).filter(
        (el) => isVisible(el) && labels.test((el.innerText || '').trim()),
      ),
    );

  let scopes;
  if (confirm) {
    const raw = Array.from(document.querySelectorAll('[role="dialog"], [class*="modal"]')).filter(
      (el) =>
        isVisible(el) &&
        /放弃.*(?:暂存|未发布|草稿)|(?:暂存|未发布|草稿).*放弃/s.test(el.innerText || '') &&
        getTargetButtons(el).length > 0,
    );
    scopes = leafMost(raw);
  } else {
    // Prefer explicit banner/alert/form-hint containers (Douyin uses `div.form-hint-*`
    // with `span.give-up-*` as well as legacy `[role="alert"]` / `[class*="banner"]`).
    const primary = Array.from(
      document.querySelectorAll(
        '[role="alert"], [class*="banner"], [class*="Banner"], [class*="form-hint"], [class*="hint"]',
      ),
    ).filter((el) => {
      if (!isVisible(el)) return false;
      const t = normText(el);
      return /上次未发布的视频/.test(t) && t.length <= 200 && getTargetButtons(el).length > 0;
    });
    scopes = leafMost(primary);

    // Fallback: compact container enclosing both the stash notice and a unique 「放弃」 control.
    if (scopes.length === 0) {
      const compact = Array.from(document.querySelectorAll('div, section, aside, header')).filter((el) => {
        if (!isVisible(el)) return false;
        const r = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
        if (r && r.height > 180) return false;
        const t = normText(el);
        return /上次未发布的视频/.test(t) && t.length <= 160 && getTargetButtons(el).length > 0;
      });
      scopes = leafMost(compact);
    }
  }

  if (scopes.length !== 1) return null;

  const buttons = getTargetButtons(scopes[0]);
  if (buttons.length !== 1) return null;

  const { x, y, width, height } = buttons[0].getBoundingClientRect();
  return { x, y, width, height };
}

export async function guardDouyinStash(page, human, replace) {
  const hasStash = () => page.evaluate(() => /上次未发布的视频/.test(document.body?.innerText || ''));
  if (!(await hasStash())) return;
  if (!replace) {
    throw new Error('DOUYIN_EXISTING_STASH');
  }

  const box = (confirm) => page.evaluate(findDouyinStashControlBox, confirm);
  if (!(await human.clickWithScroll(() => box(false), { kind: 'button', step: 'dy_discard_stash' })).ok)
    throw new Error('DOUYIN_STASH_ACTION_UNCONFIRMED');
  await human.pause(750, 1250);

  // Current Douyin Creator Center discards the suspended draft immediately upon clicking 「放弃」
  // without a confirmation dialog; only seek a confirmation modal when the banner persists.
  if (!(await hasStash())) return;

  if (!(await human.clickWithScroll(() => box(true), { kind: 'button', step: 'dy_confirm_discard' })).ok) {
    // Allow a brief grace pause for slow discard responses before failing closed.
    await human.pause(600, 900);
    if (!(await hasStash())) return;
    throw new Error('DOUYIN_STASH_CONFIRM_UNAVAILABLE');
  }
  await human.pause(750, 1250);
  if (await hasStash()) throw new Error('DOUYIN_STASH_STILL_PRESENT');
}
