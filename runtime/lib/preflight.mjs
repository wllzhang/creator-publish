/**
 * Zero-browser pre-flight validation & media inspection for creator-publish.
 *
 * Absorbs battle-tested platform rules and media safeguards:
 * - Accurate weighted title counters (Xiaohongshu 0.5/1 ceil<=20, Douyin emoji=2 video<=30/image<=20,
 *   WeChat Channels short<=16 / image<=22, Bilibili video<=80 / dynamic<=20, X media<=70).
 * - Strict calendar + platform schedule window & step rules (Douyin >=120m anti-bounce,
 *   Xiaohongshu >=60m, Bilibili 5-min steps, WeChat Channels <=30d, X 12h AM/PM).
 * - Rotation-aware ffprobe video metadata + 5-frame union cropdetect black-bar mismatch detector
 *   (catches portrait-in-landscape pillarbox & landscape-in-portrait letterbox exports).
 * - Non-blocking codec compatibility warnings (10-bit HEVC + PCM .mov on XHS & X Media Studio).
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { readImageDimensions, parseScheduleTime } from './ego_dom.mjs';

export const ALLOWED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp']);

export const SCHEDULE_PLATFORM_RULES = {
  xiaohongshu: { name: '小红书', minMinutes: 60, maxDays: 14, stepMinutes: 1, persistsInDraft: true },
  douyin: { name: '抖音', minMinutes: 120, maxDays: 14, stepMinutes: 1, persistsInDraft: false },
  bilibili: { name: 'B 站', minMinutes: 5, maxDays: 15, stepMinutes: 5, persistsInDraft: true },
  weixin_channels: { name: '微信视频号', minMinutes: 5, maxDays: 30, stepMinutes: 1, persistsInDraft: false },
  x: { name: 'X（Media Studio）', minMinutes: 5, maxDays: 365 * 5, stepMinutes: 1, persistsInDraft: false },
};

/**
 * Xiaohongshu weighted title counter (ceil, limit 20):
 * ASCII characters (<= 0x7f) count as 0.5, non-ASCII characters count as 1.
 */
export function calcXhsTitleWeight(title) {
  let sum = 0;
  for (const ch of String(title || '')) {
    sum += ch.codePointAt(0) <= 0x7f ? 0.5 : 1;
  }
  return Math.ceil(sum);
}

/**
 * Douyin title length counter (video limit 30, image mode limit 20):
 * Emoji / Extended_Pictographic characters count as 2; regular characters count as 1.
 */
export function calcDouyinTitleLength(title) {
  let sum = 0;
  for (const ch of String(title || '')) {
    sum += /\p{Extended_Pictographic}/u.test(ch) ? 2 : 1;
  }
  return sum;
}

/**
 * Validate title against platform-specific length & punctuation limits.
 */
export function validateTitleForPlatform(platform, title, { contentType = 'video', shortTitle = '' } = {}) {
  const clean = String(title || '').trim();
  const isImage = contentType === 'image';
  const errors = [];
  const warnings = [];
  let length = [...clean].length;
  let limit = null;
  let unit = 'chars';

  if (platform === 'xiaohongshu') {
    length = calcXhsTitleWeight(clean);
    limit = 20;
    unit = 'weighted';
    if (length > limit) {
      errors.push(`小红书标题加权计数为 ${length}/${limit}（超限，ASCII 计 0.5，其余计 1，向上取整）`);
    }
  } else if (platform === 'douyin') {
    length = calcDouyinTitleLength(clean);
    limit = isImage ? 20 : 30;
    unit = 'douyin_chars';
    if (length > limit) {
      errors.push(`抖音${isImage ? '图文' : '视频'}标题字数为 ${length}/${limit}（超限，emoji 计 2 字）`);
    }
  } else if (platform === 'bilibili') {
    length = [...clean].length;
    limit = isImage ? 20 : 80;
    if (length > limit) {
      errors.push(`B 站${isImage ? '动态' : '稿件'}标题字数为 ${length}/${limit}（超限）`);
    }
  } else if (platform === 'weixin_channels') {
    if (isImage) {
      length = [...clean].length;
      limit = 22;
      if (length > limit) {
        errors.push(`微信视频号图文标题字数为 ${length}/${limit}（超限）`);
      }
    } else if (shortTitle) {
      const st = String(shortTitle).trim();
      const stLen = [...st].length;
      if (stLen > 16) {
        errors.push(`微信视频号短标题字数为 ${stLen}/16（超限）`);
      }
      if (st.includes('，')) {
        errors.push('微信视频号短标题禁止包含中文逗号「，」（可用空格替代）');
      }
    }
  } else if (platform === 'x' && !isImage) {
    length = [...clean].length;
    limit = 70;
    if (length > limit) {
      warnings.push(`X Media Studio 媒体标题字数为 ${length}/${limit}（超限，普通推文正文不受此 70 字限制）`);
    }
  }

  return { ok: errors.length === 0, length, limit, unit, errors, warnings };
}

