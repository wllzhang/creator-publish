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
import { guardDouyinStash } from '../runtime/lib/douyin_stash.mjs';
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
