/**
 * AI-generated content disclosures across Douyin, Xiaohongshu, WeChat Channels, and Bilibili.
 * Uses HumanSession (physical wheel + curved mouse click, isTrusted=true). Any extreme fallback
 * into shadow/custom DOM click is explicitly recorded via TelemetryReporter.
 */
import { getHumanSession } from './human_ego.mjs';
import { evalAllRoots } from './ego_dom.mjs';

function sessionFor(page, tag, human) {
  return human || getHumanSession(page, { tag });
}

/**
 * 抖音：在「自主声明」行选择「内容由AI生成」并点击弹窗确定。
 */
export async function declareDouyinAiGenerated(page, { human = null, maxAttempts = 2 } = {}) {
  const h = sessionFor(page, 'dy', human);

  // Guard: wait briefly if a prior Douyin cover editor modal is still closing/saving
  for (let w = 0; w < 12; w++) {
    const coverModalOpen = await page
      .evaluate(() =>
        Array.from(document.querySelectorAll('.dy-creator-content-modal, .semi-modal, [role="dialog"]')).some((m) => {
          const r = m.getBoundingClientRect();
          return r.width > 400 && r.height > 200 && /设置竖封面|设置横封面/.test(m.innerText || '');
        }),
      )
      .catch(() => false);
    if (!coverModalOpen) break;
    await h.pause(700, 1000, '等待封面弹窗关闭');
  }

  const hasDeclRow = await page.evaluate(() =>
    Array.from(document.querySelectorAll('div, span, label')).some(
      (el) => el.childElementCount <= 1 && /^自主声明$/.test((el.innerText || '').trim()) && el.offsetWidth > 0,
    ),
  );
  if (!hasDeclRow) {
    const getExpandBox = () =>
      page.evaluate(() => {
        const btn = Array.from(document.querySelectorAll('div, span, button')).find((el) => {
          const t = (el.innerText || '').replace(/\s+/g, '').trim();
          return el.childElementCount <= 1 && el.offsetWidth > 0 && /^(扩展信息|展开扩展信息|展开更多)$/.test(t);
        });
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
      });
    const exp = await h.clickWithScroll(getExpandBox, { kind: 'button', step: 'dy_expand_info_for_ai' });
    if (exp.ok) await h.pause(600, 1000, '展开扩展信息');
  }

  const readDeclTrigger = () =>
    page.evaluate(() => {
      const lbl = Array.from(document.querySelectorAll('div, span, label')).find(
        (el) => el.childElementCount <= 1 && /^自主声明$/.test((el.innerText || '').trim()) && el.offsetWidth > 0,
      );
      const section = lbl?.closest('section') || lbl?.parentElement?.parentElement;
      const box =
        section?.querySelector('[class*="selectBox"], [class*="selectText"], .semi-select, [role="combobox"], button') ||
        Array.from(document.querySelectorAll('div, span, button')).find((el) => {
          const t = (el.innerText || '').replace(/\s+/g, '').trim();
          return el.offsetWidth > 0 && /^(请选择自主声明|添加声明|选择声明|请添加声明|内容由AI生成)$/.test(t);
        });
      if (!box) return null;
      const txt = (section?.innerText || box.innerText || '').replace(/\s+/g, ' ').trim();
      const r = box.getBoundingClientRect();
      return {
        already: /内容由AI生成/.test(txt),
        text: txt,
        x: r.left,
        y: r.top,
        width: r.width,
        height: r.height,
      };
    });

  const isDeclModalOpen = () =>
    page.evaluate(() =>
      Array.from(document.querySelectorAll('.semi-modal, .dy-creator-content-modal, [role="dialog"]')).some((m) => {
        const r = m.getBoundingClientRect();
        return r.width > 120 && r.height > 80 && /对作品内容添加声明|请选择声明类型|内容由AI生成/.test(m.innerText || '');
      }),
    );

  const getRadioBox = () =>
    page.evaluate(() => {
      const modal = Array.from(document.querySelectorAll('.semi-modal, .dy-creator-content-modal, [role="dialog"]')).find((m) => {
        const mr = m.getBoundingClientRect();
        return mr.width > 120 && mr.height > 80 && /对作品内容添加声明|请选择声明类型|内容由AI生成/.test(m.innerText || '');
      });
      if (!modal) return null;
      const lbl = Array.from(modal.querySelectorAll('label.semi-radio, label, [role="radio"]')).find((el) =>
        /内容由AI生成/.test(el.innerText || ''),
      );
      if (!lbl) return null;
      // Prefer the visible left radio+text hit region instead of blank trailing whitespace on full-width labels
      const inner = lbl.querySelector('.semi-radio-addon, .semi-radio-inner') || lbl;
      const lr = lbl.getBoundingClientRect();
      const ir = inner.getBoundingClientRect();
      const target = ir.width > 12 && ir.height > 12 ? ir : { left: lr.left, top: lr.top, width: Math.min(lr.width, 240), height: lr.height };
      if (target.width <= 0 || target.height <= 0) return null;
      return {
        x: target.left,
        y: target.top,
        width: target.width,
        height: target.height,
        vw: window.innerWidth || 1280,
        vh: window.innerHeight || 720,
      };
    });

  const getOkBox = () =>
    page.evaluate(() => {
      const modal = Array.from(document.querySelectorAll('.semi-modal, .dy-creator-content-modal, [role="dialog"]')).find((m) => {
        const mr = m.getBoundingClientRect();
        return mr.width > 120 && mr.height > 80 && /对作品内容添加声明|请选择声明类型|内容由AI生成/.test(m.innerText || '');
      });
      if (!modal) return null;
      const btn = Array.from(modal.querySelectorAll('button')).find(
        (b) => (b.innerText || '').replace(/\s+/g, '').trim() === '确定' && !b.disabled && !(b.className || '').includes('disabled'),
      );
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
    });

  const readDeclEcho = () =>
    page.evaluate(() => {
      const lbl = Array.from(document.querySelectorAll('div, span, label')).find(
        (el) => el.childElementCount <= 1 && /^自主声明$/.test((el.innerText || '').trim()) && el.offsetWidth > 0,
      );
      const section = lbl?.closest('section') || lbl?.parentElement?.parentElement;
      return (section?.innerText || '').replace(/\s+/g, ' ').trim();
    });

  const initial = await readDeclTrigger();
  if (!initial) {
    console.warn('[dy] 自主声明控件未找到');
    return { ok: false, reason: 'trigger not found' };
  }
  if (initial.already) {
    console.log('DOUYIN_AI_DECLARED');
    return { ok: true, already: true, text: initial.text };
  }

  const attempts = Math.max(1, Number(maxAttempts) || 2);
  let lastReason = 'modal not opened';
  let lastText = '';

  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (attempt > 1) {
      const cur = await readDeclTrigger();
      if (cur?.already) {
        console.log('DOUYIN_AI_DECLARED', cur.text);
        return { ok: true, already: true, text: cur.text, attempts: attempt };
      }
      await h.pause(600, 1000, `重试打开抖音自主声明(${attempt}/${attempts})`);
    }

    await h.clickWithScroll(readDeclTrigger, { kind: 'button', step: 'dy_open_ai_modal' });

    let modalReady = false;
    for (let i = 0; i < 12; i++) {
      await h.pause(300, 450);
      modalReady = await isDeclModalOpen();
      if (modalReady) break;
    }
    if (!modalReady) {
      lastReason = 'modal not opened';
      console.warn(`[dy] 自主声明弹窗未打开 (attempt=${attempt}/${attempts})`);
      continue;
    }

    const radioBox = await getRadioBox();
    let radioClick = { ok: false };
    if (radioBox) {
      const inVp =
        radioBox.x >= 4 &&
        radioBox.y >= 4 &&
        radioBox.x + radioBox.width <= radioBox.vw - 4 &&
        radioBox.y + radioBox.height <= radioBox.vh - 4;
      if (inVp) {
        await h.clickBox(radioBox, { kind: 'button' });
        radioClick = { ok: true, via: 'human_mouse' };
      } else {
        radioClick = await h.clickWithScroll(getRadioBox, { kind: 'button', step: 'dy_select_ai_radio' });
      }
    }
    if (!radioClick.ok) {
      lastReason = 'radio not found';
      console.warn(`[dy] 未找到「内容由AI生成」单选项 (attempt=${attempt}/${attempts})`);
      await h.pressKey('Escape');
      continue;
    }
    await h.pause(550, 950, '点选内容由AI生成后');

    let clickedOk = false;
    for (let i = 0; i < 8; i++) {
      const okBox = await getOkBox();
      if (okBox) {
        await h.clickBox(okBox, { kind: 'button' });
        clickedOk = true;
        break;
      }
      await h.pause(280, 420);
    }
    if (!clickedOk) {
      lastReason = 'confirm button not enabled';
      console.warn(`[dy] 自主声明「确定」按钮未启用 (attempt=${attempt}/${attempts})`);
      await h.pressKey('Escape');
      continue;
    }

    let after = '';
    for (let i = 0; i < 6; i++) {
      await h.pause(450, 750, i === 0 ? '确认AI自主声明后' : '');
      after = await readDeclEcho();
      if (/内容由AI生成/.test(after)) {
        console.log('DOUYIN_AI_DECLARED', after);
        return { ok: true, text: after, attempts: attempt };
      }
    }
    lastReason = 'echo not confirmed';
    lastText = after;
    console.warn(`[dy] 自主声明回显未确认 (attempt=${attempt}/${attempts}):`, after);
    if (await isDeclModalOpen()) {
      await h.pressKey('Escape');
    }
  }

  return { ok: false, reason: lastReason, text: lastText };
}

