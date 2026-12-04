import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  CHANNELS_COVER_DIALOG_FILE_INPUT_SELECTORS,
  CHANNELS_COVER_UPLOAD_LABEL_RE,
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

  // Tag prefix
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
  // Detach top children from pseudo-root parentElement so ShadowRoot boundary behaves accurately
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

test('channels_cover: orderRootsPreferApp prioritizes wujie roots while preserving document', () => {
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
});

test('channels_cover: inspectChannelsCoverCardInRoots matches 4:3 cards across selectors, excludes outer dual-card wrapper, and detects hover-hidden .edit-btn', () => {
  // 1) `.horizon-cover-wrap` with hover-hidden `.edit-btn` (opacity: 0) inside an outer `.cover-wrap` holding BOTH cards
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
    children: [vertImg, vertEdit, createMockElement({ tagName: 'SPAN', innerText: '个人主页卡片 3:4', rect: { left: 100, top: 325, width: 90, height: 20 } })],
  });

  const horizEdit = createMockElement({
    tagName: 'DIV',
    className: 'edit-btn',
    innerText: '编辑封面',
    rect: { left: 260, top: 240, width: 64, height: 24 },
    style: { opacity: '0', pointerEvents: 'none' }, // hover-revealed!
  });
  const horizImg = createMockElement({
    tagName: 'DIV',
    className: 'horizon-img-wrap',
    rect: { left: 240, top: 200, width: 120, height: 90 },
  });
  const horizCard = createMockElement({
    tagName: 'DIV',
    className: 'horizon-cover-wrap',
    rect: { left: 240, top: 200, width: 130, height: 130 },
    children: [horizImg, horizEdit, createMockElement({ tagName: 'SPAN', innerText: '分享卡片 4:3', rect: { left: 240, top: 300, width: 90, height: 20 } })],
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

  // Before hover: editBox must be null (NOT stuck on hidden .edit-btn!), previewBox & hasHiddenEditBtn populated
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

  // After hover reveals `.edit-btn`: editBox is detected with exact coordinates
  horizEdit._style.opacity = '1';
  horizEdit._style.pointerEvents = 'auto';
  const afterHover = runSerializedRootCallback(
    inspectChannelsCoverCardInRoots,
    roots,
    getChannelsCoverSlotMeta('horizontal'),
  );
  assert.deepEqual(afterHover.editBox, { x: 260, y: 240, width: 64, height: 24 });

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

test('channels_cover: inspectChannelsCoverDialogInRoots detects upload labels across wujie & portaled document, skips hidden nodes, and finds dialog-scoped image file inputs', () => {
  // 1) All 5 upload labels match regex
  for (const label of ['上传封面', '更换封面', '重新上传', '本地上传', '上传图片']) {
    assert.equal(CHANNELS_COVER_UPLOAD_LABEL_RE.test(label), true, `expected ${label} to match`);
  }
  assert.equal(CHANNELS_COVER_UPLOAD_LABEL_RE.test('取消'), false);

  // 2) Closed dialog (display:none) + main-form card with `更换封面` MUST report open=false
  const mainFormCard = createMockElement({
    tagName: 'DIV',
    className: 'vertical-cover-wrap',
    rect: { left: 100, top: 200, width: 110, height: 150 },
    children: [
      createMockElement({ tagName: 'SPAN', className: 'edit-btn', innerText: '更换封面', rect: { left: 110, top: 240, width: 64, height: 24 } }),
    ],
  });
  const closedModal = createMockElement({
    tagName: 'DIV',
    className: 'weui-desktop-dialog',
    rect: { left: 300, top: 100, width: 680, height: 520 },
    style: { display: 'none' },
    children: [
      createMockElement({ tagName: 'DIV', className: 'crop-area', rect: { left: 320, top: 150, width: 400, height: 300 } }),
      createMockElement({ tagName: 'DIV', className: 'cover-set-footer', rect: { left: 320, top: 550, width: 600, height: 50 } }),
    ],
  });
  const closedState = runSerializedRootCallback(
    inspectChannelsCoverDialogInRoots,
    [{ name: 'wujie-shadow', root: createMockRoot([mainFormCard, closedModal]), offsetX: 0, offsetY: 0 }],
    { fileInputSelectors: CHANNELS_COVER_DIALOG_FILE_INPUT_SELECTORS },
  );
  assert.equal(closedState.open, false);
  assert.equal(closedState.uploadButton, null);
  assert.equal(closedState.fileInput, null);

  // 3) Portaled dialog in top-level `document` with `更换封面` (childElementCount=3) + hidden decoy `上传封面` + confirm button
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
  const confirmBtn = createMockElement({
    tagName: 'BUTTON',
    className: 'weui-desktop-btn_primary',
    innerText: '确认',
    rect: { left: 780, top: 560, width: 88, height: 36 },
  });
  const portaledDialog = createMockElement({
    tagName: 'DIV',
    className: 'weui-desktop-dialog',
    rect: { left: 260, top: 120, width: 660, height: 490 },
    children: [
      createMockElement({ tagName: 'DIV', className: 'crop-area', rect: { left: 300, top: 180, width: 420, height: 280 }, children: [hiddenDecoy, nestedTrigger] }),
      createMockElement({ tagName: 'DIV', className: 'cover-set-footer', rect: { left: 300, top: 550, width: 580, height: 48 }, children: [confirmBtn] }),
    ],
  });

  const portalState = runSerializedRootCallback(
    inspectChannelsCoverDialogInRoots,
    [
      { name: 'wujie-shadow', root: createMockRoot([mainFormCard]), offsetX: 0, offsetY: 0 },
      { name: 'document', root: createMockRoot([portaledDialog]), offsetX: 0, offsetY: 0 },
    ],
    { fileInputSelectors: CHANNELS_COVER_DIALOG_FILE_INPUT_SELECTORS },
  );
  assert.equal(portalState.open, true);
  assert.equal(portalState.root, 'document');
  assert.equal(portalState.uploadButton?.text, '更换封面');
  assert.deepEqual(
    { x: portalState.uploadButton.x, y: portalState.uploadButton.y, width: portalState.uploadButton.width, height: portalState.uploadButton.height },
    { x: 420, y: 260, width: 110, height: 36 },
  );
  assert.equal(portalState.confirmButton?.text, '确认');
  assert.equal(portalState.confirmButton?.disabled, false);

  // 4) Dialog exposing ONLY a direct `<input type="file" accept="image/jpeg,image/png">` (no text upload button)
  //    Must detect the dialog-scoped image input and IGNORE a page-level video `<input type="file" accept="video/*">`
  const videoInput = createMockElement({
    tagName: 'INPUT',
    attrs: { type: 'file', accept: 'video/*' },
    rect: { left: 10, top: 10, width: 100, height: 40 },
  });
  const coverImageInput = createMockElement({
    tagName: 'INPUT',
    attrs: { type: 'file', accept: 'image/jpeg,image/png' },
    rect: { left: 0, top: 0, width: 0, height: 0 },
    style: { display: 'none' },
  });
  const directInputDialog = createMockElement({
    tagName: 'DIV',
    className: 'weui-desktop-dialog',
    attrs: { role: 'dialog' },
    rect: { left: 260, top: 120, width: 640, height: 460 },
    children: [
      createMockElement({ tagName: 'DIV', innerText: '编辑封面 4:3', rect: { left: 280, top: 130, width: 200, height: 28 } }),
      createMockElement({ tagName: 'DIV', className: 'crop-area', rect: { left: 290, top: 170, width: 420, height: 260 }, children: [coverImageInput] }),
      createMockElement({
        tagName: 'DIV',
        className: 'cover-set-footer',
        rect: { left: 290, top: 520, width: 580, height: 44 },
        children: [createMockElement({ tagName: 'BUTTON', innerText: '完成', rect: { left: 740, top: 525, width: 84, height: 34 } })],
      }),
    ],
  });
  const inputOnlyState = runSerializedRootCallback(
    inspectChannelsCoverDialogInRoots,
    [{ name: 'wujie-shadow', root: createMockRoot([videoInput, directInputDialog]), offsetX: 0, offsetY: 0 }],
    { fileInputSelectors: CHANNELS_COVER_DIALOG_FILE_INPUT_SELECTORS },
  );
  assert.equal(inputOnlyState.open, true);
  assert.equal(inputOnlyState.uploadButton, null);
  assert.equal(inputOnlyState.fileInput?.selector, '.crop-area input[type="file"][accept*="image"]');
  assert.equal(inputOnlyState.fileInput?.accept, 'image/jpeg,image/png');
  assert.equal(inputOnlyState.confirmButton?.text, '完成');

  // 5) Additional upload trigger labels (`重新上传`, `本地上传`, `上传图片`) + `.cover-set-footer` ignores cancel & empty-text icon buttons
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
          children: [
            createMockElement({ tagName: 'BUTTON', innerText: label, rect: { left: 400, top: 250, width: 96, height: 32 } }),
          ],
        }),
        createMockElement({
          tagName: 'DIV',
          className: 'cover-set-footer',
          rect: { left: 290, top: 520, width: 580, height: 44 },
          children: [
            createMockElement({ tagName: 'BUTTON', className: 'icon-btn', innerText: '', rect: { left: 300, top: 525, width: 32, height: 32 } }),
            createMockElement({ tagName: 'BUTTON', className: 'weui-desktop-btn_default', innerText: '取消', rect: { left: 640, top: 525, width: 84, height: 34 } }),
            createMockElement({ tagName: 'BUTTON', className: 'weui-desktop-btn_primary', innerText: '确定', rect: { left: 740, top: 525, width: 84, height: 34 } }),
          ],
        }),
      ],
    });
    const st = runSerializedRootCallback(
      inspectChannelsCoverDialogInRoots,
      [{ name: 'wujie-shadow', root: createMockRoot([dlg]), offsetX: 0, offsetY: 0 }],
      { fileInputSelectors: CHANNELS_COVER_DIALOG_FILE_INPUT_SELECTORS },
    );
    assert.equal(st.open, true);
    assert.equal(st.uploadButton?.text, label);
    assert.equal(st.confirmButton?.text, '确定');
    assert.equal(st.confirmButton?.x, 740);
  }
});

