import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { abs } from './load_job.mjs';

/** Resolve default screenshot output directory. */
export function resolveShotDir(job) {
  return job?.shotDir ? abs(job.shotDir) : path.join(os.tmpdir(), 'creator-publish-shots');
}

/** Normalize hashtag / topic keywords (strip leading `#`, trim, dedup, optional cap). */
export function normalizeTopics(list, { max } = {}) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const t = String(raw || '').replace(/^#/, '').trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    if (max != null && out.length >= max) break;
  }
  return out;
}

const GENERIC_TOPIC_TAGS = new Set([
  '脉源归真', '万物溯源', '信息溯源', '硬核科普', '科普', '科普一下',
  '冷知识', '涨知识', '知识', '科普知识', '科技科普', '生活记录', '原创',
]);

const GENERAL_EXPLAINER_HINTS = [
  '科普', '知识', '科技', '汽车', '用车', '财经', '社会', '民生', '热点', '观察', '生活', '播客',
];

/**
 * Derive ordered search/matching keywords for platform hotspot, topic suggestion, and activity selection.
 * @param {{ title?: string, topics?: string[], hotspot?: string, activity?: string }} [job]
 * @returns {string[]}
 */
export function deriveHotspotKeywords(job = {}) {
  const out = [];
  const seen = new Set();
  const push = (raw) => {
    const s = String(raw || '').replace(/^#/, '').trim();
    if (!s || seen.has(s)) return;
    seen.add(s);
    out.push(s);
  };
  const splitList = (v) =>
    String(v || '')
      .split(/[,，、|]+/)
      .map((x) => x.trim())
      .filter(Boolean);

  for (const h of splitList(job?.hotspot)) push(h);
  for (const a of splitList(job?.activity)) push(a);

  const topics = normalizeTopics(job?.topics);
  for (const t of topics) {
    if (!GENERIC_TOPIC_TAGS.has(t)) push(t);
  }

  const title = String(job?.title || '').trim();
  if (title) {
    const clauses = title
      .split(/[？?！!：:，,、。\s「」『』“”"()（）]+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 2 && s.length <= 12);
    for (const c of clauses) push(c);
  }

  for (const t of topics) push(t);
  return out;
}

/**
 * Clean a topic / activity suggestion text by removing leading `#` and trailing heat counts.
 * @param {string} raw
 * @returns {string}
 */
export function cleanSuggestLabel(raw) {
  let s = String(raw || '').split(/\r?\n/)[0].replace(/[\u00a0]+/g, ' ').trim();
  s = s.replace(/^#\s*/, '').trim();
  // Strip trailing metrics like "12179.1亿", "35.6万次浏览", "200万热度", "活动", "HOT"
  s = s
    .replace(
      /\s+(?:\d+(?:\.\d+)?\s*[万亿kwKW]+.*|\d+\s*(?:次浏览|次播放|浏览|播放|在看|讨论|热度|参与).*|活动|HOT|热)$/i,
      '',
    )
    .trim();
  return s;
}

/**
 * Score how well a candidate label matches ordered keywords (higher is better; 0 = unrelated).
 * @param {string} candidateText
 * @param {string[]} keywords
 * @param {{ includeGeneralHints?: boolean }} [opts]
 * @returns {number}
 */
export function scoreCandidateMatch(candidateText, keywords = [], { includeGeneralHints = false } = {}) {
  const clean = cleanSuggestLabel(candidateText).toLowerCase();
  const raw = String(candidateText || '').toLowerCase();
  if (!clean) return 0;

  let best = 0;
  for (let i = 0; i < keywords.length; i++) {
    const kw = String(keywords[i] || '').replace(/^#/, '').trim().toLowerCase();
    if (!kw) continue;
    const priorityBoost = Math.max(10, 40 - i * 3);
    if (clean === kw) {
      best = Math.max(best, 1000 + priorityBoost);
    } else if (clean.startsWith(kw)) {
      best = Math.max(best, 700 + priorityBoost);
    } else if (clean.includes(kw)) {
      best = Math.max(best, 500 + priorityBoost);
    } else if (kw.includes(clean) && clean.length >= 2) {
      best = Math.max(best, 350 + priorityBoost);
    }
  }

  if (best === 0 && includeGeneralHints) {
    for (let i = 0; i < GENERAL_EXPLAINER_HINTS.length; i++) {
      const hint = GENERAL_EXPLAINER_HINTS[i];
      if (clean.includes(hint) || raw.includes(hint)) {
        best = Math.max(best, 120 - i * 4);
      }
    }
  }
  return best;
}

/**
 * Capture a screenshot safely without failing when the browser window is minimized.
 * @param {object} page - Ego browser page instance.
 * @param {string} filePath - Target PNG/JPG file path.
 */
export async function safeShot(page, filePath, opts = {}) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    await page.screenshot({ path: filePath, ...opts });
    return true;
  } catch (e) {
    if (opts?.fullPage) {
      try {
        await page.screenshot({ path: filePath });
        return true;
      } catch (_) {
        /* fallback failed */
      }
    }
    console.warn('[shot] skipped:', String(e?.message || e).slice(0, 100));
    return false;
  }
}

/**
 * Evaluate a callback across document, top-level iframes, and wujie-app shadowRoot/iframe.
 * Callback receives `(roots, arg)` where `roots` is `[{ name, root }, ...]`.
 *
 * Note: `fn` is rehydrated in the page via Function (same constraint as Puppeteer/
 * Playwright — nested functions cannot be passed as evaluate args).
 * @param {object} page - Ego browser page instance.
 * @param {(roots: Array<{name: string, root: Document|ShadowRoot}>, arg: any) => any} fn
 * @param {any} [arg]
 */
export async function evalAllRoots(page, fn, arg) {
  return page.evaluate(
    ({ src, a }) => {
      const roots = [];
      const seen = new Set();
      const push = (name, root, offsetX = 0, offsetY = 0) => {
        if (!root || seen.has(root)) return;
        seen.add(root);
        roots.push({ name, root, offsetX, offsetY });
      };

      push('document', document, 0, 0);

      const wj = document.querySelector('wujie-app');
      if (wj?.shadowRoot) {
        push('wujie-shadow', wj.shadowRoot, 0, 0);
        const wjIfr = wj.shadowRoot.querySelector('iframe');
        if (wjIfr) {
          try {
            const doc = wjIfr.contentDocument || wjIfr.contentWindow?.document;
            const ir = wjIfr.getBoundingClientRect();
            push('wujie-iframe', doc, ir.left || 0, ir.top || 0);
          } catch {
            /* cross-origin wujie iframe */
          }
        }
      }

      for (const ifr of Array.from(document.querySelectorAll('iframe'))) {
        try {
          const doc = ifr?.contentDocument || ifr?.contentWindow?.document;
          const ir = ifr.getBoundingClientRect();
          push('top-iframe', doc, ir.left || 0, ir.top || 0);
        } catch {
          /* cross-origin iframe */
        }
      }

      const runner = new Function(`return (${src})`)();
      return runner(roots, a);
    },
    { src: fn.toString(), a: arg },
  );
}

/**
 * Parse colloquial, ISO, or standard date-time string into structured schedule info.
 * Supports:
 *   - "2026-11-17 11:30"
 *   - "2026-11-17T11:30:00"
 *   - "2026/11/17 11:30"
 *   - "17日早上11.30", "17日11:30", "11月17日 11:30", "11-17 11:30"
 * @param {string} raw
 * @returns {{ year: number, month: number, day: number, hour: number, minute: number, dateStr: string, timeStr: string, dateTimeStr: string, timestamp: number } | null}
 */
export function parseScheduleTime(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  if (!s) return null;

  let year, month, day, hour, minute;
  const now = new Date();

  // Pattern 1: standard YYYY-MM-DD HH:mm(:ss)? or YYYY/MM/DD or with T
  const mFull = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})[ T](\d{1,2})[:.](\d{1,2})(?::(\d{1,2}))?$/);
  if (mFull) {
    year = Number(mFull[1]);
    month = Number(mFull[2]);
    day = Number(mFull[3]);
    hour = Number(mFull[4]);
    minute = Number(mFull[5]);
  } else {
    // Pattern 2: Chinese or short format: e.g. "17日早上11.30", "11月17日 11:30", "11-17 11:30"
    const mChinese = s.match(
      /(?:(\d{4})[年/-])?(?:(\d{1,2})[月/-])?(\d{1,2})[日号]?[ \t]*(?:(早上|上午|下午|晚上|中午))?[ \t]*(\d{1,2})[:.点时](\d{1,2})/,
    );
    if (mChinese) {
      year = mChinese[1] ? Number(mChinese[1]) : now.getFullYear();
      month = mChinese[2] ? Number(mChinese[2]) : now.getMonth() + 1;
      day = Number(mChinese[3]);
      let h = Number(mChinese[5]);
      const ampm = mChinese[4];
      if ((ampm === '下午' || ampm === '晚上') && h < 12) h += 12;
      if (ampm === '中午' && h < 11) h += 12;
      hour = h;
      minute = Number(mChinese[6]);
    } else {
      const d = new Date(s);
      if (!isNaN(d.getTime())) {
        year = d.getFullYear();
        month = d.getMonth() + 1;
        day = d.getDate();
        hour = d.getHours();
        minute = d.getMinutes();
      } else {
        throw new Error(`无法解析定时发布时间: "${raw}"`);
      }
    }
  }

  const pad = (n) => String(n).padStart(2, '0');
  const dateStr = `${year}-${pad(month)}-${pad(day)}`;
  const timeStr = `${pad(hour)}:${pad(minute)}`;
  const dateTimeStr = `${dateStr} ${timeStr}`;
  const timestamp = new Date(year, month - 1, day, hour, minute).getTime();

  return {
    year,
    month,
    day,
    hour,
    minute,
    dateStr,
    timeStr,
    dateTimeStr,
    timestamp,
  };
}