/**
 * 小红书：在「内容设置 → 添加内容类型声明」中选择「笔记含AI合成内容」。
 */
export async function declareXhsAiGenerated(page, { human = null } = {}) {
  const h = sessionFor(page, 'xhs', human);

  const findSelect = () =>
    page.evaluate(() => {
      const el =
        document.querySelector('[lass="declaration-wrapper"] .d-select, .declaration-wrapper .d-select') ||
        Array.from(document.querySelectorAll('.d-select')).find((d) =>
          /添加内容类型声明|内容类型声明|笔记含AI合成内容|虚构演绎/.test(d.innerText || ''),
        );
      if (!el) return null;
      const text = (el.innerText || '').replace(/\s+/g, ' ').trim();
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return {
        text,
        already: /笔记含AI合成内容|AI合成|AI生成/.test(text),
        x: r.left,
        y: r.top,
        width: r.width,
        height: r.height,
      };
    });

  let sel = await findSelect();
  if (!sel) {
    const getExpandBox = () =>
      page.evaluate(() => {
        const header = Array.from(document.querySelectorAll('div, span, button')).find(
          (el) => el.childElementCount <= 1 && /^内容设置$/.test((el.innerText || '').trim()) && el.getBoundingClientRect().width > 0,
        );
        const expand = header?.parentElement?.querySelector('[class*="expand"], [class*="toggle"], span, div');
        if (!expand || !/展开/.test(expand.innerText || '')) return null;
        const r = expand.getBoundingClientRect();
        return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
      });
    await h.clickWithScroll(getExpandBox, { kind: 'button', step: 'xhs_expand_content_settings' });
    await h.pause(500, 800);
    sel = await findSelect();
  }

  if (!sel) {
    console.warn('[xhs] 未找到「添加内容类型声明」下拉框');
    return { ok: false, reason: 'select not found' };
  }
  if (sel.already) {
    console.log('XHS_AI_DECLARED', sel.text);
    return { ok: true, already: true, text: sel.text };
  }

  await h.clickWithScroll(findSelect, { kind: 'button', step: 'xhs_open_ai_select' });
  await h.pause(750, 1250, '展开内容类型声明');

  const getOptionBox = () =>
    page.evaluate(() => {
      const scope =
        document.querySelector('.declaration-drop-down') ||
        Array.from(document.querySelectorAll('.d-popover, .d-dropdown, .d-select-dropdown')).find(
          (el) => el.getBoundingClientRect().height > 20 && /笔记含AI合成内容/.test(el.innerText || ''),
        );
      if (!scope) return null;
      const candidates = Array.from(scope.querySelectorAll('.d-option-content, .d-option, .d-grid-item, li, div')).filter(
        (el) => el.getBoundingClientRect().width > 20 && /笔记含AI合成内容|AI合成|AI生成/.test((el.innerText || '').trim()),
      );
      candidates.sort((a, b) => (a.innerText || '').length - (b.innerText || '').length);
      const hit = candidates[0];
      if (!hit) return null;
      const r = hit.getBoundingClientRect();
      return { text: (hit.innerText || '').trim(), x: r.left, y: r.top, width: r.width, height: r.height };
    });

  const optClick = await h.clickWithScroll(getOptionBox, { kind: 'button', step: 'xhs_pick_ai_option' });
  if (!optClick.ok) {
    console.warn('[xhs] 未找到「笔记含AI合成内容」选项');
    await h.pressKey('Escape');
    return { ok: false, reason: 'option not found' };
  }
  await h.pause(700, 1100, '选中AI合成声明后');

  const after = await findSelect();
  if (after?.already) {
    console.log('XHS_AI_DECLARED', after.text);
    return { ok: true, text: after.text };
  }
  console.warn('[xhs] AI合成声明回显未确认:', after?.text);
  return { ok: false, text: after?.text || '' };
}

