/**
 * Three-layer Bot Fingerprint Auto-Discovery & Proactive Reporting Guard.
 *
 * Layer 1 — Runtime Browser Fingerprint Probe (`runRuntimeFingerprintProbe`):
 *   Zero-DOM-mutation, zero-network self-audit executed in Ego Lite before/during publishing.
 *   Directly tests webdriver, CDP console serialization leak (verifying `egoAutomated`),
 *   automation globals, window visibility/focus, WebGL renderer, desktop APIs, and CN locale/proxy alignment.
 *
 * Layer 2 — Execution Telemetry Reporter (`createTelemetryReporter`):
 *   Records runtime audit findings + any in-flight behavioral fallback (e.g., fallback DOM click),
 *   enforces CRITICAL circuit-breaking unless `--allow-fingerprint-risk`, emits machine-readable
 *   `CREATOR_PUBLISH_REPORT=<json>` and prints prominent human-readable risk alerts.
 *
 * Layer 3 — Static Codebase Anti-Pattern Scanner (`scanCodebaseAntiPatterns`):
 *   Scans publishing adapters to prevent regressions back into untrusted synthetic clicks,
 *   prototype value setters, innerHTML overwrites, instant scrolls, or DOM id injections.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  enablePageFocusEmulation,
  ensureDesktopViewport,
  getPageViewportEmulationInfo,
  MIN_DESKTOP_VIEWPORT_HEIGHT,
  MIN_DESKTOP_VIEWPORT_WIDTH,
} from './space_manager.mjs';

export const REPORT_PREFIX = 'CREATOR_PUBLISH_REPORT=';
const CN_PLATFORMS = new Set(['douyin', 'bilibili', 'weixin_channels', 'xiaohongshu', 'wechat_mp']);

const SEVERITY_ORDER = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };

function summarizeFindings(findings) {
  let criticalCount = 0;
  let highCount = 0;
  let mediumCount = 0;
  let lowCount = 0;
  let infoCount = 0;
  for (const f of findings) {
    const s = String(f.severity || 'info').toLowerCase();
    if (s === 'critical') criticalCount++;
    else if (s === 'high') highCount++;
    else if (s === 'medium') mediumCount++;
    else if (s === 'low') lowCount++;
    else infoCount++;
  }
  const status = criticalCount > 0 ? 'critical' : highCount > 0 || mediumCount > 0 ? 'warn' : 'clean';
  return { status, criticalCount, highCount, mediumCount, lowCount, infoCount };
}

/**
 * Evaluate raw browser fingerprint signals into structured risk findings (pure & unit-testable).
 */
