import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  calcXhsTitleWeight,
  calcDouyinTitleLength,
  validateTitleForPlatform,
  validateScheduleForPlatform,
  classifyActiveViewport,
  inspectMediaCompatibilityWarnings,
  isDurationMatch,
  calcUploadTimeoutMs,
  runPreflight,
} from '../runtime/lib/preflight.mjs';
import {
  isKeepaliveSpaceName,
  muteAndPauseMedia,
  restoreMediaPausedUnmuted,
  spawnUnmutedPage,
} from '../runtime/lib/media_hygiene.mjs';
import { runReadyFirstPipeline } from '../runtime/lib/pipeline_scheduler.mjs';
import { scanCodebaseAntiPatterns } from '../runtime/lib/fingerprint_guard.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('preflight: Xiaohongshu weighted title counter & Douyin emoji-aware counter', () => {
  // ASCII counts 0.5, Chinese counts 1, Math.ceil
  assert.equal(calcXhsTitleWeight('AI1234'), 3); // 6 * 0.5 = 3
  assert.equal(calcXhsTitleWeight('AI123'), 3); // 5 * 0.5 = 2.5 -> 3
  assert.equal(calcXhsTitleWeight('一纸成灯AI'), 5); // 4 + 1 = 5
  assert.equal(validateTitleForPlatform('xiaohongshu', '一'.repeat(20)).ok, true);
  assert.equal(validateTitleForPlatform('xiaohongshu', '一'.repeat(20) + 'a').ok, false);

  // Douyin: emoji counts as 2; video limit 30, image limit 20
  assert.equal(calcDouyinTitleLength('测试🔥'), 4);
  assert.equal(validateTitleForPlatform('douyin', 'a'.repeat(25), { contentType: 'video' }).ok, true);
  assert.equal(validateTitleForPlatform('douyin', 'a'.repeat(25), { contentType: 'image' }).ok, false);
  assert.equal(validateTitleForPlatform('douyin', 'a'.repeat(19) + '🔥', { contentType: 'image' }).ok, false);
  assert.equal(validateTitleForPlatform('weixin_channels', '标题测试', { contentType: 'video', shortTitle: '含，逗号' }).ok, false);
  assert.equal(validateTitleForPlatform('weixin_channels', 'a'.repeat(23), { contentType: 'image' }).ok, false);
});

test('preflight: strict calendar & platform schedule window/step rules', () => {
  const fixedNow = new Date(2026, 11, 7, 10, 0, 0, 0).getTime(); // 2026-12-07 10:00

  // Invalid Gregorian calendar date rejected
  const badCal = validateScheduleForPlatform('douyin', '2026-02-30 14:00', { nowMs: fixedNow });
  assert.equal(badCal.ok, false);
  assert.match(badCal.errors.join(' '), /日期不存在/);

  // Douyin < 120 minutes rejected (anti silent bounce-back)
  const dyTooSoon = validateScheduleForPlatform('douyin', '2026-12-07 11:30', { nowMs: fixedNow });
  assert.equal(dyTooSoon.ok, false);
  assert.match(dyTooSoon.errors.join(' '), /至少提前 2 小时/);

  // Douyin >= 120 minutes passes with non-persistence warning
  const dyOk = validateScheduleForPlatform('douyin', '2026-12-07 12:30', { nowMs: fixedNow });
  assert.equal(dyOk.ok, true);
  assert.ok(dyOk.warnings.some((w) => w.includes('不随草稿箱持久化')));

  // Xiaohongshu < 60 minutes rejected
  assert.equal(validateScheduleForPlatform('xiaohongshu', '2026-12-07 10:45', { nowMs: fixedNow }).ok, false);
  assert.equal(validateScheduleForPlatform('xiaohongshu', '2026-12-07 11:15', { nowMs: fixedNow }).ok, true);

  // Bilibili enforces 5-minute steps
  const biliOdd = validateScheduleForPlatform('bilibili', '2026-12-07 12:03', { nowMs: fixedNow });
  assert.equal(biliOdd.ok, false);
  assert.match(biliOdd.errors.join(' '), /5 分钟整点步长/);
  assert.equal(validateScheduleForPlatform('bilibili', '2026-12-07 12:05', { nowMs: fixedNow }).ok, true);

  // X 12-hour AM/PM conversion
  const xPm = validateScheduleForPlatform('x', '2026-12-07 20:05', { nowMs: fixedNow });
  assert.equal(xPm.ok, true);
  assert.equal(xPm.schedule.time12, '8:05 PM');
  const xNoon = validateScheduleForPlatform('x', '2026-12-07 12:00', { nowMs: fixedNow });
  assert.equal(xNoon.schedule.time12, '12:00 PM');
  const xMidnight = validateScheduleForPlatform('x', '2026-12-08 00:05', { nowMs: fixedNow });
  assert.equal(xMidnight.schedule.time12, '12:05 AM');
});

