import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  HUMAN_PRESETS,
  resolveHumanConfig,
  randLognormal,
  bezier,
  planStroke,
  notchPxFor,
  gapFactor,
  keyGap,
  splitHumanPhrases,
  createHumanSession,
} from '../runtime/lib/human_ego.mjs';
import {
  evaluateFingerprintSignals,
  runRuntimeFingerprintProbe,
  createTelemetryReporter,
  formatHumanRiskCard,
  parseReportFromOutput,
  scanCodebaseAntiPatterns,
  REPORT_PREFIX,
} from '../runtime/lib/fingerprint_guard.mjs';
import {
  sanitizeSpaceName,
  enablePageFocusEmulation,
  disablePageFocusEmulation,
  isPageFocusEmulated,
  ensureDesktopViewport,
  clearDesktopViewportOverride,
  isPageViewportEmulated,
  getPageViewportEmulationInfo,
  finalizePublishTab,
} from '../runtime/lib/space_manager.mjs';
import {
  readImageDimensions,
  toChannelsShortTitle,
  parseScheduleTime,
  matchesScheduleTime,
  analyzeCaptionHashtagState,
  isDouyinPublishEditorUrl,
  createUploadWatchdog,
  pickBestFileInputIndex,
  scoreHotspotRelevance,
} from '../runtime/lib/ego_dom.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const RUNTIME_DIR = path.join(ROOT, 'runtime');

test('human_ego: cubic Bezier endpoints, Fitts stroke planning, and platform wheel notches', () => {
  const p0 = { x: 100, y: 120 };
  const p3 = { x: 640, y: 420 };
  const start = bezier(p0, { x: 200, y: 200 }, { x: 500, y: 300 }, p3, 0);
  const end = bezier(p0, { x: 200, y: 200 }, { x: 500, y: 300 }, p3, 1);
  assert.deepEqual(start, p0);
  assert.deepEqual(end, p3);

  const cfg = resolveHumanConfig('default');
  const stroke = planStroke(100, 120, 640, 420, cfg);
  assert.ok(stroke.length >= cfg.mouse_min_steps, `expected >= ${cfg.mouse_min_steps} points, got ${stroke.length}`);
  assert.ok(stroke.length <= cfg.mouse_max_steps, `expected <= ${cfg.mouse_max_steps} points, got ${stroke.length}`);
  const last = stroke[stroke.length - 1];
  assert.equal(last[0], 640);
  assert.equal(last[1], 420);
  for (const [, , dt] of stroke) {
    assert.ok(dt >= 8);
  }

  assert.equal(notchPxFor('Win32', cfg), 100);
  assert.equal(notchPxFor('MacIntel', cfg), 40);
  assert.equal(notchPxFor('Linux x86_64', cfg), 120);
});

test('human_ego: CHI 2018 keystroke dynamics and Chinese phrase splitting', () => {
  assert.ok(gapFactor('f', 'j') < gapFactor('f', 'g'), 'alternating hands should be faster than same hand');
  assert.ok(gapFactor(' ', 'a') > 1.2, 'word-start after space should be slower');

  const careful = resolveHumanConfig('careful');
  assert.ok(careful.typing_delay > HUMAN_PRESETS.default.typing_delay);
  const g = keyGap(careful, 'a', 'k');
  assert.ok(g >= 18);
  assert.ok(randLognormal(100, 0.3) > 0);

  const phrases = splitHumanPhrases('为什么食品生产日期总像在玩捉迷藏？我们实测了十款零食！', { min: 3, max: 8 });
  assert.ok(phrases.length >= 3);
  assert.equal(phrases.join(''), '为什么食品生产日期总像在玩捉迷藏？我们实测了十款零食！');
});

test('fingerprint_guard: evaluates CRITICAL/HIGH/MEDIUM signals and enforces CRITICAL circuit breaker', () => {
  const cleanEval = evaluateFingerprintSignals(
    {
      webdriver: false,
      cdpConsoleLeak: false,
      automationGlobals: [],
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/142.0.0.0 Safari/537.36',
      headlessUa: false,
      uaBrandMismatch: false,
      hasChromeObject: true,
      pluginsLength: 5,
      visibilityState: 'visible',
      hasFocus: true,
      outerWidth: 1440,
      outerHeight: 900,
      innerWidth: 1424,
      innerHeight: 820,
      noTaskbar: false,
      platform: 'Win32',
      languages: ['zh-CN', 'zh', 'en'],
      timezone: 'Asia/Shanghai',
      hardwareConcurrency: 16,
      webglRenderer: 'ANGLE (NVIDIA GeForce RTX 5070 Ti Direct3D11 vs_5_0 ps_5_0)',
      scrollbarWidth: 15,
    },
    { platform: 'douyin', env: {} },
  );
  assert.equal(cleanEval.status, 'clean');
  assert.equal(cleanEval.findings.length, 0);

  const badEval = evaluateFingerprintSignals(
    {
      webdriver: true,
      cdpConsoleLeak: true,
      automationGlobals: ['window.__pwInitScripts'],
      visibilityState: 'hidden',
      hasFocus: false,
      webglRenderer: 'Google SwiftShader',
      languages: ['en-US'],
      timezone: 'America/Los_Angeles',
    },
    { platform: 'douyin', env: { HTTPS_PROXY: 'http://127.0.0.1:7890' } },
  );
  assert.equal(badEval.status, 'critical');
  assert.equal(badEval.criticalCount, 3);
  const codes = new Set(badEval.findings.map((f) => f.code));
  assert.ok(codes.has('WEBDRIVER_TRUE'));
  assert.ok(codes.has('CDP_CONSOLE_LEAK'));
  assert.ok(codes.has('AUTOMATION_GLOBALS'));
  assert.ok(codes.has('WINDOW_NOT_VISIBLE'));
  assert.ok(codes.has('SOFTWARE_WEBGL_RENDERER'));
  assert.ok(codes.has('LOCALE_PLATFORM_MISMATCH'));
  assert.ok(codes.has('CN_PLATFORM_PROXY_ENV'));

  // TelemetryReporter blocks CRITICAL by default unless allowRisk=true
  const rep = createTelemetryReporter({
    platform: 'douyin',
    mode: 'ready',
    spaceId: 7,
    spaceName: 'publish-demo',
    pageLabel: 'p1',
  });
  rep.setFingerprintAudit(badEval);
  assert.throws(() => rep.assertSafeToProceed({ allowRisk: false }), /FINGERPRINT_CRITICAL_BLOCKED/);
  assert.equal(rep.assertSafeToProceed({ allowRisk: true }), true);

  // Fallback recording + report parsing + resultFile output
  rep.recordFallback({
    code: 'FALLBACK_DOM_CLICK',
    severity: 'high',
    step: 'test_step',
    message: 'mock fallback',
    recommendation: 'keep visible',
  });
  const tmpFile = path.join(os.tmpdir(), `cp-report-test-${Date.now()}.json`);
  try {
    const report = rep.emitReport({ status: 'ready_open', url: 'https://example.com', resultFile: tmpFile });
    assert.equal(report.behavioralFallbacks.length, 1);
    assert.ok(fs.existsSync(tmpFile));
    const card = formatHumanRiskCard(report);
    assert.match(card, /指纹与风控主动提示/);
    assert.match(card, /CDP_CONSOLE_LEAK/);
    assert.match(card, /FALLBACK_DOM_CLICK/);
    const parsed = parseReportFromOutput(`some log\n${REPORT_PREFIX}${JSON.stringify(report)}\n`);
    assert.equal(parsed.spaceId, 7);
    assert.equal(parsed.fingerprintAudit.criticalCount, 3);
  } finally {
    try {
      fs.unlinkSync(tmpFile);
    } catch {
      /* ignore */
    }
  }
});