export function evaluateFingerprintSignals(signals = {}, { platform = '', env = process.env } = {}) {
  const findings = [];
  const push = (item) => findings.push(item);
  const isCn = CN_PLATFORMS.has(String(platform || '').toLowerCase());

  // A. Protocol & Automation signals
  if (signals.webdriver === true) {
    push({
      code: 'WEBDRIVER_TRUE',
      severity: 'critical',
      category: 'automation',
      message: '检测到 navigator.webdriver === true，平台反爬脚本会直接判定为自动化浏览器',
      recommendation: '确认通过 Ego Lite 原生运行而非 Playwright/WebDriver 启动，并升级 Ego Lite 到最新版本',
    });
  }

  if (signals.cdpConsoleLeak === true) {
    push({
      code: 'CDP_CONSOLE_LEAK',
      severity: 'critical',
      category: 'cdp',
      message: '检测到 CDP console 序列化泄漏（Runtime.enable getter 陷阱触发），抖音/小红书风控可直接识别 CDP 附着',
      recommendation: '检查是否误调了 egoAutomated.disable，或升级 Ego Lite 恢复浏览器级 CDP 隐身',
    });
  }

  if (Array.isArray(signals.automationGlobals) && signals.automationGlobals.length > 0) {
    push({
      code: 'AUTOMATION_GLOBALS',
      severity: 'critical',
      category: 'automation',
      message: `页面 window/document 暴露自动化全局变量: ${signals.automationGlobals.join(', ')}`,
      recommendation: '排查是否有调试插件或脚本向页面注入自动化标志，避免在当前环境执行高敏感发布',
    });
  }

  if (signals.headlessUa === true || signals.uaBrandMismatch === true) {
    push({
      code: 'HEADLESS_UA_OR_CH',
      severity: 'high',
      category: 'automation',
      message: `User-Agent 或 UA-CH 存在异常（ua="${String(signals.userAgent || '').slice(0, 90)}"）`,
      recommendation: '使用标准桌面版 Ego Lite Profile，勿伪造不匹配的 User-Agent',
    });
  }

  if (signals.hasChromeObject === false || signals.pluginsLength === 0) {
    push({
      code: 'MISSING_CHROME_OR_PLUGINS',
      severity: 'high',
      category: 'automation',
      message: `桌面浏览器特征缺失（window.chrome=${signals.hasChromeObject}, plugins=${signals.pluginsLength}）`,
      recommendation: '确认正在真实桌面 Chromium Profile 中运行，而非无头精简模式',
    });
  }

  // B. Window visibility & dimensions
  if (signals.visibilityState && signals.visibilityState !== 'visible') {
    push({
      code: 'WINDOW_NOT_VISIBLE',
      severity: 'high',
      category: 'visibility',
      message: `Ego Lite 当前标签页不可见（visibilityState=${signals.visibilityState}），后台持续触发鼠标键盘操作极易暴露机器行为`,
      recommendation: '发布期间请保持 Ego Lite 窗口处于非最小化状态（避免隐藏到后台）',
    });
  } else if (signals.hasFocus === false) {
    push({
      code: 'WINDOW_UNFOCUSED',
      severity: 'medium',
      category: 'visibility',
      message: '当前发布标签页未获焦点（document.hasFocus()=false），部分平台会记录无焦点打字/点击遥测',
      recommendation: '如需最高隐蔽度，可在执行发布时将 Ego Lite 窗口保持在前台可见',
    });
  }

  const isAbnormalWindow =
    signals.outerWidth === 0 ||
    signals.outerHeight === 0 ||
    (signals.innerWidth === 800 && signals.innerHeight === 600);
  if (isAbnormalWindow) {
    push({
      code: 'ABNORMAL_WINDOW_SIZE',
      severity: 'high',
      category: 'visibility',
      message: `窗口尺寸异常（outer=${signals.outerWidth}x${signals.outerHeight}, inner=${signals.innerWidth}x${signals.innerHeight}），疑似最小化或无头默认窗口`,
      recommendation: '恢复 Ego Lite 正常桌面窗口尺寸后再执行发布',
    });
  } else if (
    typeof signals.innerWidth === 'number' &&
    typeof signals.innerHeight === 'number' &&
    signals.innerWidth > 0 &&
    signals.innerHeight > 0 &&
    (signals.innerWidth < 1024 || signals.innerHeight < 640)
  ) {
    push({
      code: 'NARROW_VIEWPORT',
      severity: 'medium',
      category: 'visibility',
      message: `当前发布视口过窄（inner=${signals.innerWidth}x${signals.innerHeight}，低于安全桌面阈值 1024x640），息屏或窄窗易导致创作者后台按钮偏移与降级点击`,
      recommendation: '建议保持桌面分辨率 >= 1280x760 或开启 Ego Lite 视口兜底（ensureDesktopViewport）',
    });
  }

  if (signals.viewportOverrideUsed === true) {
    const beforeTxt = signals.viewportBefore
      ? `${signals.viewportBefore.innerWidth}x${signals.viewportBefore.innerHeight}`
      : 'narrow';
    push({
      code: 'VIEWPORT_OVERRIDE_ACTIVE',
      severity: 'low',
      category: 'visibility',
      message: `检测到息屏/窄视口（${beforeTxt}），已自动启用 CDP 桌面视口兜底（${signals.innerWidth}x${signals.innerHeight}），交付后将自动恢复`,
      recommendation: '此为息屏场景下的受控布局保护；若屏幕常亮无需干预',
    });
  }

  if (signals.noTaskbar === true) {
    push({
      code: 'NO_TASKBAR_SIGNAL',
      severity: 'medium',
      category: 'visibility',
      message: 'screen.height === screen.availHeight（无系统任务栏差值，CloakBrowser/Castle 重点检测信号之一）',
      recommendation: '避免在全屏/虚拟无任务栏显示环境中运行发布',
    });
  }

  // C. Hardware & rendering consistency
  const renderer = String(signals.webglRenderer || '');
  if (/swiftshader|llvmpipe|mesa offscreen|software|microsoft basic render/i.test(renderer)) {
    push({
      code: 'SOFTWARE_WEBGL_RENDERER',
      severity: 'high',
      category: 'hardware',
      message: `WebGL 暴露软件渲染器（"${renderer}"），无 GPU 硬件加速是云端机房/虚拟机的强机器指纹`,
      recommendation: '在 Ego Lite 设置中开启硬件图形加速，确认使用本机物理 GPU',
    });
  }

  if (typeof signals.hardwareConcurrency === 'number' && signals.hardwareConcurrency > 0 && signals.hardwareConcurrency <= 2) {
    push({
      code: 'LOW_HARDWARE_CONCURRENCY',
      severity: 'medium',
      category: 'hardware',
      message: `navigator.hardwareConcurrency=${signals.hardwareConcurrency} 偏低，接近云端低配容器特征`,
      recommendation: '确认未限制浏览器进程核心数',
    });
  }

  if (isCn) {
    const langs = Array.isArray(signals.languages) ? signals.languages.map((l) => String(l).toLowerCase()) : [];
    const tz = String(signals.timezone || '');
    const hasZh = langs.some((l) => l.startsWith('zh'));
    const isCnTz = /shanghai|chongqing|harbin|urumqi|hong_kong|taipei|asia\/prc/i.test(tz);
    if (!hasZh || (tz && !isCnTz)) {
      push({
        code: 'LOCALE_PLATFORM_MISMATCH',
        severity: 'medium',
        category: 'locale',
        message: `发布国内平台(${platform})但浏览器区域/时区不一致（languages=${JSON.stringify(signals.languages)}, timezone="${tz}"）`,
        recommendation: '建议确认系统时区为 Asia/Shanghai 且浏览器首选语言包含 zh-CN',
      });
    }

    const proxyVars = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']
      .filter((k) => Boolean(String(env?.[k] || '').trim()));
    if (proxyVars.length > 0) {
      push({
        code: 'CN_PLATFORM_PROXY_ENV',
        severity: 'medium',
        category: 'network',
        message: `宿主环境变量检测到代理配置（${proxyVars.join(', ')}）；若 Ego Lite 走海外 VPN 访问国内平台，易导致 IP 属地跳变与风控`,
        recommendation: '确认 Ego Lite 访问国内创作者后台走国内直连规则（分流绕过海外代理）',
      });
    }
  }

  if (signals.scrollbarWidth === 0 && String(signals.platform || '').toLowerCase().includes('win')) {
    push({
      code: 'WINDOWS_ZERO_SCROLLBAR',
      severity: 'info',
      category: 'desktop_api',
      message: 'Windows 环境下滚动条宽度为 0（CloakBrowser 检测项之一）',
      recommendation: '仅作参考信息，如出现高频验证码可排查浏览器主题/实验标志',
    });
  }

  findings.sort((a, b) => (SEVERITY_ORDER[b.severity] || 0) - (SEVERITY_ORDER[a.severity] || 0));
  return {
    ...summarizeFindings(findings),
    findings,
    signals,
  };
}

