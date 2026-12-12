/**
 * Bilibili (B站) upload form helpers: partition selection & cover upload verification.
 *
 * All `*InDom` callbacks are 100% self-contained (zero outer closure references) so they can
 * be passed directly to `page.evaluate(fn, arg)` in Ego Lite and tested in isolated `node:vm`.
 */

export const BILIBILI_PARTITION_ALIASES = {
  科技: ['科技', '科技数码', '人工智能', '科学科普', '知识'],
  人工智能: ['人工智能', '科技数码', '科学科普', '科技', '知识'],
  科技数码: ['科技数码', '数码', '人工智能', '科技', '知识'],
  科普: ['科学科普', '知识', '科技数码'],
  汽车: ['汽车', '汽车生活', '汽车文化'],
  萌宠: ['动物', '动物圈', '萌宠'],
};

export function expandBilibiliPartitionCandidates(target) {
  const clean = String(target || '').trim();
  if (!clean) return [];
  const aliases = BILIBILI_PARTITION_ALIASES[clean] || [clean];
  return [...new Set([clean, ...aliases].map((s) => String(s).trim()).filter(Boolean))];
}

export function matchesBilibiliPartition(actual, candidates = []) {
  const normActual = String(actual || '').replace(/\s+/g, '').trim().toLowerCase();
  if (!normActual) return false;
  for (const raw of candidates) {
    const normCand = String(raw || '').replace(/\s+/g, '').trim().toLowerCase();
    if (!normCand) continue;
    if (normActual === normCand || normActual.includes(normCand)) return true;
    if (normActual.length >= 2 && normCand.includes(normActual)) return true;
  }
  return false;
}

/**
 * Self-contained DOM callback: read current Bilibili partition selector control & value
 * across both classic `.video-human-type .select-controller` and 2026 `.bcc-select` layouts.
 */
export function readBilibiliPartitionStateInDom() {
  const toBox = (el) => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return null;
    const r = el.getBoundingClientRect();
    return r && r.width > 0 && r.height > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
  };
  const readVal = (ctrl) => {
    const inp = typeof ctrl?.querySelector === 'function' ? ctrl.querySelector('input, .bcc-select-input-inner') : null;
    const raw = (inp && typeof inp.value === 'string' && inp.value.trim()) || ctrl?.innerText || ctrl?.textContent || '';
    return String(raw).replace(/\s+/g, ' ').trim();
  };

  // 1) Classic `.video-human-type .select-controller` or `.video-human-type .bcc-select`
  const classic =
    document.querySelector('.video-human-type .select-controller') ||
    document.querySelector('.video-human-type .bcc-select-input-wrap') ||
    document.querySelector('.video-human-type .bcc-select');
  if (classic) {
    const box = toBox(classic);
    if (box) return { found: true, value: readVal(classic), box };
  }

  // 2) 2026 label-anchored 「分区」 row (`.bcc-select-input-wrap` / `.bcc-select` / `.select-controller`)
  const labels = Array.from(document.querySelectorAll('div, span, p, label')).filter((el) => {
    if ((el.childElementCount || 0) > 1) return false;
    const t = String(el.innerText || el.textContent || '').replace(/[*:\s：]+/g, '').trim();
    if (t !== '分区') return false;
    const r = el.getBoundingClientRect();
    return r && r.width > 0 && r.height > 0;
  });
  for (const lbl of labels) {
    let cur = lbl.parentElement;
    for (let d = 0; d < 4 && cur; d++) {
      if (typeof cur.querySelector === 'function') {
        const ctrl =
          cur.querySelector('.select-controller') ||
          cur.querySelector('.bcc-select-input-wrap') ||
          cur.querySelector('.bcc-select');
        const box = toBox(ctrl);
        if (box) return { found: true, value: readVal(ctrl), box };
      }
      cur = cur.parentElement;
    }
  }

  return { found: false, value: '', box: null };
}

/**
 * Self-contained DOM callback: locate the best visible Bilibili partition dropdown item
 * matching `candidates` in priority order (exact match first, then substring match).
 */