/**
 * Strictly validate calendar date and platform schedule window / step rules.
 * Also enriches parsed schedule with 12-hour AM/PM fields (`hour12`, `ampm`, `time12`) for X Media Studio.
 */
export function validateScheduleForPlatform(platform, rawSchedule, { nowMs = Date.now(), skipWindowCheck = false } = {}) {
  if (rawSchedule == null) return { ok: true, schedule: null, errors: [], warnings: [] };
  const trimmed = String(rawSchedule).trim();
  if (!trimmed || trimmed.toLowerCase() === 'none' || trimmed === '不定时') {
    return { ok: true, schedule: null, errors: [], warnings: [] };
  }

  const errors = [];
  const warnings = [];
  let parsed;
  try {
    parsed = parseScheduleTime(trimmed);
  } catch (err) {
    return { ok: false, schedule: null, errors: [err.message], warnings };
  }
  if (!parsed) {
    return { ok: true, schedule: null, errors: [], warnings: [] };
  }

  // Strict Gregorian calendar check (reject impossible dates like 2026-02-30)
  const { year, month, day, hour, minute } = parsed;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    errors.push(`定时发布时间数值越界: "${trimmed}"`);
  } else {
    const dt = new Date(year, month - 1, day, hour, minute, 0, 0);
    if (
      dt.getFullYear() !== year ||
      dt.getMonth() !== month - 1 ||
      dt.getDate() !== day ||
      dt.getHours() !== hour ||
      dt.getMinutes() !== minute
    ) {
      errors.push(`定时发布日期不存在: "${trimmed}"（请检查大小月或闰年）`);
    }
  }

  const ampm = hour >= 12 ? 'PM' : 'AM';
  const hour12 = hour % 12 === 0 ? 12 : hour % 12;
  const time12 = `${hour12}:${String(minute).padStart(2, '0')} ${ampm}`;
  const enriched = {
    ...parsed,
    hour12,
    ampm,
    time12,
  };

  if (errors.length) {
    return { ok: false, schedule: enriched, errors, warnings };
  }

  const rule = SCHEDULE_PLATFORM_RULES[platform];
  if (rule) {
    if (rule.stepMinutes > 1 && minute % rule.stepMinutes !== 0) {
      errors.push(
        `${rule.name}定时发布分钟仅支持 ${rule.stepMinutes} 分钟整点步长（00/05/.../55），当前 "${parsed.dateTimeStr}" 分钟为 :${String(minute).padStart(2, '0')}`,
      );
    }

    if (!skipWindowCheck) {
      const diffMs = parsed.timestamp - nowMs;
      const minMs = rule.minMinutes * 60 * 1000;
      const maxMs = rule.maxDays * 24 * 60 * 60 * 1000;
      if (diffMs < minMs) {
        const minDesc = rule.minMinutes >= 60 ? `${rule.minMinutes / 60} 小时` : `${rule.minMinutes} 分钟`;
        const hint =
          platform === 'douyin'
            ? '（实测抖音填入不足 2 小时的时间不会弹窗报错，而是静默回弹到最早合法值）'
            : '';
        errors.push(
          `${rule.name}定时发布要求至少提前 ${minDesc}，当前 "${parsed.dateTimeStr}" 距现在仅约 ${Math.floor(diffMs / 60000)} 分钟${hint}`,
        );
      } else if (diffMs > maxMs) {
        errors.push(`${rule.name}定时发布最晚支持未来 ${rule.maxDays} 天内，当前 "${parsed.dateTimeStr}" 超出上限`);
      } else if (diffMs - minMs < 10 * 60 * 1000) {
        warnings.push(
          `${rule.name}定时时间 "${parsed.dateTimeStr}" 紧贴最早提前下限（余量不足 10 分钟），考虑到上传与填稿耗时建议延后 10–15 分钟`,
        );
      }
    }

    if (!rule.persistsInDraft) {
      warnings.push(
        `${rule.name}定时设置不随草稿箱持久化（须在最终留页状态设置并由作者确认，切勿设完再点存草稿）`,
      );
    }
  }

  return { ok: errors.length === 0, schedule: enriched, errors, warnings };
}

