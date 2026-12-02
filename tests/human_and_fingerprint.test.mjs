import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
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
  finalizePublishTab,
} from '../runtime/lib/space_manager.mjs';
import { readImageDimensions, toChannelsShortTitle } from '../runtime/lib/ego_dom.mjs';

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