/**
 * Run zero-DOM-mutation live fingerprint probe inside an Ego Lite page.
 */
export async function runRuntimeFingerprintProbe(
  page,
  { platform = '', profileId = '', ensureFocus = true, ensureViewport = true } = {},
) {
  const signals = await page.evaluate(() => {
    // 1. Live CDP console serialization leak trap (verifies Ego's `egoAutomated` protection)
    let cdpConsoleLeak = false;
    try {
      const trap = new Error('');
      Object.defineProperty(trap, 'stack', {
        configurable: true,
        get() {
          cdpConsoleLeak = true;
          return '';
        },
      });
      // eslint-disable-next-line no-console
      console.debug(trap);
    } catch {
      /* ignore */
    }

    // 2. Known automation globals
    const suspectNames = [
      '__pwInitScripts',
      '__playwright__binding__',
      '__playwright',
      '__puppeteer_evaluation_script__',
      'domAutomation',
      'domAutomationController',
      '_phantom',
      'callPhantom',
      '__nightmare',
      '__webdriver_evaluate',
      '__selenium_evaluate',
      '__webdriver_script_fn',
    ];
    const automationGlobals = [];
    for (const k of suspectNames) {
      if (k in window) automationGlobals.push(`window.${k}`);
    }
    try {
      for (const k of Object.keys(window)) {
        if (/^(cdc_|__webdriver_|__driver_|__selenium_|__fxdriver_)/i.test(k)) {
          automationGlobals.push(`window.${k}`);
        }
      }
      for (const k of Object.keys(document)) {
        if (/^(\$cdc_|\$wdc_|__webdriver_)/i.test(k)) {
          automationGlobals.push(`document.${k}`);
        }
      }
    } catch {
      /* ignore */
    }

    // 3. WebGL renderer
    let webglVendor = '';
    let webglRenderer = '';
    try {
      const c = document.createElement('canvas');
      const gl = c.getContext('webgl') || c.getContext('experimental-webgl');
      if (gl) {
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        if (ext) {
          webglVendor = String(gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) || '');
          webglRenderer = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || '');
        }
      }
    } catch {
      /* ignore */
    }

    // 4. UA / UA-CH consistency
    const ua = navigator.userAgent || '';
    const headlessUa = /HeadlessChrome|Electron/i.test(ua);
    let uaBrandMismatch = false;
    try {
      const chromeMajor = (ua.match(/Chrome\/(\d+)/) || [])[1];
      const brands = navigator.userAgentData?.brands || [];
      const brandChrome = brands.find((b) => /Chrom(e|ium)/i.test(b.brand || ''));
      if (chromeMajor && brandChrome?.version && String(brandChrome.version) !== String(chromeMajor)) {
        uaBrandMismatch = true;
      }
    } catch {
      /* ignore */
    }

    // 5. Scrollbar width (non-persistent check — zero retained DOM mutation)
    let scrollbarWidth = null;
    try {
      if (document.body) {
        const d = document.createElement('div');
        d.style.cssText = 'overflow:scroll;width:80px;height:80px;position:fixed;left:-9999px;top:-9999px;visibility:hidden;';
        document.body.appendChild(d);
        scrollbarWidth = d.offsetWidth - d.clientWidth;
        d.remove();
      }
    } catch {
      /* ignore */
    }

    return {
      url: location.href,
      webdriver: navigator.webdriver === true,
      cdpConsoleLeak,
      automationGlobals,
      userAgent: ua,
      headlessUa,
      uaBrandMismatch,
      hasChromeObject: typeof window.chrome === 'object' && window.chrome !== null,
      pluginsLength: navigator.plugins?.length ?? -1,
      visibilityState: document.visibilityState,
      hasFocus: typeof document.hasFocus === 'function' ? document.hasFocus() : true,
      outerWidth: window.outerWidth,
      outerHeight: window.outerHeight,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      noTaskbar: screen.height > 0 && screen.height === screen.availHeight,
      taskbarDeltaPx: (screen.height || 0) - (screen.availHeight || 0),
      platform: navigator.platform || '',
      languages: Array.isArray(navigator.languages) ? [...navigator.languages] : [],
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || '',
      hardwareConcurrency: navigator.hardwareConcurrency || 0,
      deviceMemory: navigator.deviceMemory ?? null,
      webglVendor,
      webglRenderer,
      hasContentIndex: typeof window.ContentIndex !== 'undefined',
      downlinkMax: navigator.connection?.downlinkMax ?? null,
      scrollbarWidth,
    };
  });

  let focusEmulated = false;
  if (ensureFocus && signals.visibilityState === 'visible' && signals.hasFocus === false) {
    const res = await enablePageFocusEmulation(page, { onlyWhenVisible: true });
    if (res.enabled) {
      focusEmulated = true;
      if (typeof res.hasFocus === 'boolean') {
        signals.hasFocus = res.hasFocus;
      }
    }
  }
  signals.focusEmulated = focusEmulated;

  const existingVpOverride = getPageViewportEmulationInfo(page);
  let viewportRescued = Boolean(existingVpOverride);
  let viewportOverrideUsed = Boolean(existingVpOverride);
  let viewportBefore = existingVpOverride?.before || null;
  if (
    ensureViewport &&
    signals.visibilityState === 'visible' &&
    signals.outerWidth > 0 &&
    signals.outerHeight > 0 &&
    !(signals.innerWidth === 800 && signals.innerHeight === 600) &&
    (signals.innerWidth < MIN_DESKTOP_VIEWPORT_WIDTH || signals.innerHeight < MIN_DESKTOP_VIEWPORT_HEIGHT)
  ) {
    const vpRes = await ensureDesktopViewport(page);
    if (vpRes?.rescued) {
      viewportRescued = true;
      viewportBefore = vpRes.before || null;
      if (vpRes.method === 'device_metrics_override') {
        viewportOverrideUsed = true;
      }
      if (vpRes.after) {
        signals.innerWidth = vpRes.after.innerWidth;
        signals.innerHeight = vpRes.after.innerHeight;
        signals.outerWidth = vpRes.after.outerWidth || signals.outerWidth;
        signals.outerHeight = vpRes.after.outerHeight || signals.outerHeight;
      }
    }
  }
  signals.viewportRescued = viewportRescued;
  signals.viewportOverrideUsed = viewportOverrideUsed;
  if (viewportBefore) signals.viewportBefore = viewportBefore;

  const evaluated = evaluateFingerprintSignals(signals, { platform });
  return {
    ...evaluated,
    profileId,
    checkedAt: new Date().toISOString(),
  };
}