test('channels_cover: uploadChannelsCovers waits for slot #1 modal dismissal before hovering/clicking 4:3 card, retries open, and handles direct file input fallback', async () => {
  const events = [];
  let modalOpen = false;
  let modalClosingTicksLeft = 0;
  let activeSlot = null;
  let horizontalHovered = false;
  let horizontalOpenAttempts = 0;
  let chooserFiles = [];
  let attachedFilesCalls = [];

  const evalRoots = async (_page, fn, arg) => {
    // Card inspection callback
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
      // Horizontal 4:3 card reveals editBox ONLY after hovering previewBox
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

    // Dialog inspection callback
    if (fn === inspectChannelsCoverDialogInRoots) {
      if (modalClosingTicksLeft > 0) {
        modalClosingTicksLeft--;
        events.push(`modal_closing_tick:${modalClosingTicksLeft}`);
        if (modalClosingTicksLeft === 0) modalOpen = false;
        return { open: true, root: 'wujie-shadow', uploadButton: null, fileInput: null, confirmButton: null, scopeCount: 1 };
      }
      if (!modalOpen) {
        return { open: false, root: null, uploadButton: null, fileInput: null, confirmButton: null, scopeCount: 0 };
      }
      if (activeSlot === 'vertical') {
        return {
          open: true,
          root: 'wujie-shadow',
          uploadButton: { x: 400, y: 260, width: 100, height: 34, text: '上传封面', root: 'wujie-shadow' },
          fileInput: null,
          confirmButton: { x: 760, y: 560, width: 88, height: 34, text: '确认', disabled: false, root: 'wujie-shadow' },
          scopeCount: 1,
        };
      }
      // Horizontal 4:3 dialog opens in document with `重新上传` only after retry #2, and uses direct image file input fallback
      return {
        open: true,
        root: 'document',
        uploadButton: null,
        fileInput: {
          selector: '.weui-desktop-dialog input[type="file"][accept*="image"]',
          selectors: ['.weui-desktop-dialog input[type="file"][accept*="image"]'],
          root: 'document',
          accept: 'image/*',
        },
        confirmButton: { x: 760, y: 560, width: 88, height: 34, text: '确认', disabled: false, root: 'document' },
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
  };

  const mockHuman = {
    state: { viewport: { width: 1440, height: 900 } },
    async pause() {},
    async scrollToBox(getBoxFn) {
      return getBoxFn();
    },
    async moveTo(x, y) {
      events.push(`moveTo:${Math.round(x)},${Math.round(y)}`);
      if (x >= 240 && x <= 370 && y >= 200 && y <= 330) {
        assert.equal(modalOpen, false, 'MUST NOT hover 4:3 card while 3:4 modal is still open/closing!');
        horizontalHovered = true;
      }
    },
    async clickBox(box) {
      events.push(`clickBox:${box.x},${box.y}`);
      // Click on vertical edit btn
      if (box.x === 110 && box.y === 240) {
        activeSlot = 'vertical';
        modalOpen = true;
      }
      // Click on horizontal card/edit btn: simulate attempt 1 swallowed/ignored, attempt 2 opens modal
      if (box.x >= 240 && box.x <= 370 && box.y >= 200 && box.y <= 330) {
        assert.equal(modalOpen, false, 'MUST NOT click 4:3 card while 3:4 modal is still open/closing!');
        horizontalOpenAttempts++;
        activeSlot = 'horizontal';
        if (horizontalOpenAttempts >= 2) {
          modalOpen = true;
        }
      }
    },
    async clickWithScroll(getBoxFn) {
      const box = await getBoxFn();
      if (!box) return { ok: false };
      events.push(`clickWithScroll:${box.x},${box.y}`);
      // Confirm button closes modal asynchronously over 3 ticks!
      if (box.x === 760 && box.y === 560) {
        modalClosingTicksLeft = 3;
      }
      return { ok: true, box };
    },
    async attachFiles({ files, readOnlyInputSelectors, step }) {
      attachedFilesCalls.push({ files, readOnlyInputSelectors, step });
      events.push(`attachFiles:${step}`);
      return { ok: true, via: `setInputFiles:${readOnlyInputSelectors[0]}` };
    },
    async pressKey(k) {
      events.push(`pressKey:${k}`);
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
    closeMaxTicks: 6,
    closePollPauseMs: [1, 2],
    betweenSlotsPauseMs: [1, 2],
  });

  assert.equal(res.vertical.ok, true);
  assert.equal(res.vertical.via, 'fileChooser:上传封面');
  assert.equal(res.horizontal.ok, true);
  assert.equal(res.horizontal.attempts, 2);
  assert.equal(res.horizontal.via, 'setInputFiles:.weui-desktop-dialog input[type="file"][accept*="image"]');
  assert.deepEqual(chooserFiles, ['/tmp/cover_3x4.jpg']);
  assert.equal(attachedFilesCalls.length, 1);
  assert.deepEqual(attachedFilesCalls[0].readOnlyInputSelectors, [
    '.weui-desktop-dialog input[type="file"][accept*="image"]',
  ]);
  assert.equal(horizontalOpenAttempts, 2);
  // Ensure modal fully closed (closing tick reached 0) BEFORE first 4:3 hover/click
  const firstModalFinishedIdx = events.indexOf('modal_closing_tick:0');
  const firstHorizHoverIdx = events.findIndex((e) => e.startsWith('moveTo:300,'));
  assert.ok(firstModalFinishedIdx > -1 && firstHorizHoverIdx > firstModalFinishedIdx);
  // Zero fallback alerts when both slots succeed
  const report = telemetry.buildReport({ status: 'ready_reopened' });
  assert.equal(report.behavioralFallbacks.length, 0);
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
    // Dialog never exposes upload trigger or file input
    return { open: false, root: null, uploadButton: null, fileInput: null, confirmButton: null, scopeCount: 0 };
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
    closeMaxTicks: 2,
    closePollPauseMs: [1, 2],
  });

  assert.equal(res.ok, false);
  assert.equal(res.reason, 'upload_trigger_not_found');
  assert.equal(keysPressed.length, 0); // No stuck modal was open so Escape wasn't needed

  const report = telemetry.buildReport({ status: 'ready_reopened' });
  assert.equal(report.behavioralFallbacks.length, 1);
  assert.equal(report.behavioralFallbacks[0].code, 'COVER_UPLOAD_SLOT_FAILED');
  assert.equal(report.behavioralFallbacks[0].severity, 'medium');
  assert.equal(report.behavioralFallbacks[0].step, 'wxch_cover_horizontal');
  assert.match(report.behavioralFallbacks[0].message, /分享卡片\(4:3\)/);
  assert.match(formatHumanRiskCard(report), /COVER_UPLOAD_SLOT_FAILED/);
});

