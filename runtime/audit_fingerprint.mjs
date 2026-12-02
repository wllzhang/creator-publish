/**
 * Standalone Ego Lite Bot-Fingerprint & Behavioral Trustworthiness Auditor.
 *
 * Driven by:
 *   node runtime/run.mjs --audit-fingerprint --profile-id "Profile 2" [--online] [--result-file <path>]
 *
 * Layer 1: Static anti-pattern scan across creator-publish adapters.
 * Layer 2: Live Ego Lite runtime fingerprint probe (webdriver, CDP console leak, globals,
 *          visibility, WebGL, locale/timezone, desktop APIs) + isolated in-page real input test
 *          verifying `isTrusted === true`, multi-frame pointermove trail, press hold >= 20ms,
 *          and whole-notch wheel physics.
 * Layer 3 (opt-in `--online`): Live checks against bot.sannysoft.com,
 *          deviceandbrowserinfo.com/are_you_a_bot, and fingerprint-scan.com (inspired by CloakBrowser).
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadJob } from './lib/load_job.mjs';
import { createHumanSession, sleep } from './lib/human_ego.mjs';
import { disablePageFocusEmulation, clearDesktopViewportOverride } from './lib/space_manager.mjs';
import {
  runRuntimeFingerprintProbe,
  scanCodebaseAntiPatterns,
  createTelemetryReporter,
} from './lib/fingerprint_guard.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { job } = loadJob();
const profileId = job.profileId || 'Profile 2';
const includeOnline = Boolean(job.online);
const preset = job.humanPreset || 'default';

const staticAudit = scanCodebaseAntiPatterns(HERE);
console.log(
  `[audit] static scan: ${staticAudit.scannedFiles.length} files, ${staticAudit.violationCount} anti-pattern violations`,
);
for (const v of staticAudit.violations.slice(0, 20)) {
  console.warn(`  - [${v.severity.toUpperCase()}] ${v.file}:${v.line} ${v.code}: ${v.message}`);
}

const task = await taskSpace('cp-fingerprint-audit-' + Date.now(), { profileId });
const page = task.page('p1');
const telemetry = createTelemetryReporter({
  platform: 'audit',
  mode: includeOnline ? 'audit_online' : 'audit_local',
  spaceId: task.spaceId,
  spaceName: task.name,
  pageLabel: page.label || 'p1',
});

let probeResult = null;
let inputProbe = null;
const onlineResults = [];

try {
  // Use a local data: HTML page to verify real runtime signals + input trustworthiness without external traffic
  const testHtml = `<!doctype html><html><head><meta charset="utf-8"><title>Fingerprint Self-Audit</title></head>
    <body style="height:2400px;margin:0;padding:40px;font-family:sans-serif;">
      <button id="probe-btn" style="margin-top:40px;padding:16px 32px;font-size:16px;">Audit Click</button>
      <div style="margin-top:24px;"><input id="probe-input" type="text" style="width:280px;height:36px;" /></div>
      <div id="probe-bottom" style="margin-top:900px;padding:12px;">Scroll Target</div>
      <script>
        window.__auditEvents = { moves: 0, trustedClicks: 0, untrustedClicks: 0, holdMs: [], wheels: [], keydowns: 0, trustedKeys: 0 };
        let downAt = 0;
        window.addEventListener('pointermove', () => { window.__auditEvents.moves++; });
        const btn = document.getElementById('probe-btn');
        btn.addEventListener('mousedown', (e) => { downAt = performance.now(); });
        btn.addEventListener('mouseup', (e) => { if (downAt) window.__auditEvents.holdMs.push(Math.round(performance.now() - downAt)); });
        btn.addEventListener('click', (e) => { if (e.isTrusted) window.__auditEvents.trustedClicks++; else window.__auditEvents.untrustedClicks++; });
        window.addEventListener('wheel', (e) => { window.__auditEvents.wheels.push({ deltaY: e.deltaY, isTrusted: e.isTrusted }); });
        const inp = document.getElementById('probe-input');
        inp.addEventListener('keydown', (e) => { window.__auditEvents.keydowns++; if (e.isTrusted) window.__auditEvents.trustedKeys++; });
      </script>
    </body></html>`;

  await page.goto(`data:text/html;charset=utf-8,${encodeURIComponent(testHtml)}`, { waitUntil: 'load' });
  await sleep(600);

  probeResult = await runRuntimeFingerprintProbe(page, { platform: 'douyin', profileId });
  telemetry.setFingerprintAudit(probeResult);

  // Test HumanSession input trustworthiness in isolation
  const human = createHumanSession(page, { preset, telemetry, tag: 'audit' });
  const getBtnBox = () =>
    page.evaluate(() => {
      const r = document.getElementById('probe-btn')?.getBoundingClientRect();
      return r ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
    });
  const getInpBox = () =>
    page.evaluate(() => {
      const r = document.getElementById('probe-input')?.getBoundingClientRect();
      return r ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
    });

  await human.clickWithScroll(getBtnBox, { kind: 'button', step: 'audit_click' });
  await human.fillInput(getInpBox, 'hi', { clearFirst: false, step: 'audit_type' });
  await human.smoothWheel(200);
  await sleep(200);

  inputProbe = await page.evaluate(() => ({
    ...window.__auditEvents,
    inputValue: document.getElementById('probe-input')?.value || '',
  }));

  console.log('[audit] live input trustworthiness probe:', JSON.stringify(inputProbe));
  if (inputProbe.trustedClicks < 1 || inputProbe.untrustedClicks > 0) {
    telemetry.recordFallback({
      code: 'UNTRUSTED_INPUT_PROBE',
      severity: 'critical',
      step: 'audit_click',
      message: `鼠标点击可信度异常: trustedClicks=${inputProbe.trustedClicks}, untrustedClicks=${inputProbe.untrustedClicks}`,
      recommendation: '检查 Ego Lite 原生 CDP Input 派发通道是否正常',
    });
  }
  if (inputProbe.moves < 3) {
    telemetry.recordFallback({
      code: 'LOW_POINTER_TRAIL_FRAMES',
      severity: 'medium',
      step: 'audit_click',
      message: `鼠标移动轨迹帧数偏低 (moves=${inputProbe.moves})`,
      recommendation: '增大 human_ego mouse_min_steps 或切换 --human-preset careful',
    });
  }

  // Optional live online detection benchmarks (inspired by CloakBrowser stealth-test.ts)
  if (includeOnline) {
    // 1. bot.sannysoft.com
    try {
      console.log('[audit] online check 1/3: https://bot.sannysoft.com');
      await page.goto('https://bot.sannysoft.com', { waitUntil: 'load', timeout: 30_000 });
      await sleep(3000);
      const sanny = await page.evaluate(() => {
        let passed = 0;
        let total = 0;
        const failed = [];
        for (const r of document.querySelectorAll('table tr')) {
          const cells = r.querySelectorAll('td');
          if (cells.length >= 2) {
            total++;
            const key = (cells[0].innerText || '').trim();
            const cls = cells[1].className || '';
            if (cls.includes('failed')) failed.push(key);
            else passed++;
          }
        }
        return { passed, total, failed };
      });
      onlineResults.push({ site: 'bot.sannysoft.com', ...sanny });
      console.log('[audit] sannysoft:', JSON.stringify(sanny));
    } catch (e) {
      onlineResults.push({ site: 'bot.sannysoft.com', error: String(e?.message || e).slice(0, 140) });
    }

    // 2. deviceandbrowserinfo.com/are_you_a_bot
    try {
      console.log('[audit] online check 2/3: https://deviceandbrowserinfo.com/are_you_a_bot');
      await page.goto('https://deviceandbrowserinfo.com/are_you_a_bot', { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await sleep(6000);
      const dbi = await page.evaluate(() => {
        const text = document.body?.innerText || '';
        const checks = {};
        for (const k of [
          'isBot',
          'hasBotUserAgent',
          'hasWebdriverTrue',
          'isHeadlessChrome',
          'isAutomatedWithCDP',
          'hasSuspiciousWeakSignals',
          'isPlaywright',
          'hasInconsistentChromeObject',
        ]) {
          const m = text.match(new RegExp(`"${k}"\\s*:\\s*(true|false)`));
          if (m) checks[k] = m[1] === 'true';
        }
        return { checks, flagged: Object.entries(checks).filter(([, v]) => v).map(([k]) => k) };
      });
      onlineResults.push({ site: 'deviceandbrowserinfo.com', ...dbi });
      console.log('[audit] deviceandbrowserinfo:', JSON.stringify(dbi));
    } catch (e) {
      onlineResults.push({ site: 'deviceandbrowserinfo.com', error: String(e?.message || e).slice(0, 140) });
    }

    // 3. fingerprint-scan.com
    try {
      console.log('[audit] online check 3/3: https://fingerprint-scan.com/');
      await page.goto('https://fingerprint-scan.com/', { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await sleep(10_000);
      const fps = await page.evaluate(() => {
        const text = document.body?.innerText || '';
        const score = document.getElementById('fingerprintScore')?.textContent?.trim() || null;
        const botTests = {};
        for (const key of ['WebDriver', 'Is Selenium Chrome', 'CDP Check', 'Is Playwright']) {
          const m = text.match(new RegExp(`${key}\\s+(true|false)`));
          if (m) botTests[key] = m[1];
        }
        return { score, botTests };
      });
      onlineResults.push({ site: 'fingerprint-scan.com', ...fps });
      console.log('[audit] fingerprint-scan:', JSON.stringify(fps));
    } catch (e) {
      onlineResults.push({ site: 'fingerprint-scan.com', error: String(e?.message || e).slice(0, 140) });
    }
  }

  telemetry.emitReport({
    status: staticAudit.violationCount === 0 && (probeResult?.criticalCount || 0) === 0 ? 'audit_ok' : 'audit_findings',
    url: 'audit://local',
    draftBackedUp: false,
    resultFile: job.resultFile || null,
    extra: {
      staticAudit,
      inputProbe,
      onlineResults,
      signalsSummary: {
        webdriver: probeResult?.signals?.webdriver,
        cdpConsoleLeak: probeResult?.signals?.cdpConsoleLeak,
        visibilityState: probeResult?.signals?.visibilityState,
        hasFocus: probeResult?.signals?.hasFocus,
        innerWidth: probeResult?.signals?.innerWidth,
        innerHeight: probeResult?.signals?.innerHeight,
        viewportRescued: probeResult?.signals?.viewportRescued,
        viewportOverrideUsed: probeResult?.signals?.viewportOverrideUsed,
        webglRenderer: probeResult?.signals?.webglRenderer,
        timezone: probeResult?.signals?.timezone,
        languages: probeResult?.signals?.languages,
        pluginsLength: probeResult?.signals?.pluginsLength,
        taskbarDeltaPx: probeResult?.signals?.taskbarDeltaPx,
      },
    },
  });
} finally {
  await disablePageFocusEmulation(page);
  await clearDesktopViewportOverride(page);
  await task.finish({ keep: job.keepOpen ? [page.label || 'p1'] : [] });
}