export function findBilibiliPartitionOptionInDom(candidates = []) {
  const list = Array.isArray(candidates) ? candidates.map((s) => String(s || '').trim()).filter(Boolean) : [];
  if (!list.length) return null;

  const isVisible = (el) => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    const r = el.getBoundingClientRect();
    if (!r || r.width <= 16 || r.height <= 12) return false;
    if (typeof getComputedStyle === 'function') {
      try {
        const st = getComputedStyle(el);
        if (st && (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0)) return false;
      } catch {
        /* ignore */
      }
    }
    return true;
  };

  const rawItems = Array.from(
    document.querySelectorAll(
      '.video-human-type .drop-list-v2-item, .drop-list-v2-container .drop-list-v2-item, .bcc-select-option-list li.bcc-option, .bcc-select-option-list .bcc-option, .bcc-option, [role="option"]',
    ),
  );
  const seen = new Set();
  const visibleItems = [];
  for (const el of rawItems) {
    if (seen.has(el)) continue;
    seen.add(el);
    if (typeof el.closest === 'function' && el.closest('.creation-statement-container')) continue;
    if (!isVisible(el)) continue;
    const titleAttr = String(el.getAttribute?.('title') || '').replace(/\s+/g, ' ').trim();
    const text = String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    const label = titleAttr || text;
    if (!label) continue;
    visibleItems.push({ el, titleAttr, text, label });
  }
  if (!visibleItems.length) return null;

  const buildHit = (item) => {
    const r = item.el.getBoundingClientRect();
    const drop =
      typeof item.el.closest === 'function'
        ? item.el.closest('.drop-list-v2-container, .bcc-select-option-list, [class*="drop-list"], [role="listbox"]')
        : null;
    const dr = drop && typeof drop.getBoundingClientRect === 'function' ? drop.getBoundingClientRect() : null;
    return {
      x: r.left,
      y: r.top,
      width: r.width,
      height: r.height,
      matchedText: item.label,
      containerBox:
        dr && dr.width > 40 && dr.height > 40 ? { x: dr.left, y: dr.top, width: dr.width, height: dr.height } : null,
    };
  };

  for (const cand of list) {
    const exact = visibleItems.find((it) => it.titleAttr === cand || it.text === cand);
    if (exact) return buildHit(exact);
  }
  for (const cand of list) {
    const sub = visibleItems.find((it) => it.titleAttr.includes(cand) || it.text.includes(cand));
    if (sub) return buildHit(sub);
  }
  return null;
}

/**
 * Self-contained DOM callback: inspect Bilibili's cover editor modal submit button
 * (`完成` / `确定` / `确认` / `保存`), including disabled/loading status.
 */
export function findBilibiliCoverConfirmButtonInDom() {
  const wraps = [
    ...Array.from(document.querySelectorAll('.cover-editor.bcc-dialog__wrap, .bcc-dialog__wrap')),
    ...Array.from(document.querySelectorAll('.bcc-dialog, [role="dialog"]')),
  ];
  const wrap = wraps.find((el) => {
    const r = el.getBoundingClientRect();
    return r && r.width > 350 && r.height > 250 && /封面制作|首页推荐封面|个人空间封面/.test(el.innerText || '');
  });
  if (!wrap) return null;

  const wr = wrap.getBoundingClientRect();
  const containerBox =
    wr.width > 200 && wr.height > 200
      ? {
          x: wr.left + wr.width * 0.68,
          y: wr.top + 28,
          width: Math.max(80, wr.width * 0.28),
          height: Math.min(220, Math.max(80, wr.height * 0.3)),
        }
      : null;

  const isDisabled = (b) =>
    Boolean(
      b?.disabled ||
        /disabled|loading/i.test(String(b?.className || '')) ||
        b?.getAttribute?.('aria-disabled') === 'true',
    );

  const directSubmit = wrap.querySelector('.button.submit');
  let clickable = null;
  if (directSubmit && directSubmit.getBoundingClientRect().width > 20) {
    clickable = directSubmit;
  } else {
    const btns = Array.from(wrap.querySelectorAll('button, [role="button"], .bcc-button, .button, div, span')).filter(
      (b) => {
        const r = b.getBoundingClientRect();
        return r && r.width > 30 && r.height > 20 && (b.childElementCount || 0) <= 1;
      },
    );
    clickable =
      btns.find((b) => /^(完成|确定|确认|保存)$/.test(String(b.innerText || '').replace(/\s+/g, '').trim())) || null;
  }
  if (!clickable) return null;
  const r = clickable.getBoundingClientRect();
  return {
    x: r.left,
    y: r.top,
    width: r.width,
    height: r.height,
    disabled: isDisabled(clickable),
    text: String(clickable.innerText || '').replace(/\s+/g, '').trim() || '完成',
    containerBox,
  };
}

/**
 * Self-contained DOM callback: verify whether Bilibili's main form actually displays a rendered
 * cover thumbnail rather than an empty 「+ 添加封面」 placeholder.
 */
