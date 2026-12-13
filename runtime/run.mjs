#!/usr/bin/env node
/**
 * Unified creator-publish entry.
 *
 *   node runtime/run.mjs --platform <id> [platform fields...] [--mode ready|draft|submit]
 *     [--space-name <name>] [--space-id <id>] [--human-preset default|careful]
 *     [--allow-fingerprint-risk] [--result-file <path>] [--shot-dir <dir>] [--keep-open]
 *
 * Fingerprint self-audit:
 *   node runtime/run.mjs --audit-fingerprint --profile-id "Profile 2" [--online] [--result-file <path>]
 *
 * Routes:
 *   douyin | bilibili | weixin_channels | xiaohongshu | x | youtube  → write_job + Ego social
 *   fanqie_short | ximalaya_audio | kdp_ebook          → novel/*_publish.mjs
 *   gmail                                              → email/gmail_publish.mjs
 *   wechat_mp                                          → wechat/wechat_mp_draft.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { parseArgs, need } from './lib/cli_args.mjs';
import { runEgoMjs, tmpJoin } from './lib/ego_util.mjs';
import { runPreflight } from './lib/preflight.mjs';

import { exportJson, readOwnedReceipt } from './lib/run_files.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const SOCIAL = {
  douyin: 'social/douyin_draft.mjs',
  bilibili: 'social/bilibili_draft.mjs',
  weixin_channels: 'social/channels_draft.mjs',
  xiaohongshu: 'social/xhs_draft.mjs',
  x: 'social/x_draft.mjs',
  youtube: 'social/youtube_draft.mjs',
};

const NOVEL = {
  fanqie_short: 'novel/fanqie_publish.mjs',
  ximalaya_audio: 'novel/ximalaya_publish.mjs',
  kdp_ebook: 'novel/kdp_publish.mjs',
};

const EMAIL = {
  gmail: 'email/gmail_publish.mjs',
};

const ALL = new Set([...Object.keys(SOCIAL), ...Object.keys(NOVEL), ...Object.keys(EMAIL), 'wechat_mp']);

function forwardArgv(argv = process.argv.slice(2)) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--platform') {
      i++;
      continue;
    }
    if (a.startsWith('--platform=')) continue;
    out.push(a);
  }
  return out;
}

function runNode(scriptAbs, args, { env, timeoutMs } = {}) {
  const r = spawnSync(process.execPath, [scriptAbs, ...args], {
    encoding: 'utf8',
    stdio: 'inherit',
    env: env ? { ...process.env, ...env } : process.env,
    timeout: timeoutMs,
  });
  if (r.error) {
    console.error(r.error.message);
    return 1;
  }
  return r.status ?? 1;
}

function printHelp() {
  console.log(`Usage:
  node runtime/run.mjs --platform <id> [platform fields...] [--mode ready|draft|submit]
    [--space-name <name>] [--space-id <id>] [--human-preset default|careful]
    [--upload-timeout-ms <ms>] [--allow-fingerprint-risk] [--result-file <path>]
    [--shot-dir <dir>] [--keep-open] [--allow-download true|false] [--music <query|none>]
    [--location <poi>] [--x-studio]

  node runtime/run.mjs --preflight --platform <id> [--platforms a,b,c] [--title ...]
    [--video <abs> | --images <a,b>] [--cover <abs>] [--schedule-time "YYYY-MM-DD HH:mm"]
    [--allow-black-bars] [--skip-frame-audit]

  node runtime/run.mjs --audit-fingerprint --profile-id "<id>" [--online] [--result-file <path>]

Modes (social & wechat_mp):
  ready (default):  Platforms with a draft box save draft FIRST then reopen the draft edit tab and keep it open;
                    platforms without a multi-draft box (douyin) stay directly on the filled publish tab.
  draft:            Save draft / stash and close tab (unless --keep-open).
  submit:           Confirm final publish (blocked on draft/ready-only platforms and wanwu assemble.mjs).

Supported platforms:
  Social (Ego, ready-first):  ${Object.keys(SOCIAL).join(', ')}
  Novel  (Ego):               ${Object.keys(NOVEL).join(', ')}
  Email  (Ego, draft-first):  ${Object.keys(EMAIL).join(', ')}
  WeChat (API + optional Ego): wechat_mp

See platforms/<id>.md for required fields, or run:
  node reach/cli.mjs --help   (strictly read-only research CLI)`);
}

const rawArgv = process.argv.slice(2);
const args = parseArgs(rawArgv);
if (args.help || rawArgv.includes('-h') || rawArgv.length === 0) {
  printHelp();
  process.exit(0);
}

if (args.preflight === true || args.preflight === 'true' || args['dry-run'] === true || args['dry-run'] === 'true') {
  const platformList = args.platforms
    ? String(args.platforms).split(',').map((s) => s.trim()).filter(Boolean)
    : args.platform
      ? [String(args.platform).trim()]
      : [];
  const unknown = platformList.filter((p) => !ALL.has(p));
  if (unknown.length) {
    console.error('unknown platform(s):', unknown.join(', '));
    console.error('supported:', [...ALL].join(', '));
    process.exit(2);
  }
  const imagesList = args.images
    ? String(args.images).split(',').map((s) => s.trim()).filter(Boolean)
    : null;
  const report = runPreflight({
    platforms: platformList,
    title: args.title || '',
    shortTitle: args['short-title'] || '',
    video: args.video || null,
    images: imagesList,
    cover: args.cover || null,
    coverVertical: args['cover-vertical'] || null,
    coverHorizontal: args['cover-horizontal'] || null,
    scheduleTime: args['schedule-time'] || args.schedule || null,
    allowBlackBars: args['allow-black-bars'] === true || args['allow-black-bars'] === 'true',
    skipFrameAudit: args['skip-frame-audit'] === true || args['skip-frame-audit'] === 'true',
    skipWindowCheck: args['skip-window-check'] === true || args['skip-window-check'] === 'true',
  });
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 2);
}

if (args['audit-fingerprint'] === true || args['audit-fingerprint'] === 'true') {
  const profileId = String(args['profile-id'] || 'Profile 2').trim();
  const auditJob = path.resolve(args.out || tmpJoin(`creator-publish-audit-${Date.now().toString(16)}.json`));
  const payload = {
    platform: 'audit',
    mode: args.online ? 'audit_online' : 'audit_local',
    profileId,
    online: args.online === true || args.online === 'true',
    humanPreset: String(args['human-preset'] || 'default').trim().toLowerCase(),
    keepOpen: args['keep-open'] === true || args['keep-open'] === 'true',
    resultFile: args['result-file'] ? path.resolve(String(args['result-file'])).replace(/\\/g, '/') : null,
  };
  fs.mkdirSync(path.dirname(auditJob), { recursive: true });
  fs.writeFileSync(auditJob, JSON.stringify(payload, null, 2), 'utf8');
  const code = runEgoMjs(path.join(HERE, 'audit_fingerprint.mjs'), {
    timeoutMs: 300_000,
    env: { CREATOR_PUBLISH_JOB: auditJob },
  });
  try {
    fs.unlinkSync(auditJob);
  } catch {
    /* ignore */
  }
  process.exit(code);
}