test('space_manager: sanitizeSpaceName normalizes whitespace and enforces length bound', () => {
  assert.equal(sanitizeSpaceName('  publish-2026\n_demo  '), 'publish-2026 _demo');
  assert.equal(sanitizeSpaceName('', 'fallback-x'), 'fallback-x');
  assert.equal(sanitizeSpaceName('a'.repeat(120)).length, 64);
});

test('space_manager: non-intrusive CDP focus emulation enables on visible tab, skips hidden tab, and cleans up on finalize', async () => {
  // 1. Visible unfocused tab -> enables Emulation.setFocusEmulationEnabled(true) & restores on finalize
  const calls = [];
  let emulated = false;
  const visiblePage = {
    label: 'p1',
    async evaluate(fn) {
      const src = String(fn);
      if (src.includes('visibilityState')) return { visibilityState: 'visible', hasFocus: emulated };
      return emulated;
    },
    async cdp(method, params) {
      calls.push([method, params]);
      if (method === 'Emulation.setFocusEmulationEnabled') emulated = Boolean(params?.enabled);
    },
  };

  const res = await enablePageFocusEmulation(visiblePage);
  assert.equal(res.enabled, true);
  assert.equal(res.beforeHasFocus, false);
  assert.equal(res.hasFocus, true);
  assert.equal(isPageFocusEmulated(visiblePage), true);
  assert.deepEqual(calls, [['Emulation.setFocusEmulationEnabled', { enabled: true }]]);

  let finishedOpts = null;
  const fakeTask = {
    spaceId: 42,
    async finish(opts) {
      finishedOpts = opts;
    },
  };
  await finalizePublishTab({ task: fakeTask, page: visiblePage, keepCurrent: true });
  assert.equal(isPageFocusEmulated(visiblePage), false);
  assert.deepEqual(calls, [
    ['Emulation.setFocusEmulationEnabled', { enabled: true }],
    ['Emulation.setFocusEmulationEnabled', { enabled: false }],
  ]);
  assert.deepEqual(finishedOpts, { keep: 'all' });

  // 2. Hidden / minimized tab -> MUST NOT fake focus (avoids hidden + hasFocus=true contradiction)
  const hiddenCalls = [];
  const hiddenPage = {
    async evaluate() {
      return { visibilityState: 'hidden', hasFocus: false };
    },
    async cdp(method, params) {
      hiddenCalls.push([method, params]);
    },
  };
  const hiddenRes = await enablePageFocusEmulation(hiddenPage);
  assert.equal(hiddenRes.enabled, false);
  assert.equal(hiddenRes.reason, 'not_visible');
  assert.equal(hiddenCalls.length, 0);
  assert.equal(isPageFocusEmulated(hiddenPage), false);

  // 3. Unreadable chrome:// page -> skips cleanly without throwing
  const restrictedPage = {
    async evaluate() {
      throw new Error('Cannot access chrome:// URL');
    },
    async cdp() {
      throw new Error('should not be called');
    },
  };
  const restrictedRes = await enablePageFocusEmulation(restrictedPage);
  assert.equal(restrictedRes.enabled, false);
  assert.equal(restrictedRes.reason, 'probe_failed');

  // 4. CDP error -> degrades gracefully
  const cdpFailPage = {
    async evaluate() {
      return { visibilityState: 'visible', hasFocus: false };
    },
    async cdp() {
      throw new Error('CDP unsupported');
    },
  };
  const failRes = await enablePageFocusEmulation(cdpFailPage);
  assert.equal(failRes.enabled, false);
  assert.equal(failRes.reason, 'cdp_error');
  assert.equal(await disablePageFocusEmulation(cdpFailPage), false);
});

test('fingerprint_guard: runRuntimeFingerprintProbe eliminates WINDOW_UNFOCUSED via CDP focus emulation on visible tabs', async () => {
  let emulated = false;
  const cdpCalls = [];
  const mockPage = {
    async evaluate(fn) {
      const src = String(fn);
      // Full fingerprint probe
      if (src.includes('cdpConsoleLeak')) {
        return {
          url: 'https://creator.douyin.com/creator-micro/content/upload',
          webdriver: false,
          cdpConsoleLeak: false,
          automationGlobals: [],
          userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/142.0.0.0 Safari/537.36',
          headlessUa: false,
          uaBrandMismatch: false,
          hasChromeObject: true,
          pluginsLength: 5,
          visibilityState: 'visible',
          hasFocus: emulated,
          outerWidth: 1440,
          outerHeight: 900,
          innerWidth: 1424,
          innerHeight: 820,
          noTaskbar: false,
          platform: 'Win32',
          languages: ['zh-CN', 'zh', 'en'],
          timezone: 'Asia/Shanghai',
          hardwareConcurrency: 16,
          webglRenderer: 'ANGLE (NVIDIA GeForce RTX 5070 Ti Direct3D11 vs_5_0 ps_5_0)',
          scrollbarWidth: 15,
        };
      }
      if (src.includes('visibilityState')) return { visibilityState: 'visible', hasFocus: emulated };
      return emulated;
    },
    async cdp(method, params) {
      cdpCalls.push([method, params]);
      if (method === 'Emulation.setFocusEmulationEnabled') emulated = Boolean(params?.enabled);
    },
  };

  const probe = await runRuntimeFingerprintProbe(mockPage, { platform: 'douyin', profileId: 'Profile 7' });
  assert.equal(probe.status, 'clean');
  assert.equal(probe.findings.length, 0);
  assert.equal(probe.signals.hasFocus, true);
  assert.equal(probe.signals.focusEmulated, true);
  assert.deepEqual(cdpCalls, [['Emulation.setFocusEmulationEnabled', { enabled: true }]]);
  assert.equal(await disablePageFocusEmulation(mockPage), true);
});

