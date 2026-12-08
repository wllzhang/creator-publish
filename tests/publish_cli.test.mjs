import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseArgs } from '../runtime/lib/cli_args.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('runtime/run.mjs --help exits 0 and documents all supported platforms and ready/audit modes', () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'runtime', 'run.mjs'), '--help'], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /--audit-fingerprint/);
  assert.match(r.stdout, /--space-name/);
  assert.match(r.stdout, /--human-preset/);
  assert.match(r.stdout, /--upload-timeout-ms/);
  assert.match(r.stdout, /ready \(default\)/);
  for (const platform of [
    'douyin',
    'bilibili',
    'weixin_channels',
    'xiaohongshu',
    'x',
    'youtube',
    'fanqie_short',
    'ximalaya_audio',
    'kdp_ebook',
    'gmail',
    'wechat_mp',
  ]) {
    assert.match(r.stdout, new RegExp(`\\b${platform}\\b`));
  }
});

test('runtime/write_job.mjs defaults social platforms to ready+keepOpen and forwards space/human/fingerprint flags', () => {
  const tmpOut = path.join(ROOT, '.tmp-test-job.json');
  try {
    const r = spawnSync(
      process.execPath,
      [
        path.join(ROOT, 'runtime', 'write_job.mjs'),
        '--platform',
        'douyin',
        '--profile-id',
        'Profile 2',
        '--video',
        path.join(ROOT, 'package.json'),
        '--title',
        'Ready Mode Test',
        '--space-name',
        'publish-demo',
        '--human-preset',
        'careful',
        '--cover-vertical',
        path.join(ROOT, 'README.md'),
        '--cover-horizontal',
        path.join(ROOT, 'SKILL.md'),
        '--cover-crop',
        '3:4',
        '--allow-fingerprint-risk',
        '--out',
        tmpOut,
      ],
      { encoding: 'utf8', timeout: 10_000 },
    );
    assert.equal(r.status, 0, r.stderr);
    const job = JSON.parse(fs.readFileSync(tmpOut, 'utf8'));
    assert.equal(job.mode, 'ready');
    assert.equal(job.keepOpen, true);
    assert.equal(job.spaceName, 'publish-demo');
    assert.equal(job.humanPreset, 'careful');
    assert.equal(job.allowFingerprintRisk, true);
    assert.ok(job.coverVertical.endsWith('README.md'));
    assert.ok(job.coverHorizontal.endsWith('SKILL.md'));
    assert.equal(job.coverCrop, '3:4');
  } finally {
    try {
      fs.unlinkSync(tmpOut);
    } catch {
      /* ignore */
    }
  }
});

test('runtime/run.mjs rejects unknown --platform with exit code 2', () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'runtime', 'run.mjs'), '--platform', 'not_a_real_platform'], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unknown --platform/);
});

test('runtime/lib/cli_args.mjs parses flags, key-values, and equals syntax', () => {
  const parsed = parseArgs([
    '--platform',
    'douyin',
    '--profile-id=Profile 2',
    '--ai-generated',
    '--title',
    'Hello World',
    'extra',
  ]);
  assert.equal(parsed.platform, 'douyin');
  assert.equal(parsed['profile-id'], 'Profile 2');
  assert.equal(parsed['ai-generated'], true);
  assert.equal(parsed.title, 'Hello World');
  assert.deepEqual(parsed._, ['extra']);
});

test('all 11 platform specs exist and LocalBridge remote dispatcher is removed', () => {
  const expectedPlatforms = [
    'bilibili',
    'douyin',
    'fanqie_short',
    'gmail',
    'kdp_ebook',
    'wechat_mp',
    'weixin_channels',
    'x',
    'xiaohongshu',
    'ximalaya_audio',
    'youtube',
  ];
  for (const p of expectedPlatforms) {
    assert.ok(fs.existsSync(path.join(ROOT, 'platforms', `${p}.md`)), `Missing platforms/${p}.md`);
  }
  assert.equal(fs.existsSync(path.join(ROOT, 'runtime', 'remote_ego_dispatch.mjs')), false);
  assert.equal(fs.existsSync(path.join(ROOT, 'reach', 'lib', 'remote_bridge.mjs')), false);
});

