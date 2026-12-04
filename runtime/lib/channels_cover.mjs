/**
 * WeChat Channels (微信视频号) dual-cover upload helpers.
 *
 * Handles both 个人主页卡片 (3:4 vertical) and 分享卡片 (4:3 horizontal) cover slots
 * across Wujie shadowRoot / iframe and top-level document roots with:
 * - Explicit prior-modal dismissal wait between slots
 * - Hover-reveal support + one controlled retry on opening the card editor
 * - Multi-root dialog detection across all upload trigger labels + dialog-scoped image <input type="file"> fallback
 * - Structured non-fatal telemetry recording on failure (never silently swallowed)
 */
import { evalAllRoots } from './ego_dom.mjs';

export const CHANNELS_COVER_UPLOAD_LABEL_RE = /^(上传封面|更换封面|重新上传|本地上传|上传图片)$/;
export const CHANNELS_COVER_CONFIRM_LABEL_RE = /^(确认|确定|完成)$/;

export const CHANNELS_COVER_DIALOG_FILE_INPUT_SELECTORS = [
  '.crop-area input[type="file"][accept*="image"]',
  '.cover-slider-wrap input[type="file"][accept*="image"]',
  '.weui-desktop-dialog input[type="file"][accept*="image"]',
  '.weui-desktop-dialog__wrp input[type="file"][accept*="image"]',
  '.finder-dialog input[type="file"][accept*="image"]',
  '[role="dialog"] input[type="file"][accept*="image"]',
  '[class*="cover-dialog"] input[type="file"][accept*="image"]',
  '[class*="cover-modal"] input[type="file"][accept*="image"]',
  '[class*="cover-set"] input[type="file"][accept*="image"]',
  '[class*="cover"][class*="dialog"] input[type="file"][accept*="image"]',
  '[class*="cover"][class*="modal"] input[type="file"][accept*="image"]',
  '[class*="dialog"] input[type="file"][accept*="image"]',
  '[class*="modal"] input[type="file"][accept*="image"]',
  '.crop-area input[type="file"][accept*="png"]',
  '.crop-area input[type="file"][accept*="jpg"]',
  '.crop-area input[type="file"][accept*="jpeg"]',
];

export function getChannelsCoverSlotMeta(slotKind) {
  const isVert = slotKind === 'vertical';
  return {
    slotKind: isVert ? 'vertical' : 'horizontal',
    isVert,
    labelHint: isVert ? '个人主页卡片' : '分享卡片',
    ratioHint: isVert ? '3:4' : '4:3',
    otherLabelHint: isVert ? '分享卡片' : '个人主页卡片',
    otherRatioHint: isVert ? '4:3' : '3:4',
  };
}

/**
 * Order roots so Wujie micro-frontend roots are inspected ahead of top-level `document`,
 * while NEVER excluding `document` (supporting portaled modals and non-Wujie layouts).
 */
export function orderRootsPreferApp(roots = []) {
  const rank = (name) => {
    if (name === 'wujie-shadow') return 0;
    if (name === 'wujie-iframe') return 1;
    if (name === 'document') return 3;
    return 2;
  };
  return Array.from(roots || [])
    .map((entry, index) => ({ entry, index, r: rank(entry?.name) }))
    .sort((a, b) => a.r - b.r || a.index - b.index)
    .map((x) => x.entry);
}

/**
 * Self-contained DOM callback for `evalAllRoots(page, inspectChannelsCoverCardInRoots, cfg)`.
 * Locates the requested cover card (`vertical` 3:4 or `horizontal` 4:3) across all roots,
 * returning distinct boxes for the card wrap, thumbnail preview (hover target), and visible edit button.
 *
 * IMPORTANT: Must remain 100% self-contained (zero outer closure references) because `evalAllRoots`
 * serializes this function via `fn.toString()`.
 */