test('ego_dom: toChannelsShortTitle enforces WeChat Channels allowed symbol whitelist and 16-char cap', () => {
  // Exact regression from Issue #3
  assert.equal(toChannelsShortTitle('小鱼干失踪案｜妈妈抓现行秒破防'), '小鱼干失踪案 妈妈抓现行秒破防');
  // Allowed whitelist symbols preserved: 《》 "" '' “” ‘’ : ： + ? ？ % ℃
  assert.equal(toChannelsShortTitle('《猫》:"测"+100%？37℃'), '《猫》:"测"+100%？37℃');
  assert.equal(toChannelsShortTitle('“真”的‘行’吗?5＋5％'), '“真”的‘行’吗?5+5%');
  // Disallowed symbols replaced with single collapsed spaces
  assert.equal(toChannelsShortTitle('【爆】太震惊了！实测—拆解|绝了'), '爆 太震惊了 实测 拆解 绝了');
  // 16-char cap trims trailing colon/whitespace cleanly
  assert.equal(toChannelsShortTitle('一二三四五六七八九十一二三四五：后面超长了'), '一二三四五六七八九十一二三四五');
  assert.equal(Array.from(toChannelsShortTitle('小鱼干失踪案｜妈妈抓现行秒破防，太好笑了！')).length <= 16, true);
});

test('ego_dom: readImageDimensions detects PNG vertical and horizontal orientation without external deps', () => {
  const mkPngHeader = (w, h) => {
    const b = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
    b.writeUInt32BE(13, 8);
    b.write('IHDR', 12, 'ascii');
    b.writeUInt32BE(w, 16);
    b.writeUInt32BE(h, 20);
    return b;
  };
  const vPath = path.join(os.tmpdir(), `cp-dim-v-${Date.now()}.png`);
  const hPath = path.join(os.tmpdir(), `cp-dim-h-${Date.now()}.png`);
  try {
    fs.writeFileSync(vPath, mkPngHeader(1080, 1440));
    fs.writeFileSync(hPath, mkPngHeader(1920, 1080));
    assert.deepEqual(readImageDimensions(vPath), { width: 1080, height: 1440, orientation: 'vertical' });
    assert.deepEqual(readImageDimensions(hPath), { width: 1920, height: 1080, orientation: 'horizontal' });
  } finally {
    try { fs.unlinkSync(vPath); } catch {}
    try { fs.unlinkSync(hPath); } catch {}
  }
});

test('space_manager: ensureDesktopViewport rescues narrow display-sleep viewport and clears override on finalize', async () => {
  // 1. Already meets desktop floor -> native no-op
  const nativeCalls = [];
  const nativePage = {
    async evaluate() {
      return { innerWidth: 1440, innerHeight: 900, outerWidth: 1456, outerHeight: 980, devicePixelRatio: 1, visibilityState: 'visible' };
    },
    async cdp(method, params) {
      nativeCalls.push([method, params]);
    },
  };
  const nativeRes = await ensureDesktopViewport(nativePage, { settleMs: 0 });
  assert.equal(nativeRes.ok, true);
  assert.equal(nativeRes.method, 'native');
  assert.equal(nativeRes.rescued, false);
  assert.equal(nativeCalls.length, 0);

  // 2. Narrow 569x325 rescued by Browser.setWindowBounds
  let winW = 569;
  let winH = 325;
  const boundsCalls = [];
  const boundsPage = {
    async evaluate() {
      return { innerWidth: winW, innerHeight: winH, outerWidth: winW + 16, outerHeight: winH + 80, devicePixelRatio: 1, visibilityState: 'visible' };
    },
    async cdp(method, params) {
      boundsCalls.push([method, params]);
      if (method === 'Browser.getWindowForTarget') {
        return { windowId: 11, bounds: { width: winW + 16, height: winH + 80, windowState: 'normal' } };
      }
      if (method === 'Browser.setWindowBounds') {
        winW = params.bounds.width;
        winH = params.bounds.height;
      }
    },
  };
  const boundsRes = await ensureDesktopViewport(boundsPage, { settleMs: 0 });
  assert.equal(boundsRes.ok, true);
  assert.equal(boundsRes.method, 'window_bounds');
  assert.equal(boundsRes.rescued, true);
  assert.equal(boundsRes.before.innerWidth, 569);
  assert.equal(boundsRes.after.innerWidth, 1440);
  assert.equal(isPageViewportEmulated(boundsPage), false);
  assert.equal(boundsCalls.some(([m]) => m === 'Emulation.setDeviceMetricsOverride'), false);

  // 3. OS/display-sleep clamped 569x325 -> falls back to Emulation.setDeviceMetricsOverride & clears in finalizePublishTab
  let emulatedSize = null;
  const clampedCalls = [];
  const clampedPage = {
    label: 'p1',
    async evaluate() {
      return {
        innerWidth: emulatedSize ? emulatedSize.width : 569,
        innerHeight: emulatedSize ? emulatedSize.height : 325,
        outerWidth: 585,
        outerHeight: 405,
        devicePixelRatio: 1.5,
        visibilityState: 'visible',
      };
    },
    async cdp(method, params) {
      clampedCalls.push([method, params]);
      if (method === 'Browser.getWindowForTarget') {
        return { windowId: 12, bounds: { width: 585, height: 405, windowState: 'normal' } };
      }
      if (method === 'Emulation.setDeviceMetricsOverride') {
        emulatedSize = { width: params.width, height: params.height };
      }
      if (method === 'Emulation.clearDeviceMetricsOverride') {
        emulatedSize = null;
      }
    },
  };
  const clampedRes = await ensureDesktopViewport(clampedPage, { settleMs: 0 });
  assert.equal(clampedRes.ok, true);
  assert.equal(clampedRes.method, 'device_metrics_override');
  assert.equal(clampedRes.rescued, true);
  assert.equal(isPageViewportEmulated(clampedPage), true);
  assert.equal(getPageViewportEmulationInfo(clampedPage)?.before?.innerWidth, 569);
  const overrideCall = clampedCalls.find(([m]) => m === 'Emulation.setDeviceMetricsOverride');
  assert.deepEqual(overrideCall, [
    'Emulation.setDeviceMetricsOverride',
    { width: 1440, height: 900, deviceScaleFactor: 1.5, mobile: false },
  ]);

  let finalized = false;
  await finalizePublishTab({
    task: {
      spaceId: 99,
      async finish() {
        finalized = true;
      },
    },
    page: clampedPage,
    keepCurrent: true,
  });
  assert.equal(finalized, true);
  assert.equal(isPageViewportEmulated(clampedPage), false);
  assert.equal(clampedCalls.some(([m]) => m === 'Emulation.clearDeviceMetricsOverride'), true);

  // 4. CDP error degrades gracefully
  const failPage = {
    async evaluate() {
      return { innerWidth: 569, innerHeight: 325, outerWidth: 585, outerHeight: 405, devicePixelRatio: 1, visibilityState: 'visible' };
    },
    async cdp() {
      throw new Error('CDP offline');
    },
  };
  const failRes = await ensureDesktopViewport(failPage, { settleMs: 0 });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.method, 'cdp_error');
  assert.equal(await clearDesktopViewportOverride(failPage), false);
});