/**
 * Probe local video metadata & rotation-adjusted display orientation via ffprobe.
 */
export function probeVideoMeta(videoPath) {
  const absPath = path.resolve(String(videoPath || ''));
  if (!fs.existsSync(absPath)) {
    throw new Error(`视频文件不存在: ${absPath}`);
  }
  const out = execFileSync(
    'ffprobe',
    [
      '-v', 'error',
      '-show_entries', 'format=format_name,duration,size,bit_rate:format_tags=title,comment',
      '-show_entries', 'stream=codec_type,codec_name,profile,pix_fmt,width,height,display_aspect_ratio:stream_side_data=rotation',
      '-of', 'json',
      absPath,
    ],
    { encoding: 'utf8', timeout: 15_000 },
  );
  const info = JSON.parse(out);
  const vStream = (info.streams || []).find((s) => s.codec_type === 'video');
  const aStream = (info.streams || []).find((s) => s.codec_type === 'audio');
  if (!vStream) throw new Error(`视频中未找到有效 video 流: ${absPath}`);

  let rotation = 0;
  for (const sd of vStream.side_data_list || []) {
    if (typeof sd.rotation === 'number') rotation = sd.rotation;
  }
  const absRot = Math.abs(rotation) % 360;
  const swapped = absRot === 90 || absRot === 270;
  const width = swapped ? Number(vStream.height) : Number(vStream.width);
  const height = swapped ? Number(vStream.width) : Number(vStream.height);
  const orientation = height > width ? 'portrait' : width > height ? 'landscape' : 'square';

  return {
    path: absPath.replace(/\\/g, '/'),
    formatName: info.format?.format_name || '',
    durationSec: Number(Number(info.format?.duration || 0).toFixed(2)),
    sizeBytes: Number(info.format?.size || fs.statSync(absPath).size),
    bitRateBps: Number(info.format?.bit_rate || 0),
    videoCodec: vStream.codec_name || '',
    videoProfile: vStream.profile || '',
    pixFmt: vStream.pix_fmt || '',
    audioCodec: aStream?.codec_name || '',
    hasDataTrack: (info.streams || []).some((s) => s.codec_type === 'data'),
    width,
    height,
    rotation,
    orientation,
    tags: info.format?.tags || {},
  };
}

/**
 * Pure active-viewport classifier over sampled cropdetect boxes (unit-testable without ffmpeg).
 */