export function inspectChannelsCoverCardInRoots(roots, cfg = {}) {
  const isVert = Boolean(cfg?.isVert);
  const labelHint = cfg?.labelHint || (isVert ? '个人主页卡片' : '分享卡片');
  const ratioHint = cfg?.ratioHint || (isVert ? '3:4' : '4:3');
  const otherLabelHint = cfg?.otherLabelHint || (isVert ? '分享卡片' : '个人主页卡片');
  const otherRatioHint = cfg?.otherRatioHint || (isVert ? '4:3' : '3:4');

  const rootRank = (name) => {
    if (name === 'wujie-shadow') return 0;
    if (name === 'wujie-iframe') return 1;
    if (name === 'document') return 3;
    return 2;
  };
  const orderedRoots = Array.from(roots || [])
    .map((entry, index) => ({ entry, index, r: rootRank(entry?.name) }))
    .sort((a, b) => a.r - b.r || a.index - b.index)
    .map((x) => x.entry);

  const getStyle = (el) => {
    try {
      const view = el?.ownerDocument?.defaultView || (typeof window !== 'undefined' ? window : null);
      if (view && typeof view.getComputedStyle === 'function') return view.getComputedStyle(el);
      if (typeof getComputedStyle === 'function') return getComputedStyle(el);
    } catch {
      /* ignore */
    }
    return null;
  };

  const isDocRoot = (node) => typeof node?.tagName === 'string' && /^(HTML|BODY)$/i.test(node.tagName);

  const isVisible = (el, requirePointer = false) => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    const r = el.getBoundingClientRect();
    if (!r || r.width <= 0 || r.height <= 0) return false;
    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
      const st = getStyle(cur);
      if (!st) continue;
      if (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse') return false;
      const rawOp = st.opacity;
      if (rawOp != null && String(rawOp).trim() !== '') {
        const op = Number(rawOp);
        if (Number.isFinite(op) && op <= 0) return false;
      }
      if (requirePointer && cur === el && String(st.pointerEvents || '').toLowerCase() === 'none') {
        return false;
      }
      if (cur !== el && !isDocRoot(cur)) {
        const ov = `${st.overflow || ''} ${st.overflowX || ''} ${st.overflowY || ''}`;
        if (/(hidden|clip)/i.test(ov)) {
          const cr = cur.getBoundingClientRect();
          if (cr && (cr.width <= 2 || cr.height <= 2)) return false;
        }
        const clip = String(st.clip || '').trim();
        if (/^rect\(\s*0(?:px)?\s*,\s*0(?:px)?\s*,\s*0(?:px)?\s*,\s*0(?:px)?\s*\)$/i.test(clip)) return false;
        const clipPath = String(st.clipPath || '').trim();
        if (/^inset\(\s*(?:50|100)%/i.test(clipPath)) return false;
      }
    }
    return true;
  };

  const toBox = (el, offsetX, offsetY) => {
    const r = el.getBoundingClientRect();
    return {
      x: r.left + (offsetX || 0),
      y: r.top + (offsetY || 0),
      width: r.width,
      height: r.height,
    };
  };

  const textOf = (el) => String(el?.innerText || el?.textContent || '').replace(/\s+/g, ' ').trim();
  const compactOf = (el) => String(el?.innerText || el?.textContent || '').replace(/\s+/g, '').trim();

  const isInsideDialog = (el) => {
    if (typeof el?.closest !== 'function') return false;
    return Boolean(
      el.closest(
        '.weui-desktop-dialog, .weui-desktop-dialog__wrp, .finder-dialog, [role="dialog"], .crop-area, .cover-set-footer, [class*="cover-dialog"], [class*="cover-modal"]',
      ),
    );
  };

  const containsBothSlots = (txt) =>
    (txt.includes(labelHint) && txt.includes(otherLabelHint)) ||
    (txt.includes(ratioHint) && txt.includes(otherRatioHint));

  const areaOf = (el) => {
    const r = el.getBoundingClientRect();
    return Math.max(0, r.width) * Math.max(0, r.height);
  };

  const wrapSelectors = isVert
    ? ['.vertical-cover-wrap', '[class*="vertical-cover"]', '[class*="profile-cover"]']
    : [
        '.horizon-cover-wrap',
        '.horizontal-cover-wrap',
        '[class*="horizon-cover"]',
        '[class*="horizontal-cover"]',
        '[class*="share-cover"]',
      ];

  const previewSelectors = isVert
    ? [
        '.vertical-img-wrap',
        '[class*="vertical-img"]',
        '[class*="img-wrap"]',
        '[class*="cover-img"]',
        '[class*="cover-preview"]',
        'img',
      ]
    : [
        '.horizon-img-wrap',
        '.horizontal-img-wrap',
        '.share-img-wrap',
        '[class*="horizon-img"]',
        '[class*="horizontal-img"]',
        '[class*="share-img"]',
        '[class*="img-wrap"]',
        '[class*="cover-img"]',
        '[class*="cover-preview"]',
        'img',
      ];

  const EDIT_CLASS_RE = /(?:^|\s|[-_])(edit-btn|edit-cover|cover-edit)(?:$|\s|[-_])/i;
  const EDIT_TEXT_RE = /^(编辑封面|更换封面|修改封面|编辑|设置封面|上传封面)$/;

  for (const { name, root, offsetX, offsetY } of orderedRoots) {
    if (!root || typeof root.querySelectorAll !== 'function') continue;

    let cardEl = null;

    // 1. Slot-specific container selectors (skip hidden/zero-size/dialog elements)
    for (const sel of wrapSelectors) {
      const matches = Array.from(root.querySelectorAll(sel)).filter((el) => {
        if (isInsideDialog(el) || !isVisible(el)) return false;
        const r = el.getBoundingClientRect();
        if (r.width <= 30 || r.height <= 30 || r.width > 640 || r.height > 640) return false;
        return !containsBothSlots(textOf(el));
      });
      if (matches.length) {
        const leaf = matches.filter(
          (a) => !matches.some((b) => b !== a && typeof a.contains === 'function' && a.contains(b)),
        );
        const pool = leaf.length ? leaf : matches;
        pool.sort((a, b) => areaOf(a) - areaOf(b));
        cardEl = pool[0];
        break;
      }
    }

    // 2. Generic cover-card containers matched by slot text (分享卡片/4:3 or 个人主页卡片/3:4)
    if (!cardEl) {
      const allCards = Array.from(
        root.querySelectorAll('[class*="cover-wrap"], [class*="cover-card"], [class*="cover-item"], [class*="img-popover-wrap"]'),
      ).filter((el) => {
        if (isInsideDialog(el) || !isVisible(el)) return false;
        const r = el.getBoundingClientRect();
        return r.width > 30 && r.height > 30 && r.width <= 640 && r.height <= 640;
      });

      const textMatched = allCards.filter((el) => {
        const txt = textOf(el);
        if (containsBothSlots(txt)) return false;
        if (txt.includes(otherLabelHint) || txt.includes(otherRatioHint)) return false;
        return txt.includes(labelHint) || txt.includes(ratioHint);
      });
      if (textMatched.length) {
        textMatched.sort((a, b) => areaOf(a) - areaOf(b));
        cardEl = textMatched[0];
      } else {
        // Check label-anchored card containers when card wrapper does not use `cover-wrap` class
        const labelNodes = Array.from(root.querySelectorAll('div, span, p, label')).filter((el) => {
          if (isInsideDialog(el) || !isVisible(el) || (el.childElementCount || 0) > 2) return false;
          const txt = textOf(el);
          return (
            txt.length <= 24 &&
            !containsBothSlots(txt) &&
            !txt.includes(otherLabelHint) &&
            !txt.includes(otherRatioHint) &&
            (txt.includes(labelHint) || txt.includes(ratioHint))
          );
        });
        for (const lbl of labelNodes) {
          let cur = lbl.parentElement;
          for (let d = 0; d < 3 && cur && cur.nodeType === 1; d++) {
            const r = cur.getBoundingClientRect();
            const txt = textOf(cur);
            if (
              !isInsideDialog(cur) &&
              isVisible(cur) &&
              r.width >= 40 &&
              r.width <= 520 &&
              r.height >= 40 &&
              r.height <= 520 &&
              !containsBothSlots(txt) &&
              !txt.includes(otherLabelHint) &&
              !txt.includes(otherRatioHint) &&
              cur.querySelector('img, .edit-btn, [class*="edit-btn"], [class*="img-wrap"], [class*="cover"]')
            ) {
              cardEl = cur;
              break;
            }
            cur = cur.parentElement;
          }
          if (cardEl) break;
        }
      }

      // 3. Leaf positional fallback when two distinct card wraps exist without text labels
      if (!cardEl && allCards.length >= 2) {
        const nonOuter = allCards.filter((a) => {
          if (containsBothSlots(textOf(a))) return false;
          const childCards = allCards.filter((b) => b !== a && typeof a.contains === 'function' && a.contains(b));
          return childCards.length < 2;
        });
        const leafCards = nonOuter.filter(
          (a) => !nonOuter.some((b) => b !== a && typeof a.contains === 'function' && a.contains(b)),
        );
        const pool = leafCards.length >= 2 ? leafCards : nonOuter;
        if (pool.length >= 2) {
          cardEl = isVert ? pool[0] : pool[1];
        }
      }
    }

    if (!cardEl) continue;

    const cardBox = toBox(cardEl, offsetX, offsetY);
    if (cardBox.width <= 20 || cardBox.height <= 20) continue;

    // Inspect edit triggers inside cardEl (explicitly detecting hover-hidden .edit-btn)
    const editCandidates = Array.from(
      cardEl.querySelectorAll(
        '.edit-btn, [class*="edit-btn"], [class*="edit-cover"], [class*="cover-edit"], button, [role="button"], a, span, div',
      ),
    );
    let hasHiddenEditBtn = false;
    const visibleEdits = [];
    const seenEdits = new Set();

    for (const el of editCandidates) {
      if (seenEdits.has(el)) continue;
      seenEdits.add(el);
      const cls = String(el.className || '');
      const isEditClass = EDIT_CLASS_RE.test(cls);
      const compact = compactOf(el);
      const isEditText = (el.childElementCount || 0) <= 2 && EDIT_TEXT_RE.test(compact);
      if (!isEditClass && !isEditText) continue;

      const vis = isVisible(el, true);
      const r = el.getBoundingClientRect();
      if (!vis || !r || r.width < 16 || r.height < 14) {
        if (isEditClass || isEditText) hasHiddenEditBtn = true;
        continue;
      }
      visibleEdits.push({
        el,
        isEditClass,
        area: Math.max(0, r.width) * Math.max(0, r.height),
      });
    }

    visibleEdits.sort((a, b) => Number(b.isEditClass) - Number(a.isEditClass) || a.area - b.area);
    const editBox = visibleEdits[0] ? toBox(visibleEdits[0].el, offsetX, offsetY) : null;

    // Inspect visible thumbnail / image preview area (ideal hover target & alternate click target)
    let previewBox = null;
    for (const psel of previewSelectors) {
      const pMatches = Array.from(cardEl.querySelectorAll(psel)).filter((el) => {
        if (!isVisible(el)) return false;
        const r = el.getBoundingClientRect();
        return r.width >= 36 && r.height >= 36;
      });
      if (pMatches.length) {
        pMatches.sort((a, b) => areaOf(b) - areaOf(a));
        previewBox = toBox(pMatches[0], offsetX, offsetY);
        break;
      }
    }
    if (!previewBox) {
      for (const psel of previewSelectors) {
        const pMatches = Array.from(cardEl.querySelectorAll(psel)).filter((el) => {
          if (!isVisible(el)) return false;
          const r = el.getBoundingClientRect();
          return r.width >= 20 && r.height >= 20;
        });
        if (pMatches.length) {
          pMatches.sort((a, b) => areaOf(b) - areaOf(a));
          previewBox = toBox(pMatches[0], offsetX, offsetY);
          break;
        }
      }
    }

    const cardText = textOf(cardEl);
    const generating = /生成中|截取中/.test(cardText) && !editBox;

    return {
      found: true,
      root: name,
      cardBox,
      previewBox,
      editBox,
      hasHiddenEditBtn,
      generating,
      cardText: cardText.slice(0, 80),
    };
  }

  return null;
}