export function inspectBilibiliCoverStateInDom() {
  const isVisible = (el) => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    const r = el.getBoundingClientRect();
    if (!r || r.width <= 0 || r.height <= 0) return false;
    if (typeof getComputedStyle === 'function') {
      try {
        const st = getComputedStyle(el);
        if (st && (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0)) return false;
      } catch {
        /* ignore */
      }
    }
    return true;
  };

  const emptyEl = document.querySelector('.cover-empty, .cover-empty-pill');
  const emptyElVisible = Boolean(emptyEl && isVisible(emptyEl));
  const emptyPromptNode = Array.from(document.querySelectorAll('div, span, button, a, label')).find((el) => {
    if ((el.childElementCount || 0) > 1 || !isVisible(el)) return false;
    return /^\+?\s*添加封面$/.test(String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim());
  });
  const hasEmptyPrompt = emptyElVisible || Boolean(emptyPromptNode);
  if (hasEmptyPrompt) {
    return { rendered: false, hasEmptyPrompt: true, hasImg: false, hasBg: false };
  }

  const coverEl = document.querySelector('.cover-main, .cover-slot, .cover, [class*="cover-preview"]');
  if (!coverEl) {
    return { rendered: false, hasEmptyPrompt: false, hasImg: false, hasBg: false };
  }

  const hasImg = Array.from(coverEl.querySelectorAll('img')).some((im) => {
    const r = im.getBoundingClientRect();
    return r && r.width > 40 && r.height > 20 && Number(im.naturalWidth || 0) > 0;
  });
  const hasBg = Array.from(coverEl.querySelectorAll('*')).some((el) => {
    if (typeof getComputedStyle !== 'function') return false;
    try {
      const bg = getComputedStyle(el)?.backgroundImage || '';
      const r = el.getBoundingClientRect();
      return bg.includes('url(') && r && r.width > 60 && r.height > 30;
    } catch {
      return false;
    }
  });

  return { rendered: hasImg || hasBg, hasEmptyPrompt: false, hasImg, hasBg };
}

/**
 * Select and verify Bilibili partition with alias expansion, one controlled retry,
 * and structured non-fatal telemetry fallback if the selected partition stays mismatched.
 */
export async function selectBilibiliPartition(
  page,
  human,
  targetPartition,
  { telemetry = null, maxAttempts = 2, pauseMs = [550, 900] } = {},
) {
  const candidates = expandBilibiliPartitionCandidates(targetPartition);
  if (!candidates.length) {
    return { ok: true, skipped: true, value: '' };
  }

  const readState = () => page.evaluate(readBilibiliPartitionStateInDom);
  const initial = await readState().catch(() => ({ found: false, value: '', box: null }));
  if (initial?.found && matchesBilibiliPartition(initial.value, candidates)) {
    console.log(`BILIBILI_PARTITION_VERIFIED: ${initial.value} (already matched)`);
    return { ok: true, value: initial.value, alreadyMatched: true, attempts: 0 };
  }

  let lastValue = initial?.value || '';
  for (let attempt = 1; attempt <= Math.max(1, maxAttempts); attempt++) {
    const openDrop = await human.clickWithScroll(
      () => readState().then((st) => st?.box || null),
      { kind: 'button', step: 'bili_open_partition' },
    );
    if (!openDrop?.ok) {
      if (attempt < maxAttempts) await human.pause(pauseMs[0], pauseMs[1]);
      continue;
    }
    await human.pause(pauseMs[0], pauseMs[1]);

    const picked = await human.clickWithScroll(
      () => page.evaluate(findBilibiliPartitionOptionInDom, candidates),
      { kind: 'button', step: 'bili_pick_partition' },
    );
    await human.pause(pauseMs[0], pauseMs[1], '选择分区后');

    const after = await readState().catch(() => ({ found: false, value: '', box: null }));
    lastValue = after?.value || lastValue;
    if (picked?.ok && matchesBilibiliPartition(lastValue, candidates)) {
      console.log(`BILIBILI_PARTITION_VERIFIED: ${lastValue} (target=${targetPartition})`);
      return { ok: true, value: lastValue, attempts: attempt };
    }
    if (attempt < maxAttempts) {
      console.warn(`[bili] 分区选择第 ${attempt} 次未生效 (当前="${lastValue}", 目标="${targetPartition}")，重试一次...`);
      await human.pressKey('Escape');
      await human.pause(300, 500);
    }
  }

  console.warn(`[bili] 分区选择未确认生效 (当前="${lastValue || 'unknown'}", 目标="${targetPartition}")`);
  telemetry?.recordFallback({
    code: 'BILIBILI_PARTITION_UNCONFIRMED',
    severity: 'medium',
    step: 'bili_pick_partition',
    message: `B站稿件分区未能确认切换为「${targetPartition}」（当前显示：「${lastValue || '未知'}」）`,
    recommendation: `请在保留打开的B站投稿页中手动核对并将分区切换为「${targetPartition}」`,
  });
  return { ok: false, expected: targetPartition, actual: lastValue };
}