/**
 * Format a clear, human-readable alert block whenever fingerprint risks or behavioral fallbacks exist.
 */
export function formatHumanRiskCard(report) {
  const auditFindings = report?.fingerprintAudit?.findings || [];
  const fallbacks = report?.behavioralFallbacks || [];
  if (auditFindings.length === 0 && fallbacks.length === 0) return '';

  const iconOf = (sev) =>
    sev === 'critical' ? '[CRITICAL]' : sev === 'high' ? '[HIGH]' : sev === 'medium' ? '[MEDIUM]' : '[INFO]';

  const lines = [
    '',
    '====================================================================',
    `[指纹与风控主动提示] platform=${report.platform || '?'} mode=${report.mode || '?'} status=${report.status || '?'}`,
    '--------------------------------------------------------------------',
  ];
  if (auditFindings.length > 0) {
    lines.push(`环境/协议指纹发现 (${auditFindings.length} 项):`);
    for (const f of auditFindings) {
      lines.push(`  - ${iconOf(f.severity)} ${f.code}: ${f.message}`);
      if (f.recommendation) lines.push(`      建议: ${f.recommendation}`);
    }
  }
  if (fallbacks.length > 0) {
    lines.push(`运行期行为降级告警 (${fallbacks.length} 项):`);
    for (const b of fallbacks) {
      lines.push(`  - ${iconOf(b.severity)} ${b.code} (${b.step || '-'}): ${b.message}`);
      if (b.recommendation) lines.push(`      建议: ${b.recommendation}`);
    }
  }
  lines.push('====================================================================', '');
  return lines.join('\n');
}