export function classifyActiveViewport(boxes, width, height, containerOrientation = null) {
  const w = Number(width || 0);
  const h = Number(height || 0);
  const orient = containerOrientation || (h > w ? 'portrait' : w > h ? 'landscape' : 'square');
  if (w <= 0 || h <= 0) return { status: 'skipped', reason: 'invalid_dimensions' };
  if (!Array.isArray(boxes) || boxes.length === 0) {
    return { status: 'skipped', reason: 'no_non_black_frames', samplesCount: 0 };
  }

  const ux1 = Math.min(...boxes.map((b) => b.x1));
  const ux2 = Math.max(...boxes.map((b) => b.x2));
  const uy1 = Math.min(...boxes.map((b) => b.y1));
  const uy2 = Math.max(...boxes.map((b) => b.y2));
  const uw = Math.min(w, ux2 - ux1 + 1);
  const uh = Math.min(h, uy2 - uy1 + 1);

  const activeOrientation = uh > uw ? 'portrait' : uw > uh ? 'landscape' : 'square';
  const fillWidthPct = Number(((uw / w) * 100).toFixed(1));
  const fillHeightPct = Number(((uh / h) * 100).toFixed(1));
  const leftBarPct = Number(((ux1 / w) * 100).toFixed(1));
  const rightBarPct = Number((((w - 1 - ux2) / w) * 100).toFixed(1));
  const topBarPct = Number(((uy1 / h) * 100).toFixed(1));
  const bottomBarPct = Number((((h - 1 - uy2) / h) * 100).toFixed(1));

  const isPillarboxMismatch =
    orient === 'landscape' &&
    activeOrientation === 'portrait' &&
    fillWidthPct < 75 &&
    leftBarPct >= 12 &&
    rightBarPct >= 12;

  const isLetterboxMismatch =
    orient === 'portrait' &&
    activeOrientation === 'landscape' &&
    fillHeightPct < 75 &&
    topBarPct >= 12 &&
    bottomBarPct >= 12;

  let frameMismatchCount = 0;
  for (const b of boxes) {
    const fOrient = b.ch > b.cw ? 'portrait' : b.cw > b.ch ? 'landscape' : 'square';
    const fFillW = (b.cw / w) * 100;
    const fFillH = (b.ch / h) * 100;
    const fLeft = (b.x1 / w) * 100;
    const fRight = ((w - 1 - b.x2) / w) * 100;
    const fTop = (b.y1 / h) * 100;
    const fBottom = ((h - 1 - b.y2) / h) * 100;
    if (
      (orient === 'landscape' && fOrient === 'portrait' && fFillW < 75 && fLeft >= 12 && fRight >= 12) ||
      (orient === 'portrait' && fOrient === 'landscape' && fFillH < 75 && fTop >= 12 && fBottom >= 12)
    ) {
      frameMismatchCount += 1;
    }
  }

  let status = 'ok';
  let mismatchType = null;
  if (isPillarboxMismatch) {
    status = 'mismatch_error';
    mismatchType = 'pillarbox_portrait_in_landscape';
  } else if (isLetterboxMismatch) {
    status = 'mismatch_error';
    mismatchType = 'letterbox_landscape_in_portrait';
  } else if (boxes.length >= 3 && frameMismatchCount / boxes.length >= 0.8) {
    status = 'warning';
    mismatchType = 'majority_frames_orientation_mismatch';
  } else if (
    (fillWidthPct < 75 && leftBarPct >= 12 && rightBarPct >= 12) ||
    (fillHeightPct < 70 && topBarPct >= 15 && bottomBarPct >= 15)
  ) {
    status = 'warning';
    mismatchType = 'heavy_symmetric_black_bars';
  }

  return {
    status,
    mismatchType,
    containerOrientation: orient,
    activeOrientation,
    activeWidth: uw,
    activeHeight: uh,
    activeRatio: uh > 0 ? Number((uw / uh).toFixed(3)) : 0,
    fillWidthPct,
    fillHeightPct,
    barsPct: { left: leftBarPct, right: rightBarPct, top: topBarPct, bottom: bottomBarPct },
    samplesCount: boxes.length,
    frameMismatchCount,
  };
}

/**
 * 5-frame union cropdetect active viewport audit.
 * Uses `-threads 4` (never unbounded CPU) and converts to 8-bit yuv420p so 10-bit TV-range black
 * levels (Y=64) don't defeat `cropdetect=limit=24`.
 */