/**
 * Self-contained DOM callback for `evalAllRoots(page, inspectChannelsCoverDialogInRoots, cfg)`.
 * Inspects ALL roots (Wujie shadowRoot/iframe AND top-level document) for an active WeChat Channels
 * cover editor dialog, its upload trigger button, dialog-scoped image `<input type="file">`, and
 * confirm button.
 *
 * IMPORTANT: Must remain 100% self-contained (zero outer closure references).
 */
export function inspectChannelsCoverDialogInRoots(roots, cfg = {}) {
  const UPLOAD_RE = /^(上传封面|更换封面|重新上传|本地上传|上传图片)$/;
  const STRICT_PORTAL_UPLOAD_RE = /^(上传封面|重新上传|本地上传|上传图片)$/;
  const CONFIRM_RE = /^(确认|确定|完成)$/;
  const MAIN_FORM_CARD_SEL =
    '.vertical-cover-wrap, .horizon-cover-wrap, .horizontal-cover-wrap, [class*="vertical-cover"], [class*="horizon-cover"], [class*="horizontal-cover"], [class*="share-cover"]';
  const MAIN_FORM_GUARD_SEL =
    'input[placeholder*="短标题"], .post-desc-box, .vertical-cover-wrap, .horizon-cover-wrap, .horizontal-cover-wrap';

  const DEFAULT_FILE_SELECTORS = [
    '.crop-area input[type="file"][accept*="image"]',
    '.cover-slider-wrap input[type="file"][accept*="image"]',
    '.weui-desktop-dialog input[type="file"][accept*="image"]',
    '.weui-desktop-dialog__wrp input[type="file"][accept*="image"]',
    '.finder-dialog input[type="file"][accept*="image"]',
    '[role="dialog"] input[type="file"][accept*="image"]',
    '[class*="cover-dialog"] input[type="file"][accept*="image"]',
    '[class*="cover-modal"] input[type="file"][accept*="image"]',
    '[class*="cover-set"] input[type="file"][accept*="image"]',
    '[class*="cover"][class*="dialog"] input[type="file"][accept*="image"]',
    '[class*="cover"][class*="modal"] input[type="file"][accept*="image"]',
    '[class*="dialog"] input[type="file"][accept*="image"]',
    '[class*="modal"] input[type="file"][accept*="image"]',
    '.crop-area input[type="file"][accept*="png"]',
    '.crop-area input[type="file"][accept*="jpg"]',
    '.crop-area input[type="file"][accept*="jpeg"]',
  ];
  const fileInputSelectors =
    Array.isArray(cfg?.fileInputSelectors) && cfg.fileInputSelectors.length
      ? cfg.fileInputSelectors
      : DEFAULT_FILE_SELECTORS;

  const rootRank = (name) => {
    if (name === 'wujie-shadow') return 0;
    if (name === 'wujie-iframe') return 1;
    if (name === 'document') return 3;
    return 2;
  };
  const orderedRoots = Array.from(roots || [])
    .map((entry, index) => ({ entry, index, r: rootRank(entry?.name) }))
    .sort((a, b) => a.r - b.r || a.index - b.index)
    .map((x) => x.entry);

  const getStyle = (el) => {
    try {
      const view = el?.ownerDocument?.defaultView || (typeof window !== 'undefined' ? window : null);
      if (view && typeof view.getComputedStyle === 'function') return view.getComputedStyle(el);
      if (typeof getComputedStyle === 'function') return getComputedStyle(el);
    } catch {
      /* ignore */
    }
    return null;
  };

  const isDocRoot = (node) => typeof node?.tagName === 'string' && /^(HTML|BODY)$/i.test(node.tagName);

  const isVisible = (el, allowZeroOpacitySelf = false) => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    const r = el.getBoundingClientRect();
    if (!r || r.width <= 0 || r.height <= 0) return false;
    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
      const st = getStyle(cur);
      if (!st) continue;
      if (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse') return false;
      const checkOp = cur !== el || !allowZeroOpacitySelf;
      if (checkOp) {
        const rawOp = st.opacity;
        if (rawOp != null && String(rawOp).trim() !== '') {
          const op = Number(rawOp);
          if (Number.isFinite(op) && op <= 0) return false;
        }
      }
      if (cur !== el && !isDocRoot(cur)) {
        const ov = `${st.overflow || ''} ${st.overflowX || ''} ${st.overflowY || ''}`;
        if (/(hidden|clip)/i.test(ov)) {
          const cr = cur.getBoundingClientRect();
          if (cr && (cr.width <= 2 || cr.height <= 2)) return false;
        }
        const clip = String(st.clip || '').trim();
        if (/^rect\(\s*0(?:px)?\s*,\s*0(?:px)?\s*,\s*0(?:px)?\s*,\s*0(?:px)?\s*\)$/i.test(clip)) return false;
        const clipPath = String(st.clipPath || '').trim();
        if (/^inset\(\s*(?:50|100)%/i.test(clipPath)) return false;
      }
    }
    return true;
  };

  const toBox = (el, offsetX, offsetY) => {
    const r = el.getBoundingClientRect();
    return {
      x: r.left + (offsetX || 0),
      y: r.top + (offsetY || 0),
      width: r.width,
      height: r.height,
    };
  };

  const compactOf = (el) => String(el?.innerText || el?.textContent || '').replace(/\s+/g, '').trim();
  const textOf = (el) => String(el?.innerText || el?.textContent || '').replace(/\s+/g, ' ').trim();

  const isImageAccept = (inp) => {
    const acc = String(inp?.getAttribute?.('accept') ?? inp?.accept ?? '').toLowerCase();
    if (!acc || /video/.test(acc)) return false;
    return /image|\.(?:jpe?g|png|webp)\b/.test(acc);
  };

  const isDisabledBtn = (btn) =>
    Boolean(
      btn?.disabled ||
        /disabled/i.test(String(btn?.className || '')) ||
        btn?.getAttribute?.('aria-disabled') === 'true',
    );

  const findUploadBtnIn = (scope, rootName, offsetX, offsetY, excludeCardWraps) => {
    if (!scope || typeof scope.querySelectorAll !== 'function') return null;
    const nodes = Array.from(
      scope.querySelectorAll('.crop-area .wrap, .cover-slider-wrap .wrap, button, label, a, [role="button"], div, span'),
    );
    const seen = new Set();
    const candidates = [];
    for (const el of nodes) {
      if (seen.has(el)) continue;
      seen.add(el);
      if (excludeCardWraps && typeof el.closest === 'function' && el.closest(MAIN_FORM_CARD_SEL)) continue;
      if (!isVisible(el)) continue;
      const r = el.getBoundingClientRect();
      if (!r || r.width < 30 || r.height < 20 || r.width > 480 || r.height > 220) continue;
      if ((el.childElementCount || 0) > 3) continue;
      const t = compactOf(el);
      if (!UPLOAD_RE.test(t)) continue;
      candidates.push({
        el,
        text: t,
        area: r.width * r.height,
        children: el.childElementCount || 0,
      });
    }
    if (!candidates.length) return null;
    candidates.sort((a, b) => a.area - b.area || a.children - b.children);
    const best = candidates[0];
    return {
      ...toBox(best.el, offsetX, offsetY),
      text: best.text,
      root: rootName,
    };
  };

  const findConfirmBtnIn = (scopes, root, rootName, offsetX, offsetY) => {
    const candidates = [];
    const seen = new Set();
    const addBtn = (btn, priority) => {
      if (!btn || seen.has(btn)) return;
      seen.add(btn);
      if (!isVisible(btn)) return;
      const r = btn.getBoundingClientRect();
      if (!r || r.width <= 20 || r.height <= 14) return;
      const t = compactOf(btn);
      if (priority > 0 && !CONFIRM_RE.test(t)) return;
      const disabled = isDisabledBtn(btn);
      const isPrimary = /primary/i.test(String(btn.className || ''));
      candidates.push({ btn, priority, disabled, isPrimary, text: t });
    };

    // Priority 0: explicit `.cover-set-footer` confirm/primary button (never cancel or empty-text icon buttons)
    for (const btn of Array.from(root.querySelectorAll('.cover-set-footer button.weui-desktop-btn_primary, .cover-set-footer button'))) {
      const t = compactOf(btn);
      const isPrimary = /primary/i.test(String(btn.className || ''));
      if (CONFIRM_RE.test(t) || (isPrimary && !/取消|关闭|返回|上一步|删除/.test(t))) {
        addBtn(btn, 0);
      }
    }

    // Priority 1: buttons inside detected cover dialog scopes
    for (const sc of scopes) {
      if (!sc || typeof sc.querySelectorAll !== 'function') continue;
      for (const btn of Array.from(
        sc.querySelectorAll('.weui-desktop-dialog__ft button, .finder-dialog-footer button, button, [role="button"]'),
      )) {
        addBtn(btn, 1);
      }
    }

    if (!candidates.length) return null;
    candidates.sort(
      (a, b) =>
        Number(a.disabled) - Number(b.disabled) ||
        a.priority - b.priority ||
        Number(b.isPrimary) - Number(a.isPrimary),
    );
    const best = candidates[0];
    return {
      ...toBox(best.btn, offsetX, offsetY),
      text: best.text || '确认',
      disabled: best.disabled,
      root: rootName,
    };
  };

  let fallbackOpen = null;

  for (const { name, root, offsetX, offsetY } of orderedRoots) {
    if (!root || typeof root.querySelectorAll !== 'function') continue;

    const visibleFooters = Array.from(root.querySelectorAll('.cover-set-footer')).filter((el) => {
      if (!isVisible(el)) return false;
      const r = el.getBoundingClientRect();
      return r.width >= 20 && r.height >= 14;
    });

    const visibleCropAreas = Array.from(root.querySelectorAll('.crop-area, .cover-slider-wrap')).filter((el) => {
      if (!isVisible(el)) return false;
      const r = el.getBoundingClientRect();
      return r.width >= 40 && r.height >= 40;
    });

    const visibleDialogContainers = Array.from(
      root.querySelectorAll(
        '.weui-desktop-dialog, .weui-desktop-dialog__wrp, .finder-dialog, [role="dialog"], [class*="cover-dialog"], [class*="cover-modal"], [class*="cover-set"], [class*="dialog"], [class*="modal"]',
      ),
    ).filter((el) => {
      if (isDocRoot(el) || String(el.tagName || '').toUpperCase() === 'WUJIE-APP') return false;
      if (!isVisible(el)) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 200 || r.height < 120) return false;
      if (typeof el.querySelector === 'function' && el.querySelector(MAIN_FORM_GUARD_SEL)) return false;

      const hasCoverSub =
        visibleCropAreas.some((c) => typeof el.contains === 'function' && el.contains(c)) ||
        visibleFooters.some((f) => typeof el.contains === 'function' && el.contains(f));
      if (hasCoverSub) return true;

      if (findUploadBtnIn(el, name, offsetX, offsetY, false)) return true;

      const txt = textOf(el);
      const hasCoverText = /封面|裁剪/.test(txt);
      if (!hasCoverText) return false;

      const hasImgInput = Array.from(el.querySelectorAll('input[type="file"]')).some(
        (inp) => !inp.disabled && isImageAccept(inp),
      );
      if (hasImgInput) return true;

      const hasConfirmBtn = Array.from(el.querySelectorAll('button, [role="button"]')).some(
        (b) => isVisible(b) && CONFIRM_RE.test(compactOf(b)) && b.getBoundingClientRect().width > 20,
      );
      if (hasConfirmBtn) return true;

      const cls = String(el.className || '');
      if (/cover-dialog|cover-modal|cover-set/i.test(cls) && /封面|裁剪|上传|确认|确定|完成/.test(txt)) {
        return true;
      }
      return false;
    });

    const dialogScopes = [];
    const seenScopes = new Set();
    const pushScope = (el) => {
      if (!el || seenScopes.has(el)) return;
      seenScopes.add(el);
      dialogScopes.push(el);
    };
    for (const el of visibleCropAreas) pushScope(el);
    for (const el of visibleDialogContainers) pushScope(el);
    for (const el of visibleFooters) pushScope(el);

    // 1. Upload trigger button (Pass 1: inside active dialog scopes; Pass 2: portal fallback excluding card wraps)
    let uploadButton = null;
    for (const sc of dialogScopes) {
      uploadButton = findUploadBtnIn(sc, name, offsetX, offsetY, false);
      if (uploadButton) break;
    }

    let portalOpen = false;
    if (!uploadButton) {
      const candidate = findUploadBtnIn(root, name, offsetX, offsetY, true);
      if (candidate) {
        if (STRICT_PORTAL_UPLOAD_RE.test(candidate.text)) {
          uploadButton = candidate;
          portalOpen = true;
        } else if (dialogScopes.length > 0) {
          uploadButton = candidate;
        }
      }
    }

    const rootOpen = dialogScopes.length > 0 || portalOpen;
    if (!rootOpen) continue;

    // 2. Dialog-scoped image <input type="file"> fallback (zero DOM mutation)
    let fileInput = null;
    const matchedSelectors = [];
    let matchedAccept = '';
    const isInsideDialogScope = (inp) => {
      if (dialogScopes.some((sc) => sc === inp || (typeof sc.contains === 'function' && sc.contains(inp)))) {
        return true;
      }
      if (typeof inp?.closest === 'function') {
        const dlg = inp.closest(
          '.crop-area, .cover-slider-wrap, .weui-desktop-dialog, .weui-desktop-dialog__wrp, .finder-dialog, [role="dialog"], [class*="cover-dialog"], [class*="cover-modal"], [class*="cover-set"], [class*="dialog"], [class*="modal"]',
        );
        if (dlg && isVisible(dlg) && !dlg.querySelector?.(MAIN_FORM_GUARD_SEL)) return true;
      }
      return false;
    };

    for (const sel of fileInputSelectors) {
      let nodes = [];
      try {
        nodes = Array.from(root.querySelectorAll(sel));
      } catch {
        continue;
      }
      const valid = nodes.find((inp) => {
        if (inp.disabled || !isImageAccept(inp)) return false;
        if (!isInsideDialogScope(inp)) return false;
        const selfVis = isVisible(inp, true);
        const parentVis = Boolean(inp.parentElement && isVisible(inp.parentElement));
        const inVisScope = dialogScopes.some((sc) => typeof sc.contains === 'function' && sc.contains(inp));
        return selfVis || parentVis || inVisScope;
      });
      if (valid) {
        matchedSelectors.push(sel);
        if (!matchedAccept) {
          matchedAccept = String(valid.getAttribute?.('accept') ?? valid.accept ?? '');
        }
      }
    }

    if (matchedSelectors.length > 0) {
      fileInput = {
        selector: matchedSelectors[0],
        selectors: matchedSelectors,
        root: name,
        accept: matchedAccept,
      };
    }

    // 3. Confirm button inside cover dialog
    const confirmScopes = dialogScopes.length > 0 ? dialogScopes : portalOpen ? [root] : [];
    const confirmButton = findConfirmBtnIn(confirmScopes, root, name, offsetX, offsetY);

    const result = {
      open: true,
      root: name,
      uploadButton,
      fileInput,
      confirmButton,
      scopeCount: dialogScopes.length,
    };

    if (uploadButton || fileInput || confirmButton) {
      return result;
    }
    if (!fallbackOpen) {
      fallbackOpen = result;
    }
  }

  return (
    fallbackOpen || {
      open: false,
      root: null,
      uploadButton: null,
      fileInput: null,
      confirmButton: null,
      scopeCount: 0,
    }
  );
}