export function parseReportFromOutput(text) {
  const lines = String(text || '').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const idx = lines[i].indexOf(REPORT_PREFIX);
    if (idx !== -1) {
      try {
        return JSON.parse(lines[i].slice(idx + REPORT_PREFIX.length).trim());
      } catch {
        /* ignore malformed line */
      }
    }
  }
  return null;
}

/**
 * Stateful execution telemetry collector & reporter for a single publishing run.
 */
export function createTelemetryReporter({ platform, mode, runId = null, profileId = null, spaceId = null, spaceName = null, pageLabel = null } = {}) {
  const behavioralFallbacks = [];
  let fingerprintAudit = {
    status: 'not_run',
    criticalCount: 0,
    highCount: 0,
    mediumCount: 0,
    lowCount: 0,
    infoCount: 0,
    findings: [],
  };

  function setFingerprintAudit(audit) {
    if (audit) fingerprintAudit = audit;
  }

  function recordFallback({ code, severity = 'high', step = '', message = '', recommendation = '' }) {
    behavioralFallbacks.push({
      code,
      severity,
      step,
      message,
      recommendation,
      at: new Date().toISOString(),
    });
    console.warn(`[fingerprint-fallback] ${code} (${step}): ${message}`);
  }

  function buildReport({ status = 'ok', url = '', draftBackedUp = false, extra = {} } = {}) {
    return {
      platform,
      runId,
      profileId,
      mode,
      status,
      spaceId,
      spaceName,
      pageLabel,
      url,
      draftBackedUp,
      fingerprintAudit: {
        status: fingerprintAudit.status,
        criticalCount: fingerprintAudit.criticalCount || 0,
        highCount: fingerprintAudit.highCount || 0,
        mediumCount: fingerprintAudit.mediumCount || 0,
        lowCount: fingerprintAudit.lowCount || 0,
        infoCount: fingerprintAudit.infoCount || 0,
        findings: fingerprintAudit.findings || [],
      },
      behavioralFallbacks,
      ...extra,
    };
  }

  function assertSafeToProceed({ allowRisk = false, resultFile = null } = {}) {
    const crit = (fingerprintAudit.findings || []).filter((f) => f.severity === 'critical');
    if (crit.length === 0) return true;
    if (allowRisk) {
      console.warn(
        `[fingerprint] 检测到 ${crit.length} 项 CRITICAL 指纹风险，因显式传入 --allow-fingerprint-risk 继续执行`,
      );
      return true;
    }
    const report = buildReport({
      status: 'blocked_critical_fingerprint',
      url: fingerprintAudit.signals?.url || '',
    });
    emitReport({ status: 'blocked_critical_fingerprint', url: report.url, resultFile });
    throw new Error(
      `FINGERPRINT_CRITICAL_BLOCKED: ${crit.map((c) => `${c.code}(${c.message})`).join('; ')}`,
    );
  }

  function emitReport({ status = 'ok', url = '', draftBackedUp = false, resultFile = null, extra = {} } = {}) {
    const report = buildReport({ status, url, draftBackedUp, extra });
    const card = formatHumanRiskCard(report);
    if (card) console.warn(card);
    console.log(`${REPORT_PREFIX}${JSON.stringify(report)}`);
    if (resultFile) {
      try {
        fs.mkdirSync(path.dirname(resultFile), { recursive: true });
        fs.writeFileSync(resultFile, JSON.stringify(report, null, 2), 'utf8');
      } catch (e) {
        console.warn('[report] failed to write resultFile:', e?.message || e);
      }
    }
    return report;
  }

  return {
    setSpaceMeta(meta = {}) {
      if (meta.spaceId != null) spaceId = meta.spaceId;
      if (meta.spaceName != null) spaceName = meta.spaceName;
      if (meta.pageLabel != null) pageLabel = meta.pageLabel;
    },
    setFingerprintAudit,
    recordFallback,
    assertSafeToProceed,
    buildReport,
    emitReport,
  };
}

