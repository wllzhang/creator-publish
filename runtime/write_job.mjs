#!/usr/bin/env node
/**
 * Write creator-publish job.json.
 * Always: --platform --profile-id (except wechat_mp API-only)
 * Never a "content directory" — only field values or absolute file paths.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs, need } from './lib/cli_args.mjs';
import { tmpJoin } from './lib/ego_util.mjs';
import { parseScheduleTime } from './lib/ego_dom.mjs';
import { validateScheduleForPlatform } from './lib/preflight.mjs';

import { assertSupportedMode } from './lib/social_modes.mjs';
import { randomUUID } from 'node:crypto';

const PLATFORMS = new Set([
  'douyin', 'bilibili', 'weixin_channels', 'xiaohongshu', 'wechat_mp',
  'fanqie_short', 'ximalaya_audio', 'kdp_ebook', 'x', 'youtube',
]);
const DEFAULT_MODE = {
  douyin: 'ready', bilibili: 'ready', weixin_channels: 'ready', xiaohongshu: 'ready', wechat_mp: 'ready',
  x: 'ready', youtube: 'ready',
  fanqie_short: 'submit', ximalaya_audio: 'submit', kdp_ebook: 'submit',
};

function absOrNull(p) {
  if (!p) return null;
  return path.resolve(String(p)).replace(/\\/g, '/');
}

function splitList(s) {
  return String(s || '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
}

function readMaybeFile(value, fileFlag) {
  if (fileFlag) return fs.readFileSync(path.resolve(fileFlag), 'utf8');
  if (value === undefined || value === null) return null;
  return String(value);
}

function parseBoolFlag(val, defaultVal = false) {
  if (val === undefined || val === null || val === '') return defaultVal;
  if (typeof val === 'boolean') return val;
  const norm = String(val).trim().toLowerCase();
  if (norm === 'true' || norm === 'yes' || norm === '1' || norm === 'on') return true;
  if (norm === 'false' || norm === 'no' || norm === '0' || norm === 'off') return false;
  console.error(`invalid boolean flag value: ${val}`);
  process.exit(2);
}

const args = parseArgs();
const platform = need(args, 'platform');
if (!PLATFORMS.has(platform)) {
  console.error('unknown --platform', platform);
  process.exit(2);
}
// Ego platforms need profileId; wechat_mp is official API only unless profileId is given.
const profileId = platform === 'wechat_mp'
  ? (args['profile-id'] || null)
  : need(args, 'profile-id');
const topics = splitList(args.topics || args.tags);
const images = splitList(args.images).map((p) => absOrNull(p));
const keywords = splitList(args.keywords);
const mode = String(args.mode || DEFAULT_MODE[platform]).trim().toLowerCase();
try {
  assertSupportedMode(platform, mode, args.submit);
} catch (error) {
  console.error(error.message);
  process.exit(2);
}
const out = path.resolve(args.out || tmpJoin('creator-publish-job.json'));
const autoHotspot = !(
  args['no-auto-hotspot'] === true ||
  args['no-auto-hotspot'] === 'true' ||
  args['auto-hotspot'] === 'false'
);
const aiGenerated = parseBoolFlag(args['ai-generated'], false);
const noOriginal = parseBoolFlag(args['no-original'], false);
const noMassNotify = parseBoolFlag(args['no-mass-notify'] ?? args['cancel-notify'], false);
const allowFingerprintRisk = parseBoolFlag(args['allow-fingerprint-risk'], false);
const humanPreset = String(args['human-preset'] || 'default').trim().toLowerCase();
if (!['default', 'careful'].includes(humanPreset)) {
  console.error(`invalid --human-preset "${humanPreset}" (want: default | careful)`);
  process.exit(2);
}
const rawSchedule = args['schedule-time'] || args.schedule || null;
const scheduleInfo = rawSchedule ? parseScheduleTime(rawSchedule) : null;
if (rawSchedule) {
  const schedCheck = validateScheduleForPlatform(platform, rawSchedule, { skipWindowCheck: true });
  if (!schedCheck.ok) {
    console.error(schedCheck.errors.join('; '));
    process.exit(2);
  }
  for (const w of schedCheck.warnings) console.warn(`[schedule] ${w}`);
}
const scheduleTime = scheduleInfo ? scheduleInfo.dateTimeStr : null;
const allowDownload = args['allow-download'] === undefined ? null : parseBoolFlag(args['allow-download'], true);
const allowBlackBars = parseBoolFlag(args['allow-black-bars'], false);
const authDeclaration = args['auth-declaration'] === undefined ? null : parseBoolFlag(args['auth-declaration'], false);
const xStudio = parseBoolFlag(args['x-studio'], false);
const location = args.location ? String(args.location).trim() : null;
const music = args.music !== undefined && args.music !== null ? String(args.music).trim() : null;
const PLATFORM_UPLOAD_TIMEOUT_ENV = {
  bilibili: 'BILIBILI_UPLOAD_TIMEOUT_MS',
  weixin_channels: 'WEIXIN_CHANNELS_UPLOAD_TIMEOUT_MS',
  douyin: 'DOUYIN_UPLOAD_TIMEOUT_MS',
  xiaohongshu: 'XHS_UPLOAD_TIMEOUT_MS',
  youtube: 'YOUTUBE_UPLOAD_TIMEOUT_MS',
};
const rawUploadTimeout =
  args['upload-timeout-ms'] !== undefined
    ? args['upload-timeout-ms']
    : process.env[PLATFORM_UPLOAD_TIMEOUT_ENV[platform]] || process.env.CREATOR_PUBLISH_UPLOAD_TIMEOUT_MS || null;
let uploadTimeoutMs = null;
if (rawUploadTimeout !== null && rawUploadTimeout !== undefined && rawUploadTimeout !== '') {
  if (typeof rawUploadTimeout === 'boolean') {
    console.error('invalid --upload-timeout-ms (expected integer >= 10000):', rawUploadTimeout);
    process.exit(2);
  }
  const parsedTimeout = Number(rawUploadTimeout);
  if (!Number.isFinite(parsedTimeout) || parsedTimeout < 10_000) {
    console.error('invalid --upload-timeout-ms (expected integer >= 10000):', rawUploadTimeout);
    process.exit(2);
  }
  uploadTimeoutMs = Math.round(parsedTimeout);
}
const keepOpen =
  mode === 'ready'
    ? true
    : parseBoolFlag(args['keep-open'], false);

const job = {
  runId: randomUUID(),
  replaceStash: parseBoolFlag(args['replace-stash'], false),
  platform,
  mode,
  profileId,
  spaceName: args['space-name'] ? String(args['space-name']).trim() : null,
  spaceId: args['space-id'] != null && args['space-id'] !== '' ? Number(args['space-id']) : null,
  humanPreset,
  allowFingerprintRisk,
  resultFile: absOrNull(args['result-file']),
  scheduleTime,
  uploadTimeoutMs,
  keepOpen,
  aiGenerated,
  noOriginal,
  noMassNotify,
  allowDownload,
  allowBlackBars,
  authDeclaration,
  xStudio,
  location,
  music,
  // video platforms
  video: absOrNull(args.video),
  title: args.title || null,
  shortTitle: args['short-title'] || null,
  topics,
  cover: absOrNull(args.cover),
  coverVertical: absOrNull(args['cover-vertical']),
  coverHorizontal: absOrNull(args['cover-horizontal']),
  coverCrop: args['cover-crop'] ? String(args['cover-crop']).trim() : null,
  body: readMaybeFile(args.body, args['body-file']),
  shotDir: absOrNull(args['shot-dir']),
  hotspot: args.hotspot || null,
  activity: args.activity || null,
  autoHotspot,
  // xiaohongshu
  images: images.length ? images : null,
  // wechat
  html: readMaybeFile(args.html, args['html-file']),
  htmlFile: absOrNull(args['html-file']),
  bodyImages: splitList(args['body-images']).map((p) => absOrNull(p)),
  apiEnv: absOrNull(args['api-env']),
  digest: args.digest || null,
  author: args.author || null,
  // resolved at run time by wechat_mp_draft.mjs from --egress / env / api-env
  egress: args.egress || process.env.WECHAT_MP_EGRESS || null,
  // fanqie / bilibili
  bodyFile: absOrNull(args['body-file']),
  category: args.category || args.partition || null,
  partition: args.partition || args.category || null,
  // ximalaya
  mp3: absOrNull(args.mp3),
  lrc: absOrNull(args.lrc),
  intro: readMaybeFile(args.intro, args['intro-file']),
  albumId: args['album-id'] || null,
  // kdp
  epub: absOrNull(args.epub),
  subtitle: args.subtitle || null,
  authorFirst: args['author-first'] || null,
  authorLast: args['author-last'] || null,
  descriptionHtml: readMaybeFile(args['description-html'], args['description-file']),
  keywords,
  listPrice: args['list-price'] ? Number(args['list-price']) : null,
};

fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(job, null, 2), 'utf8');
console.log(out);
console.error('CREATOR_PUBLISH_JOB=' + out);