/**
 * Wait until any WeChat Channels cover editor dialog (`.cover-set-footer` / `.crop-area` / visible cover dialog)
 * is completely closed/unmounted across ALL roots.
 */
export async function waitChannelsCoverDialogClosed(
  page,
  human,
  {
    maxTicks = 16,
    pollPauseMs = [380, 620],
    initialPause = false,
    initialPauseMs = [450, 750],
    label = '',
    evalRoots = evalAllRoots,
  } = {},
) {
  if (initialPause) {
    await human.pause(initialPauseMs[0], initialPauseMs[1], label);
  }
  for (let tick = 0; tick <= maxTicks; tick++) {
    const st = await evalRoots(page, inspectChannelsCoverDialogInRoots, {
      fileInputSelectors: CHANNELS_COVER_DIALOG_FILE_INPUT_SELECTORS,
    }).catch(() => ({ open: false }));
    if (!st?.open) {
      return { closed: true, ticks: tick };
    }
    if (tick < maxTicks) {
      await human.pause(pollPauseMs[0], pollPauseMs[1]);
    }
  }
  return { closed: false, ticks: maxTicks };
}

/**
 * Upload a single WeChat Channels cover slot (`vertical` 3:4 or `horizontal` 4:3).
 */
export async function uploadSingleChannelsCoverSlot(
  page,
  human,
  {
    slotKind,
    filePath,
    telemetry = null,
    evalRoots = evalAllRoots,
    cardWaitTicks = 10,
    cardWaitPauseMs = [500, 800],
    hoverPauseMs = [240, 420],
    openMaxAttempts = 2,
    dialogWaitTicks = 12,
    dialogOpenFailFastTicks = 6,
    dialogPollPauseMs = [450, 750],
    retryPauseMs = [450, 750],
    chooserTimeoutMs = 10_000,
    previewPauseMs = [2200, 3400],
    confirmWaitTicks = 8,
    confirmWaitPauseMs = [400, 650],
    confirmSettlePauseMs = [700, 1200],
    closeMaxTicks = 16,
    closePollPauseMs = [380, 620],
  } = {},
) {
  const meta = getChannelsCoverSlotMeta(slotKind);
  const { labelHint, ratioHint } = meta;

  const inspectCard = () => evalRoots(page, inspectChannelsCoverCardInRoots, meta);
  const inspectDialog = () =>
    evalRoots(page, inspectChannelsCoverDialogInRoots, {
      fileInputSelectors: CHANNELS_COVER_DIALOG_FILE_INPUT_SELECTORS,
    });

  const recordFailure = (reason, detail = '') => {
    const suffix = detail ? `（${detail}）` : '';
    console.warn(`[wxch] ${labelHint}(${ratioHint})封面设置失败: ${reason}${suffix}`);
    telemetry?.recordFallback({
      code: 'COVER_UPLOAD_SLOT_FAILED',
      severity: 'medium',
      step: `wxch_cover_${meta.slotKind}`,
      message: `微信视频号${labelHint}(${ratioHint})自定义封面上传失败：${reason}${suffix}`,
      recommendation: `请在保留打开的微信视频号编辑页中手动检查并补传${labelHint}(${ratioHint})封面`,
    });
    return { ok: false, slotKind: meta.slotKind, labelHint, ratioHint, reason, detail };
  };

  // 0. Ensure any previous cover modal is completely closed before interacting with this slot
  const preClosed = await waitChannelsCoverDialogClosed(page, human, {
    maxTicks: closeMaxTicks,
    pollPauseMs: closePollPauseMs,
    initialPause: false,
    evalRoots,
  });
  if (!preClosed.closed) {
    await human.pressKey('Escape');
    const escapedPre = await waitChannelsCoverDialogClosed(page, human, {
      maxTicks: Math.min(6, closeMaxTicks),
      pollPauseMs: closePollPauseMs,
      initialPause: true,
      initialPauseMs: [350, 550],
      evalRoots,
    });
    if (!escapedPre.closed) {
      return recordFailure('prior_modal_not_closed', '上一封面弹窗未能关闭');
    }
  }

  // 1. Wait briefly if this cover slot still shows 「生成中」 right after video upload
  let readyCard = null;
  for (let w = 0; w < cardWaitTicks; w++) {
    readyCard = await inspectCard();
    if (readyCard && (readyCard.editBox || readyCard.previewBox || readyCard.cardBox) && !readyCard.generating) {
      break;
    }
    if (w < cardWaitTicks - 1) {
      await human.pause(cardWaitPauseMs[0], cardWaitPauseMs[1]);
    }
  }
  if (!readyCard || !(readyCard.editBox || readyCard.previewBox || readyCard.cardBox)) {
    console.warn(`[wxch] 未找到${labelHint}(${ratioHint})封面编辑入口`);
    return recordFailure('card_not_found', `未找到${labelHint}(${ratioHint})封面卡片`);
  }

  // 2. Open cover editor modal with hover-reveal + controlled retry
  let dialogState = null;
  let lastClickedKind = null;
  let openedAttempt = 0;

  for (let attempt = 1; attempt <= openMaxAttempts; attempt++) {
    openedAttempt = attempt;
    await human.scrollToBox(() =>
      inspectCard().then((c) => c?.previewBox || c?.cardBox || c?.editBox || null),
    );

    let card = await inspectCard();
    if (!card) {
      if (attempt < openMaxAttempts) {
        await human.pause(retryPauseMs[0], retryPauseMs[1]);
        continue;
      }
      return recordFailure('card_not_found', `滚动后未定位到${labelHint}(${ratioHint})封面卡片`);
    }

    // Hover the thumbnail/card first so hover-revealed `.edit-btn` appears naturally
    const hoverBox = card.previewBox || card.cardBox || card.editBox;
    const vp = human.state?.viewport;
    if (hoverBox && hoverBox.width > 0 && hoverBox.height > 0 && typeof human.moveTo === 'function') {
      const rawHx = hoverBox.x + hoverBox.width * 0.5;
      const rawHy = hoverBox.y + hoverBox.height * 0.5;
      const hx = vp ? Math.max(4, Math.min(vp.width - 4, rawHx)) : rawHx;
      const hy = vp ? Math.max(4, Math.min(vp.height - 4, rawHy)) : rawHy;
      await human.moveTo(hx, hy);
      await human.pause(hoverPauseMs[0], hoverPauseMs[1]);
      const afterHover = await inspectCard();
      if (afterHover) card = afterHover;
    }

    let clickTarget = null;
    let targetKind = null;
    if (attempt === 1 || lastClickedKind !== 'edit') {
      if (card.editBox) {
        clickTarget = card.editBox;
        targetKind = 'edit';
      } else if (card.previewBox) {
        clickTarget = card.previewBox;
        targetKind = 'preview';
      } else if (card.cardBox) {
        clickTarget = card.cardBox;
        targetKind = 'card';
      }
    } else {
      // Attempt 2 alternate strategy when attempt 1 clicked `.edit-btn` without opening modal
      if (card.previewBox) {
        clickTarget = card.previewBox;
        targetKind = 'preview';
      } else if (card.cardBox) {
        clickTarget = card.cardBox;
        targetKind = 'card';
      } else if (card.editBox) {
        clickTarget = card.editBox;
        targetKind = 'edit';
      }
    }

    if (!clickTarget || clickTarget.width <= 0 || clickTarget.height <= 0) {
      if (attempt < openMaxAttempts) {
        await human.pause(retryPauseMs[0], retryPauseMs[1]);
        continue;
      }
      return recordFailure('card_not_clickable', `${labelHint}(${ratioHint})卡片无可点击区域`);
    }

    lastClickedKind = targetKind;
    const targetInViewport =
      clickTarget.x >= 4 &&
      clickTarget.y >= 4 &&
      (!vp ||
        (clickTarget.x + clickTarget.width <= vp.width - 4 &&
          clickTarget.y + clickTarget.height <= vp.height - 4));
    if (targetInViewport) {
      await human.clickBox(clickTarget, { kind: 'button' });
    } else {
      const clicked = await human.clickWithScroll(() => Promise.resolve(clickTarget), {
        kind: 'button',
        step: `wxch_open_cover_${meta.slotKind}`,
      });
      if (!clicked.ok) {
        if (attempt < openMaxAttempts) {
          await human.pause(retryPauseMs[0], retryPauseMs[1]);
          continue;
        }
        return recordFailure('card_click_failed', `点击${labelHint}(${ratioHint})入口失败`);
      }
    }

    // Poll across ALL roots for cover editor upload trigger or dialog-scoped image <input type="file">
    let sawDialogOpen = false;
    dialogState = null;
    for (let i = 0; i < dialogWaitTicks; i++) {
      await human.pause(dialogPollPauseMs[0], dialogPollPauseMs[1]);
      const st = await inspectDialog().catch(() => null);
      if (st?.open) sawDialogOpen = true;
      if (st?.uploadButton || st?.fileInput) {
        dialogState = st;
        break;
      }
      if (!sawDialogOpen && i + 1 >= dialogOpenFailFastTicks && attempt < openMaxAttempts) {
        break;
      }
    }

    if (dialogState?.uploadButton || dialogState?.fileInput) {
      break;
    }

    // Clean up any half-open dialog before retry or exit
    if (sawDialogOpen) {
      await human.pressKey('Escape');
      await waitChannelsCoverDialogClosed(page, human, {
        maxTicks: Math.min(8, closeMaxTicks),
        pollPauseMs: closePollPauseMs,
        initialPause: true,
        initialPauseMs: [350, 550],
        evalRoots,
      });
    }

    if (attempt < openMaxAttempts) {
      console.warn(
        `[wxch] ${labelHint}(${ratioHint})第 ${attempt} 次打开封面弹窗未出现上传入口 (target=${targetKind}, dialogOpen=${sawDialogOpen})，重试中...`,
      );
      await human.pause(retryPauseMs[0], retryPauseMs[1]);
    }
  }

  if (!dialogState?.uploadButton && !dialogState?.fileInput) {
    console.warn(`[wxch] ${labelHint}封面弹窗未出现「上传封面」入口`);
    return recordFailure(
      'upload_trigger_not_found',
      `重试 ${openMaxAttempts} 次后仍未在封面弹窗识别到上传按钮或图片文件选择器`,
    );
  }

  // 3. Attach cover file: prefer humanized button click + waitForFileChooser, fallback to dialog-scoped <input type="file">
  let attached = false;
  let attachVia = null;

  if (dialogState.uploadButton) {
    let chooserErr = null;
    const chooserPromise = page
      .waitForFileChooser({ timeout: chooserTimeoutMs })
      .catch((e) => {
        chooserErr = e;
        return null;
      });
    try {
      await human.clickBox(dialogState.uploadButton, { kind: 'button' });
      const chooser = await chooserPromise;
      if (chooser) {
        await chooser.setFiles(filePath);
        attached = true;
        attachVia = `fileChooser:${dialogState.uploadButton.text}`;
      } else if (chooserErr) {
        console.warn(`[wxch] ${labelHint} fileChooser note:`, String(chooserErr?.message || chooserErr).slice(0, 100));
      }
    } catch (e) {
      console.warn(`[wxch] ${labelHint} fileChooser note:`, String(e?.message || e).slice(0, 100));
    }
  }

  if (!attached) {
    const postClickDialog = dialogState.fileInput
      ? dialogState
      : await inspectDialog().catch(() => null);
    const inputInfo = postClickDialog?.fileInput;
    if (inputInfo?.selectors?.length) {
      try {
        const res = await human.attachFiles({
          files: filePath,
          readOnlyInputSelectors: inputInfo.selectors,
          step: `wxch_cover_input_${meta.slotKind}`,
        });
        if (res?.ok) {
          attached = true;
          attachVia = res.via || `setInputFiles:${inputInfo.selector}`;
        }
      } catch (e) {
        console.warn(`[wxch] ${labelHint} dialog file input fallback note:`, String(e?.message || e).slice(0, 100));
      }
    }
  }

  if (!attached) {
    await human.pressKey('Escape');
    await waitChannelsCoverDialogClosed(page, human, {
      maxTicks: Math.min(8, closeMaxTicks),
      pollPauseMs: closePollPauseMs,
      initialPause: true,
      initialPauseMs: [350, 550],
      evalRoots,
    });
    return recordFailure('file_attach_failed', `${labelHint}(${ratioHint})封面文件挂载失败`);
  }

  await human.pause(previewPauseMs[0], previewPauseMs[1], `${labelHint}封面上传与裁剪预览`);

  // 4. Wait briefly for enabled 「确认」 button across all roots, then click confirm
  for (let c = 0; c < confirmWaitTicks; c++) {
    const st = await inspectDialog().catch(() => null);
    if (!st?.open) break;
    if (st.confirmButton && !st.confirmButton.disabled) break;
    if (c < confirmWaitTicks - 1) {
      await human.pause(confirmWaitPauseMs[0], confirmWaitPauseMs[1]);
    }
  }

  const confirmed = await human.clickWithScroll(
    () =>
      inspectDialog().then((st) =>
        st?.confirmButton && !st.confirmButton.disabled ? st.confirmButton : null,
      ),
    { kind: 'button', step: `wxch_cover_confirm_${meta.slotKind}` },
  );

  if (!confirmed.ok) {
    await human.pressKey('Escape');
    await waitChannelsCoverDialogClosed(page, human, {
      maxTicks: Math.min(8, closeMaxTicks),
      pollPauseMs: closePollPauseMs,
      initialPause: true,
      initialPauseMs: [350, 550],
      evalRoots,
    });
    return recordFailure('confirm_button_not_found', `${labelHint}(${ratioHint})封面弹窗未找到可用确认按钮`);
  }

  // 5. Explicitly wait until the cover editor dialog finishes closing/unmounting
  const closedAfterConfirm = await waitChannelsCoverDialogClosed(page, human, {
    maxTicks: closeMaxTicks,
    pollPauseMs: closePollPauseMs,
    initialPause: true,
    initialPauseMs: confirmSettlePauseMs,
    label: `${labelHint}封面确认后`,
    evalRoots,
  });

  if (!closedAfterConfirm.closed) {
    await human.pressKey('Escape');
    await waitChannelsCoverDialogClosed(page, human, {
      maxTicks: Math.min(6, closeMaxTicks),
      pollPauseMs: closePollPauseMs,
      initialPause: true,
      initialPauseMs: [350, 550],
      evalRoots,
    });
    return recordFailure('confirm_modal_not_closed', `${labelHint}(${ratioHint})确认后封面弹窗未关闭`);
  }

  console.log(`WXCH_COVER_SET:${meta.slotKind} (${labelHint} ${ratioHint})`);
  return {
    ok: true,
    slotKind: meta.slotKind,
    labelHint,
    ratioHint,
    via: attachVia,
    attempts: openedAttempt,
  };
}

