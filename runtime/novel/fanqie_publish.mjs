#!/usr/bin/env node
/** Fanqie: --profile-id --title --body|--body-file [--cover] [--category] [--trial] [--mode draft|submit] [--submit] [--result-file] [--check] */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, need } from '../lib/cli_args.mjs';
import { runEgoMjs, tmpJoin } from '../lib/ego_util.mjs';
import { enforceSubmitResultExitCode, resolvePublishMode } from '../lib/submit_verify.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MJS = path.join(HERE, 'fanqie_ego.mjs');
const TITLE_MAX = 15;

function cleanMarkdownBody(text) {
  let body = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  body = body.replace(/^#{1,6}\s+/gm, '');
  body = body.replace(/\*\*(.+?)\*\*/g, '$1');
  return body.trim();
}

function readBody(args) {
  if (args['body-file']) return fs.readFileSync(path.resolve(args['body-file']), 'utf8');
  if (args.body) return String(args.body);
  throw new Error('need --body or --body-file');
}

const args = parseArgs();
const profileId = need(args, 'profile-id');
const title = need(args, 'title');
const cover = args.cover ? path.resolve(args.cover) : null;
if (cover && !fs.existsSync(cover)) {
  console.error('cover not found:', cover);
  process.exit(2);
}
if ([...title].length > TITLE_MAX) {
  console.error(`title length ${[...title].length} > ${TITLE_MAX}: ${title}`);
  process.exit(2);
}
let body;
try {
  body = cleanMarkdownBody(readBody(args));
} catch (e) {
  console.error(e.message);
  process.exit(2);
}
let modeCfg;
try {
  modeCfg = resolvePublishMode(args);
} catch (e) {
  console.error(e.message);
  process.exit(2);
}
if (args.trial !== undefined && (typeof args.trial === 'boolean' || String(args.trial).trim() === '')) {
  console.error('invalid --trial (expected number 1..100):', args.trial);
  process.exit(2);
}
const trialRaw = args.trial !== undefined ? Number(args.trial) : 75;
if (!Number.isFinite(trialRaw) || trialRaw < 1 || trialRaw > 100) {
  console.error('invalid --trial (expected number 1..100):', args.trial);
  process.exit(2);
}
const category = args.category || '都市日常';
const resultPath = args['result-file']
  ? path.resolve(args['result-file'])
  : tmpJoin('creator-publish-fanqie-result.json');
const plan = {
  title,
  body,
  category,
  cover: cover ? cover.replace(/\\/g, '/') : null,
  trial: trialRaw,
  mode: modeCfg.mode,
  submit: modeCfg.submit,
  result_file: resultPath,
};
console.log(JSON.stringify({ ...plan, body: plan.body.slice(0, 60) + '…' }, null, 2));
if (args.check) process.exit(0);

const runPath = tmpJoin(`creator-publish-fanqie-run-${process.pid}-${Date.now()}.json`);
const cfg = {
  space_name: `fanqie-pub-${process.pid}-${new Date().toISOString().replace(/[:.]/g, '-')}`,
  profileId,
  title: plan.title,
  body: plan.body,
  category: plan.category,
  cover: plan.cover,
  trial: plan.trial,
  ai: !args['no-ai'],
  mode: modeCfg.mode,
  submit: modeCfg.submit,
  result_file: resultPath,
};
fs.mkdirSync(path.dirname(resultPath), { recursive: true });
fs.writeFileSync(runPath, JSON.stringify(cfg, null, 2), 'utf8');
try { fs.unlinkSync(resultPath); } catch { /* ok */ }
process.env.CREATOR_PUBLISH_RUN = runPath;
process.env.CREATOR_PUBLISH_RESULT = resultPath;
let code = 1;
try {
  code = runEgoMjs(MJS, {
    timeoutMs: 600_000,
    env: { CREATOR_PUBLISH_RUN: runPath, CREATOR_PUBLISH_RESULT: resultPath },
  });
} finally {
  try { fs.unlinkSync(runPath); } catch { /* ok */ }
}
if (fs.existsSync(resultPath)) console.log(fs.readFileSync(resultPath, 'utf8'));
const checked = enforceSubmitResultExitCode({
  exitCode: code,
  resultPath,
  submitRequested: cfg.submit,
});
if (checked.forcedFailure) {
  console.error(`[fanqie_short] submit verification guard rejected exit 0 (${checked.reason})`);
}
process.exit(checked.exitCode);
