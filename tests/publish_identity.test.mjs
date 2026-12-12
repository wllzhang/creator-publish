import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { uniqueNewDraft, readDraftListFromRoots } from '../runtime/lib/draft_list.mjs';
import vm from 'node:vm';
import { findDouyinStashControlBox, guardDouyinStash } from '../runtime/lib/douyin_stash.mjs';
import { explicitSubmission, kindlePageId, readKindleShelf } from '../runtime/lib/kdp_identity.mjs';

const run = promisify(execFile);

test('social CLI isolates concurrent jobs and rejects stale or malformed receipts on retry', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish test '));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const install = path.join(dir, '.local/share/ego/active_version_dir');
  fs.mkdirSync(install, { recursive: true });
  fs.writeFileSync(path.join(install, 'ego-browser.exe'), 'offline test marker');
  const preload = fileURLToPath(new URL('./fixtures/offline_ego.cjs', import.meta.url));
  fs.writeFileSync(path.join(dir, 'fake ego.cjs'), `
const fs = require('node:fs');
const p = process.env.CREATOR_PUBLISH_JOB;
const {runId, platform, profileId, mode, resultFile} = JSON.parse(fs.readFileSync(p));
const report = {runId, platform, profileId, mode, status:'draft_saved', jobPath:p};
const fault = process.env.FAULT;
if (fault === 'missing') process.exit(0);
if (fault) report[fault] = 'wrong';
fs.writeFileSync(resultFile, fault === 'broken' ? '{' : JSON.stringify(report));
`);
  const invoke = (profile, fault = '', mode = 'draft') => run(process.execPath, [
    '--require', preload, 'runtime/run.mjs', '--platform=douyin', '--profile-id', profile, '--mode', mode,
    '--out=' + path.join(dir, 'shared-job.json'), '--result-file', path.join(dir, profile),
  ], { env: { ...process.env, HOME: dir, USERPROFILE: dir, TEMP: dir, FAULT: fault } });
  await Promise.all([invoke('one'), invoke('two')]);
  const reports = ['one', 'two'].map(profile => JSON.parse(fs.readFileSync(path.join(dir, profile))));
  assert.deepEqual(reports.map(r => r.profileId), ['one', 'two']);
  assert.notEqual(reports[0].runId, reports[1].runId);
  assert.notEqual(reports[0].jobPath, reports[1].jobPath);
  for (const {jobPath} of reports) assert.equal(fs.existsSync(path.dirname(jobPath)), false);
  for (const fault of ['missing', 'broken', 'runId', 'profileId', 'mode', 'platform']) {
    await assert.rejects(invoke('one', fault));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'one'))), reports[0]);
  }
  await assert.rejects(invoke('one', '', 'submit'), { code: 2 });
  await assert.rejects(invoke('one', '', 'invalid'), { code: 2 });
});

test('only a unique matching addition or explicit save ID identifies the draft', () => {
  const old = { text: 'same', id: 'old' };
  const fresh = { text: 'same', id: 'new' };
  const other = { text: 'other', id: null };
  assert.equal(uniqueNewDraft([old], [old, fresh], ['same']), fresh);
  assert.equal(uniqueNewDraft([old], [old, fresh, other], ['same']), null);
  assert.equal(uniqueNewDraft([old], [old, fresh, other], ['same'], 'new'), fresh);
  assert.equal(uniqueNewDraft([other], [other, other], ['other']), null);
  assert.equal(uniqueNewDraft(null, [other], ['other']), null);
  assert.equal(uniqueNewDraft([], [other], ['same']), null);
});

test('stash protection stops initial upload and retries, including ambiguous replacement confirmation', async () => {
  const page = { evaluate: async () => true };
  const noClicks = { clickWithScroll: () => assert.fail('unexpected click') };
  await assert.rejects(guardDouyinStash(page, noClicks, false), /EXISTING_STASH/);
  await guardDouyinStash({evaluate: async () => false}, noClicks, false);
  await assert.rejects(guardDouyinStash(page, noClicks, false), /EXISTING_STASH/);
  let clicks = 0;
  await assert.rejects(guardDouyinStash(page, {
    clickWithScroll: async () => ({ok: ++clicks === 1}), pause: async () => {},
  }, true), /CONFIRM_UNAVAILABLE/);

  // Direct discard (current Douyin UI removes banner immediately without opening a modal)
  let stashPresent = true;
  let directClicks = 0;
  await guardDouyinStash(
    { evaluate: async () => stashPresent },
    {
      clickWithScroll: async () => {
        directClicks++;
        stashPresent = false;
        return { ok: true };
      },
      pause: async () => {},
    },
    true,
  );
  assert.equal(directClicks, 1);

  // Two-step discard with confirmation modal still succeeds when modal clears the banner
  let modalStash = true;
  let modalClicks = 0;
  await guardDouyinStash(
    { evaluate: async () => modalStash },
    {
      clickWithScroll: async () => {
        modalClicks++;
        if (modalClicks === 2) modalStash = false;
        return { ok: true };
      },
      pause: async () => {},
    },
    true,
  );
  assert.equal(modalClicks, 2);
});