test('preflight: classifyActiveViewport detects pillarbox, letterbox, and clean frames', () => {
  // Clean 1920x1080 landscape
  const clean = classifyActiveViewport(
    [
      { x1: 0, x2: 1919, y1: 0, y2: 1079, cw: 1920, ch: 1080 },
      { x1: 0, x2: 1919, y1: 0, y2: 1079, cw: 1920, ch: 1080 },
    ],
    1920,
    1080,
  );
  assert.equal(clean.status, 'ok');

  // Vertical 608x1080 exported on 1920x1080 landscape timeline (pillarbox mismatch)
  const pillarbox = classifyActiveViewport(
    [
      { x1: 656, x2: 1263, y1: 0, y2: 1079, cw: 608, ch: 1080 },
      { x1: 656, x2: 1263, y1: 0, y2: 1079, cw: 608, ch: 1080 },
    ],
    1920,
    1080,
  );
  assert.equal(pillarbox.status, 'mismatch_error');
  assert.equal(pillarbox.mismatchType, 'pillarbox_portrait_in_landscape');

  // Horizontal 1080x608 exported on 1080x1920 portrait timeline (letterbox mismatch)
  const letterbox = classifyActiveViewport(
    [
      { x1: 0, x2: 1079, y1: 656, y2: 1263, cw: 1080, ch: 608 },
      { x1: 0, x2: 1079, y1: 656, y2: 1263, cw: 1080, ch: 608 },
    ],
    1080,
    1920,
  );
  assert.equal(letterbox.status, 'mismatch_error');
  assert.equal(letterbox.mismatchType, 'letterbox_landscape_in_portrait');
});

test('preflight: codec compatibility warnings, duration match, and upload timeout scaling', () => {
  const warns = inspectMediaCompatibilityWarnings(
    {
      path: 'C:/video/master.mov',
      videoCodec: 'hevc',
      videoProfile: 'Main 10',
      pixFmt: 'yuv420p10le',
      audioCodec: 'pcm_s24le',
      bitRateBps: 30_000_000,
      hasDataTrack: true,
    },
    ['xiaohongshu', 'x'],
  );
  assert.equal(warns.length, 2);
  assert.match(warns[0], /小红书/);
  assert.match(warns[1], /MetadataUnavailable/);

  assert.equal(isDurationMatch(62, 60), true);
  assert.equal(isDurationMatch(120, 60), false);
  assert.equal(calcUploadTimeoutMs(0, 120_000, 360_000), 120_000);
  assert.ok(calcUploadTimeoutMs(200 * 1024 * 1024, 120_000, 360_000) > 250_000);
});

test('media_hygiene: keepalive detection, mute/restore without altering volume, and unmuted popup spawn', async () => {
  assert.equal(isKeepaliveSpaceName('微信视频号保活'), true);
  assert.equal(isKeepaliveSpaceName('channels-keepalive'), true);
  assert.equal(isKeepaliveSpaceName('episode-12-publish'), false);

  const mediaEls = [
    { tagName: 'VIDEO', muted: false, paused: false, volume: 0.75, pause() { this.paused = true; } },
    { tagName: 'AUDIO', muted: false, paused: false, volume: 0.5, pause() { this.paused = true; } },
  ];
  const fakePage = {
    async evaluate(fn) {
      const prevDoc = globalThis.document;
      globalThis.document = {
        querySelectorAll(sel) {
          if (sel === 'video, audio') return mediaEls;
          return [];
        },
        querySelector() {
          return null;
        },
      };
      try {
        return fn();
      } finally {
        globalThis.document = prevDoc;
      }
    },
  };

  const mutedCount = await muteAndPauseMedia(fakePage);
  assert.equal(mutedCount, 2);
  assert.equal(mediaEls[0].muted, true);
  assert.equal(mediaEls[0].paused, true);
  assert.equal(mediaEls[0].volume, 0.75);

  const restored = await restoreMediaPausedUnmuted(fakePage);
  assert.equal(restored.length, 2);
  assert.equal(mediaEls[0].muted, false);
  assert.equal(mediaEls[0].paused, true);
  assert.equal(mediaEls[0].volume, 0.75);

  // spawnUnmutedPage uses popup when available, falls back to task.newPage otherwise
  const popupPage = { label: 'p2' };
  const spawned = await spawnUnmutedPage(
    { newPage: async () => ({ label: 'fallback' }) },
    {
      evaluate: async () => true,
      goto: async () => {},
      waitForEvent: async () => popupPage,
      click: async () => {},
    },
  );
  assert.equal(spawned, popupPage);

  const fallbackPage = { label: 'fallback' };
  const fb = await spawnUnmutedPage({ newPage: async () => fallbackPage }, {});
  assert.equal(fb, fallbackPage);
});

