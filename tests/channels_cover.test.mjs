import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  CHANNELS_COVER_CONFIRM_LABEL_RE,
  CHANNELS_COVER_DIALOG_FILE_INPUT_SELECTORS,
  CHANNELS_COVER_UPLOAD_LABEL_RE,
  dismissChannelsCoverDialog,
  getChannelsCoverSlotMeta,
  inspectChannelsCoverCardInRoots,
  inspectChannelsCoverDialogInRoots,
  orderRootsPreferApp,
  uploadChannelsCovers,
  uploadSingleChannelsCoverSlot,
  waitChannelsCoverDialogClosed,
} from '../runtime/lib/channels_cover.mjs';
import {
  createTelemetryReporter,
  formatHumanRiskCard,
  scanCodebaseAntiPatterns,
} from '../runtime/lib/fingerprint_guard.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const RUNTIME_DIR = path.join(ROOT, 'runtime');

/**
 * Lightweight mock DOM builder supporting CSS selectors, containment, computed styles,
 * and execution of serialized evalAllRoots callbacks inside isolated `node:vm` contexts
 * (proving zero outer-scope closure references).
 */
function createMockElement({
  tagName = 'DIV',
  className = '',
  attrs = {},
  innerText = '',
  rect = { left: 0, top: 0, width: 100, height: 100 },
  style = {},
  disabled = false,
  children = [],
} = {}) {
  const el = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    className,
    disabled,
    parentElement: null,
    children: [],
    _attrs: { ...attrs },
    _innerText: innerText,
    _rect: { left: 0, top: 0, width: 100, height: 100, ...rect },
    _style: {
      display: 'block',
      visibility: 'visible',
      opacity: '1',
      pointerEvents: 'auto',
      position: 'static',
      zIndex: 'auto',
      overflow: 'visible',
      overflowX: 'visible',
      overflowY: 'visible',
      clip: 'auto',
      clipPath: 'none',
      ...style,
    },
    get accept() {
      return this._attrs.accept || '';
    },
    get childElementCount() {
      return this.children.length;
    },
    get innerText() {
      if (this._innerText) return this._innerText;
      return this.children
        .map((c) => c.innerText)
        .filter(Boolean)
        .join(' ');
    },
    get textContent() {
      return this.innerText;
    },
    getAttribute(name) {
      if (name === 'class') return this.className;
      return name in this._attrs ? String(this._attrs[name]) : null;
    },
    getBoundingClientRect() {
      return { ...this._rect };
    },
    append(...nodes) {
      for (const n of nodes) {
        n.parentElement = this;
        this.children.push(n);
      }
      return this;
    },
    contains(other) {
      if (!other) return false;
      if (other === this) return true;
      for (let cur = other.parentElement; cur; cur = cur.parentElement) {
        if (cur === this) return true;
      }
      return false;
    },
    matches(selectorList) {
      return matchesSelectorList(this, selectorList);
    },
    closest(selectorList) {
      for (let cur = this; cur; cur = cur.parentElement) {
        if (matchesSelectorList(cur, selectorList)) return cur;
      }
      return null;
    },
    querySelectorAll(selectorList) {
      const out = [];
      const walk = (node) => {
        for (const ch of node.children) {
          if (matchesSelectorList(ch, selectorList)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    },
    querySelector(selectorList) {
      return this.querySelectorAll(selectorList)[0] || null;
    },
  };
  el.append(...children);
  return el;
}

function matchesSimplePart(el, part) {
  let rest = part.trim();
  if (!rest) return false;
  if (rest === '*') return true;

  const tagMatch = rest.match(/^[a-zA-Z][a-zA-Z0-9-]*/);
  if (tagMatch) {
    if (el.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }

  while (rest.length > 0) {
    if (rest[0] === '.') {
      const m = rest.match(/^\.([a-zA-Z0-9_-]+)/);
      if (!m) return false;
      const classes = String(el.className || '').split(/\s+/).filter(Boolean);
      if (!classes.includes(m[1])) return false;
      rest = rest.slice(m[0].length);
    } else if (rest[0] === '[') {
      const m = rest.match(/^\[([a-zA-Z0-9_-]+)(?:(\*?=)"([^"]*)")?\]/);
      if (!m) return false;
      const [, attr, op, val] = m;
      const actual = el.getAttribute(attr);
      if (op === '=') {
        if (actual !== val) return false;
      } else if (op === '*=') {
        if (actual == null || !actual.includes(val)) return false;
      } else if (actual == null) {
        return false;
      }
      rest = rest.slice(m[0].length);
    } else {
      return false;
    }
  }
  return true;
}

function matchesCompoundSelector(el, selector) {
  const parts = selector.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return false;
  if (!matchesSimplePart(el, parts[parts.length - 1])) return false;
  let cur = el.parentElement;
  for (let i = parts.length - 2; i >= 0; i--) {
    let found = false;
    while (cur) {
      if (matchesSimplePart(cur, parts[i])) {
        found = true;
        cur = cur.parentElement;
        break;
      }
      cur = cur.parentElement;
    }
    if (!found) return false;
  }
  return true;
}

function matchesSelectorList(el, selectorList) {
  return String(selectorList || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .some((sel) => matchesCompoundSelector(el, sel));
}

function createMockRoot(children = []) {
  const root = createMockElement({ tagName: 'DIV', className: '__root__', children });
  for (const ch of root.children) {
    ch.parentElement = null;
  }
  return root;
}

function runSerializedRootCallback(fn, roots, arg) {
  const win = {
    getComputedStyle(node) {
      return node?._style || {};
    },
  };
  const raw = vm.runInNewContext(`(${fn.toString()})(roots, arg)`, {
    window: win,
    getComputedStyle: win.getComputedStyle,
    roots,
    arg,
  });
  return raw === undefined ? undefined : JSON.parse(JSON.stringify(raw));
}

test('channels_cover: orderRootsPreferApp prioritizes wujie roots while preserving document and inlined selectors stay in sync', () => {
  const ordered = orderRootsPreferApp([
    { name: 'document', root: {} },
    { name: 'top-iframe', root: {} },
    { name: 'wujie-iframe', root: {} },
    { name: 'wujie-shadow', root: {} },
  ]);
  assert.deepEqual(
    ordered.map((r) => r.name),
    ['wujie-shadow', 'wujie-iframe', 'top-iframe', 'document'],
  );

  // Guard against drift between exported selectors/regex and serialized inline copies
  const src = inspectChannelsCoverDialogInRoots.toString();
  for (const sel of CHANNELS_COVER_DIALOG_FILE_INPUT_SELECTORS) {
    assert.ok(src.includes(sel), `serialized inspectChannelsCoverDialogInRoots missing selector: ${sel}`);
  }
  assert.ok(src.includes(CHANNELS_COVER_UPLOAD_LABEL_RE.source), 'serialized upload label regex drifted');
  assert.ok(src.includes(CHANNELS_COVER_CONFIRM_LABEL_RE.source), 'serialized confirm label regex drifted');
});

test('channels_cover: inspectChannelsCoverCardInRoots matches 4:3 cards across selectors, ignores inner *-tips children, excludes dual-card wrapper, and detects hover-hidden .edit-btn', () => {
  // 1) `.horizon-cover-wrap` with hover-hidden `.edit-btn` AND an inner `.horizon-cover-tips` child
  const vertEdit = createMockElement({
    tagName: 'DIV',
    className: 'edit-btn',
    innerText: '编辑封面',
    rect: { left: 110, top: 240, width: 64, height: 24 },
  });
  const vertImg = createMockElement({
    tagName: 'DIV',
    className: 'vertical-img-wrap',
    rect: { left: 100, top: 200, width: 90, height: 120 },
  });
  const vertCard = createMockElement({
    tagName: 'DIV',
    className: 'vertical-cover-wrap',
    rect: { left: 100, top: 200, width: 100, height: 150 },
    children: [
      vertImg,
      vertEdit,
      createMockElement({ tagName: 'SPAN', innerText: '个人主页卡片 3:4', rect: { left: 100, top: 325, width: 90, height: 20 } }),
    ],
  });

  const horizEdit = createMockElement({
    tagName: 'DIV',
    className: 'edit-btn',
    innerText: '编辑封面',
    rect: { left: 260, top: 240, width: 64, height: 24 },
    style: { opacity: '0', pointerEvents: 'none' },
  });
  const horizImg = createMockElement({
    tagName: 'DIV',
    className: 'horizon-img-wrap',
    rect: { left: 240, top: 200, width: 120, height: 90 },
  });
  // Inner child whose class also matches `[class*="horizon-cover"]` (Minor #5 regression!)
  const horizTips = createMockElement({
    tagName: 'DIV',
    className: 'horizon-cover-tips',
    innerText: '分享卡片 4:3',
    rect: { left: 240, top: 295, width: 110, height: 32 },
  });
  const horizCard = createMockElement({
    tagName: 'DIV',
    className: 'horizon-cover-wrap',
    rect: { left: 240, top: 200, width: 130, height: 130 },
    children: [horizImg, horizEdit, horizTips],
  });

  const outerDualWrap = createMockElement({
    tagName: 'DIV',
    className: 'cover-wrap',
    rect: { left: 90, top: 190, width: 320, height: 180 },
    children: [vertCard, horizCard],
  });
  const shadowRoot = createMockRoot([outerDualWrap]);
  const roots = [
    { name: 'document', root: createMockRoot([]), offsetX: 0, offsetY: 0 },
    { name: 'wujie-shadow', root: shadowRoot, offsetX: 0, offsetY: 0 },
  ];

  // Before hover: selects full `.horizon-cover-wrap` (not `.horizon-cover-tips`), editBox=null, hasHiddenEditBtn=true
  const beforeHover = runSerializedRootCallback(
    inspectChannelsCoverCardInRoots,
    roots,
    getChannelsCoverSlotMeta('horizontal'),
  );
  assert.equal(beforeHover.found, true);
  assert.equal(beforeHover.root, 'wujie-shadow');
  assert.equal(beforeHover.editBox, null);
  assert.equal(beforeHover.hasHiddenEditBtn, true);
  assert.deepEqual(beforeHover.previewBox, { x: 240, y: 200, width: 120, height: 90 });
  assert.deepEqual(beforeHover.cardBox, { x: 240, y: 200, width: 130, height: 130 });

  // After hover reveals `.edit-btn`: editBox detected cleanly
  horizEdit._style.opacity = '1';
  horizEdit._style.pointerEvents = 'auto';
  const afterHover = runSerializedRootCallback(
    inspectChannelsCoverCardInRoots,
    roots,
    getChannelsCoverSlotMeta('horizontal'),
  );
  assert.deepEqual(afterHover.editBox, { x: 260, y: 240, width: 64, height: 24 });

  // Also test broad `[class*="horizon-cover"]` with inner `.horizon-cover-tips` (without `.horizon-cover-wrap` class)
  const broadCard = createMockElement({
    tagName: 'DIV',
    className: 'finder-horizon-cover-box',
    rect: { left: 240, top: 200, width: 140, height: 130 },
    children: [
      createMockElement({ tagName: 'IMG', rect: { left: 245, top: 205, width: 120, height: 90 } }),
      createMockElement({ tagName: 'DIV', className: 'edit-btn', innerText: '编辑', rect: { left: 265, top: 235, width: 60, height: 24 } }),
      createMockElement({ tagName: 'DIV', className: 'finder-horizon-cover-tips', innerText: '4:3', rect: { left: 245, top: 298, width: 80, height: 31 } }),
    ],
  });
  const broadRes = runSerializedRootCallback(
    inspectChannelsCoverCardInRoots,
    [{ name: 'wujie-shadow', root: createMockRoot([broadCard]), offsetX: 0, offsetY: 0 }],
    getChannelsCoverSlotMeta('horizontal'),
  );
  assert.deepEqual(broadRes.cardBox, { x: 240, y: 200, width: 140, height: 130 });
  assert.deepEqual(broadRes.editBox, { x: 265, y: 235, width: 60, height: 24 });

  // 2) `.horizontal-cover-wrap` variant
  const altHoriz = createMockElement({
    tagName: 'DIV',
    className: 'horizontal-cover-wrap',
    rect: { left: 300, top: 220, width: 140, height: 110 },
    children: [
      createMockElement({ tagName: 'DIV', className: 'horizontal-img-wrap', rect: { left: 305, top: 225, width: 128, height: 96 } }),
      createMockElement({ tagName: 'SPAN', innerText: '分享卡片', rect: { left: 310, top: 322, width: 60, height: 18 } }),
    ],
  });
  const altRes = runSerializedRootCallback(
    inspectChannelsCoverCardInRoots,
    [{ name: 'wujie-shadow', root: createMockRoot([altHoriz]), offsetX: 10, offsetY: 20 }],
    getChannelsCoverSlotMeta('horizontal'),
  );
  assert.equal(altRes.found, true);
  assert.deepEqual(altRes.previewBox, { x: 315, y: 245, width: 128, height: 96 });

  // 3) `[class*="share-cover"]` variant
  const shareCard = createMockElement({
    tagName: 'DIV',
    className: 'finder-share-cover-card',
    rect: { left: 400, top: 180, width: 150, height: 120 },
    children: [createMockElement({ tagName: 'IMG', rect: { left: 405, top: 185, width: 140, height: 105 } })],
  });
  const shareRes = runSerializedRootCallback(
    inspectChannelsCoverCardInRoots,
    [{ name: 'document', root: createMockRoot([shareCard]), offsetX: 0, offsetY: 0 }],
    getChannelsCoverSlotMeta('horizontal'),
  );
  assert.equal(shareRes.found, true);
  assert.equal(shareRes.root, 'document');
  assert.deepEqual(shareRes.cardBox, { x: 400, y: 180, width: 150, height: 120 });

  // 4) Generic `.cover-wrap` outer container with generic inner cards matched strictly by `分享卡片` / `4:3` text
  const genericVert = createMockElement({
    tagName: 'DIV',
    className: 'custom-cover-wrap',
    rect: { left: 80, top: 200, width: 100, height: 140 },
    children: [createMockElement({ tagName: 'SPAN', innerText: '个人主页卡片 3:4', rect: { left: 80, top: 320, width: 90, height: 18 } })],
  });
  const genericHoriz = createMockElement({
    tagName: 'DIV',
    className: 'custom-cover-wrap',
    rect: { left: 220, top: 200, width: 130, height: 110 },
    children: [createMockElement({ tagName: 'SPAN', innerText: '分享卡片 4:3', rect: { left: 220, top: 290, width: 90, height: 18 } })],
  });
  const genericOuter = createMockElement({
    tagName: 'DIV',
    className: 'all-cover-wrap',
    rect: { left: 60, top: 190, width: 320, height: 170 },
    children: [genericVert, genericHoriz],
  });
  const genericRes = runSerializedRootCallback(
    inspectChannelsCoverCardInRoots,
    [{ name: 'wujie-shadow', root: createMockRoot([genericOuter]), offsetX: 0, offsetY: 0 }],
    getChannelsCoverSlotMeta('horizontal'),
  );
  assert.equal(genericRes.found, true);
  assert.deepEqual(genericRes.cardBox, { x: 220, y: 200, width: 130, height: 110 });
});

test('channels_cover: inspectChannelsCoverDialogInRoots guards against img-popover-wrap card false-positives (M3), checks portal overlay positioning, handles iframe roots, and scopes confirm/close buttons', () => {
  // M3 regression: main-form `img-popover-wrap` card showing `上传封面` with NO dialog MUST report open=false!
  const popoverCard = createMockElement({
    tagName: 'DIV',
    className: 'img-popover-wrap',
    rect: { left: 240, top: 200, width: 130, height: 110 },
    children: [
      createMockElement({ tagName: 'SPAN', className: 'edit-btn', innerText: '上传封面', rect: { left: 260, top: 240, width: 64, height: 24 } }),
    ],
  });
  const staticCard = createMockElement({
    tagName: 'DIV',
    className: 'plain-form-row',
    rect: { left: 100, top: 200, width: 300, height: 140 },
    children: [
      createMockElement({ tagName: 'BUTTON', innerText: '上传封面', rect: { left: 120, top: 240, width: 80, height: 28 } }),
    ],
  });
  const noDialogState = runSerializedRootCallback(
    inspectChannelsCoverDialogInRoots,
    [{ name: 'wujie-shadow', root: createMockRoot([popoverCard, staticCard]), offsetX: 0, offsetY: 0 }],
    { fileInputSelectors: CHANNELS_COVER_DIALOG_FILE_INPUT_SELECTORS },
  );
  assert.equal(noDialogState.open, false);
  assert.equal(noDialogState.uploadButton, null);

  // True fixed-position custom portal overlay with `上传封面` + confirm button scoped ONLY to overlay (NOT page-level button)
  const pageCancelConfirm = createMockElement({
    tagName: 'BUTTON',
    innerText: '完成',
    rect: { left: 40, top: 680, width: 80, height: 32 },
  });
  const portalOverlay = createMockElement({
    tagName: 'DIV',
    className: 'custom-portal-box',
    rect: { left: 280, top: 140, width: 600, height: 420 },
    style: { position: 'fixed', zIndex: '1000' },
    children: [
      createMockElement({ tagName: 'DIV', innerText: '上传封面', rect: { left: 420, top: 260, width: 96, height: 34 } }),
      createMockElement({ tagName: 'BUTTON', innerText: '确认', rect: { left: 740, top: 500, width: 84, height: 34 } }),
      createMockElement({ tagName: 'BUTTON', attrs: { 'aria-label': '关闭' }, rect: { left: 840, top: 150, width: 24, height: 24 } }),
    ],
  });
  const customPortalState = runSerializedRootCallback(
    inspectChannelsCoverDialogInRoots,
    [{ name: 'document', root: createMockRoot([pageCancelConfirm, portalOverlay]), offsetX: 0, offsetY: 0 }],
    { fileInputSelectors: CHANNELS_COVER_DIALOG_FILE_INPUT_SELECTORS },
  );
  assert.equal(customPortalState.open, true);
  assert.equal(customPortalState.uploadButton?.text, '上传封面');
  assert.equal(customPortalState.confirmButton?.text, '确认');
  assert.equal(customPortalState.confirmButton?.x, 740);
  assert.equal(customPortalState.closeButton?.x, 840);

  // Iframe root dialog: detects uploadButton & confirmButton with iframe offsets, does NOT report unattachable fileInput (M1)
  const iframeInput = createMockElement({
    tagName: 'INPUT',
    attrs: { type: 'file', accept: 'image/*' },
    style: { display: 'none' },
    rect: { left: 0, top: 0, width: 0, height: 0 },
  });
  const iframeDialog = createMockElement({
    tagName: 'DIV',
    className: 'weui-desktop-dialog',
    rect: { left: 200, top: 100, width: 600, height: 440 },
    children: [
      createMockElement({
        tagName: 'DIV',
        className: 'crop-area',
        rect: { left: 220, top: 140, width: 400, height: 260 },
        children: [
          iframeInput,
          createMockElement({ tagName: 'DIV', className: 'wrap', innerText: '本地上传', rect: { left: 300, top: 220, width: 96, height: 32 } }),
        ],
      }),
      createMockElement({
        tagName: 'DIV',
        className: 'cover-set-footer',
        rect: { left: 220, top: 480, width: 520, height: 44 },
        children: [createMockElement({ tagName: 'BUTTON', className: 'weui-desktop-btn_primary', innerText: '确认', rect: { left: 620, top: 486, width: 84, height: 32 } })],
      }),
    ],
  });
  const iframeState = runSerializedRootCallback(
    inspectChannelsCoverDialogInRoots,
    [{ name: 'wujie-iframe', root: createMockRoot([iframeDialog]), offsetX: 50, offsetY: 30 }],
    { fileInputSelectors: CHANNELS_COVER_DIALOG_FILE_INPUT_SELECTORS },
  );
  assert.equal(iframeState.open, true);
  assert.equal(iframeState.root, 'wujie-iframe');
  assert.equal(iframeState.fileInput, null);
  assert.equal(iframeState.uploadButton?.x, 350);
  assert.equal(iframeState.uploadButton?.y, 250);
  assert.equal(iframeState.confirmButton?.x, 670);
});

test('channels_cover: inspectChannelsCoverDialogInRoots detects upload labels across wujie & portaled document, skips hidden nodes, and isolates exact index across dual v-show dialogs and cross-root matches (M1)', () => {
  for (const label of ['上传封面', '更换封面', '重新上传', '本地上传', '上传图片']) {
    assert.equal(CHANNELS_COVER_UPLOAD_LABEL_RE.test(label), true);
  }
  assert.equal(CHANNELS_COVER_UPLOAD_LABEL_RE.test('取消'), false);

  // 1) M1 regression: Two mounted `.weui-desktop-dialog`s in `wujie-shadow`:
  //    index 0 = closed `v-show` 3:4 dialog (display:none) with display:none image input
  //    index 1 = open 4:3 dialog with display:none image input inside display:none wrapper
  //    PLUS a stray hidden `[class*="dialog"]` image input in top-level `document`!
  const closed3x4Input = createMockElement({
    tagName: 'INPUT',
    attrs: { type: 'file', accept: 'image/*' },
    rect: { left: 0, top: 0, width: 0, height: 0 },
    style: { display: 'none' },
  });
  const closed3x4Dialog = createMockElement({
    tagName: 'DIV',
    className: 'weui-desktop-dialog',
    rect: { left: 260, top: 120, width: 640, height: 460 },
    style: { display: 'none' },
    children: [
      createMockElement({ tagName: 'DIV', className: 'crop-area', rect: { left: 290, top: 170, width: 420, height: 260 }, children: [closed3x4Input] }),
    ],
  });

  const open4x3Input = createMockElement({
    tagName: 'INPUT',
    attrs: { type: 'file', accept: 'image/*' },
    rect: { left: 0, top: 0, width: 0, height: 0 },
    style: { display: 'none' },
  });
  const open4x3HiddenWrapper = createMockElement({
    tagName: 'DIV',
    rect: { left: 0, top: 0, width: 0, height: 0 },
    style: { display: 'none' },
    children: [open4x3Input],
  });
  const open4x3Dialog = createMockElement({
    tagName: 'DIV',
    className: 'weui-desktop-dialog',
    rect: { left: 260, top: 120, width: 640, height: 460 },
    children: [
      createMockElement({ tagName: 'DIV', innerText: '编辑封面 4:3', rect: { left: 280, top: 130, width: 200, height: 28 } }),
      createMockElement({ tagName: 'DIV', className: 'crop-area', rect: { left: 290, top: 170, width: 420, height: 260 }, children: [open4x3HiddenWrapper] }),
      createMockElement({
        tagName: 'DIV',
        className: 'cover-set-footer',
        rect: { left: 290, top: 520, width: 580, height: 44 },
        children: [createMockElement({ tagName: 'BUTTON', className: 'weui-desktop-btn_primary', innerText: '完成', rect: { left: 740, top: 525, width: 84, height: 34 } })],
      }),
    ],
  });

  // Stray unrelated input in `document` matching broad `[class*="dialog"]` selector
  const docStrayDialog = createMockElement({
    tagName: 'DIV',
    className: 'outer-dialog',
    rect: { left: 0, top: 0, width: 0, height: 0 },
    style: { display: 'none' },
    children: [createMockElement({ tagName: 'INPUT', attrs: { type: 'file', accept: 'image/*' }, rect: { left: 0, top: 0, width: 0, height: 0 } })],
  });

  const dualModalState = runSerializedRootCallback(
    inspectChannelsCoverDialogInRoots,
    [
      { name: 'document', root: createMockRoot([docStrayDialog]), offsetX: 0, offsetY: 0 },
      { name: 'wujie-shadow', root: createMockRoot([closed3x4Dialog, open4x3Dialog]), offsetX: 0, offsetY: 0 },
    ],
    { fileInputSelectors: CHANNELS_COVER_DIALOG_FILE_INPUT_SELECTORS },
  );
  assert.equal(dualModalState.open, true);
  assert.equal(dualModalState.root, 'wujie-shadow');
  assert.equal(dualModalState.fileInput?.attachable, true);
  assert.equal(dualModalState.fileInput?.selector, '.crop-area input[type="file"][accept*="image"]');
  assert.equal(dualModalState.fileInput?.index, 1, 'MUST point to open 4:3 dialog index 1, NOT hidden 3:4 index 0!');
  assert.equal(dualModalState.fileInput?.matchCount, 2);
  assert.equal(dualModalState.fileInput?.docMatchCount, 0);

  // When 4:3 has a uniquely distinguishing `accept="image/jpeg,image/png"` vs 3:4 `accept="image/*"`,
  // selector ranking prefers the unique 1-of-1 match (`index: 0, matchCount: 1`).
  open4x3Input._attrs.accept = 'image/jpeg,image/png';
  const uniqueDistinguishedState = runSerializedRootCallback(
    inspectChannelsCoverDialogInRoots,
    [
      { name: 'document', root: createMockRoot([docStrayDialog]), offsetX: 0, offsetY: 0 },
      { name: 'wujie-shadow', root: createMockRoot([closed3x4Dialog, open4x3Dialog]), offsetX: 0, offsetY: 0 },
    ],
    { fileInputSelectors: CHANNELS_COVER_DIALOG_FILE_INPUT_SELECTORS },
  );
  assert.equal(uniqueDistinguishedState.fileInput?.selector, '.crop-area input[type="file"][accept*="png"]');
  assert.equal(uniqueDistinguishedState.fileInput?.index, 0);
  assert.equal(uniqueDistinguishedState.fileInput?.matchCount, 1);
  open4x3Input._attrs.accept = 'image/*';

  // 2) Cross-root collision where EVERY matching selector also exists in `document`:
  //    wujie-shadow must emit `scopedSelector = "wujie-app <sel>"` so locator isolates shadowRoot!
  const docCollidingDialog = createMockElement({
    tagName: 'DIV',
    className: 'weui-desktop-dialog',
    style: { display: 'none' },
    children: [
      createMockElement({
        tagName: 'DIV',
        className: 'crop-area',
        children: [createMockElement({ tagName: 'INPUT', attrs: { type: 'file', accept: 'image/*' } })],
      }),
    ],
  });
  const collisionState = runSerializedRootCallback(
    inspectChannelsCoverDialogInRoots,
    [
      { name: 'document', root: createMockRoot([docCollidingDialog]), offsetX: 0, offsetY: 0 },
      { name: 'wujie-shadow', root: createMockRoot([closed3x4Dialog, open4x3Dialog]), offsetX: 0, offsetY: 0 },
    ],
    { fileInputSelectors: ['.crop-area input[type="file"][accept*="image"]'] },
  );
  assert.equal(collisionState.fileInput?.scopedSelector, 'wujie-app .crop-area input[type="file"][accept*="image"]');
  assert.equal(collisionState.fileInput?.index, 1);
  assert.equal(collisionState.fileInput?.docMatchCount, 1);

  // 3) Portaled dialog in `document` with `更换封面` (childElementCount=3) + hidden decoy `上传封面` + confirm button
  const hiddenDecoy = createMockElement({
    tagName: 'DIV',
    className: 'wrap',
    innerText: '上传封面',
    rect: { left: 350, top: 200, width: 90, height: 32 },
    style: { visibility: 'hidden' },
  });
  const nestedTrigger = createMockElement({
    tagName: 'DIV',
    className: 'wrap',
    rect: { left: 420, top: 260, width: 110, height: 36 },
    children: [
      createMockElement({ tagName: 'SPAN', rect: { left: 424, top: 268, width: 14, height: 14 } }),
      createMockElement({ tagName: 'SPAN', innerText: '更换', rect: { left: 440, top: 268, width: 28, height: 18 } }),
      createMockElement({ tagName: 'SPAN', innerText: '封面', rect: { left: 468, top: 268, width: 28, height: 18 } }),
    ],
  });
  assert.equal(nestedTrigger.childElementCount, 3);
  const portaledDialog = createMockElement({
    tagName: 'DIV',
    className: 'weui-desktop-dialog',
    rect: { left: 260, top: 120, width: 660, height: 490 },
    children: [
      createMockElement({ tagName: 'DIV', className: 'crop-area', rect: { left: 300, top: 180, width: 420, height: 280 }, children: [hiddenDecoy, nestedTrigger] }),
      createMockElement({
        tagName: 'DIV',
        className: 'cover-set-footer',
        rect: { left: 300, top: 550, width: 580, height: 48 },
        children: [
          createMockElement({ tagName: 'BUTTON', className: 'icon-btn', innerText: '', rect: { left: 310, top: 555, width: 32, height: 32 } }),
          createMockElement({ tagName: 'BUTTON', className: 'weui-desktop-btn_default', innerText: '取消', rect: { left: 660, top: 555, width: 84, height: 36 } }),
          createMockElement({ tagName: 'BUTTON', className: 'weui-desktop-btn_primary', innerText: '确认', rect: { left: 780, top: 560, width: 88, height: 36 } }),
        ],
      }),
    ],
  });
  const portalState = runSerializedRootCallback(
    inspectChannelsCoverDialogInRoots,
    [
      { name: 'wujie-shadow', root: createMockRoot([]), offsetX: 0, offsetY: 0 },
      { name: 'document', root: createMockRoot([portaledDialog]), offsetX: 0, offsetY: 0 },
    ],
    { fileInputSelectors: CHANNELS_COVER_DIALOG_FILE_INPUT_SELECTORS },
  );
  assert.equal(portalState.open, true);
  assert.equal(portalState.root, 'document');
  assert.equal(portalState.uploadButton?.text, '更换封面');
  assert.equal(portalState.confirmButton?.text, '确认');
  assert.equal(portalState.confirmButton?.x, 780);
  assert.equal(portalState.closeButton?.text, '取消');

  // 4) All additional upload labels (`重新上传`, `本地上传`, `上传图片`)
  for (const label of ['重新上传', '本地上传', '上传图片']) {
    const dlg = createMockElement({
      tagName: 'DIV',
      className: 'weui-desktop-dialog',
      rect: { left: 260, top: 120, width: 640, height: 460 },
      children: [
        createMockElement({
          tagName: 'DIV',
          className: 'crop-area',
          rect: { left: 290, top: 170, width: 420, height: 260 },
          children: [createMockElement({ tagName: 'BUTTON', innerText: label, rect: { left: 400, top: 250, width: 96, height: 32 } })],
        }),
      ],
    });
    const st = runSerializedRootCallback(
      inspectChannelsCoverDialogInRoots,
      [{ name: 'wujie-shadow', root: createMockRoot([dlg]), offsetX: 0, offsetY: 0 }],
      { fileInputSelectors: CHANNELS_COVER_DIALOG_FILE_INPUT_SELECTORS },
    );
    assert.equal(st.uploadButton?.text, label);
  }
});

test('channels_cover: uploadChannelsCovers waits for slot #1 modal dismissal (2 stable closed reads), retries 4:3 open, and attaches exact index on dual v-show dialogs', async () => {
  const events = [];
  let modalOpen = false;
  let modalClosingTicksLeft = 0;
  let activeSlot = null;
  let horizontalHovered = false;
  let horizontalOpenAttempts = 0;
  const chooserFiles = [];
  const locatorCalls = [];

  const evalRoots = async (_page, fn, arg) => {
    if (fn === inspectChannelsCoverCardInRoots) {
      if (arg.isVert) {
        return {
          found: true,
          root: 'wujie-shadow',
          cardBox: { x: 100, y: 200, width: 100, height: 150 },
          previewBox: { x: 100, y: 200, width: 90, height: 120 },
          editBox: { x: 110, y: 240, width: 64, height: 24 },
          hasHiddenEditBtn: false,
          generating: false,
        };
      }
      return {
        found: true,
        root: 'wujie-shadow',
        cardBox: { x: 240, y: 200, width: 130, height: 130 },
        previewBox: { x: 240, y: 200, width: 120, height: 90 },
        editBox: horizontalHovered ? { x: 260, y: 240, width: 64, height: 24 } : null,
        hasHiddenEditBtn: !horizontalHovered,
        generating: false,
      };
    }

    if (fn === inspectChannelsCoverDialogInRoots) {
      if (modalClosingTicksLeft > 0) {
        modalClosingTicksLeft--;
        events.push(`modal_closing_tick:${modalClosingTicksLeft}`);
        if (modalClosingTicksLeft === 0) {
          modalOpen = false;
          events.push(`modal_closed:${activeSlot}`);
        }
        return { open: true, root: 'wujie-shadow', uploadButton: null, fileInput: null, confirmButton: null, closeButton: null, scopeCount: 1 };
      }
      if (!modalOpen) {
        return { open: false, root: null, uploadButton: null, fileInput: null, confirmButton: null, closeButton: null, scopeCount: 0 };
      }
      if (activeSlot === 'vertical') {
        return {
          open: true,
          root: 'wujie-shadow',
          uploadButton: { x: 400, y: 260, width: 100, height: 34, text: '上传封面', root: 'wujie-shadow' },
          fileInput: null,
          confirmButton: { x: 760, y: 560, width: 88, height: 34, text: '确认', disabled: false, root: 'wujie-shadow' },
          closeButton: null,
          scopeCount: 1,
        };
      }
      // Horizontal 4:3 modal exposes dual-dialog input at exact index 1 (hidden 3:4 at index 0)
      return {
        open: true,
        root: 'wujie-shadow',
        uploadButton: null,
        fileInput: {
          selector: '.weui-desktop-dialog input[type="file"][accept*="image"]',
          scopedSelector: '.weui-desktop-dialog input[type="file"][accept*="image"]',
          selectors: ['.weui-desktop-dialog input[type="file"][accept*="image"]'],
          index: 1,
          pierceIndex: 1,
          matchCount: 2,
          docMatchCount: 0,
          shadowMatchCount: 2,
          root: 'wujie-shadow',
          accept: 'image/*',
          attachable: true,
        },
        confirmButton: { x: 760, y: 560, width: 88, height: 34, text: '确认', disabled: false, root: 'wujie-shadow' },
        closeButton: null,
        scopeCount: 1,
      };
    }
    throw new Error('Unexpected callback');
  };

  const mockPage = {
    async waitForFileChooser() {
      return {
        async setFiles(p) {
          chooserFiles.push(p);
          events.push(`chooser_set:${activeSlot}`);
        },
      };
    },
    locator(sel) {
      return {
        nth(idx) {
          return {
            async setInputFiles(payload) {
              locatorCalls.push({ sel, idx, payload });
              events.push(`locator_nth:${idx}`);
            },
          };
        },
      };
    },
  };

  const mockHuman = {
    state: { viewport: { width: 1440, height: 900 } },
    async pause() {},
    async scrollToBox(getBoxFn) {
      return getBoxFn();
    },
    async moveTo(x, y) {
      if (x >= 240 && x <= 370 && y >= 200 && y <= 330) {
        assert.equal(modalOpen, false, 'MUST NOT hover 4:3 card while 3:4 modal is still open/closing!');
        horizontalHovered = true;
        events.push('horiz_hover');
      }
    },
    async clickBox(box) {
      if (box.x === 110 && box.y === 240) {
        activeSlot = 'vertical';
        modalOpen = true;
      }
      if (box.x >= 240 && box.x <= 370 && box.y >= 200 && box.y <= 330) {
        assert.equal(modalOpen, false, 'MUST NOT click 4:3 card while 3:4 modal is still open/closing!');
        horizontalOpenAttempts++;
        activeSlot = 'horizontal';
        if (horizontalOpenAttempts >= 2) modalOpen = true;
      }
    },
    async clickWithScroll(getBoxFn) {
      const box = await getBoxFn();
      if (!box) return { ok: false };
      if (box.x === 760 && box.y === 560) {
        modalClosingTicksLeft = 3;
      }
      return { ok: true, box };
    },
    async attachFiles() {
      throw new Error('should use exact locator.nth(1) instead of generic attachFiles when matchCount=2');
    },
    async pressKey() {
      modalOpen = false;
      modalClosingTicksLeft = 0;
    },
  };

  const telemetry = createTelemetryReporter({ platform: 'weixin_channels', mode: 'ready' });
  const res = await uploadChannelsCovers(mockPage, mockHuman, {
    vertical: '/tmp/cover_3x4.jpg',
    horizontal: '/tmp/cover_4x3.jpg',
    telemetry,
    evalRoots,
    cardWaitTicks: 2,
    cardWaitPauseMs: [1, 2],
    hoverPauseMs: [1, 2],
    dialogWaitTicks: 3,
    dialogOpenFailFastTicks: 2,
    dialogPollPauseMs: [1, 2],
    retryPauseMs: [1, 2],
    previewPauseMs: [1, 2],
    confirmWaitTicks: 2,
    confirmWaitPauseMs: [1, 2],
    confirmSettlePauseMs: [1, 2],
    closeMaxTicks: 8,
    closePollPauseMs: [1, 2],
    confirmClosePauseMs: [1, 2],
    betweenSlotsPauseMs: [1, 2],
  });

  assert.equal(res.vertical.ok, true);
  assert.equal(res.vertical.via, 'fileChooser:上传封面');
  assert.equal(res.horizontal.ok, true);
  assert.equal(res.horizontal.attempts, 2);
  assert.equal(res.horizontal.via, 'setInputFiles:.weui-desktop-dialog input[type="file"][accept*="image"][1]');
  assert.deepEqual(chooserFiles, ['/tmp/cover_3x4.jpg']);
  assert.deepEqual(locatorCalls, [
    { sel: '.weui-desktop-dialog input[type="file"][accept*="image"]', idx: 1, payload: '/tmp/cover_4x3.jpg' },
  ]);
  const vertClosedIdx = events.indexOf('modal_closed:vertical');
  const firstHorizHoverIdx = events.indexOf('horiz_hover');
  assert.ok(vertClosedIdx > -1 && firstHorizHoverIdx > vertClosedIdx);
  assert.equal(telemetry.buildReport({ status: 'ready_reopened' }).behavioralFallbacks.length, 0);
});

test('channels_cover: off-screen card click re-queries live post-scroll coordinates instead of clicking stale box (M2)', async () => {
  let scrolled = false;
  let clickedBox = null;
  let modalOpen = false;

  const evalRoots = async (_page, fn) => {
    if (fn === inspectChannelsCoverCardInRoots) {
      // Initially off-screen below viewport (y=1100); after clickWithScroll scrolls, shifts to y=320
      const y = scrolled ? 320 : 1100;
      return {
        found: true,
        root: 'wujie-shadow',
        cardBox: { x: 240, y, width: 130, height: 130 },
        previewBox: { x: 240, y, width: 120, height: 90 },
        editBox: { x: 260, y: y + 40, width: 64, height: 24 },
        hasHiddenEditBtn: false,
        generating: false,
      };
    }
    if (!modalOpen) {
      return { open: false, root: null, uploadButton: null, fileInput: null, confirmButton: null, closeButton: null, scopeCount: 0 };
    }
    return {
      open: true,
      root: 'wujie-shadow',
      uploadButton: { x: 400, y: 260, width: 100, height: 34, text: '上传封面', root: 'wujie-shadow' },
      fileInput: null,
      confirmButton: { x: 760, y: 560, width: 88, height: 34, text: '确认', disabled: false, root: 'wujie-shadow' },
      closeButton: null,
      scopeCount: 1,
    };
  };

  const mockPage = {
    async waitForFileChooser() {
      return { async setFiles() {} };
    },
  };

  const mockHuman = {
    state: { viewport: { width: 1440, height: 800 } },
    async pause() {},
    async scrollToBox(fn) {
      return fn(); // simulate initial scroll didn't finish moving element into viewport
    },
    async moveTo() {},
    async clickBox() {},
    async clickWithScroll(getBoxFn, { step }) {
      if (step === 'wxch_open_cover_horizontal') {
        const before = await getBoxFn();
        assert.equal(before.y, 1140);
        // Now simulate wheel scroll shifting DOM into viewport and re-calling getBoxFn
        scrolled = true;
        const after = await getBoxFn();
        clickedBox = after;
        assert.equal(after.y, 360, 'M2: clickWithScroll getter MUST re-query live post-scroll coordinates!');
        modalOpen = true;
        return { ok: true, box: after };
      }
      const box = await getBoxFn();
      if (!box) return { ok: false };
      modalOpen = false;
      return { ok: true, box };
    },
    async pressKey() {
      modalOpen = false;
    },
  };

  const res = await uploadSingleChannelsCoverSlot(mockPage, mockHuman, {
    slotKind: 'horizontal',
    filePath: '/tmp/cover_4x3.jpg',
    evalRoots,
    cardWaitTicks: 1,
    cardWaitPauseMs: [1, 2],
    hoverPauseMs: [1, 2],
    dialogWaitTicks: 2,
    dialogPollPauseMs: [1, 2],
    previewPauseMs: [1, 2],
    confirmWaitTicks: 1,
    confirmSettlePauseMs: [1, 2],
    closeMaxTicks: 4,
    closePollPauseMs: [1, 2],
    confirmClosePauseMs: [1, 2],
  });
  assert.equal(res.ok, true);
  assert.deepEqual(clickedBox, { x: 260, y: 360, width: 64, height: 24 });
});

test('channels_cover: waitChannelsCoverDialogClosed treats evaluate errors as unknown and requires 2 consecutive closed reads (Minor #1)', async () => {
  const sequence = [
    new Error('Execution context was destroyed'),
    { open: false },
    { open: true }, // brief flicker/re-open resets closed streak!
    { open: false },
    { open: false },
  ];
  let idx = 0;
  const res = await waitChannelsCoverDialogClosed(
    {},
    { async pause() {} },
    {
      maxTicks: 8,
      pollPauseMs: [1, 2],
      confirmClosePauseMs: [1, 2],
      requiredClosedStreak: 2,
      evalRoots: async () => {
        const next = sequence[Math.min(idx++, sequence.length - 1)];
        if (next instanceof Error) throw next;
        return next;
      },
    },
  );
  assert.equal(res.closed, true);
  assert.equal(res.ticks, 4, 'must not close on error (tick 0) or single closed read (tick 1)');
});

test('channels_cover: dismissChannelsCoverDialog falls back to close button when Escape fails, and reports prior_modal_not_closed when stuck (Minor #4)', async () => {
  // 1) Escape ignored, clicking closeButton closes dialog
  let open1 = true;
  let clickedCloseBtn = false;
  const dismissOk = await dismissChannelsCoverDialog(
    {},
    {
      async pause() {},
      async pressKey() {}, // Escape ignored
      async clickWithScroll(getBoxFn) {
        const b = await getBoxFn();
        if (b && b.x === 840) {
          clickedCloseBtn = true;
          open1 = false;
          return { ok: true, box: b };
        }
        return { ok: false };
      },
    },
    {
      maxTicks: 4,
      pollPauseMs: [1, 2],
      confirmClosePauseMs: [1, 2],
      evalRoots: async () =>
        open1
          ? { open: true, closeButton: { x: 840, y: 150, width: 24, height: 24, text: '关闭' } }
          : { open: false, closeButton: null },
    },
  );
  assert.equal(clickedCloseBtn, true);
  assert.deepEqual(dismissOk, { closed: true, via: 'close_button' });

  // 2) Stuck modal where neither Escape nor closeButton closes it -> returns prior_modal_not_closed + telemetry
  const telemetry = createTelemetryReporter({ platform: 'weixin_channels', mode: 'ready' });
  const stuckRes = await uploadSingleChannelsCoverSlot(
    {},
    {
      state: { viewport: { width: 1440, height: 900 } },
      async pause() {},
      async pressKey() {},
      async clickWithScroll() {
        return { ok: false };
      },
    },
    {
      slotKind: 'horizontal',
      filePath: '/tmp/cover_4x3.jpg',
      telemetry,
      closeMaxTicks: 2,
      closePollPauseMs: [1, 2],
      confirmClosePauseMs: [1, 2],
      evalRoots: async () => ({ open: true, root: 'wujie-shadow', closeButton: null }),
    },
  );
  assert.equal(stuckRes.ok, false);
  assert.equal(stuckRes.reason, 'prior_modal_not_closed');
  assert.equal(telemetry.buildReport({ status: 'ready_reopened' }).behavioralFallbacks[0].code, 'COVER_UPLOAD_SLOT_FAILED');
});

test('channels_cover: falls back cleanly on waitForFileChooser timeout, but does NOT double-attach when chooser.setFiles throws (Minor #2)', async () => {
  // A) waitForFileChooser times out -> falls back to unique dialog-scoped input via human.attachFiles + waits for disabled confirm
  let modalOpen = false;
  let confirmPollCount = 0;
  const attachedCalls = [];

  const evalRoots = async (_page, fn) => {
    if (fn === inspectChannelsCoverCardInRoots) {
      return {
        found: true,
        root: 'wujie-shadow',
        cardBox: { x: 240, y: 200, width: 130, height: 130 },
        previewBox: { x: 240, y: 200, width: 120, height: 90 },
        editBox: { x: 260, y: 240, width: 64, height: 24 },
        hasHiddenEditBtn: false,
        generating: false,
      };
    }
    if (!modalOpen) {
      return { open: false, root: null, uploadButton: null, fileInput: null, confirmButton: null, closeButton: null, scopeCount: 0 };
    }
    confirmPollCount++;
    const confirmDisabled = attachedCalls.length > 0 && confirmPollCount <= 4;
    return {
      open: true,
      root: 'wujie-shadow',
      uploadButton: { x: 400, y: 260, width: 100, height: 34, text: '更换封面', root: 'wujie-shadow' },
      fileInput: {
        selector: '.crop-area input[type="file"][accept*="image"]',
        scopedSelector: '.crop-area input[type="file"][accept*="image"]',
        selectors: ['.crop-area input[type="file"][accept*="image"]'],
        index: 0,
        pierceIndex: 0,
        matchCount: 1,
        docMatchCount: 0,
        shadowMatchCount: 1,
        root: 'wujie-shadow',
        accept: 'image/*',
        attachable: true,
      },
      confirmButton: {
        x: 760,
        y: 560,
        width: 88,
        height: 34,
        text: '确认',
        disabled: confirmDisabled,
        root: 'wujie-shadow',
      },
      closeButton: null,
      scopeCount: 1,
    };
  };

  const mockHumanA = {
    state: { viewport: { width: 1440, height: 900 } },
    async pause() {},
    async scrollToBox(fn) {
      return fn();
    },
    async moveTo() {},
    async clickBox(box) {
      if (box.x === 260 && box.y === 240) modalOpen = true;
    },
    async clickWithScroll(getBoxFn) {
      const box = await getBoxFn();
      if (!box) return { ok: false };
      if (box.x === 760 && box.y === 560) modalOpen = false;
      return { ok: true, box };
    },
    async attachFiles({ files, readOnlyInputSelectors, step }) {
      attachedCalls.push({ files, readOnlyInputSelectors, step });
      return { ok: true, via: `setInputFiles:${readOnlyInputSelectors[0]}` };
    },
    async pressKey() {
      modalOpen = false;
    },
  };

  const resA = await uploadSingleChannelsCoverSlot(
    {
      async waitForFileChooser() {
        throw new Error('Timeout waiting for file chooser');
      },
    },
    mockHumanA,
    {
      slotKind: 'horizontal',
      filePath: '/tmp/cover_4x3.jpg',
      evalRoots,
      cardWaitTicks: 1,
      cardWaitPauseMs: [1, 2],
      hoverPauseMs: [1, 2],
      dialogWaitTicks: 2,
      dialogPollPauseMs: [1, 2],
      previewPauseMs: [1, 2],
      confirmWaitTicks: 6,
      confirmWaitPauseMs: [1, 2],
      confirmSettlePauseMs: [1, 2],
      closeMaxTicks: 4,
      closePollPauseMs: [1, 2],
      confirmClosePauseMs: [1, 2],
    },
  );
  assert.equal(resA.ok, true);
  assert.equal(resA.via, 'setInputFiles:.crop-area input[type="file"][accept*="image"]');
  assert.equal(attachedCalls.length, 1);

  // B) chooser IS obtained, then chooser.setFiles throws -> MUST NOT double-attach via fallback!
  modalOpen = false;
  let fallbackAttachAttempted = false;
  const telemetryB = createTelemetryReporter({ platform: 'weixin_channels', mode: 'ready' });
  const resB = await uploadSingleChannelsCoverSlot(
    {
      async waitForFileChooser() {
        return {
          async setFiles() {
            throw new Error('ENOENT: unreadable cover file');
          },
        };
      },
    },
    {
      ...mockHumanA,
      async attachFiles() {
        fallbackAttachAttempted = true;
        return { ok: true };
      },
    },
    {
      slotKind: 'horizontal',
      filePath: '/tmp/missing_cover.jpg',
      telemetry: telemetryB,
      evalRoots,
      cardWaitTicks: 1,
      cardWaitPauseMs: [1, 2],
      hoverPauseMs: [1, 2],
      dialogWaitTicks: 2,
      dialogPollPauseMs: [1, 2],
      closeMaxTicks: 3,
      closePollPauseMs: [1, 2],
      confirmClosePauseMs: [1, 2],
    },
  );
  assert.equal(resB.ok, false);
  assert.equal(resB.reason, 'file_attach_failed');
  assert.equal(fallbackAttachAttempted, false, 'Minor #2: must not double-attach after chooser was obtained');
  assert.equal(telemetryB.buildReport({ status: 'ready_reopened' }).behavioralFallbacks.length, 1);
});

test('channels_cover: records structured non-fatal telemetry fallback when a requested cover slot fails after retry', async () => {
  const keysPressed = [];
  const evalRoots = async (_page, fn) => {
    if (fn === inspectChannelsCoverCardInRoots) {
      return {
        found: true,
        root: 'wujie-shadow',
        cardBox: { x: 240, y: 200, width: 130, height: 130 },
        previewBox: { x: 240, y: 200, width: 120, height: 90 },
        editBox: { x: 260, y: 240, width: 64, height: 24 },
        hasHiddenEditBtn: false,
        generating: false,
      };
    }
    return { open: false, root: null, uploadButton: null, fileInput: null, confirmButton: null, closeButton: null, scopeCount: 0 };
  };

  const mockHuman = {
    state: { viewport: { width: 1440, height: 900 } },
    async pause() {},
    async scrollToBox(fn) {
      return fn();
    },
    async moveTo() {},
    async clickBox() {},
    async clickWithScroll() {
      return { ok: true };
    },
    async pressKey(k) {
      keysPressed.push(k);
    },
  };

  const telemetry = createTelemetryReporter({ platform: 'weixin_channels', mode: 'ready' });
  const res = await uploadSingleChannelsCoverSlot({}, mockHuman, {
    slotKind: 'horizontal',
    filePath: '/tmp/cover_4x3.jpg',
    telemetry,
    evalRoots,
    cardWaitTicks: 1,
    cardWaitPauseMs: [1, 2],
    hoverPauseMs: [1, 2],
    openMaxAttempts: 2,
    dialogWaitTicks: 2,
    dialogOpenFailFastTicks: 1,
    dialogPollPauseMs: [1, 2],
    retryPauseMs: [1, 2],
    closeMaxTicks: 3,
    closePollPauseMs: [1, 2],
    confirmClosePauseMs: [1, 2],
  });

  assert.equal(res.ok, false);
  assert.equal(res.reason, 'upload_trigger_not_found');
  assert.equal(keysPressed.length, 0);

  const report = telemetry.buildReport({ status: 'ready_reopened' });
  assert.equal(report.behavioralFallbacks.length, 1);
  assert.equal(report.behavioralFallbacks[0].code, 'COVER_UPLOAD_SLOT_FAILED');
  assert.equal(report.behavioralFallbacks[0].severity, 'medium');
  assert.equal(report.behavioralFallbacks[0].step, 'wxch_cover_horizontal');
  assert.match(report.behavioralFallbacks[0].message, /分享卡片\(4:3\)/);
  assert.match(formatHumanRiskCard(report), /COVER_UPLOAD_SLOT_FAILED/);
});

test('channels_cover: detects .vertical-mask-layer / 文件上传中 upload lock and waits until lock clears before clicking', async () => {
  const lockedCardWrap = createMockElement({
    className: 'vertical-cover-wrap img-popover-wrap',
    rect: { left: 680, top: 185, width: 74, height: 98 },
    children: [
      createMockElement({
        className: 'vertical-img-wrap',
        rect: { left: 680, top: 185, width: 74, height: 98 },
        children: [
          createMockElement({
            className: 'vertical-mask-layer',
            rect: { left: 680, top: 185, width: 74, height: 98 },
          }),
          createMockElement({
            className: 'weui-desktop-popover',
            style: { display: 'none' },
            rect: { left: 600, top: 120, width: 220, height: 40 },
            innerText: '文件上传中，请等待完成后再编辑',
          }),
          createMockElement({
            tagName: 'IMG',
            className: 'cover-img-vertical',
            rect: { left: 680, top: 185, width: 74, height: 98 },
          }),
        ],
      }),
      createMockElement({
        className: 'cover-tips',
        rect: { left: 680, top: 291, width: 74, height: 36 },
        innerText: '个人主页和分享卡片(3:4)',
      }),
    ],
  });
  const shadowRoot = createMockElement({ tagName: 'DIV', children: [lockedCardWrap] });
  const inspected = runSerializedRootCallback(
    inspectChannelsCoverCardInRoots,
    [{ name: 'wujie-shadow', root: shadowRoot, offsetX: 0, offsetY: 0 }],
    getChannelsCoverSlotMeta('vertical'),
  );
  assert.equal(inspected.found, true);
  assert.equal(inspected.uploadLocked, true);
  assert.equal(inspected.generating, true);

  // Verify uploadSingleChannelsCoverSlot waits for uploadLocked to clear before opening modal
  let inspectCalls = 0;
  let cardClickedAtCall = -1;
  let modalOpen = false;
  const evalRoots = async (_page, fn) => {
    if (fn === inspectChannelsCoverCardInRoots) {
      inspectCalls++;
      const stillLocked = inspectCalls <= 3;
      return {
        found: true,
        root: 'wujie-shadow',
        cardBox: { x: 680, y: 185, width: 74, height: 98 },
        previewBox: { x: 680, y: 185, width: 74, height: 98 },
        editBox: stillLocked ? null : { x: 680, y: 185, width: 74, height: 98 },
        hasHiddenEditBtn: stillLocked,
        generating: stillLocked,
        uploadLocked: stillLocked,
      };
    }
    if (!modalOpen) {
      return { open: false, root: null, uploadButton: null, fileInput: null, confirmButton: null, closeButton: null, scopeCount: 0 };
    }
    return {
      open: true,
      root: 'wujie-shadow',
      uploadButton: { x: 638, y: 578, width: 48, height: 63, text: '上传封面', root: 'wujie-shadow' },
      fileInput: null,
      confirmButton: { x: 1054, y: 738, width: 100, height: 32, text: '确认', disabled: false, root: 'wujie-shadow' },
      closeButton: null,
      scopeCount: 1,
    };
  };

  const mockPage = {
    async waitForFileChooser() {
      return { async setFiles() {} };
    },
  };
  const mockHuman = {
    state: { viewport: { width: 1440, height: 900 } },
    async pause() {},
    async scrollToBox(fn) {
      return fn();
    },
    async moveTo() {},
    async clickBox(box) {
      if (box.x === 680) {
        cardClickedAtCall = inspectCalls;
        modalOpen = true;
      }
    },
    async clickWithScroll(getBox) {
      const b = await getBox();
      if (b && b.text === '确认') modalOpen = false;
      return { ok: Boolean(b) };
    },
    async pressKey() {},
  };

  const res = await uploadSingleChannelsCoverSlot(mockPage, mockHuman, {
    slotKind: 'vertical',
    filePath: '/tmp/cover_3x4.png',
    evalRoots,
    cardWaitTicks: 1,
    cardWaitPauseMs: [1, 2],
    uploadLockWaitTicks: 5,
    uploadLockWaitPauseMs: [1, 2],
    hoverPauseMs: [1, 2],
    dialogWaitTicks: 2,
    dialogPollPauseMs: [1, 2],
    previewPauseMs: [1, 2],
    confirmWaitTicks: 2,
    confirmWaitPauseMs: [1, 2],
    confirmSettlePauseMs: [1, 2],
    closeMaxTicks: 4,
    closePollPauseMs: [1, 2],
    confirmClosePauseMs: [1, 2],
  });
  assert.equal(res.ok, true);
  assert.ok(cardClickedAtCall >= 4, `expected click only after uploadLock cleared (>=4), got ${cardClickedAtCall}`);

  // When upload lock NEVER clears, fail cleanly with upload_still_in_progress telemetry
  const telemetry = createTelemetryReporter({ platform: 'weixin_channels', mode: 'ready' });
  const stuckRes = await uploadSingleChannelsCoverSlot(mockPage, mockHuman, {
    slotKind: 'vertical',
    filePath: '/tmp/cover_3x4.png',
    telemetry,
    evalRoots: async (_p, fn) =>
      fn === inspectChannelsCoverCardInRoots
        ? {
            found: true,
            root: 'wujie-shadow',
            cardBox: { x: 680, y: 185, width: 74, height: 98 },
            previewBox: { x: 680, y: 185, width: 74, height: 98 },
            editBox: null,
            generating: true,
            uploadLocked: true,
          }
        : { open: false, root: null, uploadButton: null, fileInput: null, confirmButton: null, closeButton: null, scopeCount: 0 },
    cardWaitTicks: 1,
    cardWaitPauseMs: [1, 2],
    uploadLockWaitTicks: 2,
    uploadLockWaitPauseMs: [1, 2],
    closeMaxTicks: 2,
    closePollPauseMs: [1, 2],
    confirmClosePauseMs: [1, 2],
  });
  assert.equal(stuckRes.ok, false);
  assert.equal(stuckRes.reason, 'upload_still_in_progress');
  assert.equal(telemetry.buildReport({ status: 'ready_reopened' }).behavioralFallbacks[0].code, 'COVER_UPLOAD_SLOT_FAILED');
});

test('channels_cover: gracefully skips horizontal 4:3 slot when vertical video merges into 个人主页和分享卡片(3:4)', async () => {
  const telemetry = createTelemetryReporter({ platform: 'weixin_channels', mode: 'ready' });
  const evalRoots = async (_page, fn, cfg) => {
    if (fn === inspectChannelsCoverCardInRoots) {
      if (cfg?.isVert) {
        return {
          found: true,
          root: 'wujie-shadow',
          cardBox: { x: 680, y: 185, width: 74, height: 98 },
          previewBox: { x: 680, y: 185, width: 74, height: 98 },
          editBox: { x: 680, y: 185, width: 74, height: 98 },
          hasHiddenEditBtn: true,
          generating: false,
          uploadLocked: false,
          cardText: '编辑 个人主页和分享卡片(3:4)',
        };
      }
      return null;
    }
    return { open: false, root: null, uploadButton: null, fileInput: null, confirmButton: null, closeButton: null, scopeCount: 0 };
  };
  const mockHuman = {
    state: { viewport: { width: 1440, height: 900 } },
    async pause() {},
  };
  const res = await uploadSingleChannelsCoverSlot({}, mockHuman, {
    slotKind: 'horizontal',
    filePath: '/tmp/cover_4x3.png',
    telemetry,
    evalRoots,
    cardWaitTicks: 1,
    cardWaitPauseMs: [1, 2],
    closeMaxTicks: 2,
    closePollPauseMs: [1, 2],
    confirmClosePauseMs: [1, 2],
  });
  assert.equal(res.ok, true);
  assert.equal(res.skipped, true);
  assert.equal(res.reason, 'merged_vertical_share_card');
  assert.equal(telemetry.buildReport({ status: 'ready_reopened' }).behavioralFallbacks.length, 0);
});

test('channels_cover: detects WeUI <a>/.weui-desktop-btn confirm buttons, respects loading/zIndex priority, and completes 2-step cropper -> outer confirm', async () => {
  // 1) WeUI <a class="weui-desktop-btn weui-desktop-btn_primary">确认</a> inside stacked cropper (higher z-index) over outer dialog
  const outerConfirm = createMockElement({
    tagName: 'A',
    className: 'weui-desktop-btn weui-desktop-btn_primary',
    innerText: '完成',
    rect: { left: 760, top: 560, width: 88, height: 34 },
  });
  const outerDialog = createMockElement({
    tagName: 'DIV',
    className: 'weui-desktop-dialog',
    rect: { left: 260, top: 120, width: 640, height: 480 },
    style: { position: 'fixed', zIndex: '1000' },
    children: [
      createMockElement({ tagName: 'DIV', innerText: '编辑封面 4:3', rect: { left: 280, top: 130, width: 200, height: 28 } }),
      createMockElement({
        tagName: 'DIV',
        className: 'weui-desktop-dialog__ft',
        rect: { left: 280, top: 550, width: 580, height: 44 },
        children: [outerConfirm],
      }),
    ],
  });
  const cropLoadingBtn = createMockElement({
    tagName: 'A',
    className: 'weui-desktop-btn weui-desktop-btn_primary is-loading',
    innerText: '确认',
    rect: { left: 680, top: 500, width: 88, height: 34 },
  });
  const cropSubDialog = createMockElement({
    tagName: 'DIV',
    className: 'weui-desktop-dialog',
    rect: { left: 320, top: 160, width: 520, height: 380 },
    style: { position: 'fixed', zIndex: '2000' },
    children: [
      createMockElement({ tagName: 'DIV', innerText: '裁剪封面', rect: { left: 340, top: 170, width: 160, height: 26 } }),
      createMockElement({
        tagName: 'DIV',
        className: 'weui-desktop-dialog__ft',
        rect: { left: 340, top: 492, width: 460, height: 42 },
        children: [cropLoadingBtn],
      }),
    ],
  });

  // When inner cropper's confirm is enabled (not loading), higher zIndex wins over outer dialog's 完成
  cropLoadingBtn.className = 'weui-desktop-btn weui-desktop-btn_primary';
  const stackedState = runSerializedRootCallback(
    inspectChannelsCoverDialogInRoots,
    [{ name: 'wujie-shadow', root: createMockRoot([outerDialog, cropSubDialog]), offsetX: 0, offsetY: 0 }],
    { fileInputSelectors: CHANNELS_COVER_DIALOG_FILE_INPUT_SELECTORS },
  );
  assert.equal(stackedState.open, true);
  assert.equal(stackedState.confirmButton?.text, '确认');
  assert.equal(stackedState.confirmButton?.x, 680);
  assert.equal(stackedState.confirmButton?.disabled, false);

  // Loading button is treated as disabled so single-dialog inspection waits instead of clicking prematurely
  cropLoadingBtn.className = 'weui-desktop-btn weui-desktop-btn_primary loading';
  const loadingOnlyState = runSerializedRootCallback(
    inspectChannelsCoverDialogInRoots,
    [{ name: 'wujie-shadow', root: createMockRoot([cropSubDialog]), offsetX: 0, offsetY: 0 }],
    { fileInputSelectors: CHANNELS_COVER_DIALOG_FILE_INPUT_SELECTORS },
  );
  assert.equal(loadingOnlyState.confirmButton?.disabled, true);

  // 2) Two-step confirm flow: step 1 clicks cropper 下一步/确认, step 2 clicks outer 完成 and closes dialog
  let stage = 'closed'; // closed -> cropper -> outer -> closed
  const confirmSteps = [];
  const telemetry = createTelemetryReporter({ platform: 'weixin_channels', mode: 'ready' });
  const evalRoots = async (_page, fn) => {
    if (fn === inspectChannelsCoverCardInRoots) {
      return {
        found: true,
        root: 'wujie-shadow',
        cardBox: { x: 100, y: 200, width: 100, height: 150 },
        previewBox: { x: 100, y: 200, width: 90, height: 120 },
        editBox: { x: 110, y: 240, width: 64, height: 24 },
        hasHiddenEditBtn: false,
        generating: false,
      };
    }
    if (stage === 'closed') {
      return { open: false, root: null, uploadButton: null, fileInput: null, confirmButton: null, closeButton: null, scopeCount: 0 };
    }
    if (stage === 'cropper') {
      return {
        open: true,
        root: 'wujie-shadow',
        uploadButton: { x: 400, y: 260, width: 100, height: 34, text: '上传封面', root: 'wujie-shadow' },
        fileInput: null,
        confirmButton: { x: 680, y: 500, width: 88, height: 34, text: '下一步', disabled: false, root: 'wujie-shadow' },
        closeButton: null,
        scopeCount: 2,
      };
    }
    return {
      open: true,
      root: 'wujie-shadow',
      uploadButton: null,
      fileInput: null,
      confirmButton: { x: 760, y: 560, width: 88, height: 34, text: '完成', disabled: false, root: 'wujie-shadow' },
      closeButton: null,
      scopeCount: 1,
    };
  };

  const res = await uploadSingleChannelsCoverSlot(
    {
      async waitForFileChooser() {
        return { async setFiles() {} };
      },
    },
    {
      state: { viewport: { width: 1440, height: 900 } },
      async pause() {},
      async scrollToBox(fn) {
        return fn();
      },
      async moveTo() {},
      async clickBox(box) {
        if (box.x === 110) stage = 'cropper';
      },
      async clickWithScroll(getBox, opts) {
        const b = await getBox();
        if (!b) return { ok: false };
        confirmSteps.push(`${opts?.step}:${b.text}`);
        if (b.text === '下一步') stage = 'outer';
        else if (b.text === '完成') stage = 'closed';
        return { ok: true, box: b };
      },
      async pressKey() {},
    },
    {
      slotKind: 'vertical',
      filePath: '/tmp/cover_3x4.png',
      telemetry,
      evalRoots,
      cardWaitTicks: 1,
      cardWaitPauseMs: [1, 2],
      hoverPauseMs: [1, 2],
      dialogWaitTicks: 2,
      dialogPollPauseMs: [1, 2],
      previewPauseMs: [1, 2],
      confirmWaitTicks: 2,
      confirmWaitPauseMs: [1, 2],
      confirmSettlePauseMs: [1, 2],
      closeMaxTicks: 4,
      closePollPauseMs: [1, 2],
      confirmClosePauseMs: [1, 2],
    },
  );
  assert.equal(res.ok, true);
  assert.deepEqual(confirmSteps, ['wxch_cover_confirm_vertical:下一步', 'wxch_cover_confirm_step2_vertical:完成']);
  assert.equal(telemetry.buildReport({ status: 'ready_reopened' }).behavioralFallbacks.length, 0);
});

test('channels_cover: passes static anti-pattern scan with zero violations', () => {
  const scan = scanCodebaseAntiPatterns(RUNTIME_DIR);
  assert.ok(scan.scannedFiles.includes('lib/channels_cover.mjs'), 'expected lib/channels_cover.mjs in static scan');
  assert.equal(scan.violationCount, 0, JSON.stringify(scan.violations));
});