test('fingerprint_guard: flags NARROW_VIEWPORT/VIEWPORT_OVERRIDE_ACTIVE and rescues narrow 569x325 tab in probe', async () => {
  const baseSignals = {
    webdriver: false,
    cdpConsoleLeak: false,
    automationGlobals: [],
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/142.0.0.0 Safari/537.36',
    headlessUa: false,
    uaBrandMismatch: false,
    hasChromeObject: true,
    pluginsLength: 5,
    visibilityState: 'visible',
    hasFocus: true,
    outerWidth: 585,
    outerHeight: 405,
    innerWidth: 569,
    innerHeight: 325,
    noTaskbar: false,
    platform: 'Win32',
    languages: ['zh-CN', 'zh', 'en'],
    timezone: 'Asia/Shanghai',
    hardwareConcurrency: 16,
    webglRenderer: 'ANGLE (NVIDIA GeForce RTX 5070 Ti Direct3D11 vs_5_0 ps_5_0)',
    scrollbarWidth: 15,
  };

  const narrowEval = evaluateFingerprintSignals(baseSignals, { platform: 'xiaohongshu', env: {} });
  const narrowFinding = narrowEval.findings.find((f) => f.code === 'NARROW_VIEWPORT');
  assert.ok(narrowFinding, 'expected NARROW_VIEWPORT finding on 569x325');
  assert.equal(narrowFinding.severity, 'medium');
  assert.equal(narrowEval.findings.some((f) => f.code === 'ABNORMAL_WINDOW_SIZE'), false);

  // Probe on an OS-clamped 569x325 tab automatically applies device metrics override and emits VIEWPORT_OVERRIDE_ACTIVE
  let emulatedSize = null;
  const cdpCalls = [];
  const mockPage = {
    async evaluate(fn) {
      const src = String(fn);
      const iw = emulatedSize ? emulatedSize.width : 569;
      const ih = emulatedSize ? emulatedSize.height : 325;
      if (src.includes('cdpConsoleLeak')) {
        return { ...baseSignals, url: 'https://creator.xiaohongshu.com/publish/publish', innerWidth: iw, innerHeight: ih };
      }
      return { innerWidth: iw, innerHeight: ih, outerWidth: 585, outerHeight: 405, devicePixelRatio: 1, visibilityState: 'visible' };
    },
    async cdp(method, params) {
      cdpCalls.push([method, params]);
      if (method === 'Browser.getWindowForTarget') {
        return { windowId: 22, bounds: { width: 585, height: 405, windowState: 'normal' } };
      }
      if (method === 'Emulation.setDeviceMetricsOverride') {
        emulatedSize = { width: params.width, height: params.height };
      }
      if (method === 'Emulation.clearDeviceMetricsOverride') {
        emulatedSize = null;
      }
    },
  };

  const probe = await runRuntimeFingerprintProbe(mockPage, { platform: 'xiaohongshu', profileId: 'Profile 7' });
  assert.equal(probe.signals.innerWidth, 1440);
  assert.equal(probe.signals.innerHeight, 900);
  assert.equal(probe.signals.viewportRescued, true);
  assert.equal(probe.signals.viewportOverrideUsed, true);
  assert.equal(probe.signals.viewportBefore?.innerWidth, 569);
  assert.equal(probe.findings.some((f) => f.code === 'NARROW_VIEWPORT'), false);
  const overrideFinding = probe.findings.find((f) => f.code === 'VIEWPORT_OVERRIDE_ACTIVE');
  assert.ok(overrideFinding, 'expected VIEWPORT_OVERRIDE_ACTIVE low finding');
  assert.equal(overrideFinding.severity, 'low');
  assert.equal(await clearDesktopViewportOverride(mockPage), true);
  assert.equal(cdpCalls.some(([m]) => m === 'Emulation.clearDeviceMetricsOverride'), true);
});

test('ego_dom: matchesScheduleTime strictly verifies read-back time and rejects Issue #5 mismatch', () => {
  const expected = parseScheduleTime('2026-12-04 11:00');
  assert.ok(expected);

  assert.deepEqual(matchesScheduleTime('2026-12-04 11:00', expected), {
    matched: true,
    actualNormalized: '2026-12-04 11:00',
    expectedNormalized: '2026-12-04 11:00',
  });
  assert.equal(matchesScheduleTime('2026/12/4 11:00:00', expected).matched, true);
  assert.equal(matchesScheduleTime('2026年12月4日 11:00', '2026-12-04 11:00').matched, true);

  // Exact Issue #5 regression: UI showed 03:42 while target was 11:00
  const mismatch = matchesScheduleTime('2026-12-04 03:42', expected);
  assert.equal(mismatch.matched, false);
  assert.equal(mismatch.actualNormalized, '2026-12-04 03:42');
  assert.equal(mismatch.expectedNormalized, '2026-12-04 11:00');

  assert.equal(matchesScheduleTime('', expected).matched, false);
  assert.equal(matchesScheduleTime('请选择日期和时间', expected).matched, false);
  assert.equal(matchesScheduleTime('2026-12-04 11:00', null).matched, false);
});

test('ego_dom: analyzeCaptionHashtagState prevents Douyin hashtag gluing and handles zero-width chars', () => {
  assert.deepEqual(analyzeCaptionHashtagState('', '猫咪日常'), {
    endsWithWhitespace: true,
    endsWithHashTrigger: false,
    hasStandaloneTopic: false,
  });

  // Exact Issue #5 regression: glued hashtag `#UU与nn生活日记洗澡警报大逃亡` must NOT pass as standalone `#洗澡警报大逃亡`
  const glued = analyzeCaptionHashtagState('正文文案\n#UU与nn生活日记洗澡警报大逃亡', '洗澡警报大逃亡');
  assert.equal(glued.hasStandaloneTopic, false);
  assert.equal(glued.endsWithWhitespace, false);
  assert.equal(glued.endsWithHashTrigger, false);

  const separated = analyzeCaptionHashtagState('正文文案\n#UU与nn生活日记 #洗澡警报大逃亡 ', '洗澡警报大逃亡');
  assert.equal(separated.hasStandaloneTopic, true);
  assert.equal(separated.endsWithWhitespace, true);

  // `#添加话题` button injected `#` with Draft.js zero-width space
  const triggered = analyzeCaptionHashtagState('正文文案\n#UU与nn生活日记 #\u200b', '洗澡警报大逃亡');
  assert.equal(triggered.endsWithHashTrigger, true);

  // `#添加话题` failed to inject `#` -> caller knows to type `#` explicitly
  const noTrigger = analyzeCaptionHashtagState('正文文案\n#UU与nn生活日记 ', '洗澡警报大逃亡');
  assert.equal(noTrigger.endsWithHashTrigger, false);
  assert.equal(noTrigger.endsWithWhitespace, true);
});