// ---------------------------------------------------------------------------
// Layer 3 — Static Codebase Anti-Pattern Scanner (CI / Audit Gate)
// ---------------------------------------------------------------------------

export const STATIC_ANTIPATTERN_RULES = [
  {
    code: 'STATIC_PROTO_VALUE_SETTER',
    severity: 'high',
    regex: /HTMLInputElement\.prototype.*['"]value['"]|HTMLTextAreaElement\.prototype.*['"]value['"]/,
    message: '绕过真实键盘输入直接调用 prototype value setter 注入字段值',
  },
  {
    code: 'STATIC_SYNTHETIC_MOUSE_EVENT',
    severity: 'high',
    regex: /dispatchEvent\s*\(\s*new\s+(?:MouseEvent|PointerEvent)\s*\(/,
    message: '在页面内派发 isTrusted=false 的合成 MouseEvent/PointerEvent',
  },
  {
    code: 'STATIC_SYNTHETIC_KEYBOARD_EVENT',
    severity: 'high',
    regex: /dispatchEvent\s*\(\s*new\s+KeyboardEvent\s*\(/,
    message: '在页面内派发 isTrusted=false 的合成 KeyboardEvent',
  },
  {
    code: 'STATIC_INNERHTML_OVERWRITE',
    severity: 'high',
    regex: /\b(?:editor|desc)\s*\.innerHTML\s*=/,
    message: '直接覆写富文本编辑器 innerHTML，绕过编辑器事件与输入轨迹',
  },
  {
    code: 'STATIC_INSTANT_WINDOW_SCROLL',
    severity: 'medium',
    regex: /\bwindow\.scrollTo\s*\(/,
    message: '使用 window.scrollTo 瞬移滚屏，应改用拟人物理滚轮 smoothWheel / scrollToTop / scrollToBottom',
  },
  {
    code: 'STATIC_INSTANT_SCROLL_INTO_VIEW',
    severity: 'medium',
    regex: /\.scrollIntoView\s*\(/,
    message: '使用 DOM scrollIntoView 瞬移滚动，应改用拟人物理滚轮 scrollToBox',
  },
  {
    code: 'STATIC_DOM_UPLOAD_ID_MUTATION',
    severity: 'high',
    regex: /\.\s*id\s*=\s*['"](?:dy-|bili-|wxch-|my_video_uploader|my_batch_uploader|cp_x_)|setAttribute\s*\(\s*['"]data-cp-/,
    message: '向页面文件输入框写入自定义 id / data-cp-* 属性污染 DOM，易被 MutationObserver 捕获',
  },
  {
    code: 'STATIC_RAW_DOM_CLICK',
    severity: 'high',
    regex: /\.[ \t]*click\s*\(\s*\)|\?\.\s*click\s*\(\s*\)/,
    message: '在页面 DOM 中直接调用 el.click()（isTrusted=false），应改用 HumanSession 拟人点击或显式记录受控降级遥测',
  },
  {
    code: 'STATIC_RAW_MOUSE_BYPASS',
    severity: 'medium',
    regex: /\bpage\.mouse\.(?:move|click)\s*\(/,
    message: '直接调用裸 page.mouse.move/click 绕过贝塞尔曲线与真实按压驻留，应改用 HumanSession',
  },
];

/**
 * Scan publishing adapter files for residual bot-fingerprint anti-patterns.
 * Lines annotated with `// @fingerprint-fallback:` (used strictly inside telemetry-logged
 * fallback closures) are exempted from `STATIC_RAW_DOM_CLICK` / `STATIC_INSTANT_SCROLL_INTO_VIEW`.
 */
export function scanCodebaseAntiPatterns(runtimeDir) {
  const targetFiles = [];
  const socialDir = path.join(runtimeDir, 'social');
  if (fs.existsSync(socialDir)) {
    for (const ent of fs.readdirSync(socialDir)) {
      if (ent.endsWith('.mjs')) targetFiles.push(path.join(socialDir, ent));
    }
  }
  const extraFiles = [
    path.join(runtimeDir, 'lib', 'ai_declare.mjs'),
    path.join(runtimeDir, 'lib', 'bilibili_form.mjs'),
    path.join(runtimeDir, 'lib', 'channels_cover.mjs'),
    path.join(runtimeDir, 'lib', 'douyin_stash.mjs'),
    path.join(runtimeDir, 'wechat', 'mp_original_ego.mjs'),
  ];
  for (const f of extraFiles) {
    if (fs.existsSync(f)) targetFiles.push(f);
  }

  const violations = [];
  for (const filePath of targetFiles) {
    const rel = path.relative(runtimeDir, filePath).replace(/\\/g, '/');
    const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
      const hasFallbackTag = line.includes('@fingerprint-fallback:');
      for (const rule of STATIC_ANTIPATTERN_RULES) {
        if (
          hasFallbackTag &&
          (rule.code === 'STATIC_RAW_DOM_CLICK' || rule.code === 'STATIC_INSTANT_SCROLL_INTO_VIEW')
        ) {
          continue;
        }
        if (rule.regex.test(line)) {
          violations.push({
            file: rel,
            line: i + 1,
            code: rule.code,
            severity: rule.severity,
            message: rule.message,
            snippet: trimmed.slice(0, 120),
          });
        }
      }
    }
  }

  return {
    scannedFiles: targetFiles.map((f) => path.relative(runtimeDir, f).replace(/\\/g, '/')),
    violationCount: violations.length,
    violations,
  };
}