/**
 * Upload configured WeChat Channels cover slots sequentially (3:4 vertical -> wait modal closed -> 4:3 horizontal).
 */
export async function uploadChannelsCovers(
  page,
  human,
  {
    vertical = null,
    horizontal = null,
    telemetry = null,
    betweenSlotsPauseMs = [350, 650],
    ...slotOpts
  } = {},
) {
  if (!vertical && !horizontal) return { vertical: null, horizontal: null };
  console.log('[wxch] 设置视频号自定义封面:', JSON.stringify({ vertical: !!vertical, horizontal: !!horizontal }));

  let verticalRes = null;
  let horizontalRes = null;

  if (vertical) {
    verticalRes = await uploadSingleChannelsCoverSlot(page, human, {
      slotKind: 'vertical',
      filePath: vertical,
      telemetry,
      ...slotOpts,
    });
  }

  if (vertical && horizontal) {
    // Double-check prior modal is completely gone before touching the 4:3 share card
    await waitChannelsCoverDialogClosed(page, human, {
      maxTicks: slotOpts.closeMaxTicks ?? 16,
      pollPauseMs: slotOpts.closePollPauseMs ?? [380, 620],
      initialPause: false,
      evalRoots: slotOpts.evalRoots ?? evalAllRoots,
    });
    await human.pause(betweenSlotsPauseMs[0], betweenSlotsPauseMs[1]);
  }

  if (horizontal) {
    horizontalRes = await uploadSingleChannelsCoverSlot(page, human, {
      slotKind: 'horizontal',
      filePath: horizontal,
      telemetry,
      ...slotOpts,
    });
  }

  return { vertical: verticalRes, horizontal: horizontalRes };
}