test('ego_dom: isDouyinPublishEditorUrl blocks /content/manage drift and allows publish editor URLs', () => {
  assert.equal(
    isDouyinPublishEditorUrl('https://creator.douyin.com/creator-micro/content/post/video?enter_from=publish_page'),
    true,
  );
  assert.equal(isDouyinPublishEditorUrl('https://creator.douyin.com/creator-micro/content/publish'), true);
  assert.equal(isDouyinPublishEditorUrl('https://creator.douyin.com/creator-micro/content/upload'), true);

  // Exact Issue #5 regression: autoHotspot drifted to /content/manage
  assert.equal(isDouyinPublishEditorUrl('https://creator.douyin.com/creator-micro/content/manage'), false);
  assert.equal(isDouyinPublishEditorUrl('https://creator.douyin.com/creator-micro/home'), false);
  assert.equal(isDouyinPublishEditorUrl('https://www.douyin.com/creator-micro/content/post/video'), false);
  assert.equal(isDouyinPublishEditorUrl(''), false);
});

test('ego_dom: createUploadWatchdog renews active large-video upload, catches stalls, and enforces maxTotalTimeoutMs', () => {
  let now = 1_000_000;
  const wd = createUploadWatchdog({
    baseTimeoutMs: 480_000,
    stallTimeoutMs: 240_000,
    maxTotalTimeoutMs: 1_800_000,
    nowFn: () => now,
  });

  // Steady progress through 780s (well beyond old 480s hard timeout for 494MB 2K upload)
  now += 200_000;
  let st = wd.update({ uploading: true, progressKey: 'uploading|32%' });
  assert.equal(st.expired, false);
  assert.equal(st.stalled, false);

  now += 200_000; // elapsed=400s -> deadline extends to 640s
  st = wd.update({ uploading: true, progressKey: 'uploading|64%' });
  assert.equal(st.expired, false);
  assert.equal(st.renewed, true);

  now += 200_000; // elapsed=600s (> 480s!) -> still alive and renews to 840s
  st = wd.update({ uploading: true, progressKey: 'uploading|88%' });
  assert.equal(st.expired, false);
  assert.equal(st.renewed, true);

  // Progress freezes at 88% for 240s (past baseTimeoutMs=480s!) -> detected as stalled
  now += 240_000;
  st = wd.update({ uploading: true, progressKey: 'uploading|88%' });
  assert.equal(st.stalled, true);
  assert.equal(st.expired, true);

  // Indeterminate upload/transcode (progressKey === null) MUST honor full baseTimeoutMs and NEVER false-stall at 240s
  let nowInd = 3_000_000;
  const wdInd = createUploadWatchdog({
    baseTimeoutMs: 1_200_000,
    stallTimeoutMs: 240_000,
    maxTotalTimeoutMs: 1_800_000,
    nowFn: () => nowInd,
  });
  nowInd += 300_000; // 300s > 240s stallTimeoutMs, still < 1200s baseTimeoutMs
  let indSt = wdInd.update({ uploading: true, progressKey: null });
  assert.equal(indSt.stalled, false);
  assert.equal(indSt.expired, false);
  // Even after seeing initial 99%, switching to indeterminate transcode (null) or staying < baseTimeoutMs must not cut short baseTimeoutMs
  indSt = wdInd.update({ uploading: true, progressKey: '99%' });
  nowInd += 300_000; // elapsed = 600s < 1200s
  indSt = wdInd.update({ uploading: true, progressKey: null });
  assert.equal(indSt.stalled, false);
  assert.equal(indSt.expired, false);
  nowInd += 600_000; // elapsed = 1200s == baseTimeoutMs
  indSt = wdInd.update({ uploading: true, progressKey: null });
  assert.equal(indSt.expired, true);
  assert.equal(indSt.stalled, false);

  // Separate watchdog verifying maxTotalTimeoutMs hard ceiling even with continuous progress
  let now2 = 5_000_000;
  const wdHard = createUploadWatchdog({
    baseTimeoutMs: 600_000,
    stallTimeoutMs: 240_000,
    maxTotalTimeoutMs: 1_200_000,
    nowFn: () => now2,
  });
  for (let i = 1; i <= 5; i++) {
    now2 += 200_000;
    const step = wdHard.update({ uploading: true, progressKey: `uploading|${i * 15}%` });
    assert.equal(step.expired, false);
  }
  now2 += 200_000; // elapsed = 1_200_000 == maxTotalTimeoutMs
  const finalStep = wdHard.update({ uploading: true, progressKey: 'uploading|99%' });
  assert.equal(finalStep.hardExpired, true);
  assert.equal(finalStep.expired, true);
});