test('findDouyinStashControlBox matches Douyin form-hint banner, Semi UI modals, and fails closed when ambiguous', () => {
  const runInDom = (nodes, confirm) => {
    const matchSelector = (el, sel) =>
      sel.split(',').some((part) => {
        const s = part.trim();
        if (s === '[role="alert"]') return el.role === 'alert';
        if (s === '[role="dialog"]') return el.role === 'dialog';
        if (s === '[role="button"]') return el.role === 'button';
        const attrMatch = s.match(/^\[class\*="([^"]+)"\]$/);
        if (attrMatch) return (el.className || '').includes(attrMatch[1]);
        return el.tag === s.toUpperCase();
      });
    const collect = (root, sel) => {
      const out = [];
      const walk = (node) => {
        for (const child of node.children || []) {
          if (matchSelector(child, sel)) out.push(child);
          walk(child);
        }
      };
      walk(root);
      return out;
    };
    const hydrate = (spec) => {
      const el = {
        tag: spec.tag.toUpperCase(),
        className: spec.className || '',
        role: spec.role || null,
        innerText: spec.innerText || '',
        offsetWidth: spec.offsetWidth ?? (spec.rect?.width ?? 100),
        children: [],
        getBoundingClientRect: () => spec.rect || { x: 0, y: 0, width: 100, height: 30 },
        contains(target) {
          return this.children.some((c) => c === target || c.contains(target));
        },
        querySelectorAll(sel) {
          return collect(this, sel);
        },
      };
      el.children = (spec.children || []).map(hydrate);
      return el;
    };
    const root = hydrate({ tag: 'BODY', children: nodes });
    const fn = vm.runInNewContext(`(${findDouyinStashControlBox.toString()})`, {
      document: { querySelectorAll: (sel) => collect(root, sel) },
    });
    const raw = fn(confirm);
    return raw == null ? raw : JSON.parse(JSON.stringify(raw));
  };

  // 1) Live 2026 Douyin DOM: div.form-hint-* with nested span.give-up-*
  const liveDom = [
    {
      tag: 'DIV',
      className: 'micro-wrapper-OGvOEm',
      innerText: '发布视频 你还有上次未发布的视频，是否继续编辑？ 继续编辑放弃 点击上传 ' + 'x'.repeat(220),
      rect: { x: 220, y: 48, width: 1658, height: 861 },
      children: [
        {
          tag: 'DIV',
          className: 'form-hint-qb3FwB',
          innerText: '你还有上次未发布的视频，是否继续编辑？ 继续编辑放弃',
          rect: { x: 244, y: 129, width: 1610, height: 44 },
          children: [
            {
              tag: 'DIV',
              innerText: '你还有上次未发布的视频，是否继续编辑？',
              rect: { x: 261, y: 141, width: 298, height: 20 },
              children: [
                {
                  tag: 'SPAN',
                  className: 'hint-text-mk8oZE hint-O87oXO',
                  innerText: '你还有上次未发布的视频，是否继续编辑？',
                  rect: { x: 293, y: 141, width: 266, height: 20 },
                },
              ],
            },
            {
              tag: 'DIV',
              innerText: '继续编辑放弃',
              rect: { x: 1713, y: 140, width: 108, height: 21 },
              children: [
                {
                  tag: 'SPAN',
                  className: 'hint-text-mk8oZE continue-s888XU',
                  innerText: '继续编辑',
                  rect: { x: 1713, y: 141, width: 56, height: 18 },
                },
                {
                  tag: 'SPAN',
                  className: 'hint-text-mk8oZE give-up-Tv8CCI',
                  innerText: '放弃',
                  rect: { x: 1793, y: 141, width: 28, height: 18 },
                },
              ],
            },
          ],
        },
      ],
    },
  ];
  assert.deepEqual(runInDom(liveDom, false), { x: 1793, y: 141, width: 28, height: 18 });

  // 2) Semi UI confirmation modal with nested modal wrappers + button>span still resolves uniquely
  const semiModalDom = [
    {
      tag: 'DIV',
      className: 'semi-modal-wrap',
      innerText: '确认放弃暂存视频？ 取消 确定',
      rect: { x: 0, y: 0, width: 1440, height: 900 },
      children: [
        {
          tag: 'DIV',
          className: 'semi-modal',
          role: 'dialog',
          innerText: '确认放弃暂存视频？ 取消 确定',
          rect: { x: 480, y: 300, width: 480, height: 220 },
          children: [
            {
              tag: 'DIV',
              className: 'semi-modal-content',
              innerText: '确认放弃暂存视频？ 取消 确定',
              rect: { x: 480, y: 300, width: 480, height: 220 },
              children: [
                {
                  tag: 'DIV',
                  className: 'semi-modal-body',
                  innerText: '确认放弃暂存视频？',
                  rect: { x: 504, y: 356, width: 432, height: 48 },
                },
                {
                  tag: 'DIV',
                  className: 'semi-modal-footer',
                  innerText: '取消 确定',
                  rect: { x: 504, y: 444, width: 432, height: 40 },
                  children: [
                    {
                      tag: 'BUTTON',
                      className: 'semi-button',
                      innerText: '取消',
                      rect: { x: 760, y: 448, width: 72, height: 32 },
                      children: [{ tag: 'SPAN', innerText: '取消', rect: { x: 780, y: 454, width: 32, height: 20 } }],
                    },
                    {
                      tag: 'BUTTON',
                      className: 'semi-button',
                      innerText: '确定',
                      rect: { x: 848, y: 448, width: 72, height: 32 },
                      children: [{ tag: 'SPAN', innerText: '确定', rect: { x: 868, y: 454, width: 32, height: 20 } }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  ];
  assert.deepEqual(runInDom(semiModalDom, true), { x: 868, y: 454, width: 32, height: 20 });

  // 3) Compact container fallback (no alert/banner/hint class, height <= 180) matches uniquely
  const fallbackDom = [
    {
      tag: 'DIV',
      className: 'page-root',
      innerText: '你还有上次未发布的视频，是否继续编辑？ 放弃 ' + 'x'.repeat(200),
      rect: { x: 0, y: 0, width: 1440, height: 860 },
      children: [
        {
          tag: 'DIV',
          className: 'notice-bar-xyz',
          innerText: '你还有上次未发布的视频，是否继续编辑？ 继续编辑 放弃',
          rect: { x: 240, y: 120, width: 1200, height: 48 },
          children: [
            { tag: 'SPAN', innerText: '继续编辑', rect: { x: 1300, y: 134, width: 56, height: 20 } },
            { tag: 'SPAN', innerText: '放弃', rect: { x: 1380, y: 134, width: 28, height: 20 } },
          ],
        },
      ],
    },
  ];
  assert.deepEqual(runInDom(fallbackDom, false), { x: 1380, y: 134, width: 28, height: 20 });

  // 4) Ambiguous sibling banners fail closed (return null)
  const ambiguousDom = [
    {
      tag: 'DIV',
      className: 'form-hint-a',
      innerText: '你还有上次未发布的视频 放弃',
      rect: { x: 10, y: 10, width: 600, height: 44 },
      children: [{ tag: 'SPAN', innerText: '放弃', rect: { x: 560, y: 20, width: 28, height: 18 } }],
    },
    {
      tag: 'DIV',
      className: 'form-hint-b',
      innerText: '你还有上次未发布的视频 放弃',
      rect: { x: 10, y: 64, width: 600, height: 44 },
      children: [{ tag: 'SPAN', innerText: '放弃', rect: { x: 560, y: 74, width: 28, height: 18 } }],
    },
  ];
  assert.equal(runInDom(ambiguousDom, false), null);
});

test('KDP evidence is manuscript-specific even for duplicate titles', t => {
  const row = (id, state) => ({innerText: 'Same Title\n' + state, querySelector: () => null, querySelectorAll: () => [{pathname: '/title-setup/kindle/' + id + '/content'}]});
  globalThis.document = {querySelectorAll: () => [row('A', 'Live'), row('B', 'Draft')]};
  t.after(() => delete globalThis.document);
  assert.equal(readKindleShelf({title:'Same Title'}).length, 2);
  assert.deepEqual(readKindleShelf({draftId:'B'}), [{id:'B', state:'draft'}]);
  assert.deepEqual(readKindleShelf({draftId:'missing'}), []);
  for (const text of ['Done', 'Congratulations', 'not submitted', 'Start advertising']) assert.equal(explicitSubmission(text), false);
  assert.equal(explicitSubmission('Your Kindle eBook has been submitted for review.'), true);
  assert.equal(kindlePageId('https://kdp.amazon.com/en_US/bookshelf', 'pricing'), null);
  assert.equal(kindlePageId('https://kdp.amazon.com/en_US/title-setup/kindle/B/pricing', 'pricing'), 'B');
});

test('reopened editor must contain the expected content', async t => {
  const { channelsContentMatches, xContentMatches } = await import('../runtime/lib/draft_list.mjs');
  const roots = [{root: {querySelector: selector => selector.startsWith('input') ? {value:'same'} : {innerText:'different body'}}}];
  assert.equal(channelsContentMatches(roots, {title:'same', body:'original body', post:'original body'}), false);
  assert.equal(channelsContentMatches(roots, {title:'same', body:'different body', post:'different body'}), true);
  const dialog = {querySelector: selector => selector.includes('Textarea') ? {innerText:'first line of post\nwrong ending'} : null};
  globalThis.document = {querySelector: () => dialog};
  t.after(() => delete globalThis.document);
  assert.equal(xContentMatches({text:'first line of post correct ending', video:false, imageCount:0}), false);
  assert.equal(xContentMatches({text:'first line of post wrong ending', video:false, imageCount:0}), true);
  assert.equal(xContentMatches({text:'first line of post wrong ending', video:false, imageCount:1}), false);
});

test('readDraftListFromRoots deduplicates Wujie shadow + top-iframe mirrors and recognizes empty Channels draft box', () => {
  const runSerialized = (roots, platform) => {
    const fn = vm.runInNewContext(`(${readDraftListFromRoots.toString()})`, {});
    const raw = fn(roots, platform);
    return raw == null ? raw : JSON.parse(JSON.stringify(raw));
  };

  const makeDraftRow = (text) => {
    const editEl = {
      innerHTML: '<svg class="icon-edit"></svg>',
      getBoundingClientRect: () => ({ x: 1220, y: 240, width: 32, height: 32 }),
    };
    const delEl = {
      innerHTML: '<span class="weui-icon-outlined-delete"></span>',
      getBoundingClientRect: () => ({ x: 1276, y: 240, width: 32, height: 32 }),
    };
    return {
      dataset: {},
      innerText: text,
      parentElement: null,
      getBoundingClientRect: () => ({ x: 188, y: 196, width: 1144, height: 118 }),
      querySelectorAll: (sel) => (sel === '.opr-item' ? [editEl, delEl] : []),
    };
  };

  const makeChannelsRoot = ({ items = [], hasEmptyClass = false, rootText = '' } = {}) => {
    const scope = {
      innerText: items.map((r) => r.innerText).join('\n'),
      querySelector: (sel) => (hasEmptyClass && sel.includes('.empty') ? { className: 'empty' } : null),
      querySelectorAll: (sel) => (sel === '.post-draft-item' ? items : []),
    };
    return {
      body: { innerText: rootText },
      querySelector: (sel) => (sel === '.draft-list-wrapper' ? scope : null),
    };
  };

  // 1) Empty WeChat Channels box renders `.empty` + `草稿箱 (0)` -> MUST return [] (not null!)
  const emptyRoots = [
    { name: 'document', root: { body: { innerText: '视频号 · 助手' }, querySelector: () => null }, offsetX: 0, offsetY: 0 },
    { name: 'wujie-shadow', root: makeChannelsRoot({ hasEmptyClass: true, rootText: '草稿箱 (0)' }), offsetX: 0, offsetY: 0 },
    { name: 'top-iframe', root: makeChannelsRoot({ hasEmptyClass: true, rootText: '草稿箱 (0)' }), offsetX: 0, offsetY: 0 },
  ];
  const before = runSerialized(emptyRoots, 'weixin_channels');
  assert.deepEqual(before, []);

  // 2) Wujie mirrors the exact same 1 draft in both `wujie-shadow` and `top-iframe` -> MUST return 1 row (not 2!)
  const itemA = makeDraftRow('猫一爪拍成爆款 2026年12月07日 21:12');
  const mirroredRoots = [
    { name: 'document', root: { body: { innerText: '视频号 · 助手' }, querySelector: () => null }, offsetX: 0, offsetY: 0 },
    { name: 'top-iframe', root: makeChannelsRoot({ items: [itemA], rootText: '草稿箱 (1)' }), offsetX: 0, offsetY: 0 },
    { name: 'wujie-shadow', root: makeChannelsRoot({ items: [itemA], rootText: '草稿箱 (1)' }), offsetX: 0, offsetY: 0 },
  ];
  const after = runSerialized(mirroredRoots, 'weixin_channels');
  assert.equal(after.length, 1);
  assert.equal(after[0].text, '猫一爪拍成爆款 2026年12月07日 21:12');
  assert.ok(after[0].edit && after[0].edit.width === 32);

  // 3) uniqueNewDraft succeeds cleanly with deduplicated before=[] and after=[1 row]
  const matched = uniqueNewDraft(before, after, ['短标题', '猫一爪拍成爆款']);
  assert.equal(matched, after[0]);

  // 4) Loading state without `.draft-list-wrapper` still returns null so polling continues
  const loadingRoots = [
    { name: 'document', root: { body: { innerText: '视频号 · 助手' }, querySelector: () => null }, offsetX: 0, offsetY: 0 },
    { name: 'wujie-shadow', root: { body: { innerText: '草稿箱' }, querySelector: () => null }, offsetX: 0, offsetY: 0 },
  ];
  assert.equal(runSerialized(loadingRoots, 'weixin_channels'), null);
});
