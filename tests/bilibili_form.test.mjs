import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  expandBilibiliPartitionCandidates,
  findBilibiliCoverConfirmButtonInDom,
  findBilibiliPartitionOptionInDom,
  inspectBilibiliCoverStateInDom,
  matchesBilibiliPartition,
  readBilibiliPartitionStateInDom,
  selectBilibiliPartition,
} from '../runtime/lib/bilibili_form.mjs';
import { createTelemetryReporter, scanCodebaseAntiPatterns } from '../runtime/lib/fingerprint_guard.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUNTIME_DIR = path.resolve(__dirname, '..', 'runtime');

function makeNode({
  tag = 'DIV',
  className = '',
  attrs = {},
  innerText = '',
  value = '',
  rect = { left: 0, top: 0, width: 120, height: 32 },
  style = {},
  disabled = false,
  naturalWidth = 0,
  children = [],
} = {}) {
  const el = {
    tagName: tag.toUpperCase(),
    className,
    value,
    disabled,
    naturalWidth,
    parentElement: null,
    children: [],
    _attrs: { ...attrs },
    _innerText: innerText,
    _rect: { left: 0, top: 0, width: 120, height: 32, ...rect },
    _style: { display: 'block', visibility: 'visible', opacity: '1', backgroundImage: 'none', ...style },
    get childElementCount() {
      return this.children.length;
    },
    get innerText() {
      if (this._innerText) return this._innerText;
      return this.children.map((c) => c.innerText).filter(Boolean).join(' ');
    },
    get textContent() {
      return this.innerText;
    },
    getAttribute(k) {
      if (k === 'class') return this.className;
      return k in this._attrs ? String(this._attrs[k]) : null;
    },
    getBoundingClientRect() {
      return { ...this._rect };
    },
    matches(selectorList) {
      return selectorList.split(',').some((sel) => {
        const parts = sel.trim().split(/\s+/).filter(Boolean);
        const matchPart = (node, p) => {
          let rest = p;
          if (rest === '*') return true;
          const tm = rest.match(/^[a-zA-Z][a-zA-Z0-9-]*/);
          if (tm) {
            if (node.tagName.toLowerCase() !== tm[0].toLowerCase()) return false;
            rest = rest.slice(tm[0].length);
          }
          while (rest.length) {
            if (rest[0] === '.') {
              const m = rest.match(/^\.([a-zA-Z0-9_-]+)/);
              if (!m || !String(node.className || '').split(/\s+/).includes(m[1])) return false;
              rest = rest.slice(m[0].length);
            } else if (rest[0] === '[') {
              const m = rest.match(/^\[([a-zA-Z0-9_-]+)(?:(\*?=)"([^"]*)")?\]/);
              if (!m) return false;
              const val = node.getAttribute(m[1]);
              if (m[2] === '=' && val !== m[3]) return false;
              if (m[2] === '*=' && (val == null || !val.includes(m[3]))) return false;
              if (!m[2] && val == null) return false;
              rest = rest.slice(m[0].length);
            } else {
              return false;
            }
          }
          return true;
        };
        if (!parts.length || !matchPart(this, parts[parts.length - 1])) return false;
        let cur = this.parentElement;
        for (let i = parts.length - 2; i >= 0; i--) {
          let ok = false;
          while (cur) {
            if (matchPart(cur, parts[i])) {
              ok = true;
              cur = cur.parentElement;
              break;
            }
            cur = cur.parentElement;
          }
          if (!ok) return false;
        }
        return true;
      });
    },
    closest(sel) {
      for (let cur = this; cur; cur = cur.parentElement) {
        if (cur.matches(sel)) return cur;
      }
      return null;
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const ch of n.children) {
          if (ch.matches(sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
  };
  for (const ch of children) {
    ch.parentElement = el;
    el.children.push(ch);
  }
  return el;
}

function runDomFn(fn, nodes, arg) {
  const root = makeNode({ tag: 'BODY', children: nodes });
  const raw = vm.runInNewContext(`(${fn.toString()})(arg)`, {
    document: {
      querySelector: (sel) => root.querySelector(sel),
      querySelectorAll: (sel) => root.querySelectorAll(sel),
    },
    getComputedStyle: (n) => n?._style || {},
    arg,
  });
  return raw == null ? raw : JSON.parse(JSON.stringify(raw));
}

test('bilibili_form: expands partition aliases and reads/selects options across 2026 bcc-select while ignoring creation-statement options', () => {
  const techCandidates = expandBilibiliPartitionCandidates('科技');
  assert.equal(techCandidates[0], '科技');
  assert.ok(techCandidates.includes('科技数码'));
  assert.ok(techCandidates.includes('人工智能'));
  assert.equal(matchesBilibiliPartition('科技数码', techCandidates), true);
  assert.equal(matchesBilibiliPartition('vlog', techCandidates), false);

  const formNodes = [
    makeNode({
      className: 'creation-statement-container',
      children: [
        makeNode({
          className: 'bcc-select-option-list',
          children: [makeNode({ tag: 'LI', className: 'bcc-option', innerText: '人工智能声明', rect: { left: 300, top: 200, width: 160, height: 32 } })],
        }),
      ],
    }),
    makeNode({
      className: 'form-item',
      children: [
        makeNode({ tag: 'SPAN', innerText: '* 分区', rect: { left: 100, top: 300, width: 48, height: 24 } }),
        makeNode({
          className: 'bcc-select',
          rect: { left: 220, top: 296, width: 200, height: 36 },
          children: [
            makeNode({
              className: 'bcc-select-input-wrap',
              rect: { left: 220, top: 296, width: 200, height: 36 },
              children: [makeNode({ tag: 'INPUT', className: 'bcc-select-input-inner', value: 'vlog' })],
            }),
            makeNode({
              className: 'bcc-select-option-list',
              rect: { left: 220, top: 336, width: 200, height: 240 },
              children: [
                makeNode({ tag: 'LI', className: 'bcc-option', innerText: 'vlog', rect: { left: 220, top: 340, width: 200, height: 32 } }),
                makeNode({ tag: 'LI', className: 'bcc-option', innerText: '科技数码', rect: { left: 220, top: 372, width: 200, height: 32 } }),
              ],
            }),
          ],
        }),
      ],
    }),
  ];

  const state = runDomFn(readBilibiliPartitionStateInDom, formNodes);
  assert.equal(state.found, true);
  assert.equal(state.value, 'vlog');
  assert.deepEqual(state.box, { x: 220, y: 296, width: 200, height: 36 });

  const opt = runDomFn(findBilibiliPartitionOptionInDom, formNodes, techCandidates);
  assert.equal(opt.matchedText, '科技数码');
  assert.equal(opt.y, 372);
});

test('bilibili_form: selectBilibiliPartition retries once and records BILIBILI_PARTITION_UNCONFIRMED telemetry when still stuck on vlog', async () => {
  const telemetry = createTelemetryReporter({ platform: 'bilibili', mode: 'ready' });
  let current = 'vlog';
  const evalPage = {
    async evaluate(fn) {
      if (fn === readBilibiliPartitionStateInDom) {
        return { found: true, value: current, box: { x: 220, y: 296, width: 200, height: 36 } };
      }
      return { x: 220, y: 372, width: 200, height: 32, matchedText: '科技数码' };
    },
  };
  let pickClicks = 0;
  const mockHuman = {
    async pause() {},
    async pressKey() {},
    async clickWithScroll(getBox, { step }) {
      const box = await getBox();
      if (step === 'bili_pick_partition') pickClicks++;
      return { ok: Boolean(box), box };
    },
  };

  // Fails to change -> retries once (2 attempts) -> emits BILIBILI_PARTITION_UNCONFIRMED
  const failRes = await selectBilibiliPartition(evalPage, mockHuman, '科技', {
    telemetry,
    maxAttempts: 2,
    pauseMs: [1, 2],
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.actual, 'vlog');
  assert.equal(pickClicks, 2);
  const report = telemetry.buildReport({ status: 'ready_reopened' });
  assert.equal(report.behavioralFallbacks.length, 1);
  assert.equal(report.behavioralFallbacks[0].code, 'BILIBILI_PARTITION_UNCONFIRMED');

  // Succeeds cleanly when option updates value to 科技数码
  const telemetryOk = createTelemetryReporter({ platform: 'bilibili', mode: 'ready' });
  const okRes = await selectBilibiliPartition(
    evalPage,
    {
      ...mockHuman,
      async clickWithScroll(getBox, { step }) {
        const box = await getBox();
        if (step === 'bili_pick_partition') current = '科技数码';
        return { ok: Boolean(box), box };
      },
    },
    '科技',
    { telemetry: telemetryOk, maxAttempts: 2, pauseMs: [1, 2] },
  );
  assert.equal(okRes.ok, true);
  assert.equal(okRes.value, '科技数码');
  assert.equal(telemetryOk.buildReport({ status: 'ready_reopened' }).behavioralFallbacks.length, 0);
});

test('bilibili_form: cover state rejects empty + 添加封面 prompt and cover confirm detects disabled/loading state', () => {
  // 1) Visible 「+ 添加封面」 placeholder without `.cover-empty` MUST report rendered=false (fixes old `!empty` false-positive)
  const emptyCoverDom = [
    makeNode({
      className: 'cover-slot',
      children: [
        makeNode({ tag: 'SPAN', innerText: '+ 添加封面', rect: { left: 260, top: 80, width: 90, height: 28 } }),
      ],
    }),
  ];
  const emptyState = runDomFn(inspectBilibiliCoverStateInDom, emptyCoverDom);
  assert.equal(emptyState.rendered, false);
  assert.equal(emptyState.hasEmptyPrompt, true);

  // 2) Loaded cover thumbnail img reports rendered=true
  const loadedCoverDom = [
    makeNode({
      className: 'cover-main',
      children: [
        makeNode({ tag: 'IMG', rect: { left: 260, top: 80, width: 160, height: 100 }, naturalWidth: 1280 }),
      ],
    }),
  ];
  const loadedState = runDomFn(inspectBilibiliCoverStateInDom, loadedCoverDom);
  assert.equal(loadedState.rendered, true);
  assert.equal(loadedState.hasImg, true);

  // 3) Cover modal submit button exposes disabled=true while uploading (`is-disabled` / `loading`)
  const modalDom = [
    makeNode({
      className: 'cover-editor bcc-dialog__wrap',
      innerText: '封面制作 首页推荐封面 完成',
      rect: { left: 100, top: 40, width: 1000, height: 700 },
      children: [
        makeNode({
          tag: 'DIV',
          className: 'button submit is-disabled',
          innerText: '完成',
          rect: { left: 960, top: 680, width: 96, height: 36 },
        }),
      ],
    }),
  ];
  const disabledBtn = runDomFn(findBilibiliCoverConfirmButtonInDom, modalDom);
  assert.equal(disabledBtn.disabled, true);
  assert.equal(disabledBtn.text, '完成');

  // 4) Static anti-pattern scan includes bilibili_form.mjs and douyin_stash.mjs with 0 violations
  const scan = scanCodebaseAntiPatterns(RUNTIME_DIR);
  assert.ok(scan.scannedFiles.includes('lib/bilibili_form.mjs'));
  assert.ok(scan.scannedFiles.includes('lib/douyin_stash.mjs'));
  assert.equal(scan.violationCount, 0, JSON.stringify(scan.violations));
});