test('human_ego: pickBestFileInputIndex and attachFiles disambiguate 1 visible + 1 hidden file inputs without ElementResolutionError', async () => {
  assert.equal(
    pickBestFileInputIndex([
      { index: 0, visible: false, parentVisible: false, disabled: false },
      { index: 1, visible: true, parentVisible: true, disabled: false },
    ]),
    1,
  );
  assert.equal(
    pickBestFileInputIndex([
      { index: 0, visible: false, parentVisible: false, disabled: false },
      { index: 1, visible: false, parentVisible: true, disabled: false },
    ]),
    1,
  );
  assert.equal(
    pickBestFileInputIndex([
      { index: 0, visible: true, parentVisible: true, disabled: true },
      { index: 1, visible: false, parentVisible: true, disabled: false },
    ]),
    1,
  );

  // 1) Page with locator(): disambiguates 2 matched inputs (1 hidden, 1 visible) via .nth(1) without calling trigger click
  const locatorCalls = [];
  let triggerCalled = false;
  const pageWithLocator = {
    async evaluate() {
      return {
        root: 'document',
        matches: [
          { index: 0, visible: false, parentVisible: false, disabled: false },
          { index: 1, visible: true, parentVisible: true, disabled: false },
        ],
      };
    },
    locator(sel) {
      return {
        nth(idx) {
          return {
            async setInputFiles(payload) {
              locatorCalls.push({ sel, idx, payload });
            },
          };
        },
      };
    },
    async setInputFiles() {
      throw new Error('ElementResolutionError: strict mode violation: resolved to 2 elements');
    },
  };
  const human1 = createHumanSession(pageWithLocator, { overrides: { pause_scale: 0 } });
  const res1 = await human1.attachFiles({
    files: '/tmp/video-2k.mp4',
    readOnlyInputSelectors: ['input[type="file"][accept*=".mp4"]'],
    getUploadTriggerBox: async () => {
      triggerCalled = true;
      return { x: 10, y: 10, width: 100, height: 40 };
    },
    step: 'bili_upload_video',
  });
  assert.equal(res1.ok, true);
  assert.equal(res1.via, 'setInputFiles:input[type="file"][accept*=".mp4"][1]');
  assert.equal(triggerCalled, false);
  assert.deepEqual(locatorCalls, [
    { sel: 'input[type="file"][accept*=".mp4"]', idx: 1, payload: '/tmp/video-2k.mp4' },
  ]);

  // 2) Page without locator(): falls back cleanly to read-only CDP DOM.setFileInputFiles for bestIdx=1
  const cdpCalls = [];
  const pageWithCdp = {
    async evaluate() {
      return {
        root: 'document',
        matches: [
          { index: 0, visible: false, parentVisible: false, disabled: false },
          { index: 1, visible: true, parentVisible: true, disabled: false },
        ],
      };
    },
    async cdp(method, params) {
      cdpCalls.push([method, params]);
      if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
      if (method === 'DOM.querySelectorAll') return { nodeIds: [101, 202] };
      if (method === 'DOM.setFileInputFiles') return {};
      return {};
    },
    async setInputFiles() {
      throw new Error('ElementResolutionError: strict mode violation: resolved to 2 elements');
    },
  };
  const human2 = createHumanSession(pageWithCdp, { overrides: { pause_scale: 0 } });
  const res2 = await human2.attachFiles({
    files: '/tmp/video-2k.mp4',
    readOnlyInputSelectors: ['input[type="file"][accept*=".mp4"]'],
    step: 'bili_upload_video_cdp',
  });
  assert.equal(res2.ok, true);
  assert.equal(res2.via, 'cdp_setFileInputFiles:input[type="file"][accept*=".mp4"][1]');
  assert.deepEqual(cdpCalls[2], ['DOM.setFileInputFiles', { nodeId: 202, files: ['/tmp/video-2k.mp4'] }]);
});