test('channels_cover: waitChannelsCoverDialogClosed returns closed=false if modal remains stuck open', async () => {
  const res = await waitChannelsCoverDialogClosed(
    {},
    { async pause() {} },
    {
      maxTicks: 2,
      pollPauseMs: [1, 2],
      evalRoots: async () => ({ open: true, root: 'wujie-shadow' }),
    },
  );
  assert.deepEqual(res, { closed: false, ticks: 2 });
});

test('channels_cover: falls back cleanly to dialog-scoped <input type="file"> when waitForFileChooser times out and waits for disabled confirm button to enable', async () => {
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
      return { open: false, root: null, uploadButton: null, fileInput: null, confirmButton: null, scopeCount: 0 };
    }
    confirmPollCount++;
    const confirmDisabled = attachedCalls.length > 0 && confirmPollCount <= 4;
    return {
      open: true,
      root: 'wujie-shadow',
      uploadButton: { x: 400, y: 260, width: 100, height: 34, text: '更换封面', root: 'wujie-shadow' },
      fileInput: {
        selector: '.crop-area input[type="file"][accept*="image"]',
        selectors: ['.crop-area input[type="file"][accept*="image"]'],
        root: 'wujie-shadow',
        accept: 'image/*',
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
      scopeCount: 1,
    };
  };

  const mockPage = {
    async waitForFileChooser() {
      throw new Error('Timeout waiting for file chooser');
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

  const telemetry = createTelemetryReporter({ platform: 'weixin_channels', mode: 'ready' });
  const res = await uploadSingleChannelsCoverSlot(mockPage, mockHuman, {
    slotKind: 'horizontal',
    filePath: '/tmp/cover_4x3.jpg',
    telemetry,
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
    closeMaxTicks: 3,
    closePollPauseMs: [1, 2],
  });

  assert.equal(res.ok, true);
  assert.equal(res.via, 'setInputFiles:.crop-area input[type="file"][accept*="image"]');
  assert.equal(attachedCalls.length, 1);
  assert.equal(telemetry.buildReport({ status: 'ready_reopened' }).behavioralFallbacks.length, 0);
});

test('channels_cover: passes static anti-pattern scan with zero violations', () => {
  const scan = scanCodebaseAntiPatterns(RUNTIME_DIR);
  assert.ok(scan.scannedFiles.includes('lib/channels_cover.mjs'), 'expected lib/channels_cover.mjs in static scan');
  assert.equal(scan.violationCount, 0, JSON.stringify(scan.violations));
});