export function probeVideoActiveViewport(videoPath, videoMeta) {
  const w = Number(videoMeta?.width || 0);
  const h = Number(videoMeta?.height || 0);
  const dur = Number(videoMeta?.durationSec || 0);
  const containerOrientation = videoMeta?.orientation || (h > w ? 'portrait' : w > h ? 'landscape' : 'square');
  if (w <= 0 || h <= 0) {
    return { status: 'skipped', reason: 'invalid_dimensions' };
  }

  const fracs = dur >= 1.5 ? [0.12, 0.30, 0.50, 0.70, 0.88] : [0.5];
  const boxes = [];
  const t0 = Date.now();
  const absPath = path.resolve(String(videoPath));

  for (const frac of fracs) {
    const ts = dur > 0.2 ? Math.max(0.05, Math.min(dur - 0.05, dur * frac)) : 0;
    const proc = spawnSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-v', 'info',
        '-threads', '4',
        '-ss', ts.toFixed(2),
        '-i', absPath,
        '-frames:v', '1',
        '-vf', 'format=yuv420p,cropdetect=limit=24:round=2:reset=0:skip=0',
        '-f', 'null',
        '-',
      ],
      { encoding: 'utf8', timeout: 8_000 },
    );
    if (proc.error) {
      return { status: 'skipped', reason: `ffmpeg_unavailable: ${proc.error.message}`, elapsedMs: Date.now() - t0 };
    }
    const matches = [...(proc.stderr || '').matchAll(/x1:(\d+)\s+x2:(\d+)\s+y1:(\d+)\s+y2:(\d+)\s+w:(\d+)\s+h:(\d+)/g)];
    if (!matches.length) continue;
    const last = matches[matches.length - 1];
    const [x1, x2, y1, y2, cw, ch] = last.slice(1).map(Number);
    if (cw <= 0 || ch <= 0) continue;
    if (cw * ch < w * h * 0.04) continue; // skip pure-black transition frames
    boxes.push({ ts: Number(ts.toFixed(2)), x1, x2, y1, y2, cw, ch });
  }

  return {
    ...classifyActiveViewport(boxes, w, h, containerOrientation),
    elapsedMs: Date.now() - t0,
  };
}

/**
 * Inspect codec & container traits for known platform edge cases (non-blocking warnings).
 */
export function inspectMediaCompatibilityWarnings(videoMeta, platforms = []) {
  if (!videoMeta) return [];
  const warnings = [];
  const pSet = new Set(platforms);
  const is10BitHevc =
    videoMeta.videoCodec === 'hevc' &&
    (/10/.test(videoMeta.pixFmt || '') || /Main 10/i.test(videoMeta.videoProfile || ''));
  const isPcmAudio = /^pcm_/.test(videoMeta.audioCodec || '');
  const isMov = path.extname(videoMeta.path || '').toLowerCase() === '.mov';
  const isHighBitrate = Number(videoMeta.bitRateBps || 0) > 25_000_000;

  if (pSet.has('xiaohongshu') && isMov && (is10BitHevc || isPcmAudio)) {
    warnings.push(
      `小红书兼容提示：成片为 ${videoMeta.videoCodec}(${videoMeta.pixFmt || videoMeta.videoProfile || '10bit'}) / ${videoMeta.audioCodec} .mov，默认直接上传原片（勿提前预防性转码）；仅在实测卡 0% 或页签无响应时再单独转 8-bit H.264 + AAC MP4 兜底`,
    );
  }
  if (pSet.has('x') && (isHighBitrate || (isMov && is10BitHevc && isPcmAudio))) {
    const reasons = [];
    if (isHighBitrate) reasons.push(`码率 ${(videoMeta.bitRateBps / 1_000_000).toFixed(1)} Mbps > 25 Mbps`);
    if (is10BitHevc) reasons.push(`${videoMeta.videoCodec}(${videoMeta.pixFmt || '10bit'})`);
    if (isPcmAudio) reasons.push(`未压缩音频 ${videoMeta.audioCodec}`);
    if (videoMeta.hasDataTrack) reasons.push('含 tmcd 时间码轨');
    warnings.push(
      `X Media Studio 兼容提示（${reasons.join(' + ')}）：若 X 上传后报 MetadataUnavailable（缩略图不可用），仅为 X 单独用 h264_nvenc (yuv420p, bt709, -maxrate 20M) + AAC-LC + -dn -write_tmcd 0 + -movflags +faststart 转标准 MP4 重试`,
    );
  }
  return warnings;
}