/**
 * Prevent Chromium from popping up a native OS file-chooser dialog on top of all Ego spaces
 * if any page click triggers `<input type="file">.click()`. CDP `DOM.setFileInputFiles`
 * (`page.setInputFiles`) continues to work silently with zero native OS window.
 */
export async function suppressNativeFileDialog(page) {
  if (typeof page?.cdp !== 'function') return false;
  try {
    await page.cdp('Page.setInterceptFileChooserDialog', { enabled: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Pure-Node image dimension reader for PNG, JPEG, and WebP headers (zero dependencies).
 * Returns `{ width, height, orientation: 'vertical'|'horizontal'|'square' }` or null.
 */
export function readImageDimensions(filePath) {
  if (!filePath) return null;
  const norm = String(filePath).replace(/\//g, path.sep);
  if (!fs.existsSync(norm)) return null;
  try {
    const fd = fs.openSync(norm, 'r');
    const buf = Buffer.alloc(65536);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    if (bytesRead < 24) return null;

    // PNG: 89 50 4E 47 0D 0A 1A 0A, IHDR width/height at bytes 16..23
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      const width = buf.readUInt32BE(16);
      const height = buf.readUInt32BE(20);
      return classifyDim(width, height);
    }

    // JPEG: FF D8 ... SOF0..SOF3 (FF C0..C3)
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      let off = 2;
      while (off + 9 < bytesRead) {
        if (buf[off] !== 0xff) break;
        const marker = buf[off + 1];
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          off += 2;
          continue;
        }
        const segLen = buf.readUInt16BE(off + 2);
        if (
          marker === 0xc0 ||
          marker === 0xc1 ||
          marker === 0xc2 ||
          marker === 0xc3 ||
          marker === 0xc5 ||
          marker === 0xc6 ||
          marker === 0xc7 ||
          marker === 0xc9 ||
          marker === 0xca ||
          marker === 0xcb
        ) {
          const height = buf.readUInt16BE(off + 5);
          const width = buf.readUInt16BE(off + 7);
          return classifyDim(width, height);
        }
        if (segLen < 2) break;
        off += 2 + segLen;
      }
    }

    // WebP: RIFF....WEBP
    if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
      const chunk = buf.toString('ascii', 12, 16);
      if (chunk === 'VP8X' && bytesRead >= 30) {
        const width = 1 + buf[24] + (buf[25] << 8) + (buf[26] << 16);
        const height = 1 + buf[27] + (buf[28] << 8) + (buf[29] << 16);
        return classifyDim(width, height);
      }
      if (chunk === 'VP8 ' && bytesRead >= 30) {
        const width = buf.readUInt16LE(26) & 0x3fff;
        const height = buf.readUInt16LE(28) & 0x3fff;
        return classifyDim(width, height);
      }
      if (chunk === 'VP8L' && bytesRead >= 25) {
        const bits = buf.readUInt32LE(21);
        const width = (bits & 0x3fff) + 1;
        const height = ((bits >> 14) & 0x3fff) + 1;
        return classifyDim(width, height);
      }
    }
  } catch {
    /* ignore malformed headers */
  }
  return null;
}

function classifyDim(width, height) {
  if (!width || !height) return null;
  const orientation = height > width ? 'vertical' : width > height ? 'horizontal' : 'square';
  return { width, height, orientation };
}

/**
 * Sanitize a raw title into a WeChat Channels compliant short title (<= 16 chars).
 *
 * WeChat Channels enforces a strict character whitelist on short titles:
 * "标题包含特殊字符，符号仅支持书名号、引号、冒号、加号、问号、百分号、摄氏度，逗号可用空格代替"
 * Allowed punctuation: 《》 "" '' “” ‘’ : ： + ? ？ % ℃ and spaces.
 * All other punctuation (e.g. ｜, |, ！, !, —, -, ，, ,, 【】, 「」, etc.) is replaced with spaces.
 */
export function toChannelsShortTitle(raw, { maxChars = 16 } = {}) {
  const s = String(raw || '')
    .replace(/＋/g, '+')
    .replace(/％/g, '%')
    .replace(/[^\p{L}\p{N}《》"'“”‘’:：+?？%℃\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(s);
  if (chars.length <= maxChars) return s;
  return chars
    .slice(0, maxChars)
    .join('')
    .replace(/[:：\s]+$/, '')
    .trim();
}

/**
 * Strictly verify whether an input's read-back schedule string matches the expected schedule
 * (comparing year, month, day, hour, and minute rather than falling back to the target string).
 */
export function matchesScheduleTime(actualRaw, expectedSchedule) {
  const expected =
    typeof expectedSchedule === 'string'
      ? parseScheduleTime(expectedSchedule)
      : expectedSchedule && typeof expectedSchedule === 'object'
        ? expectedSchedule
        : null;
  if (!expected) {
    return { matched: false, actualNormalized: null, expectedNormalized: null };
  }
  const pad = (n) => String(n).padStart(2, '0');
  const expectedNormalized =
    expected.dateTimeStr ||
    `${expected.year}-${pad(expected.month)}-${pad(expected.day)} ${pad(expected.hour)}:${pad(expected.minute)}`;

  const s = String(actualRaw || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) {
    return { matched: false, actualNormalized: null, expectedNormalized };
  }

  let parsed = null;
  const mIso = s.match(/(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})[日号]?\s*[T ]?\s*(\d{1,2})[:.时](\d{1,2})(?::\d{1,2})?/);
  if (mIso) {
    parsed = {
      year: Number(mIso[1]),
      month: Number(mIso[2]),
      day: Number(mIso[3]),
      hour: Number(mIso[4]),
      minute: Number(mIso[5]),
    };
  }
  if (!parsed) {
    return { matched: false, actualNormalized: null, expectedNormalized };
  }

  const actualNormalized = `${parsed.year}-${pad(parsed.month)}-${pad(parsed.day)} ${pad(parsed.hour)}:${pad(parsed.minute)}`;
  const matched =
    parsed.year === Number(expected.year) &&
    parsed.month === Number(expected.month) &&
    parsed.day === Number(expected.day) &&
    parsed.hour === Number(expected.hour) &&
    parsed.minute === Number(expected.minute);
  return { matched, actualNormalized, expectedNormalized };
}

/**
 * Inspect caption editor text for safe hashtag insertion (prevents consecutive topics gluing
 * into `#tag1tag2` when an editor button fails to insert `#` or omits a trailing separator space).
 */
export function analyzeCaptionHashtagState(rawText, topic = '') {
  const text = String(rawText || '')
    .replace(/[\u200b\u200c\u200d\ufeff]/g, '')
    .replace(/\u00a0/g, ' ');
  const trimmedEnd = text.trimEnd();
  const endsWithWhitespace = text.length === 0 || /\s$/.test(text);
  const endsWithHashTrigger = /(?:^|\s)#\n*$/.test(text);
  const cleanTopic = String(topic || '').replace(/^#/, '').trim();
  let hasStandaloneTopic = false;
  if (cleanTopic) {
    const tokens = trimmedEnd.split(/\s+/).filter(Boolean);
    hasStandaloneTopic = tokens.includes(`#${cleanTopic}`);
  }
  return {
    endsWithWhitespace,
    endsWithHashTrigger,
    hasStandaloneTopic,
  };
}

/**
 * Verify that a Douyin creator URL is still inside the video publish/upload editor
 * (and has NOT navigated away to `/content/manage`, `/content/draft`, or login).
 */
export function isDouyinPublishEditorUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return false;
  try {
    const u = new URL(s);
    if (!/(^|\.)creator\.douyin\.com$/i.test(u.hostname)) return false;
    const p = u.pathname.toLowerCase();
    if (p.includes('/content/manage')) return false;
    return (
      p.includes('/content/post/video') ||
      p.includes('/content/publish') ||
      p.includes('/content/upload')
    );
  } catch {
    return false;
  }
}

/**
 * Dynamic progress-aware upload watchdog for large-video uploads (e.g. 500MB+ 2K videos on slow uplink).
 * Renews the active deadline whenever upload progress advances (up to `maxTotalTimeoutMs`),
 * while still failing promptly if progress stalls for `stallTimeoutMs`.
 */
export function createUploadWatchdog({
  baseTimeoutMs = 600_000,
  stallTimeoutMs = 240_000,
  maxTotalTimeoutMs = 1_800_000,
  nowFn = () => Date.now(),
} = {}) {
  const safeBase = Math.max(10_000, Number(baseTimeoutMs) || 600_000);
  const safeStall = Math.max(10_000, Number(stallTimeoutMs) || 240_000);
  const safeMax = Math.max(safeBase, Number(maxTotalTimeoutMs) || 1_800_000);
  const startedAt = nowFn();
  let deadline = startedAt + safeBase;
  let lastProgressAt = startedAt;
  let lastProgressKey = null;
  let sawProgress = false;
  let progressMoves = 0;

  return {
    baseTimeoutMs: safeBase,
    stallTimeoutMs: safeStall,
    maxTotalTimeoutMs: safeMax,
    update({ uploading = false, progressKey = null, now = nowFn() } = {}) {
      const key = progressKey != null && String(progressKey).trim() ? String(progressKey).trim() : null;
      let renewed = false;
      if (uploading && key) {
        if (!sawProgress) {
          sawProgress = true;
          lastProgressKey = key;
          lastProgressAt = now;
        } else if (key !== lastProgressKey) {
          progressMoves++;
          lastProgressKey = key;
          lastProgressAt = now;
          const extended = Math.min(startedAt + safeMax, now + safeStall);
          if (extended > deadline) {
            deadline = extended;
            renewed = true;
          }
        }
      }
      const hardExpired = now >= startedAt + safeMax;
      const deadlineReached = now >= deadline;
      // Never cut short below baseTimeoutMs, and never fire stalled during indeterminate (key === null) transcoding
      const stalled = Boolean(
        !hardExpired &&
          deadlineReached &&
          uploading &&
          key &&
          sawProgress &&
          now >= startedAt + safeBase &&
          now - lastProgressAt >= safeStall,
      );
      const expired = hardExpired || deadlineReached;
      return {
        expired,
        stalled,
        hardExpired,
        renewed,
        elapsedMs: Math.max(0, now - startedAt),
        remainingMs: Math.max(0, deadline - now),
        deadline,
        lastProgressKey,
        sawProgress,
        progressMoves,
      };
    },
  };
}

/**
 * Pick the best `<input type="file">` candidate index when a selector matches multiple nodes
 * (e.g. after reload when one input is visible and one is hidden).
 * Prefers enabled + directly visible > enabled + visible parent wrapper > first enabled > 0.
 */
export function pickBestFileInputIndex(candidates = []) {
  if (!Array.isArray(candidates) || candidates.length === 0) return 0;
  const enabled = candidates.filter((c) => !c?.disabled);
  const pool = enabled.length > 0 ? enabled : candidates;
  const directVisible = pool.find((c) => c?.visible === true);
  if (directVisible && Number.isInteger(directVisible.index)) return directVisible.index;
  const parentVisible = pool.find((c) => c?.parentVisible === true);
  if (parentVisible && Number.isInteger(parentVisible.index)) return parentVisible.index;
  return Number.isInteger(pool[0]?.index) ? pool[0].index : 0;
}

const HOTSPOT_STOP_TERMS = new Set([
  '什么', '怎么', '为什么', '为何', '如何', '哪些', '哪里', '多少', '是否', '能否', '可以', '真的', '到底',
  '最新', '消息', '曝光', '回应', '发声', '表示', '透露', '宣布', '发布', '出现', '发生', '开始', '传闻',
  '今天', '今日', '刚刚', '正式', '已经', '正在', '竟然', '居然', '原来', '其实', '如果', '因为', '所以',
  '但是', '不过', '还是', '或者', '以及', '关于', '这个', '那个', '我们', '他们', '自己', '一个', '没有',
  '不是', '的是', '发现', '存在', '证据', '人类', '世界', '中国', '美国', '真相', '揭秘', '黑科技',
  '视频', '网友', '大家', '官方', '媒体', '报道', '热点', '话题', '事件', '情况', '问题', '原因',
]);

function extractDomainTerms(rawText) {
  const s = String(rawText || '').toLowerCase();
  if (!s) return [];
  const out = [];
  const seen = new Set();
  const push = (t) => {
    const clean = t.trim();
    if (!clean || seen.has(clean) || HOTSPOT_STOP_TERMS.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };
  for (const m of s.matchAll(/[a-z0-9]+(?:[.+_-][a-z0-9]+)*/g)) {
    const tok = m[0];
    // Require at least one ASCII letter (keeps 5g/6g/ai/gpt4, rejects bare years/numbers like 2026/100)
    if (tok.length >= 2 && /[a-z]/i.test(tok)) push(tok);
  }
  for (const seg of s.split(/[^\u4e00-\u9fa5]+/)) {
    if (seg.length < 2) continue;
    if (seg.length <= 6) push(seg);
    for (let i = 0; i <= seg.length - 3; i++) {
      push(seg.slice(i, i + 3));
    }
    for (let i = 0; i <= seg.length - 2; i++) {
      push(seg.slice(i, i + 2));
    }
  }
  return out;
}

/**
 * Conservative semantic relevance evaluator for Douyin auto-hotspot association.
 * Prevents a single broad entity keyword (e.g. "马斯克") from auto-binding an unrelated
 * trending headline (e.g. "马斯克称未发现外星人存在证据") on a 5G/6G/Starlink video.
 */
export function scoreHotspotRelevance(
  candidateText,
  { title = '', body = '', topics = [], explicitHotspot = '', keywords = [] } = {},
) {
  const clean = cleanSuggestLabel(candidateText);
  const cleanLower = clean.toLowerCase();
  if (!cleanLower) {
    return { accepted: false, score: 0, matchedConcepts: [], coverageRatio: 0, reason: 'empty_candidate' };
  }

  // 1. Explicit user-specified `--hotspot` override
  const explicitList = String(explicitHotspot || '')
    .split(/[,，、|]+/)
    .map((x) => x.replace(/^#/, '').trim())
    .filter(Boolean);
  if (explicitList.length > 0) {
    const expScore = scoreCandidateMatch(clean, explicitList, { includeGeneralHints: false });
    return {
      accepted: expScore >= 500,
      score: expScore,
      matchedConcepts: expScore >= 500 ? explicitList : [],
      coverageRatio: expScore >= 1000 ? 1 : expScore >= 500 ? 0.6 : 0,
      reason: expScore >= 500 ? 'explicit_hotspot_match' : 'explicit_hotspot_mismatch',
    };
  }

  // 2. Build distinct non-generic domain terms from topics, keywords, and title
  const rawSpecific = [];
  const seenSpecific = new Set();
  const pushSpecific = (t) => {
    const norm = String(t || '').replace(/^#/, '').trim();
    const low = norm.toLowerCase();
    if (!low || low.length < 2 || seenSpecific.has(low) || GENERIC_TOPIC_TAGS.has(norm) || HOTSPOT_STOP_TERMS.has(low)) {
      return;
    }
    if (/^[0-9.+_-]+$/.test(low)) return;
    seenSpecific.add(low);
    rawSpecific.push(low);
  };

  for (const t of normalizeTopics(topics)) pushSpecific(t);
  for (const k of Array.isArray(keywords) ? keywords : []) pushSpecific(k);
  const titleStr = String(title || '').trim();
  // Restrict extra-concept cross-check strictly to title + topics (never raw 600-char body prose!)
  const titleContextText = `${titleStr} ${normalizeTopics(topics).join(' ')}`.toLowerCase();

  // Also include letter-bearing alphanumeric tokens from title (e.g. 5g, 6g, ai, deepseek — not pure years like 2026)
  for (const m of titleStr.toLowerCase().matchAll(/[a-z0-9]+(?:[.+_-][a-z0-9]+)*/g)) {
    if (m[0].length >= 2 && /[a-z]/i.test(m[0])) pushSpecific(m[0]);
  }

  // Exact match to a non-generic specific keyword
  if (rawSpecific.some((kw) => cleanLower === kw)) {
    return {
      accepted: true,
      score: 1000,
      matchedConcepts: [cleanLower],
      coverageRatio: 1,
      reason: 'exact_keyword_match',
    };
  }

  // Match longest non-overlapping specific keywords inside `cleanLower`
  const sortedSpecific = [...rawSpecific].sort((a, b) => b.length - a.length);
  const covered = new Array(cleanLower.length).fill(false);
  const specificMatches = [];
  const matchedConcepts = [];
  let longestMatchLen = 0;

  const markSpan = (term) => {
    let idx = cleanLower.indexOf(term);
    while (idx !== -1) {
      let overlaps = false;
      for (let i = idx; i < idx + term.length; i++) {
        if (covered[i]) {
          overlaps = true;
          break;
        }
      }
      if (!overlaps) {
        for (let i = idx; i < idx + term.length; i++) covered[i] = true;
        matchedConcepts.push(term);
        if (term.length > longestMatchLen) longestMatchLen = term.length;
        return true;
      }
      idx = cleanLower.indexOf(term, idx + 1);
    }
    return false;
  };

  for (const kw of sortedSpecific) {
    if (markSpan(kw)) {
      specificMatches.push(kw);
    }
  }

  // Only cross-check uncovered remainder against title+topics when at least 1 specific keyword matched
  const extraMatches = [];
  if (specificMatches.length >= 1) {
    let remainder = '';
    for (let i = 0; i < cleanLower.length; i++) {
      remainder += covered[i] ? ' ' : cleanLower[i];
    }
    const remainderTerms = extractDomainTerms(remainder).sort((a, b) => b.length - a.length);
    for (const term of remainderTerms) {
      if (term.length < 2) continue;
      if (!titleContextText.includes(term)) continue;
      if (markSpan(term)) {
        extraMatches.push(term);
      }
    }
  }

  const coveredChars = covered.filter(Boolean).length;
  const effectiveLen = cleanLower.replace(/\s+/g, '').length || 1;
  const coverageRatio = Math.min(1, coveredChars / effectiveLen);
  const strongExtraCount = extraMatches.filter((t) => t.length >= 3 || /[a-z]/i.test(t)).length;
  const effectiveMultiConcept =
    specificMatches.length >= 2 ||
    (specificMatches.length >= 1 && strongExtraCount >= 1) ||
    (specificMatches.length >= 1 && extraMatches.length >= 1 && coverageRatio >= 0.45);
  const conceptCount = matchedConcepts.length;

  const highConfidence =
    effectiveMultiConcept ||
    (specificMatches.length >= 1 && coverageRatio >= 0.55) ||
    (longestMatchLen >= 5 && coverageRatio >= 0.4);

  const score = highConfidence
    ? Math.round(500 + conceptCount * 150 + coverageRatio * 300)
    : Math.round(conceptCount * 80 + coverageRatio * 100);

  return {
    accepted: highConfidence,
    score,
    matchedConcepts,
    extraMatches,
    coverageRatio: Number(coverageRatio.toFixed(3)),
    reason: highConfidence
      ? effectiveMultiConcept
        ? 'multi_concept_cross_match'
        : 'high_coverage_match'
      : specificMatches.length === 0
        ? 'no_domain_overlap'
        : 'single_term_low_coverage',
  };
}