test('reach/cli.mjs channels and doctor output valid read-only JSON envelopes', () => {
  const chRes = spawnSync(process.execPath, [path.join(ROOT, 'reach', 'cli.mjs'), 'channels'], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(chRes.status, 0, chRes.stderr);
  const chJson = JSON.parse(chRes.stdout);
  assert.equal(chJson.ok, true);
  assert.equal(chJson.meta.read_only, true);
  assert.ok(chJson.items.length >= 13);

  const docRes = spawnSync(process.execPath, [path.join(ROOT, 'reach', 'cli.mjs'), 'doctor'], {
    encoding: 'utf8',
    env: { ...process.env, SEARXNG_URL: 'off' },
    timeout: 10_000,
  });
  assert.equal(docRes.status, 0, docRes.stderr);
  const docJson = JSON.parse(docRes.stdout);
  assert.equal(docJson.ok, true);
  assert.equal(docJson.meta.read_only, true);
  assert.equal(docJson.items[0].channels_loaded, 13);
  assert.ok('cua_driver' in docJson.items[0].optional_tools);
  assert.equal(docJson.items[0].mcp_integrations?.captae?.doc, 'reach/docs/video-captae.md');
  assert.ok(docJson.items[0].mcp_integrations?.captae?.tools?.includes('share_video'));
  assert.ok(fs.existsSync(path.join(ROOT, 'reach', 'docs', 'video-captae.md')));
  assert.ok(!('bridge_configured' in docJson.items[0]));
  assert.ok('searxng' in docJson.items[0]);
});

test('runtime/run.mjs fanqie_short validates --mode draft|submit, --submit, --trial, and title cap in --check mode', () => {
  const runMjs = path.join(ROOT, 'runtime', 'run.mjs');
  const baseArgs = [
    runMjs,
    '--platform',
    'fanqie_short',
    '--profile-id',
    'Profile 2',
    '--title',
    '测试短故事标题',
    '--body',
    '第一段正文内容。\n\n第二段正文内容。',
    '--check',
  ];

  // Default -> draft (submit=false)
  const rDefault = spawnSync(process.execPath, baseArgs, { encoding: 'utf8', timeout: 10_000 });
  assert.equal(rDefault.status, 0, rDefault.stderr);
  const planDefault = JSON.parse(rDefault.stdout);
  assert.equal(planDefault.mode, 'draft');
  assert.equal(planDefault.submit, false);
  assert.equal(planDefault.trial, 75);

  // --mode submit -> submit=true
  const rModeSubmit = spawnSync(process.execPath, [...baseArgs, '--mode', 'submit'], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(rModeSubmit.status, 0, rModeSubmit.stderr);
  const planModeSubmit = JSON.parse(rModeSubmit.stdout);
  assert.equal(planModeSubmit.mode, 'submit');
  assert.equal(planModeSubmit.submit, true);

  // --mode draft overrides --submit
  const rModeDraft = spawnSync(process.execPath, [...baseArgs, '--mode', 'draft', '--submit'], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(rModeDraft.status, 0, rModeDraft.stderr);
  assert.equal(JSON.parse(rModeDraft.stdout).submit, false);

  // Invalid --mode -> exit 2
  const rBadMode = spawnSync(process.execPath, [...baseArgs, '--mode', 'ready'], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(rBadMode.status, 2);
  assert.match(rBadMode.stderr, /invalid --mode/);

  // Invalid --trial -> exit 2 (both non-numeric and bare boolean flag)
  const rBadTrial = spawnSync(process.execPath, [...baseArgs, '--trial', 'abc'], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(rBadTrial.status, 2);
  assert.match(rBadTrial.stderr, /invalid --trial/);

  const rBareTrial = spawnSync(process.execPath, [...baseArgs, '--trial', '--submit'], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(rBareTrial.status, 2);
  assert.match(rBareTrial.stderr, /invalid --trial/);
});

test('runtime/run.mjs ximalaya_audio and kdp_ebook validate --mode draft|submit and numeric flags in --check mode', () => {
  const runMjs = path.join(ROOT, 'runtime', 'run.mjs');
  const dummyFile = path.join(ROOT, 'package.json');

  // Ximalaya: default draft vs --mode submit vs invalid --mode
  const xmBase = [
    runMjs,
    '--platform',
    'ximalaya_audio',
    '--profile-id',
    'Profile 2',
    '--album-id',
    '999',
    '--title',
    '测试单集标题',
    '--mp3',
    dummyFile,
    '--intro',
    '单集简介内容',
    '--check',
  ];
  const xmDefault = spawnSync(process.execPath, xmBase, { encoding: 'utf8', timeout: 10_000 });
  assert.equal(xmDefault.status, 0, xmDefault.stderr);
  assert.equal(JSON.parse(xmDefault.stdout).submit, false);

  const xmSubmit = spawnSync(process.execPath, [...xmBase, '--mode', 'submit'], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(xmSubmit.status, 0, xmSubmit.stderr);
  assert.equal(JSON.parse(xmSubmit.stdout).submit, true);

  const xmBadMode = spawnSync(process.execPath, [...xmBase, '--mode', 'ready'], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(xmBadMode.status, 2);
  assert.match(xmBadMode.stderr, /invalid --mode/);

  // KDP: default draft vs --mode submit vs invalid --list-price
  const kdpBase = [
    runMjs,
    '--platform',
    'kdp_ebook',
    '--profile-id',
    'Profile 2',
    '--epub',
    dummyFile,
    '--cover',
    dummyFile,
    '--title',
    'Sample Book Title',
    '--check',
  ];
  const kdpDefault = spawnSync(process.execPath, kdpBase, { encoding: 'utf8', timeout: 10_000 });
  assert.equal(kdpDefault.status, 0, kdpDefault.stderr);
  const kdpPlan = JSON.parse(kdpDefault.stdout);
  assert.equal(kdpPlan.mode, 'draft');
  assert.equal(kdpPlan.submit, false);
  assert.equal(kdpPlan.list_price, 3.99);

  const kdpSubmit = spawnSync(process.execPath, [...kdpBase, '--mode', 'submit', '--list-price', '4.99'], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(kdpSubmit.status, 0, kdpSubmit.stderr);
  const kdpSubmitPlan = JSON.parse(kdpSubmit.stdout);
  assert.equal(kdpSubmitPlan.mode, 'submit');
  assert.equal(kdpSubmitPlan.submit, true);
  assert.equal(kdpSubmitPlan.list_price, 4.99);

  const kdpBadPrice = spawnSync(process.execPath, [...kdpBase, '--list-price', '--submit'], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(kdpBadPrice.status, 2);
  assert.match(kdpBadPrice.stderr, /invalid --list-price/);
});

test('runtime/write_job.mjs captures --upload-timeout-ms and platform env var into job.json and validates bad values', () => {
  const tmpOut = path.join(ROOT, '.tmp-test-upload-timeout-job.json');
  const writeJob = path.join(ROOT, 'runtime', 'write_job.mjs');
  const dummyVideo = path.join(ROOT, 'package.json');
  try {
    // 1) Captures BILIBILI_UPLOAD_TIMEOUT_MS from shell env (fixes Ego daemon env-inheritance gap)
    const rEnv = spawnSync(
      process.execPath,
      [writeJob, '--platform', 'bilibili', '--profile-id', 'Profile 2', '--video', dummyVideo, '--title', 'Large 2K', '--out', tmpOut],
      {
        encoding: 'utf8',
        timeout: 10_000,
        env: { ...process.env, BILIBILI_UPLOAD_TIMEOUT_MS: '1200000' },
      },
    );
    assert.equal(rEnv.status, 0, rEnv.stderr);
    assert.equal(JSON.parse(fs.readFileSync(tmpOut, 'utf8')).uploadTimeoutMs, 1_200_000);

    // 2) Explicit --upload-timeout-ms overrides env
    const rCli = spawnSync(
      process.execPath,
      [
        writeJob,
        '--platform',
        'bilibili',
        '--profile-id',
        'Profile 2',
        '--video',
        dummyVideo,
        '--title',
        'Large 2K',
        '--upload-timeout-ms',
        '1500000',
        '--out',
        tmpOut,
      ],
      {
        encoding: 'utf8',
        timeout: 10_000,
        env: { ...process.env, BILIBILI_UPLOAD_TIMEOUT_MS: '900000' },
      },
    );
    assert.equal(rCli.status, 0, rCli.stderr);
    assert.equal(JSON.parse(fs.readFileSync(tmpOut, 'utf8')).uploadTimeoutMs, 1_500_000);

    // 3) Rejects bare boolean or too-small timeout with exit code 2
    const rBare = spawnSync(
      process.execPath,
      [writeJob, '--platform', 'bilibili', '--profile-id', 'Profile 2', '--video', dummyVideo, '--title', 'Large 2K', '--upload-timeout-ms', '--keep-open', '--out', tmpOut],
      { encoding: 'utf8', timeout: 10_000 },
    );
    assert.equal(rBare.status, 2);
    assert.match(rBare.stderr, /invalid --upload-timeout-ms/);

    const rSmall = spawnSync(
      process.execPath,
      [writeJob, '--platform', 'bilibili', '--profile-id', 'Profile 2', '--video', dummyVideo, '--title', 'Large 2K', '--upload-timeout-ms', '500', '--out', tmpOut],
      { encoding: 'utf8', timeout: 10_000 },
    );
    assert.equal(rSmall.status, 2);
    assert.match(rSmall.stderr, /invalid --upload-timeout-ms/);
  } finally {
    try {
      fs.unlinkSync(tmpOut);
    } catch {
      /* ignore */
    }
  }
});