test('human_ego & bilibili_draft: prioritizes .bcc-upload-wrapper and excludes 1x1 clipped / opacity:0 ancestor decoys', async () => {
  // 1) Verify bilibili_draft.mjs prioritizes `.bcc-upload-wrapper` selectors ahead of generic selectors
  const biliSrc = fs.readFileSync(path.join(RUNTIME_DIR, 'social', 'bilibili_draft.mjs'), 'utf8');
  const uploadBlockMatch = biliSrc.match(/readOnlyInputSelectors:\s*\[([\s\S]*?)\r?\n\s*\],[\s\S]*?step:\s*'bili_upload_video'/);
  assert.ok(uploadBlockMatch, 'expected bili_upload_video readOnlyInputSelectors block');
  const biliSelectors = [...uploadBlockMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(biliSelectors.slice(0, 2), [
    '.bcc-upload-wrapper input[type="file"][accept*=".mp4"]',
    '.bcc-upload-wrapper input[type="file"]',
  ]);
  assert.ok(
    biliSelectors.indexOf('.bcc-upload-wrapper input[type="file"][accept*=".mp4"]') <
      biliSelectors.indexOf('input[type="file"][accept*=".mp4"]'),
  );

  // Helper to build a lightweight mock DOM & execute the real serialized page.evaluate fn in node:vm
  const makeNode = ({ tagName = 'DIV', rect = { width: 100, height: 100 }, style = {}, parent = null, disabled = false } = {}) => ({
    nodeType: 1,
    tagName,
    disabled,
    parentElement: parent,
    _style: {
      display: 'block',
      visibility: 'visible',
      opacity: '1',
      overflow: 'visible',
      overflowX: 'visible',
      overflowY: 'visible',
      clip: 'auto',
      clipPath: 'none',
      ...style,
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, ...rect };
    },
  });

  const makeDomPage = ({ selectorMap, bodyStyle = {}, htmlStyle = {}, chooserResult = null }) => {
    const html = makeNode({ tagName: 'HTML', rect: { width: 1440, height: 900 }, style: htmlStyle, parent: null });
    const body = makeNode({ tagName: 'BODY', rect: { width: 1440, height: 900 }, style: bodyStyle, parent: html });
    const locatorCalls = [];
    const chooserFiles = [];
    const evaluatedMatches = new Map();

    const doc = {
      documentElement: html,
      body,
      querySelectorAll(sel) {
        return selectorMap[sel] || [];
      },
      querySelector(sel) {
        return (selectorMap[sel] || [])[0] || null;
      },
    };
    const win = {
      innerWidth: 1440,
      innerHeight: 900,
      scrollX: 0,
      scrollY: 0,
      navigator: { platform: 'Win32' },
      getComputedStyle(node) {
        return node._style;
      },
    };
    const page = {
      _html: html,
      _body: body,
      _locatorCalls: locatorCalls,
      _chooserFiles: chooserFiles,
      _evaluatedMatches: evaluatedMatches,
      mouse: {
        async move() {},
        async down() {},
        async up() {},
        async wheel() {},
      },
      async evaluate(fn, arg) {
        const raw = vm.runInNewContext(`(${fn.toString()})(arg)`, {
          window: win,
          document: doc,
          navigator: win.navigator,
          arg,
        });
        const res = raw === undefined ? undefined : JSON.parse(JSON.stringify(raw));
        if (typeof arg === 'string' && res && Array.isArray(res.matches)) {
          evaluatedMatches.set(arg, res.matches);
        }
        return res;
      },
      locator(sel) {
        return {
          first() {
            return {
              async setInputFiles(payload) {
                locatorCalls.push({ sel, idx: 0, via: 'first', payload });
              },
            };
          },
          nth(idx) {
            return {
              async setInputFiles(payload) {
                locatorCalls.push({ sel, idx, via: 'nth', payload });
              },
            };
          },
        };
      },
      async waitForFileChooser() {
        if (!chooserResult) return null;
        return {
          async setFiles(payload) {
            chooserFiles.push(payload);
          },
        };
      },
    };
    return page;
  };

  // 2) Live Bilibili DOM topology:
  //    i=0 (real): display:none inside .bcc-upload-wrapper (960x425) -> visible=false, parentVisible=true
  //    i=1 (micro-app decoy): display:inline-block (302.8x29.7) inside 0.998x0.998 overflow:hidden wrapper -> visible=false, parentVisible=false
  const buildBiliNodes = (html, body) => {
    const bccGrandParent = makeNode({ rect: { width: 960, height: 425 }, parent: body });
    const bccWrapper = makeNode({ rect: { width: 960, height: 425 }, parent: bccGrandParent });
    const realInput = makeNode({
      tagName: 'INPUT',
      rect: { width: 0, height: 0 },
      style: { display: 'none' },
      parent: bccWrapper,
    });

    const microApp = makeNode({ rect: { width: 1, height: 1 }, style: { overflow: 'hidden' }, parent: body });
    const decoyWrapper = makeNode({
      rect: { width: 0.998, height: 0.998 },
      style: { overflow: 'hidden', overflowX: 'hidden', overflowY: 'hidden' },
      parent: microApp,
    });
    const decoyInput = makeNode({
      tagName: 'INPUT',
      rect: { width: 302.8, height: 29.7 },
      style: { display: 'inline-block' },
      parent: decoyWrapper,
    });
    return { realInput, decoyInput };
  };

  // 2a) With full bilibiliSelectors, `.bcc-upload-wrapper` matches uniquely and attaches to realInput directly
  const directSelectors = {};
  const pDirect = makeDomPage({ selectorMap: directSelectors });
  const biliA = buildBiliNodes(pDirect._html, pDirect._body);
  directSelectors['.bcc-upload-wrapper input[type="file"][accept*=".mp4"]'] = [biliA.realInput];
  directSelectors['.bcc-upload-wrapper input[type="file"]'] = [biliA.realInput];
  directSelectors['input[type="file"][accept*=".mp4"]'] = [biliA.realInput, biliA.decoyInput];
  const hDirect = createHumanSession(pDirect, { overrides: { mouse_min_steps: 1, mouse_max_steps: 2 } });
  const rDirect = await hDirect.attachFiles({
    files: '/tmp/bili.mp4',
    readOnlyInputSelectors: biliSelectors,
    step: 'bili_direct_wrapper',
  });
  assert.equal(rDirect.ok, true);
  assert.equal(rDirect.via, 'setInputFiles:.bcc-upload-wrapper input[type="file"][accept*=".mp4"]');
  assert.deepEqual(pDirect._locatorCalls, [
    { sel: '.bcc-upload-wrapper input[type="file"][accept*=".mp4"]', idx: 0, via: 'first', payload: '/tmp/bili.mp4' },
  ]);

  // 2b) Even when falling back to generic `input[type="file"][accept*=".mp4"]`, decoy i=1 is marked
  //     visible=false & parentVisible=false -> triggers humanized click on getUploadTriggerBox instead of hijacking decoy!
  const selectorMapClick = {};
  const pClick = makeDomPage({ selectorMap: selectorMapClick, chooserResult: true });
  const biliB = buildBiliNodes(pClick._html, pClick._body);
  selectorMapClick['input[type="file"][accept*=".mp4"]'] = [biliB.realInput, biliB.decoyInput];
  let triggerBoxCalled = false;
  const hClick = createHumanSession(pClick, { overrides: { mouse_min_steps: 1, mouse_max_steps: 2 } });
  const rClick = await hClick.attachFiles({
    files: '/tmp/bili.mp4',
    readOnlyInputSelectors: ['input[type="file"][accept*=".mp4"]'],
    getUploadTriggerBox: async () => {
      triggerBoxCalled = true;
      return { x: 300, y: 260, width: 200, height: 48 };
    },
    step: 'bili_generic_trigger',
  });
  assert.equal(rClick.ok, true);
  assert.equal(rClick.via, 'fileChooser_human_click');
  assert.equal(triggerBoxCalled, true);
  assert.deepEqual(pClick._chooserFiles, ['/tmp/bili.mp4']);
  assert.deepEqual(pClick._evaluatedMatches.get('input[type="file"][accept*=".mp4"]'), [
    { index: 0, visible: false, parentVisible: true, disabled: false },
    { index: 1, visible: false, parentVisible: false, disabled: false },
  ]);

  // 2c) If fileChooser does not open (or no trigger box), last-resort picks i=0 (parentVisible=true), NEVER decoy i=1!
  const selectorMapFallback = {};
  const pFallback = makeDomPage({ selectorMap: selectorMapFallback, chooserResult: false });
  const biliC = buildBiliNodes(pFallback._html, pFallback._body);
  selectorMapFallback['input[type="file"][accept*=".mp4"]'] = [biliC.realInput, biliC.decoyInput];
  const hFallback = createHumanSession(pFallback, { overrides: { mouse_min_steps: 1, mouse_max_steps: 2 } });
  const rFallback = await hFallback.attachFiles({
    files: '/tmp/bili.mp4',
    readOnlyInputSelectors: ['input[type="file"][accept*=".mp4"]'],
    step: 'bili_generic_last_resort',
  });
  assert.equal(rFallback.ok, true);
  assert.equal(rFallback.via, 'setInputFiles:input[type="file"][accept*=".mp4"][0]');
  assert.deepEqual(pFallback._locatorCalls, [
    { sel: 'input[type="file"][accept*=".mp4"]', idx: 0, via: 'nth', payload: '/tmp/bili.mp4' },
  ]);

  // 3) Opacity:0 / overflow:clip ancestor excludes decoy, while Douyin/XHS opacity:0 overlay <input> inside visible wrapper stays visible=true
  //    and body/html overflow:hidden does NOT hide valid inputs
  const selectorMapOverlay = {};
  const pOverlay = makeDomPage({
    selectorMap: selectorMapOverlay,
    bodyStyle: { overflow: 'hidden' },
    htmlStyle: { overflow: 'hidden' },
  });
  const hiddenModal = makeNode({ rect: { width: 600, height: 400 }, style: { opacity: '0' }, parent: pOverlay._body });
  const hiddenModalParent = makeNode({ rect: { width: 300, height: 100 }, parent: hiddenModal });
  const opacityDecoyInput = makeNode({
    tagName: 'INPUT',
    rect: { width: 200, height: 40 },
    style: { display: 'inline-block' },
    parent: hiddenModalParent,
  });

  const clipAncestor = makeNode({
    rect: { width: 1.5, height: 300 },
    style: { overflowX: 'clip' },
    parent: pOverlay._body,
  });
  const clipParent = makeNode({ rect: { width: 200, height: 40 }, parent: clipAncestor });
  const clipDecoyInput = makeNode({
    tagName: 'INPUT',
    rect: { width: 200, height: 40 },
    style: { display: 'inline-block' },
    parent: clipParent,
  });

  const visibleDropzone = makeNode({
    rect: { width: 420, height: 240 },
    style: { overflow: 'hidden', opacity: '1' },
    parent: pOverlay._body,
  });
  const overlayRealInput = makeNode({
    tagName: 'INPUT',
    rect: { width: 420, height: 240 },
    style: { opacity: '0' },
    parent: visibleDropzone,
  });
  selectorMapOverlay['input[type="file"][accept*="video"]'] = [opacityDecoyInput, clipDecoyInput, overlayRealInput];

  const hOverlay = createHumanSession(pOverlay, { overrides: { mouse_min_steps: 1, mouse_max_steps: 2 } });
  const rOverlay = await hOverlay.attachFiles({
    files: '/tmp/douyin.mp4',
    readOnlyInputSelectors: ['input[type="file"][accept*="video"]'],
    step: 'dy_overlay_vs_decoys',
  });
  assert.equal(rOverlay.ok, true);
  assert.equal(rOverlay.via, 'setInputFiles:input[type="file"][accept*="video"][2]');
  assert.deepEqual(pOverlay._evaluatedMatches.get('input[type="file"][accept*="video"]'), [
    { index: 0, visible: false, parentVisible: false, disabled: false },
    { index: 1, visible: false, parentVisible: false, disabled: false },
    { index: 2, visible: true, parentVisible: true, disabled: false },
  ]);

  // 4) Non-clipping 1x1 wrapper (overflow: visible) must NOT falsely hide a visible input
  const selectorMapNonClip = {};
  const pNonClip = makeDomPage({ selectorMap: selectorMapNonClip });
  const nonClipWrapper = makeNode({
    rect: { width: 1, height: 1 },
    style: { overflow: 'visible', opacity: '1' },
    parent: pNonClip._body,
  });
  const nonClipInput = makeNode({
    tagName: 'INPUT',
    rect: { width: 220, height: 36 },
    style: { display: 'inline-block' },
    parent: nonClipWrapper,
  });
  const hiddenParent = makeNode({
    rect: { width: 1, height: 1 },
    style: { overflowY: 'hidden', opacity: '1' },
    parent: pNonClip._body,
  });
  const hiddenInput = makeNode({
    tagName: 'INPUT',
    rect: { width: 220, height: 36 },
    style: { display: 'inline-block' },
    parent: hiddenParent,
  });
  selectorMapNonClip['input[type="file"][accept*="video"]'] = [hiddenInput, nonClipInput];
  const hNonClip = createHumanSession(pNonClip, { overrides: { mouse_min_steps: 1, mouse_max_steps: 2 } });
  const rNonClip = await hNonClip.attachFiles({
    files: '/tmp/nonclip.mp4',
    readOnlyInputSelectors: ['input[type="file"][accept*="video"]'],
    step: 'non_clipping_wrapper_preserved',
  });
  assert.equal(rNonClip.ok, true);
  assert.equal(rNonClip.via, 'setInputFiles:input[type="file"][accept*="video"][1]');
  assert.deepEqual(pNonClip._evaluatedMatches.get('input[type="file"][accept*="video"]'), [
    { index: 0, visible: false, parentVisible: false, disabled: false },
    { index: 1, visible: true, parentVisible: true, disabled: false },
  ]);
});

