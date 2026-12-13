/**
 * WeChat Channels (微信视频号) dual-cover upload helpers.
 *
 * Handles both 个人主页卡片 (3:4 vertical) and 分享卡片 (4:3 horizontal) cover slots
 * across Wujie shadowRoot / iframe and top-level document roots with:
 * - Explicit prior-modal dismissal wait between slots (tolerant of transient evaluate errors, requiring stable close)
 * - Hover-reveal support + one controlled retry on opening the card editor
 * - Multi-root dialog detection across all upload trigger labels + exact-index dialog-scoped image `<input type="file">` fallback
 * - Escape + close-button cleanup on partial/stuck dialogs
 * - Structured non-fatal telemetry recording on failure (never silently swallowed)
 */
import { evalAllRoots } from './ego_dom.mjs';

export const CHANNELS_COVER_UPLOAD_LABEL_RE = /^(上传封面|更换封面|重新上传|本地上传|上传图片)$/;
export const CHANNELS_COVER_CONFIRM_LABEL_RE = /^(确认|确定|完成|保存|下一步)$/;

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

  const hasMediaOrEdit = (el) =>
    Boolean(
      typeof el?.querySelector === 'function' &&
        el.querySelector(
          'img, canvas, video, .edit-btn, [class*="edit-btn"], [class*="edit-cover"], [class*="img-wrap"], [class*="cover-img"]',
        ),
    );

  const isSubDecorationClass = (el) =>
    /(?:^|\s|[-_])(tip|tips|desc|label|title|text|hint|badge|tag|icon)(?:$|\s|[-_])/i.test(String(el?.className || ''));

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

    // 1. Slot-specific container selectors (prefer card wrappers holding media/edit controls over inner tip/label children)
    for (const sel of wrapSelectors) {
      const matches = Array.from(root.querySelectorAll(sel)).filter((el) => {
        if (isInsideDialog(el) || !isVisible(el)) return false;
        const r = el.getBoundingClientRect();
        if (r.width <= 30 || r.height <= 30 || r.width > 640 || r.height > 640) return false;
        return !containsBothSlots(textOf(el));
      });
      if (matches.length) {
        const nonDeco = matches.filter((el) => !isSubDecorationClass(el) || hasMediaOrEdit(el));
        const base = nonDeco.length ? nonDeco : matches;
        const mediaMatches = base.filter((el) => hasMediaOrEdit(el));
        const ranked = mediaMatches.length ? mediaMatches : base;
        // Prefer the smallest wrapper that still retains media/edit controls (avoids dropping parent wrap for a text child)
        const leafRanked = ranked.filter(
          (a) => !ranked.some((b) => b !== a && typeof a.contains === 'function' && a.contains(b)),
        );
        const pool = leafRanked.length ? leafRanked : ranked;
        pool.sort((a, b) => areaOf(a) - areaOf(b));
        cardEl = pool[0];
        break;
      }
    }

    // 2. Generic cover-card containers matched by slot text (分享卡片/4:3 or 个人主页卡片/3:4)
    if (!cardEl) {
      const allCards = Array.from(
        root.querySelectorAll(
          '[class*="cover-wrap"], [class*="cover-card"], [class*="cover-item"], [class*="img-popover-wrap"]',
        ),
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
        textMatched.sort((a, b) => Number(hasMediaOrEdit(b)) - Number(hasMediaOrEdit(a)) || areaOf(a) - areaOf(b));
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
              (hasMediaOrEdit(cur) || cur.querySelector('[class*="cover"]'))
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
        hasHiddenEditBtn = true;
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
    const maskEl =
      typeof cardEl.querySelector === 'function'
        ? cardEl.querySelector('.vertical-mask-layer, .horizon-mask-layer, .horizontal-mask-layer, [class*="upload-mask"]')
        : null;
    const uploadLocked = Boolean(
      (maskEl && isVisible(maskEl)) || /文件上传中|请等待完成后再编辑/.test(String(cardEl.textContent || '')),
    );
    const generating = uploadLocked || (/生成中|截取中/.test(cardText) && !editBox);

    return {
      found: true,
      root: name,
      cardBox,
      previewBox,
      editBox,
      hasHiddenEditBtn,
      generating,
      uploadLocked,
      cardText: cardText.slice(0, 80),
    };
  }

  return null;
}

/**
 * Self-contained DOM callback for `evalAllRoots(page, inspectChannelsCoverDialogInRoots, cfg)`.
 * Inspects ALL roots (Wujie shadowRoot/iframe AND top-level document) for an active WeChat Channels
 * cover editor dialog, its upload trigger button, exact-index dialog-scoped image `<input type="file">`,
 * confirm button, and close/cancel button.
 *
 * IMPORTANT: Must remain 100% self-contained (zero outer closure references).
 */