/**
 * Verify whether a web player duration matches ffprobe duration within realistic muxer tolerance.
 */
export function isDurationMatch(actualSec, expectedSec) {
  const a = Number(actualSec);
  const e = Number(expectedSec);
  if (!Number.isFinite(a) || a <= 0) return false;
  if (!Number.isFinite(e) || e <= 0) return true;
  const tol = Math.max(4, e * 0.1);
  return Math.abs(a - e) <= tol;
}

/**
 * Compute size-aware upload timeout in ms (minMs + ceil(MB / 50) * 45s, clamped to [minMs, maxMs]).
 */
export function calcUploadTimeoutMs(sizeBytes, minMs = 120_000, maxMs = 600_000) {
  const mb = Math.max(0, Number(sizeBytes || 0) / (1024 * 1024));
  const estimated = Math.round(minMs + Math.ceil(mb / 50) * 45_000);
  return Math.max(minMs, Math.min(maxMs, estimated));
}

/**
 * Validate image list constraints across native image-mode platforms.
 */
export function validateImagesForPlatform(platform, images = []) {
  const errors = [];
  const metas = [];
  if (!Array.isArray(images) || images.length === 0) {
    return { ok: false, errors: ['缺少图片文件列表 (--images)'], metas };
  }
  const maxCount = platform === 'x' ? 4 : 18;
  if (images.length > maxCount) {
    errors.push(`${platform} 图文最多支持 ${maxCount} 张图片，当前提供 ${images.length} 张`);
  }
  const maxBytesByPlatform = {
    weixin_channels: 20 * 1024 * 1024,
    xiaohongshu: 32 * 1024 * 1024,
    douyin: 50 * 1024 * 1024,
    x: 15 * 1024 * 1024,
  };
  const maxBytes = maxBytesByPlatform[platform] || 32 * 1024 * 1024;
  for (const p of images) {
    const absPath = path.resolve(String(p || ''));
    if (!fs.existsSync(absPath)) {
      errors.push(`图片文件不存在: ${absPath}`);
      continue;
    }
    const ext = path.extname(absPath).toLowerCase();
    if (!ALLOWED_IMAGE_EXTS.has(ext)) {
      errors.push(`不支持的图片格式 (${ext}): ${absPath}（请使用 png/jpg/jpeg/webp，禁止 gif）`);
      continue;
    }
    const sizeBytes = fs.statSync(absPath).size;
    if (sizeBytes > maxBytes) {
      errors.push(
        `${platform} 单张图片超过 ${(maxBytes / 1024 / 1024).toFixed(0)} MB 上限: ${absPath} (${(sizeBytes / 1024 / 1024).toFixed(2)} MB)`,
      );
    }
    const dim = readImageDimensions(absPath);
    metas.push({
      path: absPath.replace(/\\/g, '/'),
      sizeBytes,
      width: dim?.width || 0,
      height: dim?.height || 0,
      orientation: dim?.orientation || 'unknown',
    });
  }
  return { ok: errors.length === 0, errors, metas };
}

/**
 * Run a full zero-browser preflight check for one or more platforms.
 */