const platform = need(args, 'platform');
if (!ALL.has(platform)) {
  console.error('unknown --platform', platform);
  console.error('supported:', [...ALL].join(', '));
  process.exit(2);
}

const forwarded = forwardArgv();

if (SOCIAL[platform]) {
  const dir = fs.mkdtempSync(tmpJoin('creator-publish-'));
  const jobOut = path.join(dir, 'job.json');
  const receipt = path.join(dir, 'receipt.json');
  try {
    const writeArgs = [...forwarded, '--platform', platform, '--out', jobOut, '--result-file', receipt];
    const assembled = runNode(path.join(HERE, 'write_job.mjs'), writeArgs);
    if (assembled) {
      process.exitCode = assembled;
    } else {
      const job = JSON.parse(fs.readFileSync(jobOut, 'utf8'));
      if (args.out) exportJson(path.resolve(args.out), { ...job, resultFile: args['result-file'] ? path.resolve(args['result-file']) : null });
      const code = runEgoMjs(path.join(HERE, SOCIAL[platform]), {
        timeoutMs: Math.max(2_100_000, (job.uploadTimeoutMs || 0) + 600_000),
        env: { CREATOR_PUBLISH_JOB: jobOut },
      });
      process.exitCode = code;
      if (!code || fs.existsSync(receipt)) {
        const report = readOwnedReceipt(receipt, job);
        if (args['result-file']) exportJson(path.resolve(args['result-file']), report);
      }
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode ||= 1;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  process.exit(process.exitCode);
}

if (NOVEL[platform]) {
  process.exit(runNode(path.join(HERE, NOVEL[platform]), forwarded, { timeoutMs: 3_600_000 }));
}

if (EMAIL[platform]) {
  process.exit(runNode(path.join(HERE, EMAIL[platform]), forwarded, { timeoutMs: 600_000 }));
}

// wechat_mp
process.exit(
  runNode(path.join(HERE, 'wechat/wechat_mp_draft.mjs'), forwarded, { timeoutMs: 600_000 }),
);