test('pipeline_scheduler: fast-first fill, cooldown verify interleaving, wakeup, and fault isolation', async () => {
  let clock = 0;
  const events = [];
  let wakeups = 0;

  const res = await runReadyFirstPipeline({
    platforms: ['xiaohongshu', 'douyin', 'weixin_channels', 'x'],
    injectResults: {
      xiaohongshu: { status: 'injected' },
      douyin: { status: 'injected' },
      weixin_channels: { status: 'injected' },
      x: { status: 'needs_user_handoff', reason: 'not logged in' },
    },
    verifyEnabled: true,
    pollIntervalMs: 2000,
    verifyCooldownMs: 3000,
    wakeupIntervalMs: 4000,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    probeUploadReady: async (key) => {
      // douyin finishes immediately (t>=0), xiaohongshu at t>=2000, weixin_channels needs wakeup then finishes at t>=12000
      if (key === 'douyin') return { ready: true, reason: 'douyin_upload_done' };
      if (key === 'xiaohongshu') return clock >= 2000 ? { ready: true, reason: 'xhs_upload_done' } : { ready: false, activelyUploading: true };
      if (key === 'weixin_channels') {
        if (clock >= 12000) return { ready: true, reason: 'wechat_unlocked' };
        return { ready: false, needsWakeup: true };
      }
      return { ready: false };
    },
    fillAndSave: async (key) => {
      clock += 1000;
      return { status: 'ok', key };
    },
    verify: async (key) => {
      clock += 500;
      return { status: 'ok', key };
    },
    wakeUpPage: async () => {
      wakeups++;
      clock += 1000;
    },
    onEvent: (ev) => events.push(`${ev.platform}:${ev.event}`),
  });

  // x failed at inject and was isolated without blocking others
  assert.equal(res.fillResults.x.status, 'needs_user_handoff');
  assert.equal(res.verifyResults.douyin.status, 'ok');
  assert.equal(res.verifyResults.xiaohongshu.status, 'ok');
  assert.equal(res.verifyResults.weixin_channels.status, 'ok');
  // douyin started fill before xiaohongshu even though xiaohongshu has higher static priority
  assert.ok(events.indexOf('douyin:fill_start') < events.indexOf('xiaohongshu:fill_start'));
  // douyin verified while weixin_channels was still uploading
  assert.ok(events.indexOf('douyin:verify_ok') < events.indexOf('weixin_channels:fill_start'));
  assert.ok(wakeups >= 1);
});

test('CLI: runtime/run.mjs --preflight validates multi-platform titles and schedules without Ego', () => {
  const okRun = spawnSync(
    process.execPath,
    [
      path.join(ROOT, 'runtime', 'run.mjs'),
      '--preflight',
      '--platforms', 'xiaohongshu,douyin,bilibili',
      '--title', '一纸成灯AI',
      '--schedule-time', '2099-06-15 20:05',
      '--skip-window-check',
    ],
    { encoding: 'utf8', timeout: 10_000 },
  );
  assert.equal(okRun.status, 0, okRun.stderr);
  const okJson = JSON.parse(okRun.stdout);
  assert.equal(okJson.ok, true);
  assert.equal(okJson.titleMetrics.xiaohongshu.length, 5);

  const badRun = spawnSync(
    process.execPath,
    [
      path.join(ROOT, 'runtime', 'run.mjs'),
      '--preflight',
      '--platforms', 'bilibili',
      '--title', '短标题',
      '--schedule-time', '2099-06-15 20:03',
      '--skip-window-check',
    ],
    { encoding: 'utf8', timeout: 10_000 },
  );
  assert.equal(badRun.status, 2);
  const badJson = JSON.parse(badRun.stdout);
  assert.equal(badJson.ok, false);
  assert.ok(badJson.errors.some((e) => e.includes('5 分钟')));
});

test('preflight: runPreflight catches invalid image formats (gif) cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-preflight-'));
  try {
    const gifPath = path.join(tmpDir, 'anim.gif');
    fs.writeFileSync(gifPath, 'GIF89a');
    const res = runPreflight({
      platform: 'douyin',
      title: '图文测试',
      images: [gifPath],
    });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes('gif')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('fingerprint_guard: zero static anti-pattern violations after absorbing all social upgrades', () => {
  const scan = scanCodebaseAntiPatterns(path.join(ROOT, 'runtime'));
  assert.equal(
    scan.violationCount,
    0,
    `Expected 0 static anti-pattern violations, found:\n${JSON.stringify(scan.violations, null, 2)}`,
  );
});