test('ego_dom: scoreHotspotRelevance blocks unrelated single-entity Douyin hotspots (Issue #7.4 regression)', () => {
  const starlinkCtx = {
    title: '5G还没用明白6G就来了，马斯克星链手机直连到底什么黑科技',
    body: '6G低轨卫星通信与星链直连手机，彻底覆盖沙漠海洋无信号盲区，三大运营商同步布局天地一体网络。',
    topics: ['6G', '星链', '马斯克', '手机直连', '通信科技'],
  };

  // Exact Issue #7.4 regression (including realistic 400+ char body containing "发现"/"存在" and year "2026" in title)
  const realisticStarlinkCtx = {
    ...starlinkCtx,
    title: '2026年5G还没用明白6G就来了，马斯克星链手机直连到底什么黑科技',
    body:
      '很多观众发现，其实手机在沙漠和海洋一直存在信号盲区问题，之前没有证据表明传统基站能彻底解决覆盖难题。' +
      '2026年随着6G低轨卫星通信与星链直连手机技术成熟，三大运营商同步布局天地一体网络，真正打通最后1%的无信号区域。',
  };
  const alien = scoreHotspotRelevance('马斯克称未发现外星人存在证据', realisticStarlinkCtx);
  assert.equal(alien.accepted, false, `unexpectedly accepted: ${JSON.stringify(alien)}`);
  assert.equal(alien.reason, 'single_term_low_coverage');
  assert.deepEqual(alien.matchedConcepts, ['马斯克']);

  const alienYear = scoreHotspotRelevance('2026年马斯克回应外星人传闻', realisticStarlinkCtx);
  assert.equal(alienYear.accepted, false, `unexpectedly accepted year-overlap: ${JSON.stringify(alienYear)}`);

  // Multi-concept relevant headline MUST be accepted
  const relevant = scoreHotspotRelevance('马斯克星链手机直连最新进展', starlinkCtx);
  assert.equal(relevant.accepted, true, `expected accept: ${JSON.stringify(relevant)}`);
  assert.ok(relevant.matchedConcepts.length >= 2);
  assert.ok(relevant.score >= 500);

  // High-coverage concise topic MUST be accepted
  const concise = scoreHotspotRelevance('6G卫星直连手机', starlinkCtx);
  assert.equal(concise.accepted, true, `expected accept: ${JSON.stringify(concise)}`);

  // Completely unrelated headline MUST be rejected
  const unrelated = scoreHotspotRelevance('娱乐圈某顶流官宣新剧定档', starlinkCtx);
  assert.equal(unrelated.accepted, false);
  assert.equal(unrelated.reason, 'no_domain_overlap');

  // Generic single-term headline MUST be rejected
  const generic = scoreHotspotRelevance('最新科技大事件盘点合集', starlinkCtx);
  assert.equal(generic.accepted, false);

  // Explicit --hotspot user override MUST be accepted when matching explicit keyword
  const explicit = scoreHotspotRelevance('马斯克星链计划更新', {
    ...starlinkCtx,
    explicitHotspot: '马斯克星链',
  });
  assert.equal(explicit.accepted, true);
  assert.equal(explicit.reason, 'explicit_hotspot_match');
});

test('static fingerprint regression gate: zero anti-pattern violations across all publishing adapters', () => {
  const scan = scanCodebaseAntiPatterns(RUNTIME_DIR);
  assert.ok(scan.scannedFiles.length >= 8, `expected >= 8 scanned adapter files, got ${scan.scannedFiles.length}`);
  assert.equal(
    scan.violationCount,
    0,
    `Found bot-fingerprint anti-patterns:\n${scan.violations
      .map((v) => `  - ${v.file}:${v.line} [${v.code}] ${v.message} :: ${v.snippet}`)
      .join('\n')}`,
  );
});