/**
 * 微信视频号：在「视频标注」中选择「含AI生成内容」（支持 document / iframe / wujie-app shadowRoot）。
 */
export async function declareChannelsAiGenerated(page, { human = null, maxAttempts = 2 } = {}) {
  const h = sessionFor(page, 'wxch', human);

  const readTrigger = () =>
    evalAllRoots(page, (roots) => {
      const findContainerBox = (el, root, offsetX, offsetY) => {
        for (let cur = el?.parentElement; cur && cur.nodeType === 1; cur = cur.parentElement) {
          try {
            const st = getComputedStyle(cur);
            if (!/(auto|scroll)/.test(st.overflowY)) continue;
            const overflow = cur.scrollHeight - cur.clientHeight;
            if (overflow < 40 || cur.clientHeight < 180) continue;
            const cr = cur.getBoundingClientRect();
            if (cr.width > 0 && cr.height > 0) {
              return {
                x: cr.left + (offsetX || 0),
                y: cr.top + (offsetY || 0),
                width: cr.width,
                height: cr.height,
              };
            }
          } catch {
            /* ignore */
          }
        }
        let best = null;
        let bestScore = 0;
        for (const cand of Array.from(root.querySelectorAll('div, main, section, article'))) {
          try {
            const st = getComputedStyle(cand);
            if (!/(auto|scroll)/.test(st.overflowY)) continue;
            const overflow = cand.scrollHeight - cand.clientHeight;
            if (overflow < 40 || cand.clientHeight < 180) continue;
            const cr = cand.getBoundingClientRect();
            if (cr.width < 220 || cr.height < 180) continue;
            const score = cr.width * cr.height + overflow * 20;
            if (score > bestScore) {
              bestScore = score;
              best = {
                x: cr.left + (offsetX || 0),
                y: cr.top + (offsetY || 0),
                width: cr.width,
                height: cr.height,
              };
            }
          } catch {
            /* ignore */
          }
        }
        return best;
      };

      for (const { name, root, offsetX, offsetY } of roots) {
        const row =
          root.querySelector('.post-with-mark-tag') ||
          Array.from(root.querySelectorAll('.form-item')).find((el) => /视频标注/.test(el.innerText || ''));
        const disp = row?.querySelector('.select-display');
        if (disp) {
          const text = (disp.innerText || '').replace(/\s+/g, ' ').trim();
          const r = disp.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;
          return {
            root: name,
            already: /含AI生成内容/.test(text),
            text,
            x: r.left + (offsetX || 0),
            y: r.top + (offsetY || 0),
            width: r.width,
            height: r.height,
            vw: window.innerWidth || 1280,
            vh: window.innerHeight || 800,
            containerBox: findContainerBox(disp, root, offsetX, offsetY),
          };
        }
      }
      return null;
    });

  const getOptionBox = () =>
    evalAllRoots(page, (roots) => {
      for (const { root, offsetX, offsetY } of roots) {
        const opts = Array.from(
          root.querySelectorAll('.post-with-mark-tag .mark-tag-option, .mark-tag-options .mark-tag-option'),
        );
        const hit = opts.find((el) => {
          const main = el.querySelector('.option-main') || el;
          return (main.innerText || '').replace(/\s+/g, '').trim() === '含AI生成内容';
        });
        if (!hit) continue;
        try {
          const st = getComputedStyle(hit);
          if (st.display === 'none' || st.visibility === 'hidden') continue;
          const menu = hit.closest?.('.mark-tag-options') || null;
          let menuScrollBox = null;
          if (menu) {
            const mst = getComputedStyle(menu);
            if (mst.display === 'none' || mst.visibility === 'hidden') continue;
            const mr = menu.getBoundingClientRect();
            if (/(auto|scroll)/.test(mst.overflowY) && menu.scrollHeight - menu.clientHeight > 8 && mr.width > 0 && mr.height > 0) {
              menuScrollBox = {
                x: mr.left + (offsetX || 0),
                y: mr.top + (offsetY || 0),
                width: mr.width,
                height: mr.height,
              };
            }
          }
          const r = hit.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            return {
              x: r.left + (offsetX || 0),
              y: r.top + (offsetY || 0),
              width: r.width,
              height: r.height,
              vw: window.innerWidth || 1280,
              vh: window.innerHeight || 800,
              menuScrollBox,
            };
          }
        } catch {
          /* ignore */
        }
      }
      return null;
    });

  const readEcho = () =>
    evalAllRoots(page, (roots) => {
      for (const { root } of roots) {
        const disp = root.querySelector('.post-with-mark-tag .select-display');
        if (disp) return (disp.innerText || '').replace(/\s+/g, ' ').trim();
      }
      return '';
    });

  const openFallbackFn = () =>
    evalAllRoots(page, (roots) => {
      for (const { root } of roots) {
        const disp = root.querySelector('.post-with-mark-tag .select-display');
        if (disp) {
          disp.click(); // @fingerprint-fallback: wujie shadowRoot unreachable fallback
          return true;
        }
      }
      return false;
    });

  const pickFallbackFn = () =>
    evalAllRoots(page, (roots) => {
      for (const { root } of roots) {
        const opts = Array.from(
          root.querySelectorAll('.post-with-mark-tag .mark-tag-option, .mark-tag-options .mark-tag-option'),
        );
        const hit = opts.find((el) => {
          const main = el.querySelector('.option-main') || el;
          return (main.innerText || '').replace(/\s+/g, '').trim() === '含AI生成内容';
        });
        if (hit) {
          hit.click(); // @fingerprint-fallback: wujie shadowRoot unreachable fallback
          return true;
        }
      }
      return false;
    });

  const toClippedVisibleBox = (box) => {
    if (!box || box.width <= 0 || box.height <= 0) return null;
    const vw = box.vw || 1440;
    const vh = box.vh || 900;
    const visLeft = Math.max(4, box.x);
    const visRight = Math.min(vw - 4, box.x + box.width);
    const visTop = Math.max(4, box.y);
    const visBottom = Math.min(vh - 4, box.y + box.height);
    const visW = visRight - visLeft;
    const visH = visBottom - visTop;
    const minW = Math.min(18, box.width * 0.55);
    const minH = Math.min(14, box.height * 0.55);
    return visW >= minW && visH >= minH ? { x: visLeft, y: visTop, width: visW, height: visH } : null;
  };

  const initial = await readTrigger();
  if (!initial) {
    console.warn('[wxch] 未找到「视频标注」下拉框');
    return { ok: false, reason: 'trigger not found' };
  }
  if (initial.already) {
    console.log('WXCH_AI_DECLARED', initial.text);
    return { ok: true, already: true, text: initial.text };
  }

  const attempts = Math.max(1, Number(maxAttempts) || 2);
  let lastReason = 'option not found';
  let lastText = '';

  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (attempt > 1) {
      const cur = await readTrigger();
      if (cur?.already) {
        console.log('WXCH_AI_DECLARED', cur.text);
        return { ok: true, already: true, text: cur.text, attempts: attempt };
      }
      await h.pause(500, 850, `重试打开视频标注(${attempt}/${attempts})`);
    }

    let trig = typeof h.scrollToBox === 'function' ? await h.scrollToBox(readTrigger) : await readTrigger();
    if (
      trig &&
      typeof h.smoothWheel === 'function' &&
      trig.y + trig.height + 190 > (trig.vh || 900) - 12 &&
      trig.y > 220
    ) {
      const headroomDelta = Math.min(240, Math.max(100, Math.round(trig.y + trig.height + 200 - (trig.vh || 900))));
      await h.smoothWheel(headroomDelta, { targetBox: trig.containerBox || null });
      await h.pause(220, 380);
      trig = await readTrigger();
    }

    const clippedTrig = toClippedVisibleBox(trig);
    if (typeof h.scrollToBox === 'function' && typeof h.clickBox === 'function' && clippedTrig) {
      await h.clickBox(clippedTrig, { kind: 'button' });
    } else {
      await h.clickWithScroll(readTrigger, {
        kind: 'button',
        step: 'wxch_open_ai_mark',
        ...(attempt === attempts ? { fallbackFn: openFallbackFn } : {}),
      });
    }

    await h.pause(550, 900, '展开视频标注');

    let optBox = await getOptionBox();
    for (let p = 0; p < 5 && !optBox; p++) {
      await h.pause(200, 320);
      optBox = await getOptionBox();
    }

    let picked = { ok: false };
    const clippedOpt = toClippedVisibleBox(optBox);
    if (clippedOpt && typeof h.clickBox === 'function') {
      await h.clickBox(clippedOpt, { kind: 'button' });
      picked = { ok: true, via: 'human_mouse', box: clippedOpt };
    } else if (optBox?.menuScrollBox) {
      picked = await h.clickWithScroll(getOptionBox, {
        kind: 'button',
        step: 'wxch_pick_ai_option',
        scrollContainerBox: optBox.menuScrollBox,
        ...(attempt === attempts ? { fallbackFn: pickFallbackFn } : {}),
      });
    } else if (attempt < attempts) {
      lastReason = 'option not found';
      continue;
    } else {
      picked = await h.clickWithScroll(getOptionBox, {
        kind: 'button',
        step: 'wxch_pick_ai_option',
        fallbackFn: pickFallbackFn,
      });
    }

    if (!picked.ok) {
      lastReason = 'option not found';
      if (attempt < attempts) continue;
      console.warn('[wxch] 未找到「含AI生成内容」视频标注项');
      return { ok: false, reason: 'option not found' };
    }

    let afterText = '';
    for (let i = 0; i < 4; i++) {
      await h.pause(450, 750, i === 0 ? '选择视频标注后' : '');
      afterText = await readEcho();
      if (/含AI生成内容/.test(afterText)) {
        console.log('WXCH_AI_DECLARED', afterText);
        return { ok: true, text: afterText, attempts: attempt };
      }
    }

    lastReason = 'echo not confirmed';
    lastText = afterText;
    console.warn(`[wxch] 视频标注回显未确认 (attempt=${attempt}/${attempts}):`, afterText);
  }

  return lastReason === 'option not found'
    ? { ok: false, reason: 'option not found' }
    : { ok: false, reason: lastReason, text: lastText };
}

