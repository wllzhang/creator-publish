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
  assert.ok(chJson.items.length >= 12);

  const docRes = spawnSync(process.execPath, [path.join(ROOT, 'reach', 'cli.mjs'), 'doctor'], {
    encoding: 'utf8',
    env: { ...process.env, SEARXNG_URL: 'off' },
    timeout: 10_000,
  });
  assert.equal(docRes.status, 0, docRes.stderr);
  const docJson = JSON.parse(docRes.stdout);
  assert.equal(docJson.ok, true);
  assert.equal(docJson.meta.read_only, true);
  assert.equal(docJson.items[0].channels_loaded, 12);
  assert.ok(!('bridge_configured' in docJson.items[0]));
  assert.ok('searxng' in docJson.items[0]);
});
