#!/usr/bin/env node
/**
 * WeChat MP draft via official API (Node only).
 *
 * Egress (first hit wins):
 *   1) --egress
 *   2) process env WECHAT_MP_EGRESS
 *   3) api-env WECHAT_MP_EGRESS          (local | user@host)
 *   4) api-env WECHAT_MP_EGRESS_SSH      (user@host)
 *   5) api-env WECHAT_MP_EGRESS_IP set   → SSH (requires WECHAT_MP_EGRESS_SSH or WECHAT_MP_EGRESS)
 *   6) else local
 *
 * SSH mode scp's api_draft.mjs and runs `node` on the whitelist host (no local VPN).
 * Local mode runs the same api_draft.mjs with proxy env cleared.
 *
 * Required: --api-env --title --html-file|--html --cover
 * Optional: --body-images --digest --author --egress --out
 *           --no-comment --only-fans-comment --profile-id --no-original --shot-dir
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { parseArgs, need } from '../lib/cli_args.mjs';
import { runEgoMjs, tmpJoin } from '../lib/ego_util.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const API_DRAFT = path.join(__dirname, 'api_draft.mjs');
const MP_ORIGINAL_EGO = path.join(__dirname, 'mp_original_ego.mjs');
const TAILSCALE_SSH_PROXY = path.join(__dirname, '..', 'lib', 'tailscale_ssh_proxy.mjs');
const FALLBACK_SSH = '';

function loadEnvFile(filePath) {
  const out = {};
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#') || !t.includes('=')) continue;
    const i = t.indexOf('=');
    const k = t.slice(0, i).trim();
    let v = t.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[k] = v;
  }
  return out;
}

/** @returns {{ mode: 'local'|'ssh', target: string, source: string }} */
function resolveEgress(cliEgress, fileEnv) {
  const candidates = [
    ['--egress', cliEgress],
    ['env WECHAT_MP_EGRESS', process.env.WECHAT_MP_EGRESS],
    ['api-env WECHAT_MP_EGRESS', fileEnv.WECHAT_MP_EGRESS],
    ['api-env WECHAT_MP_EGRESS_SSH', fileEnv.WECHAT_MP_EGRESS_SSH],
  ];
  for (const [source, raw] of candidates) {
    const v = String(raw || '').trim();
    if (!v) continue;
    if (v.toLowerCase() === 'local') return { mode: 'local', target: 'local', source };
    return { mode: 'ssh', target: v, source };
  }
  if (String(fileEnv.WECHAT_MP_EGRESS_IP || '').trim()) {
    const host = String(fileEnv.WECHAT_MP_EGRESS_SSH || FALLBACK_SSH).trim();
    if (!host) {
      throw new Error(
        'WECHAT_MP_EGRESS_IP is set but no SSH host: set WECHAT_MP_EGRESS / WECHAT_MP_EGRESS_SSH or --egress user@host',
      );
    }
    return {
      mode: 'ssh',
      target: host,
      source: 'api-env WECHAT_MP_EGRESS_IP (+ EGRESS_SSH/EGRESS)',
    };
  }
  return { mode: 'local', target: 'local', source: 'default local' };
}

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...opts,
  });
  if (r.error) throw r.error;
  return r;
}

function mustOk(r, label) {
  if (r.status !== 0) {
    const err = (r.stderr || r.stdout || '').trim();
    throw new Error(`${label} failed (exit ${r.status}): ${err.slice(0, 800)}`);
  }
  return r;
}

function needsMuseTailscaleProxy() {
  if (process.platform === 'win32') return false;
  if (String(process.env.MUSE_TAILSCALE_PROXY || '').trim()) return true;
  for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
    const raw = String(process.env[k] || '').trim();
    if (!raw) continue;
    try {
      if (new URL(raw).hostname === 'hatch-egress-proxy') return true;
    } catch { /* ignore */ }
  }
  return false;
}

function proxyCmdOpts() {
  if (!needsMuseTailscaleProxy() || !fs.existsSync(TAILSCALE_SSH_PROXY)) return [];
  const kh = path.join(os.homedir(), '.ssh', 'known_hosts');
  return [
    '-o', `ProxyCommand=${process.execPath} ${TAILSCALE_SSH_PROXY} %h %p`,
    '-o', `UserKnownHostsFile=${kh}`,
    '-o', 'StrictHostKeyChecking=accept-new',
  ];
}