export function inspectChannelsCoverDialogInRoots(roots, cfg = {}) {
  const UPLOAD_RE = /^(上传封面|更换封面|重新上传|本地上传|上传图片)$/;
  const STRICT_PORTAL_UPLOAD_RE = /^(上传封面|重新上传|本地上传|上传图片)$/;
  const CONFIRM_RE = /^(确认|确定|完成|保存|下一步)$/;
  const CANCEL_RE = /^(取消|关闭)$/;
  // Aligned with card inspector selectors so main-form cover cards (including `img-popover-wrap`)
  // are never mistaken for a portaled cover dialog.
  const MAIN_FORM_CARD_SEL =
    '.vertical-cover-wrap, .horizon-cover-wrap, .horizontal-cover-wrap, [class*="vertical-cover"], [class*="horizon-cover"], [class*="horizontal-cover"], [class*="share-cover"], [class*="cover-wrap"], [class*="cover-card"], [class*="cover-item"], [class*="img-popover-wrap"]';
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
  const rootList = Array.from(roots || []);
  const orderedRoots = rootList
    .map((entry, index) => ({ entry, index, r: rootRank(entry?.name) }))
    .sort((a, b) => a.r - b.r || a.index - b.index)
    .map((x) => x.entry);
  const docEntry = rootList.find((r) => r?.name === 'document') || null;
  const shadowEntry = rootList.find((r) => r?.name === 'wujie-shadow') || null;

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
        /disabled|loading/i.test(String(btn?.className || '')) ||
        btn?.getAttribute?.('aria-disabled') === 'true',
    );

  // Locate nearest overlay/modal-like ancestor (position: fixed or high z-index) excluding main form wrappers
  const findOverlayAncestor = (el) => {
    for (let cur = el?.parentElement; cur && cur.nodeType === 1; cur = cur.parentElement) {
      if (isDocRoot(cur) || String(cur.tagName || '').toUpperCase() === 'WUJIE-APP') break;
      if (typeof cur.querySelector === 'function' && cur.querySelector(MAIN_FORM_GUARD_SEL)) break;
      const st = getStyle(cur);
      if (!st) continue;
      const pos = String(st.position || '').toLowerCase();
      const z = Number(st.zIndex);
      const r = cur.getBoundingClientRect();
      if (!r || r.width < 200 || r.height < 120) continue;
      if (pos === 'fixed' || ((pos === 'absolute' || pos === 'sticky') && Number.isFinite(z) && z >= 100)) {
        return cur;
      }
    }
    return null;
  };

  const findUploadBtnIn = (scope, rootName, offsetX, offsetY, { excludeCardWraps = false, requireOverlay = false } = {}) => {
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
      const overlay = requireOverlay ? findOverlayAncestor(el) : null;
      if (requireOverlay && !overlay) continue;
      candidates.push({
        el,
        overlay,
        text: t,
        area: r.width * r.height,
        children: el.childElementCount || 0,
      });
    }
    if (!candidates.length) return null;
    candidates.sort((a, b) => a.area - b.area || a.children - b.children);
    const best = candidates[0];
    return {
      button: {
        ...toBox(best.el, offsetX, offsetY),
        text: best.text,
        root: rootName,
      },
      overlay: best.overlay,
    };
  };

  const findConfirmBtnIn = (scopes, root, rootName, offsetX, offsetY) => {
    const candidates = [];
    const seen = new Set();
    const effectiveZ = (node) => {
      let bestZ = 0;
      for (let cur = node; cur && cur.nodeType === 1; cur = cur.parentElement) {
        const st = getStyle(cur);
        const z = Number(st?.zIndex);
        if (Number.isFinite(z) && z > bestZ) bestZ = z;
      }
      return bestZ;
    };
    const domDepth = (node) => {
      let d = 0;
      for (let cur = node?.parentElement; cur && cur.nodeType === 1; cur = cur.parentElement) d++;
      return d;
    };
    const addBtn = (btn, priority, orderIndex) => {
      if (!btn || seen.has(btn)) return;
      seen.add(btn);
      if (!isVisible(btn)) return;
      const r = btn.getBoundingClientRect();
      if (!r || r.width <= 20 || r.height <= 14 || r.width > 320 || r.height > 90) return;
      if ((btn.childElementCount || 0) > 3) return;
      const t = compactOf(btn);
      if (priority > 0 && !CONFIRM_RE.test(t)) return;
      const disabled = isDisabledBtn(btn);
      const isPrimary = /primary/i.test(String(btn.className || ''));
      candidates.push({
        btn,
        priority,
        disabled,
        isPrimary,
        text: t,
        z: effectiveZ(btn),
        depth: domDepth(btn),
        orderIndex,
      });
    };

    // Priority 0: explicit `.cover-set-footer` confirm/primary button (supports <button>, <a>, and WeUI `.weui-desktop-btn`)
    let seq = 0;
    for (const btn of Array.from(
      root.querySelectorAll(
        '.cover-set-footer button.weui-desktop-btn_primary, .cover-set-footer a.weui-desktop-btn_primary, .cover-set-footer .weui-desktop-btn_primary, .cover-set-footer button, .cover-set-footer a, .cover-set-footer [role="button"]',
      ),
    )) {
      const t = compactOf(btn);
      const isPrimary = /primary/i.test(String(btn.className || ''));
      if (CONFIRM_RE.test(t) || (isPrimary && !/取消|关闭|返回|上一步|删除/.test(t))) {
        addBtn(btn, 0, seq++);
      }
    }

    // Priority 1: buttons inside detected cover dialog scopes (including WeUI <a>/.weui-desktop-btn controls)
    for (const sc of scopes) {
      if (!sc || typeof sc.querySelectorAll !== 'function') continue;
      for (const btn of Array.from(
        sc.querySelectorAll(
          '.weui-desktop-dialog__ft button, .weui-desktop-dialog__ft a, .weui-desktop-dialog__ft .weui-desktop-btn, .finder-dialog-footer button, .finder-dialog-footer a, .finder-dialog-footer .weui-desktop-btn, .weui-desktop-btn, button, a, [role="button"]',
        ),
      )) {
        addBtn(btn, 1, seq++);
      }
    }

    if (!candidates.length) return null;
    // Prefer enabled buttons first; among enabled buttons prefer highest-z overlay (e.g. inner cropper sub-dialog),
    // then explicit `.cover-set-footer` priority, then primary styling, then deeper/later DOM order.
    candidates.sort(
      (a, b) =>
        Number(a.disabled) - Number(b.disabled) ||
        b.z - a.z ||
        a.priority - b.priority ||
        Number(b.isPrimary) - Number(a.isPrimary) ||
        b.orderIndex - a.orderIndex,
    );
    const best = candidates[0];
    return {
      ...toBox(best.btn, offsetX, offsetY),
      text: best.text || '确认',
      disabled: best.disabled,
      root: rootName,
    };
  };

  const findCloseBtnIn = (scopes, rootName, offsetX, offsetY) => {
    const candidates = [];
    const seen = new Set();
    for (const sc of scopes) {
      if (!sc || typeof sc.querySelectorAll !== 'function') continue;
      for (const el of Array.from(
        sc.querySelectorAll(
          '.weui-desktop-dialog__close-btn, [class*="close-btn"], [class*="dialog-close"], [aria-label="关闭"], button, [role="button"]',
        ),
      )) {
        if (seen.has(el)) continue;
        seen.add(el);
        if (!isVisible(el) || isDisabledBtn(el)) continue;
        const r = el.getBoundingClientRect();
        if (!r || r.width < 12 || r.height < 12 || r.width > 200 || r.height > 80) continue;
        const cls = String(el.className || '');
        const aria = String(el.getAttribute?.('aria-label') || '').trim();
        const t = compactOf(el);
        const isExplicitClose =
          /close-btn|dialog-close|weui-desktop-dialog__close/i.test(cls) || aria === '关闭' || t === '×' || t === '✕';
        const isCancel = CANCEL_RE.test(t);
        if (!isExplicitClose && !isCancel) continue;
        candidates.push({
          el,
          priority: isExplicitClose ? 0 : 1,
          text: t || aria || 'close',
        });
      }
    }
    if (!candidates.length) return null;
    candidates.sort((a, b) => a.priority - b.priority);
    const best = candidates[0];
    return {
      ...toBox(best.el, offsetX, offsetY),
      text: best.text,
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

      if (findUploadBtnIn(el, name, offsetX, offsetY, { excludeCardWraps: false })) return true;

      const txt = textOf(el);
      const hasCoverText = /封面|裁剪/.test(txt);
      if (!hasCoverText) return false;

      const hasImgInput = Array.from(el.querySelectorAll('input[type="file"]')).some(
        (inp) => !inp.disabled && isImageAccept(inp),
      );
      if (hasImgInput) return true;

      const hasConfirmBtn = Array.from(el.querySelectorAll('.weui-desktop-btn, button, a, [role="button"]')).some(
        (b) => isVisible(b) && CONFIRM_RE.test(compactOf(b)) && b.getBoundingClientRect().width > 20,
      );
      if (hasConfirmBtn) return true;

      const cls = String(el.className || '');
      if (/cover-dialog|cover-modal|cover-set/i.test(cls) && /封面|裁剪|上传|确认|确定|完成|保存|下一步/.test(txt)) {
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

    // 1. Upload trigger button (Pass 1: inside active dialog scopes; Pass 2: fixed/high-z portal overlay excluding card wraps)
    let uploadButton = null;
    for (const sc of dialogScopes) {
      const hit = findUploadBtnIn(sc, name, offsetX, offsetY, { excludeCardWraps: false });
      if (hit?.button) {
        uploadButton = hit.button;
        break;
      }
    }

    let portalOpen = false;
    let portalScope = null;
    if (!uploadButton) {
      const hit = findUploadBtnIn(root, name, offsetX, offsetY, {
        excludeCardWraps: true,
        requireOverlay: dialogScopes.length === 0,
      });
      if (hit?.button) {
        if (dialogScopes.length > 0) {
          uploadButton = hit.button;
        } else if (STRICT_PORTAL_UPLOAD_RE.test(hit.button.text) && hit.overlay) {
          uploadButton = hit.button;
          portalOpen = true;
          portalScope = hit.overlay;
          pushScope(portalScope);
        }
      }
    }

    const rootOpen = dialogScopes.length > 0 || portalOpen;
    if (!rootOpen) continue;

    // 2. Dialog-scoped image <input type="file"> fallback (zero DOM mutation, exact node index + root isolation).
    // Only report attachable inputs for roots reachable by page.locator / setInputFiles (`document` & `wujie-shadow`);
    // iframe roots still work via `uploadButton` + `waitForFileChooser`.
    let fileInput = null;
    const isAttachableRoot = name === 'document' || name === 'wujie-shadow';
    if (isAttachableRoot) {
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

      const candidateInputs = [];
      for (const sel of fileInputSelectors) {
        let nodes = [];
        try {
          nodes = Array.from(root.querySelectorAll(sel));
        } catch {
          continue;
        }
        let foundIndex = -1;
        let foundNode = null;
        for (let idx = 0; idx < nodes.length; idx++) {
          const inp = nodes[idx];
          if (inp.disabled || !isImageAccept(inp)) continue;
          if (!isInsideDialogScope(inp)) continue;
          const selfVis = isVisible(inp, true);
          const parentVis = Boolean(inp.parentElement && isVisible(inp.parentElement));
          const inVisScope = dialogScopes.some((sc) => typeof sc.contains === 'function' && sc.contains(inp));
          if (selfVis || parentVis || inVisScope) {
            foundIndex = idx;
            foundNode = inp;
            break;
          }
        }
        if (foundIndex === -1 || !foundNode) continue;

        let docMatchCount = 0;
        let shadowMatchCount = 0;
        try {
          docMatchCount = docEntry?.root?.querySelectorAll ? docEntry.root.querySelectorAll(sel).length : 0;
        } catch {
          docMatchCount = 0;
        }
        try {
          shadowMatchCount = shadowEntry?.root?.querySelectorAll ? shadowEntry.root.querySelectorAll(sel).length : 0;
        } catch {
          shadowMatchCount = 0;
        }

        const otherRootMatches = name === 'wujie-shadow' ? docMatchCount : shadowMatchCount;
        // For a portaled document dialog when wujie-shadow ALSO has hidden matches, compute exact
        // CSS-piercing index relative to <wujie-app> host position in document.
        let pierceIndex = foundIndex;
        let pierceOrderKnown = true;
        if (name === 'document' && shadowMatchCount > 0) {
          const wjEl = docEntry?.root?.querySelector ? docEntry.root.querySelector('wujie-app') : null;
          if (wjEl && typeof wjEl.compareDocumentPosition === 'function') {
            const pos = wjEl.compareDocumentPosition(foundNode);
            // Bit 4 (DOCUMENT_POSITION_FOLLOWING): foundNode comes after wujie-app in tree order
            if (pos & 4) pierceIndex = foundIndex + shadowMatchCount;
          } else {
            pierceOrderKnown = false;
          }
        }

        candidateInputs.push({
          selector: sel,
          scopedSelector: name === 'wujie-shadow' && docMatchCount > 0 ? `wujie-app ${sel}` : sel,
          index: foundIndex,
          pierceIndex,
          pierceOrderKnown,
          matchCount: nodes.length,
          docMatchCount,
          shadowMatchCount,
          otherRootMatches,
          accept: String(foundNode.getAttribute?.('accept') ?? foundNode.accept ?? ''),
        });
      }

      // Rank candidates:
      // 1) Zero matches in the other root (no cross-root collision)
      // 2) Unique match in this root (matchCount === 1)
      // 3) Known pierce order when document collides with wujie-shadow
      candidateInputs.sort(
        (a, b) =>
          Number(a.otherRootMatches > 0) - Number(b.otherRootMatches > 0) ||
          Number(a.matchCount > 1) - Number(b.matchCount > 1) ||
          Number(!a.pierceOrderKnown) - Number(!b.pierceOrderKnown),
      );
      const bestInput = candidateInputs.find((c) => c.otherRootMatches === 0 || name === 'wujie-shadow' || c.pierceOrderKnown);
      if (bestInput) {
        fileInput = {
          selector: bestInput.selector,
          scopedSelector: bestInput.scopedSelector,
          selectors: candidateInputs.filter((c) => c.otherRootMatches === 0).map((c) => c.selector),
          index: bestInput.index,
          pierceIndex: bestInput.pierceIndex,
          matchCount: bestInput.matchCount,
          docMatchCount: bestInput.docMatchCount,
          shadowMatchCount: bestInput.shadowMatchCount,
          root: name,
          accept: bestInput.accept,
          attachable: true,
        };
      }
    }

    // 3. Confirm button & close/cancel button scoped strictly inside detected dialog/overlay scopes
    const confirmButton = findConfirmBtnIn(dialogScopes, root, name, offsetX, offsetY);
    const closeButton = findCloseBtnIn(dialogScopes, name, offsetX, offsetY);

    const result = {
      open: true,
      root: name,
      uploadButton,
      fileInput,
      confirmButton,
      closeButton,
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
      closeButton: null,
      scopeCount: 0,
    }
  );
}

/**
 * Wait until any WeChat Channels cover editor dialog (`.cover-set-footer` / `.crop-area` / visible cover dialog)
 * is completely closed/unmounted across ALL roots.
 *
 * Treats transient evaluate errors (e.g. Wujie re-render) as unknown rather than closed,
 * and requires `requiredClosedStreak` consecutive closed readings (default 2) before returning `closed: true`.
 */
export async function waitChannelsCoverDialogClosed(
  page,
  human,
  {
    maxTicks = 16,
    pollPauseMs = [380, 620],
    confirmClosePauseMs = [120, 220],
    requiredClosedStreak = 2,
    initialPause = false,
    initialPauseMs = [450, 750],
    label = '',
    evalRoots = evalAllRoots,
  } = {},
) {
  if (initialPause) {
    await human.pause(initialPauseMs[0], initialPauseMs[1], label);
  }
  const streakNeeded = Math.max(1, Number(requiredClosedStreak) || 1);
  let closedStreak = 0;
  for (let tick = 0; tick <= maxTicks; tick++) {
    let st = null;
    try {
      st = await evalRoots(page, inspectChannelsCoverDialogInRoots, {
        fileInputSelectors: CHANNELS_COVER_DIALOG_FILE_INPUT_SELECTORS,
      });
    } catch {
      st = { open: true, transientError: true };
    }
    if (st && st.open === false) {
      closedStreak++;
      if (closedStreak >= streakNeeded) {
        return { closed: true, ticks: tick };
      }
      if (tick < maxTicks) {
        await human.pause(confirmClosePauseMs[0], confirmClosePauseMs[1]);
      }
      continue;
    }
    closedStreak = 0;
    if (tick < maxTicks) {
      await human.pause(pollPauseMs[0], pollPauseMs[1]);
    }
  }
  return { closed: false, ticks: maxTicks };
}

/**
 * Dismiss an open/stuck cover dialog cleanly: press Escape first, and if still open
 * fall back to clicking the dialog's visible close (`×`) / `取消` button.
 */
export async function dismissChannelsCoverDialog(
  page,
  human,
  {
    maxTicks = 8,
    pollPauseMs = [380, 620],
    confirmClosePauseMs = [120, 220],
    requiredClosedStreak = 2,
    evalRoots = evalAllRoots,
    step = 'wxch_cover_dismiss',
  } = {},
) {
  await human.pressKey('Escape');
  const afterEsc = await waitChannelsCoverDialogClosed(page, human, {
    maxTicks: Math.min(4, maxTicks),
    pollPauseMs,
    confirmClosePauseMs,
    requiredClosedStreak,
    initialPause: true,
    initialPauseMs: [300, 500],
    evalRoots,
  });
  if (afterEsc.closed) return { closed: true, via: 'escape' };

  // Second step: human-click the dialog's visible close (`×`) or `取消` button
  const clickedClose = await human.clickWithScroll(
    () =>
      evalRoots(page, inspectChannelsCoverDialogInRoots, {
        fileInputSelectors: CHANNELS_COVER_DIALOG_FILE_INPUT_SELECTORS,
      })
        .then((st) => st?.closeButton || null)
        .catch(() => null),
    { kind: 'button', step },
  );
  if (clickedClose?.ok) {
    const afterCloseBtn = await waitChannelsCoverDialogClosed(page, human, {
      maxTicks,
      pollPauseMs,
      confirmClosePauseMs,
      requiredClosedStreak,
      initialPause: true,
      initialPauseMs: [300, 500],
      evalRoots,
    });
    if (afterCloseBtn.closed) return { closed: true, via: 'close_button' };
  }

  return { closed: false, via: 'failed' };
}

/**
 * Zero-DOM-mutation attachment to the exact verified dialog-scoped `<input type="file">`.
 * Guarantees we never mis-target a hidden previous-slot (`v-show`) dialog or the wrong root.
 */
async function attachVerifiedDialogFileInput(page, human, inputInfo, filePath, step) {
  if (!inputInfo?.attachable || !inputInfo.selector) {
    return { ok: false, reason: 'unattachable_input' };
  }

  const uniqueInRoot = inputInfo.matchCount === 1;
  const crossRootClean =
    (inputInfo.root === 'wujie-shadow' && inputInfo.docMatchCount === 0) ||
    (inputInfo.root === 'document' && inputInfo.shadowMatchCount === 0);

  // Fast clean path: unique single match with zero cross-root collision -> delegate to human.attachFiles
  if (uniqueInRoot && crossRootClean && typeof human.attachFiles === 'function') {
    const cleanSelectors =
      Array.isArray(inputInfo.selectors) && inputInfo.selectors.length > 0
        ? [inputInfo.selector, ...inputInfo.selectors.filter((s) => s !== inputInfo.selector)]
        : [inputInfo.selector];
    return human.attachFiles({
      files: filePath,
      readOnlyInputSelectors: cleanSelectors,
      step,
    });
  }

  // Exact-node targeting (handles hidden `v-show` duplicate dialogs and cross-root isolation)
  const targetSelector = inputInfo.scopedSelector || inputInfo.selector;
  const locatorIndex =
    inputInfo.root === 'document' && inputInfo.shadowMatchCount > 0
      ? inputInfo.pierceIndex
      : inputInfo.index;

  await human.pause(350, 750, `${step}(选文件前)`);

  if (typeof page.locator === 'function') {
    await page.locator(targetSelector).nth(locatorIndex).setInputFiles(filePath);
    return { ok: true, via: `setInputFiles:${targetSelector}[${locatorIndex}]` };
  }

  if (inputInfo.root === 'document' && typeof page.cdp === 'function') {
    try {
      const doc = await page.cdp('DOM.getDocument', { depth: 1, pierce: true });
      const rootNodeId = doc?.root?.nodeId;
      if (rootNodeId) {
        // CDP DOM.querySelectorAll searches light DOM (document) only -> use root-local `inputInfo.index`
        const q = await page.cdp('DOM.querySelectorAll', { nodeId: rootNodeId, selector: inputInfo.selector });
        const nodeIds = Array.isArray(q?.nodeIds) ? q.nodeIds : [];
        const targetNodeId = nodeIds[inputInfo.index];
        if (targetNodeId) {
          await page.cdp('DOM.setFileInputFiles', { nodeId: targetNodeId, files: [filePath] });
          return { ok: true, via: `cdp_setFileInputFiles:${inputInfo.selector}[${inputInfo.index}]` };
        }
      }
    } catch {
      /* fall through to setInputFiles with nth */
    }
  }

  if (typeof page.setInputFiles === 'function') {
    await page.setInputFiles(`${targetSelector} >> nth=${locatorIndex}`, filePath);
    return { ok: true, via: `setInputFiles:${targetSelector}[${locatorIndex}]` };
  }

  return { ok: false, reason: 'no_set_input_files_backend' };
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
    uploadLockWaitTicks = 60,
    uploadLockWaitPauseMs = [1200, 1800],
    hoverPauseMs = [240, 420],
    openMaxAttempts = 2,
    dialogWaitTicks = 12,
    dialogOpenFailFastTicks = 6,
    dialogPollPauseMs = [450, 750],
    retryPauseMs = [450, 750],
    chooserTimeoutMs = 10_000,
    previewPauseMs = [2200, 3400],
    confirmWaitTicks = 14,
    confirmWaitPauseMs = [400, 650],
    confirmSettlePauseMs = [700, 1200],
    confirmMaxRounds = 2,
    closeMaxTicks = 16,
    closePollPauseMs = [380, 620],
    confirmClosePauseMs = [120, 220],
    requiredClosedStreak = 2,
  } = {},
) {
  const meta = getChannelsCoverSlotMeta(slotKind);
  const { labelHint, ratioHint } = meta;

  const inspectCard = () => evalRoots(page, inspectChannelsCoverCardInRoots, meta);
  const inspectDialog = () =>
    evalRoots(page, inspectChannelsCoverDialogInRoots, {
      fileInputSelectors: CHANNELS_COVER_DIALOG_FILE_INPUT_SELECTORS,
    });

  const closeWaitOpts = {
    maxTicks: closeMaxTicks,
    pollPauseMs: closePollPauseMs,
    confirmClosePauseMs,
    requiredClosedStreak,
    evalRoots,
  };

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
    ...closeWaitOpts,
    initialPause: false,
  });
  if (!preClosed.closed) {
    const dismissed = await dismissChannelsCoverDialog(page, human, {
      ...closeWaitOpts,
      maxTicks: Math.min(8, closeMaxTicks),
      step: `wxch_cover_dismiss_prior_${meta.slotKind}`,
    });
    if (!dismissed.closed) {
      return recordFailure('prior_modal_not_closed', '上一封面弹窗未能关闭');
    }
  }

  // 1. Wait briefly if this cover slot still shows 「生成中」 or an active upload-lock mask right after video upload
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
  if (readyCard?.uploadLocked && uploadLockWaitTicks > 0) {
    console.warn(`[wxch] ${labelHint}(${ratioHint})检测到视频文件上传遮罩锁定，等待上传完成后再编辑封面...`);
    for (let u = 0; u < uploadLockWaitTicks; u++) {
      await human.pause(uploadLockWaitPauseMs[0], uploadLockWaitPauseMs[1]);
      readyCard = await inspectCard();
      if (readyCard && !readyCard.uploadLocked && !readyCard.generating) {
        break;
      }
    }
  }
  if (!readyCard || !(readyCard.editBox || readyCard.previewBox || readyCard.cardBox)) {
    // Vertical videos on newer WeChat Channels merge 3:4 & share cards into one 「个人主页和分享卡片(3:4)」 slot
    if (!meta.isVert) {
      const vertCard = await evalRoots(
        page,
        inspectChannelsCoverCardInRoots,
        getChannelsCoverSlotMeta('vertical'),
      ).catch(() => null);
      if (vertCard?.found && /个人主页.*分享卡片/.test(vertCard.cardText || '')) {
        console.log(`[wxch] 检测到竖屏视频合并单卡「${vertCard.cardText}」，跳过独立 4:3 分享卡片槽位`);
        return {
          ok: true,
          skipped: true,
          slotKind: meta.slotKind,
          labelHint,
          ratioHint,
          reason: 'merged_vertical_share_card',
        };
      }
    }
    console.warn(`[wxch] 未找到${labelHint}(${ratioHint})封面编辑入口`);
    return recordFailure('card_not_found', `未找到${labelHint}(${ratioHint})封面卡片`);
  }
  if (readyCard.uploadLocked) {
    console.warn(`[wxch] ${labelHint}(${ratioHint})封面卡片等待上传锁解除超时，仍显示「文件上传中」`);
    return recordFailure('upload_still_in_progress', '视频文件仍在上传中，封面卡片被遮罩锁定');
  }
  if (readyCard.generating) {
    console.warn(`[wxch] ${labelHint}(${ratioHint})封面卡片等待 ${cardWaitTicks} 次后仍显示「生成中」，将继续尝试打开编辑弹窗`);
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
      // Live coordinate re-query so scrollToBox reads fresh post-scroll boxes rather than stale coordinates
      const clicked = await human.clickWithScroll(
        () =>
          inspectCard().then((c) => {
            if (!c) return null;
            if (targetKind === 'edit') return c.editBox || c.previewBox || c.cardBox || null;
            if (targetKind === 'preview') return c.previewBox || c.cardBox || c.editBox || null;
            return c.cardBox || c.previewBox || c.editBox || null;
          }),
        {
          kind: 'button',
          step: `wxch_open_cover_${meta.slotKind}`,
        },
      );
      if (!clicked.ok) {
        if (attempt < openMaxAttempts) {
          await human.pause(retryPauseMs[0], retryPauseMs[1]);
          continue;
        }
        return recordFailure('card_click_failed', `点击${labelHint}(${ratioHint})入口失败`);
      }
    }

    // Poll across ALL roots for cover editor upload trigger or attachable dialog-scoped image <input type="file">
    let sawDialogOpen = false;
    let handledDirectEdit = false;
    dialogState = null;
    for (let i = 0; i < dialogWaitTicks; i++) {
      await human.pause(dialogPollPauseMs[0], dialogPollPauseMs[1]);
      // Handle landscape 2nd-cover prompt 「使用此素材作为封面？」 -> 「直接编辑」
      if (!handledDirectEdit && typeof human.clickBox === 'function') {
        const directEditBox = await evalRoots(page, (roots) => {
          for (const { root, offsetX, offsetY } of roots) {
            if (!root || typeof root.querySelectorAll !== 'function') continue;
            const btn = Array.from(root.querySelectorAll('button, a, div, span')).find((el) => {
              if ((el.childElementCount || 0) > 1) return false;
              const t = String(el.innerText || el.textContent || '').trim();
              if (t !== '直接编辑') return false;
              const r = el.getBoundingClientRect();
              return r && r.width > 24 && r.height > 16 && r.height < 64;
            });
            if (btn) {
              const r = btn.getBoundingClientRect();
              return { x: r.left + (offsetX || 0), y: r.top + (offsetY || 0), width: r.width, height: r.height };
            }
          }
          return null;
        }).catch(() => null);
        if (directEditBox) {
          handledDirectEdit = true;
          await human.clickBox(directEditBox, { kind: 'button' });
          await human.pause(dialogPollPauseMs[0], dialogPollPauseMs[1]);
        }
      }
      const st = await inspectDialog().catch(() => null);
      if (st?.open) sawDialogOpen = true;
      if (st?.uploadButton || st?.fileInput?.attachable) {
        dialogState = st;
        break;
      }
      if (!sawDialogOpen && i + 1 >= dialogOpenFailFastTicks && attempt < openMaxAttempts) {
        break;
      }
    }

    if (dialogState?.uploadButton || dialogState?.fileInput?.attachable) {
      break;
    }

    // Clean up any half-open dialog before retry or exit
    if (sawDialogOpen) {
      await dismissChannelsCoverDialog(page, human, {
        ...closeWaitOpts,
        maxTicks: Math.min(8, closeMaxTicks),
        step: `wxch_cover_dismiss_partial_${meta.slotKind}`,
      });
    }

    if (attempt < openMaxAttempts) {
      console.warn(
        `[wxch] ${labelHint}(${ratioHint})第 ${attempt} 次打开封面弹窗未出现上传入口 (target=${targetKind}, dialogOpen=${sawDialogOpen})，重试中...`,
      );
      await human.pause(retryPauseMs[0], retryPauseMs[1]);
    }
  }

  if (!dialogState?.uploadButton && !dialogState?.fileInput?.attachable) {
    console.warn(`[wxch] ${labelHint}封面弹窗未出现「上传封面」入口`);
    return recordFailure(
      'upload_trigger_not_found',
      `重试 ${openMaxAttempts} 次后仍未在封面弹窗识别到上传按钮或图片文件选择器`,
    );
  }

  // 3. Attach cover file: prefer humanized button click + waitForFileChooser,
  //    fallback to verified exact-node dialog-scoped <input type="file"> only if chooser was NOT obtained
  let attached = false;
  let attachVia = null;
  let chooserObtained = false;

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
        chooserObtained = true;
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

  if (!attached && !chooserObtained) {
    const postClickDialog = dialogState.fileInput?.attachable
      ? dialogState
      : await inspectDialog().catch(() => null);
    const inputInfo = postClickDialog?.fileInput;
    if (inputInfo?.attachable) {
      try {
        const res = await attachVerifiedDialogFileInput(
          page,
          human,
          inputInfo,
          filePath,
          `wxch_cover_input_${meta.slotKind}`,
        );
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
    await dismissChannelsCoverDialog(page, human, {
      ...closeWaitOpts,
      maxTicks: Math.min(8, closeMaxTicks),
      step: `wxch_cover_dismiss_attach_${meta.slotKind}`,
    });
    return recordFailure('file_attach_failed', `${labelHint}(${ratioHint})封面文件挂载失败`);
  }

  await human.pause(previewPauseMs[0], previewPauseMs[1], `${labelHint}封面上传与裁剪预览`);

  // 4-5. Confirm cover (supports both single-step dialogs and 2-step cropper -> outer cover editor dialogs)
  //      and explicitly wait until the cover editor dialog finishes closing/unmounting (2 consecutive closed reads).
  const maxConfirmPasses = Math.max(1, Number(confirmMaxRounds) || 1);
  let closedAfterConfirm = { closed: false, ticks: 0 };

  for (let round = 1; round <= maxConfirmPasses; round++) {
    let dialogOpenNow = true;
    for (let c = 0; c < confirmWaitTicks; c++) {
      const st = await inspectDialog().catch(() => null);
      if (st && st.open === false) {
        dialogOpenNow = false;
        break;
      }
      if (st?.confirmButton && !st.confirmButton.disabled) break;
      if (c < confirmWaitTicks - 1) {
        await human.pause(confirmWaitPauseMs[0], confirmWaitPauseMs[1]);
      }
    }

    if (!dialogOpenNow) {
      closedAfterConfirm = await waitChannelsCoverDialogClosed(page, human, {
        ...closeWaitOpts,
        initialPause: false,
      });
      if (closedAfterConfirm.closed) break;
    }

    const confirmed = await human.clickWithScroll(
      () =>
        inspectDialog().then((st) =>
          st?.confirmButton && !st.confirmButton.disabled ? st.confirmButton : null,
        ),
      {
        kind: 'button',
        step: round === 1 ? `wxch_cover_confirm_${meta.slotKind}` : `wxch_cover_confirm_step${round}_${meta.slotKind}`,
      },
    );

    if (!confirmed.ok) {
      if (round === 1) {
        await dismissChannelsCoverDialog(page, human, {
          ...closeWaitOpts,
          maxTicks: Math.min(8, closeMaxTicks),
          step: `wxch_cover_dismiss_confirm_${meta.slotKind}`,
        });
        return recordFailure('confirm_button_not_found', `${labelHint}(${ratioHint})封面弹窗未找到可用确认按钮`);
      }
      closedAfterConfirm = await waitChannelsCoverDialogClosed(page, human, {
        ...closeWaitOpts,
        initialPause: false,
      });
      break;
    }

    const roundCloseTicks = round < maxConfirmPasses ? Math.min(4, closeMaxTicks) : closeMaxTicks;
    closedAfterConfirm = await waitChannelsCoverDialogClosed(page, human, {
      ...closeWaitOpts,
      maxTicks: roundCloseTicks,
      initialPause: true,
      initialPauseMs: confirmSettlePauseMs,
      label: round === 1 ? `${labelHint}封面确认后` : `${labelHint}封面二次确认后`,
    });
    if (closedAfterConfirm.closed) break;
  }

  if (!closedAfterConfirm.closed) {
    await dismissChannelsCoverDialog(page, human, {
      ...closeWaitOpts,
      maxTicks: Math.min(6, closeMaxTicks),
      step: `wxch_cover_dismiss_stuck_${meta.slotKind}`,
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
    // Brief natural settle pause; slot #2's pre-check enforces full modal dismissal & recovery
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
