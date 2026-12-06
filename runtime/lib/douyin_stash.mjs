export async function guardDouyinStash(page, human, replace) {
  const hasStash = () => page.evaluate(() => /上次未发布的视频/.test(document.body?.innerText || ''));
  if (!(await hasStash())) return;
  if (!replace) {
    throw new Error('DOUYIN_EXISTING_STASH');
  }

  const box = (confirm) => page.evaluate((confirm) => {
    const scopes = Array.from(document.querySelectorAll(confirm
      ? '[role="dialog"], [class*="modal"]'
      : '[role="alert"], [class*="banner"], [class*="Banner"]')).filter(el =>
      el.offsetWidth && (confirm ? /放弃.*(?:暂存|未发布|草稿)|(?:暂存|未发布|草稿).*放弃/s : /上次未发布的视频/).test(el.innerText));
    if (scopes.length !== 1) return null;
    const labels = confirm ? /^(确认|确定|放弃)$/ : /^放弃$/;
    const buttons = Array.from(scopes[0].querySelectorAll('button, a, [role="button"], span'))
      .filter(el => el.offsetWidth && labels.test(el.innerText?.trim()));
    if (buttons.length !== 1) return null;
    const { x, y, width, height } = buttons[0].getBoundingClientRect();
    return { x, y, width, height };
  }, confirm);
  if (!(await human.clickWithScroll(() => box(false), { kind: 'button', step: 'dy_discard_stash' })).ok)
    throw new Error('DOUYIN_STASH_ACTION_UNCONFIRMED');
  await human.pause(750, 1250);
  if (!(await human.clickWithScroll(() => box(true), { kind: 'button', step: 'dy_confirm_discard' })).ok)
    throw new Error('DOUYIN_STASH_CONFIRM_UNAVAILABLE');
  await human.pause(750, 1250);
  if (await hasStash()) throw new Error('DOUYIN_STASH_STILL_PRESENT');
}