function sshBase(host, sshKey) {
  const args = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', ...proxyCmdOpts()];
  if (sshKey) args.push('-i', sshKey);
  args.push(host);
  return args;
}

function scpBase(sshKey) {
  const args = ['-C', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', ...proxyCmdOpts()];
  if (sshKey) args.push('-i', sshKey);
  return args;
}

function resolveSshKey(cliKey, fileEnv) {
  const raw = String(
    cliKey || process.env.WECHAT_MP_SSH_KEY || fileEnv.WECHAT_MP_SSH_KEY || '',
  ).trim();
  if (raw) {
    return raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : path.resolve(raw);
  }
  if (process.platform !== 'win32') {
    const museKey = path.join(os.homedir(), '.ssh', 'id_ed25519_muse');
    if (fs.existsSync(museKey)) return museKey;
  }
  return '';
}

function clearProxyEnv(env = process.env) {
  const out = { ...env };
  for (const k of Object.keys(out)) {
    if (/^(https?|all|no)_proxy$/i.test(k)) delete out[k];
  }
  return out;
}

function writeTempHtml(html) {
  const p = path.join(os.tmpdir(), `creator-publish-wechat-${Date.now()}.html`);
  fs.writeFileSync(p, html, 'utf8');
  return p;
}

function shellQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

function buildApiArgs({
  apiEnv, title, htmlFile, cover, bodyImages, digest, author, scheduleTime, noComment, onlyFansComment, out,
}) {
  const args = [
    API_DRAFT,
    '--api-env', apiEnv,
    '--title', title,
    '--html-file', htmlFile,
    '--cover', cover,
    '--out', out,
  ];
  if (bodyImages.length) args.push('--body-images', bodyImages.join(','));
  if (digest) args.push('--digest', digest);
  if (author) args.push('--author', author);
  if (scheduleTime) args.push('--schedule-time', scheduleTime);
  if (noComment) args.push('--no-comment');
  if (onlyFansComment) args.push('--only-fans-comment');
  return args;
}

function runLocalNode(common) {
  const node = process.env.WECHAT_MP_NODE || process.execPath || 'node';
  console.log(`[*] egress=local (${common.egressNote}); proxy env cleared for API child`);
  console.log('[*] require: calling IP allowlisted + DIRECT to api.weixin.qq.com (no VPN)');
  const r = spawnSync(node, buildApiArgs(common), {
    encoding: 'utf8',
    env: clearProxyEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  if (r.status !== 0) process.exit(r.status || 1);
}

function runSshEgress({
  host, sshKey, apiEnv, title, htmlFile, cover, bodyImages, digest, author, scheduleTime, noComment, onlyFansComment, out, egressNote, expectIp,
}) {
  const stamp = Date.now().toString(16);
  const remoteBase = `/tmp/creator_publish_wechat_${stamp}`;
  const sshArgs = sshBase(host, sshKey);
  const scpOpts = scpBase(sshKey);

  console.log(`[*] egress=ssh ${host} (${egressNote})`);
  if (expectIp) console.log(`[*] expected whitelist IP ${expectIp}`);

  mustOk(
    sh('ssh', [...sshArgs, `rm -rf ${remoteBase} && mkdir -p ${remoteBase}/imgs ${remoteBase}/secrets`]),
    'ssh mkdir',
  );
  mustOk(sh('scp', [...scpOpts, API_DRAFT, `${host}:${remoteBase}/api_draft.mjs`]), 'scp api_draft.mjs');
  mustOk(sh('scp', [...scpOpts, apiEnv, `${host}:${remoteBase}/secrets/wechat_mp.env`]), 'scp api-env');
  mustOk(sh('scp', [...scpOpts, htmlFile, `${host}:${remoteBase}/article.html`]), 'scp html');
  mustOk(sh('scp', [...scpOpts, cover, `${host}:${remoteBase}/cover${path.extname(cover) || '.jpg'}`]), 'scp cover');

  const remoteBody = [];
  for (const img of bodyImages) {
    const base = path.basename(img);
    mustOk(sh('scp', [...scpOpts, img, `${host}:${remoteBase}/imgs/${base}`]), `scp ${base}`);
    remoteBody.push(`${remoteBase}/imgs/${base}`);
  }

  const coverRemote = `${remoteBase}/cover${path.extname(cover) || '.jpg'}`;
  const remoteOut = `${remoteBase}/api_draft_result.json`;
  const nodeBin = process.env.WECHAT_MP_REMOTE_NODE || 'node';
  const cmdParts = [
    `command -v ${nodeBin} >/dev/null || { echo "missing ${nodeBin} on egress host; install Node.js"; exit 3; }`,
    `chmod 600 ${remoteBase}/secrets/wechat_mp.env`,
    `${nodeBin} ${remoteBase}/api_draft.mjs` +
      ` --api-env ${remoteBase}/secrets/wechat_mp.env` +
      ` --title ${shellQuote(title)}` +
      ` --html-file ${remoteBase}/article.html` +
      ` --cover ${coverRemote}` +
      ` --out ${remoteOut}` +
      (remoteBody.length ? ` --body-images ${shellQuote(remoteBody.join(','))}` : '') +
      (digest ? ` --digest ${shellQuote(digest)}` : '') +
      (author ? ` --author ${shellQuote(author)}` : '') +
      (scheduleTime ? ` --schedule-time ${shellQuote(scheduleTime)}` : '') +
      (noComment ? ' --no-comment' : '') +
      (onlyFansComment ? ' --only-fans-comment' : ''),
    `ec=$?`,
    `shred -u ${remoteBase}/secrets/wechat_mp.env 2>/dev/null || rm -f ${remoteBase}/secrets/wechat_mp.env`,
    `exit $ec`,
  ];
  const run = sh('ssh', [...sshArgs, cmdParts.join('; ')]);
  if (run.stdout) process.stdout.write(run.stdout);
  if (run.stderr) process.stderr.write(run.stderr);
  if (run.status !== 0) {
    sh('ssh', [...sshArgs, `rm -rf ${remoteBase}`]);
    process.exit(run.status || 1);
  }

  mustOk(sh('scp', [...scpOpts, `${host}:${remoteOut}`, out]), 'scp result');
  sh('ssh', [...sshArgs, `rm -rf ${remoteBase}`]);
  console.log('WECHAT_MP_DRAFT_OK', JSON.parse(fs.readFileSync(out, 'utf8')).media_id);
}

const args = parseArgs();
const apiEnv = path.resolve(need(args, 'api-env'));
const title = need(args, 'title');
const cover = path.resolve(need(args, 'cover'));
const out = path.resolve(args.out || path.join(os.tmpdir(), 'creator-publish-wechat-result.json'));

if (!fs.existsSync(apiEnv)) {
  console.error('api-env not found:', apiEnv);
  process.exit(2);
}
if (!fs.existsSync(cover)) {
  console.error('cover not found:', cover);
  process.exit(2);
}
if (!fs.existsSync(API_DRAFT)) {
  console.error('missing api_draft.mjs next to this script');
  process.exit(2);
}

const fileEnv = loadEnvFile(apiEnv);
const resolved = resolveEgress(args.egress, fileEnv);
const sshKey = resolveSshKey(args['ssh-key'], fileEnv);
const expectIp = String(fileEnv.WECHAT_MP_EGRESS_IP || '').trim() || null;

let htmlFile;
let tmpHtml = null;
if (args['html-file']) {
  htmlFile = path.resolve(args['html-file']);
  if (!fs.existsSync(htmlFile)) {
    console.error('html-file not found:', htmlFile);
    process.exit(2);
  }
} else if (args.html) {
  tmpHtml = writeTempHtml(String(args.html));
  htmlFile = tmpHtml;
} else {
  console.error('need --html-file or --html');
  process.exit(2);
}

const bodyImages = String(args['body-images'] || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
  .map((p) => path.resolve(p));
for (const p of bodyImages) {
  if (!fs.existsSync(p)) {
    console.error('body image not found:', p);
    process.exit(2);
  }
}

const noComment = !!args['no-comment'];
const onlyFansComment = !!args['only-fans-comment'];
const noOriginal = !!args['no-original'];
const aiGenerated = args['ai-generated'] === true || args['ai-generated'] === 'true';
const scheduleTime = String(args['schedule-time'] || args.schedule || '').trim();
const explicitMassNotify = args['mass-notify'] === true || args['mass-notify'] === 'true';
const noMassNotify =
  args['no-mass-notify'] === true ||
  args['no-mass-notify'] === 'true' ||
  args['cancel-notify'] === true ||
  args['cancel-notify'] === 'true' ||
  (Boolean(scheduleTime) && !explicitMassNotify);
const profileId = String(
  args['profile-id'] || process.env.WECHAT_MP_PROFILE_ID || fileEnv.WECHAT_MP_PROFILE_ID || '',
).trim();
const shotDir = args['shot-dir'] ? path.resolve(String(args['shot-dir'])) : '';

const common = {
  apiEnv,
  title,
  htmlFile,
  cover,
  bodyImages,
  digest: args.digest || '',
  author: args.author || fileEnv.WECHAT_MP_AUTHOR || '',
  scheduleTime: args['schedule-time'] || args.schedule || '',
  noComment,
  onlyFansComment,
  out,
  egressNote: resolved.source,
  expectIp,
};

try {
  if (resolved.mode === 'local') {
    if (expectIp) {
      console.warn(
        `[!] api-env has WECHAT_MP_EGRESS_IP=${expectIp} but egress resolved to local (${resolved.source}). ` +
          'Ensure this machine\'s public IP is that allowlisted address (DIRECT, no VPN).',
      );
    }
    runLocalNode(common);
  } else {
    runSshEgress({ host: resolved.target, sshKey, ...common });
  }

  // Post-step via Ego browser: declare Original (声明原创), verify Comments (开启留言),
  // optionally declare AI creation source (创作来源 -> 内容由AI生成), and in ready mode keep the draft edit tab open.
  const reqMode = String(args.mode || 'ready').trim().toLowerCase();
  const keepOpen = reqMode === 'ready' ? true : (args['keep-open'] === true || args['keep-open'] === 'true');
  const shouldRunEgo = Boolean(
    profileId && (!noOriginal || aiGenerated || scheduleTime || noMassNotify || reqMode === 'ready'),
  );
  if (shouldRunEgo) {
    console.log(
      `[*] Ego post-step: original=${!noOriginal} comment=${!noComment} aiGenerated=${aiGenerated} schedule="${scheduleTime}" noMassNotify=${noMassNotify} profileId="${profileId}" mode="${reqMode}"...`,
    );
    const resultJson = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : {};
    const jobPath = tmpJoin(`creator-publish-wechat-mp-original-${Date.now().toString(16)}.json`);
    fs.writeFileSync(
      jobPath,
      JSON.stringify(
        {
          platform: 'wechat_mp',
          mode: reqMode,
          profileId,
          spaceName: args['space-name'] ? String(args['space-name']).trim() : null,
          spaceId: args['space-id'] != null && args['space-id'] !== '' ? Number(args['space-id']) : null,
          humanPreset: String(args['human-preset'] || 'default').trim().toLowerCase(),
          allowFingerprintRisk: args['allow-fingerprint-risk'] === true || args['allow-fingerprint-risk'] === 'true',
          resultFile: args['result-file'] ? path.resolve(String(args['result-file'])).replace(/\\/g, '/') : null,
          title,
          author: common.author,
          mediaId: resultJson.media_id || '',
          original: !noOriginal,
          aiGenerated,
          scheduleTime: scheduleTime || null,
          noMassNotify,
          comment: !noComment,
          onlyFansComment,
          shotDir,
          keepOpen,
        },
        null,
        2,
      ),
      'utf8',
    );
    const ec = runEgoMjs(MP_ORIGINAL_EGO, {
      timeoutMs: 240_000,
      env: { CREATOR_PUBLISH_JOB: jobPath },
    });
    try { fs.unlinkSync(jobPath); } catch { /* ignore */ }
    if (ec !== 0) {
      console.error(`[!] Ego post-step exited with code ${ec}`);
      process.exit(ec);
    }
    if (fs.existsSync(out)) {
      const merged = {
        ...resultJson,
        original_declared: !noOriginal,
        comment_enabled: !noComment,
        ai_declared: aiGenerated,
      };
      fs.writeFileSync(out, JSON.stringify(merged, null, 2), 'utf8');
    }
  } else if ((!noOriginal || aiGenerated) && !profileId) {
    console.log(
      '[!] API draft saved with need_open_comment=' +
        (noComment ? '0' : '1') +
        '; pass --profile-id "<EgoProfile>" (or set WECHAT_MP_PROFILE_ID) to also auto-declare Original (原创) / AI source (创作来源) in mp.weixin.qq.com.',
    );
  }
} finally {
  if (tmpHtml) {
    try { fs.unlinkSync(tmpHtml); } catch { /* ignore */ }
  }
}