/**
 * B站：在「* 创作声明」中选择「含AI生成内容」。
 */
export async function declareBilibiliAiGenerated(page, { human = null } = {}) {
  const h = sessionFor(page, 'bili', human);

  const readTrigger = () =>
    page.evaluate(() => {
      const container =
        document.querySelector('.creation-statement-container') ||
        Array.from(document.querySelectorAll('.form-item')).find((el) =>
          /^创作声明$/.test((el.querySelector('h3.section-title-content-main')?.innerText || '').trim()),
        );
      const select = container?.querySelector('.bcc-select');
      if (!select) return null;
      const input = select.querySelector('.bcc-select-input-inner');
      const wrap = select.querySelector('.bcc-select-input-wrap') || select;
      const current = (input?.value || select.innerText || '').replace(/\s+/g, ' ').trim();
      const r = wrap.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return {
        already: /含AI生成内容/.test(current),
        text: current,
        x: r.left,
        y: r.top,
        width: r.width,
        height: r.height,
      };
    });

  const initial = await readTrigger();
  if (!initial) {
    console.warn('[bili] 未找到「创作声明」选择框');
    return { ok: false, reason: 'select not found' };
  }
  if (initial.already) {
    console.log('BILIBILI_AI_DECLARED', initial.text);
    return { ok: true, already: true, text: initial.text };
  }

  await h.clickWithScroll(readTrigger, { kind: 'button', step: 'bili_open_ai_select' });
  await h.pause(600, 1000, '展开创作声明');

  const getOptionBox = () =>
    page.evaluate(() => {
      const list = document.querySelector('.creation-statement-container .bcc-select-option-list') || document;
      const hit = Array.from(list.querySelectorAll('li.bcc-option, .bcc-option')).find(
        (el) => (el.innerText || '').replace(/\s+/g, '').trim() === '含AI生成内容',
      );
      if (!hit) return null;
      const r = hit.getBoundingClientRect();
      return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
    });

  const optClick = await h.clickWithScroll(getOptionBox, { kind: 'button', step: 'bili_pick_ai_option' });
  if (!optClick.ok) {
    console.warn('[bili] 未找到「含AI生成内容」创作声明项');
    return { ok: false, reason: 'option not found' };
  }
  await h.pause(600, 1000, '选择创作声明后');

  const after = await page.evaluate(() => {
    const inp = document.querySelector('.creation-statement-container .bcc-select-input-inner');
    return (inp?.value || '').trim();
  });
  const ok = /含AI生成内容/.test(after);
  if (ok) {
    console.log('BILIBILI_AI_DECLARED', after);
    return { ok: true, text: after };
  }
  console.warn('[bili] 创作声明回显未确认:', after);
  return { ok: false, text: after };
}
