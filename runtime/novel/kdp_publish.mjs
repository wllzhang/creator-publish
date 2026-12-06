#!/usr/bin/env node
/** KDP: --profile-id --epub --cover --title [metadata flags] [--ai-generated yes|no] [--mode draft|submit] [--submit] [--result-file] [--check] */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, need } from '../lib/cli_args.mjs';
import { findEgoExe, runEgoMjs, tmpJoin } from '../lib/ego_util.mjs';
import { enforceSubmitResultExitCode, resolvePublishMode } from '../lib/submit_verify.mjs';

import { randomUUID } from 'node:crypto';
import { readOwnedReceipt, exportJson } from '../lib/run_files.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MJS = path.join(HERE, 'kdp_ego.mjs');

function readDesc(args) {
  if (args['description-file']) return fs.readFileSync(path.resolve(args['description-file']), 'utf8');
  if (args['description-html']) return String(args['description-html']);
  return null;
}

const args = parseArgs();
const profileId = need(args, 'profile-id');
const epub = path.resolve(need(args, 'epub'));
const cover = path.resolve(need(args, 'cover'));
const title = need(args, 'title');
if (!fs.existsSync(epub)) {
  console.error('epub not found:', epub);
  process.exit(2);
}
if (!fs.existsSync(cover)) {
  console.error('cover not found:', cover);
  process.exit(2);
}

const rawAi = args['ai-generated'] !== undefined ? String(args['ai-generated']).trim().toLowerCase() : 'no';
if (rawAi !== 'yes' && rawAi !== 'no') {
  console.error('invalid --ai-generated (expected yes|no):', args['ai-generated']);
  process.exit(2);
}

let modeCfg;
try {
  modeCfg = resolvePublishMode(args);
} catch (e) {
  console.error(e.message);
  process.exit(2);
}

if (args['list-price'] !== undefined && (typeof args['list-price'] === 'boolean' || String(args['list-price']).trim() === '')) {
  console.error('invalid --list-price (expected positive number):', args['list-price']);
  process.exit(2);
}
const listPrice = args['list-price'] !== undefined ? Number(args['list-price']) : 3.99;
if (!Number.isFinite(listPrice) || listPrice <= 0) {
  console.error('invalid --list-price (expected positive number):', args['list-price']);
  process.exit(2);
}

const desc = readDesc(args) || `<p>${title}</p>`;
const keywords = String(args.keywords || '')
  .split(',')
  .map((t) => t.trim())
  .filter(Boolean);

const resultPath = args['result-file']
  ? path.resolve(args['result-file'])
  : tmpJoin('creator-publish-kdp-result.json');

const cfg = {
  platform: 'kdp_ebook',
  runId: randomUUID(),
  draftId: args['draft-id'] || null,
  space_name: `kdp-pub-${process.pid}-${Date.now()}`,
  profileId,
  profile_id: profileId,
  title,
  subtitle: args.subtitle || '',
  author_first: args['author-first'] || 'Author',
  author_last: args['author-last'] || 'Name',
  description_html: desc,
  keywords,
  epub_file: epub.replace(/\\/g, '/'),
  cover_file: cover.replace(/\\/g, '/'),
  list_price: listPrice,
  ai_generated: rawAi,
  mode: modeCfg.mode,
  submit: modeCfg.submit,
  result_file: resultPath,
};
console.log(JSON.stringify({ ...cfg, description_html: undefined }, null, 2));
if (args.check) process.exit(0);
if (!findEgoExe()) {
  console.error('ego-browser not found');
  process.exit(3);
}
const directory = fs.mkdtempSync(tmpJoin('creator-publish-kdp-'));
const runPath = path.join(directory, 'job.json');
cfg.result_file = path.join(directory, 'result.json');
try {
  fs.writeFileSync(runPath, JSON.stringify(cfg), 'utf8');
  const code = runEgoMjs(MJS, {
    timeoutMs: 1_200_000,
    env: { CREATOR_PUBLISH_RUN: runPath, CREATOR_PUBLISH_RESULT: cfg.result_file },
  });
  process.exitCode = code;
  if (!code || fs.existsSync(cfg.result_file)) {
    const report = readOwnedReceipt(cfg.result_file, cfg);
    if (report.submitted && (!report.draftId || (cfg.draftId && cfg.draftId !== report.draftId))) {
      throw new Error('KDP_RECEIPT_DRAFT_ID_MISMATCH');
    }
    exportJson(resultPath, report);
    const checked = enforceSubmitResultExitCode({
      exitCode: code,
      resultPath: cfg.result_file,
      submitRequested: cfg.submit,
      acceptedSubmitStatuses: ['submitted', 'live', 'in_review', 'publishing'],
    });
    process.exitCode = checked.exitCode;
    console.log(JSON.stringify(report));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode ||= 1;
} finally {
  fs.rmSync(directory, { recursive: true, force: true });
}