export function runPreflight({
  platform,
  platforms = null,
  title = '',
  shortTitle = '',
  video = null,
  images = null,
  cover = null,
  coverVertical = null,
  coverHorizontal = null,
  scheduleTime = null,
  allowBlackBars = false,
  skipFrameAudit = false,
  skipWindowCheck = false,
  nowMs = Date.now(),
} = {}) {
  const targetPlatforms = Array.isArray(platforms) && platforms.length ? platforms : platform ? [platform] : [];
  const contentType = images && images.length && !video ? 'image' : 'video';
  const errors = [];
  const warnings = [];
  const titleMetrics = {};
  const schedules = {};

  for (const p of targetPlatforms) {
    if (title) {
      const tr = validateTitleForPlatform(p, title, { contentType, shortTitle });
      titleMetrics[p] = { length: tr.length, limit: tr.limit, unit: tr.unit, ok: tr.ok };
      errors.push(...tr.errors);
      warnings.push(...tr.warnings);
    }
    if (scheduleTime) {
      const sr = validateScheduleForPlatform(p, scheduleTime, { nowMs, skipWindowCheck });
      schedules[p] = sr.schedule;
      errors.push(...sr.errors);
      warnings.push(...sr.warnings);
    }
  }

  let videoMeta = null;
  let activeViewport = null;
  if (contentType === 'video' && video) {
    const absVideo = path.resolve(String(video));
    if (!fs.existsSync(absVideo)) {
      errors.push(`视频文件不存在: ${absVideo}`);
    } else {
      try {
        videoMeta = probeVideoMeta(absVideo);
        warnings.push(...inspectMediaCompatibilityWarnings(videoMeta, targetPlatforms));
        if (!skipFrameAudit) {
          activeViewport = probeVideoActiveViewport(absVideo, videoMeta);
          if (activeViewport.status === 'mismatch_error') {
            const desc =
              activeViewport.mismatchType === 'pillarbox_portrait_in_landscape'
                ? `疑似「竖屏素材误导成横屏时间线」（左右黑边 ${activeViewport.barsPct.left}%/${activeViewport.barsPct.right}%，有效宽仅占 ${activeViewport.fillWidthPct}%）`
                : `疑似「横屏素材误导成竖屏时间线」（上下黑边 ${activeViewport.barsPct.top}%/${activeViewport.barsPct.bottom}%，有效高仅占 ${activeViewport.fillHeightPct}%）`;
            const msg = `成片有效画幅与容器方向冲突：${desc}。容器 ${videoMeta.width}x${videoMeta.height}(${videoMeta.orientation})，有效画面 ${activeViewport.activeWidth}x${activeViewport.activeHeight}(${activeViewport.activeOrientation})。如确认需带黑边发布，请传入 --allow-black-bars 放行`;
            if (allowBlackBars) warnings.push(`[allow-black-bars 已放行] ${msg}`);
            else errors.push(msg);
          } else if (activeViewport.status === 'warning') {
            warnings.push(
              `成片存在较明显对称黑边或主体帧方向异常（${activeViewport.mismatchType}）：容器 ${videoMeta.width}x${videoMeta.height}，有效画面 ${activeViewport.activeWidth}x${activeViewport.activeHeight}`,
            );
          }
        }
      } catch (err) {
        errors.push(`视频探测失败: ${err.message}`);
      }
    }
  }

  let imageMetas = null;
  if (contentType === 'image' && images) {
    for (const p of targetPlatforms) {
      const ir = validateImagesForPlatform(p, images);
      errors.push(...ir.errors);
      if (!imageMetas) imageMetas = ir.metas;
    }
  }

  const covers = {};
  for (const [k, rawPath] of [
    ['cover', cover],
    ['coverVertical', coverVertical],
    ['coverHorizontal', coverHorizontal],
  ]) {
    if (!rawPath) continue;
    const absCov = path.resolve(String(rawPath));
    if (!fs.existsSync(absCov)) {
      errors.push(`封面 ${k} 文件不存在: ${absCov}`);
    } else {
      const dim = readImageDimensions(absCov);
      covers[k] = {
        path: absCov.replace(/\\/g, '/'),
        sizeBytes: fs.statSync(absCov).size,
        width: dim?.width || 0,
        height: dim?.height || 0,
        orientation: dim?.orientation || 'unknown',
      };
    }
  }

  return {
    ok: errors.length === 0,
    contentType,
    platforms: targetPlatforms,
    titleMetrics,
    schedules,
    video: videoMeta,
    activeViewport,
    images: imageMetas,
    covers,
    errors,
    warnings,
  };
}
