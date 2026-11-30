import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ReachError } from './result.mjs';
import { scrubCredentials } from './security.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EGO_ADAPTER_DIR = path.resolve(__dirname, '..', 'ego');

const PROXY_VARS = new Set([
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
]);

export function scrubbedEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const k of PROXY_VARS) delete env[k];
  return env;
}

export function findEgoExe() {
  const explicit = String(process.env.EGO_REACH_EGO_BIN || '').trim();
  if (explicit && fs.existsSync(explicit)) return explicit;

  const direct = path.join(os.homedir(), '.local', 'share', 'ego', 'active_version_dir', 'ego-browser.exe');
  if (fs.existsSync(direct)) return direct;

  const directPosix = path.join(os.homedir(), '.local', 'bin', 'ego-browser');
  if (process.platform !== 'win32' && fs.existsSync(directPosix)) return directPosix;

  const whichCmd = process.platform === 'win32' ? 'where' : 'which';
  const r = spawnSync(whichCmd, ['ego-browser'], { encoding: 'utf8' });
  const lines = (r.stdout || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const line of lines) {
    if (line.toLowerCase().endsWith('.exe')) return line;
    if (line.toLowerCase().endsWith('.cmd') || line.toLowerCase().endsWith('.ps1')) {
      try {
        const content = fs.readFileSync(line, 'utf8');
        const m = content.match(/["']([^"']*ego-browser\.exe)["']/i);
        if (m && fs.existsSync(m[1])) return m[1];
      } catch {
        /* ignore */
      }
    }
    if (process.platform !== 'win32') return line;
  }
  return null;
}

function runEgoFile(adapterFile, payload, { timeoutMs = 90_000 } = {}) {
  const exe = findEgoExe();
  if (!exe) {
    return Promise.reject(
      new ReachError(
        'NEED_LOCAL_EGO',
        '当前节点未找到本地 ego-browser 可执行文件，无法执行需要登录会话的渠道。',
      ),
    );
  }
  if (!fs.existsSync(adapterFile)) {
    return Promise.reject(new ReachError('NEED_SETUP', `Ego adapter 不存在: ${adapterFile}`));
  }

  const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const tmpDir = process.env.TEMP || process.env.TMP || os.tmpdir();
  const reqFile = path.join(tmpDir, `ego-reach-req-${stamp}.json`);
  const resFile = path.join(tmpDir, `ego-reach-res-${stamp}.json`);
  const runnerFile = path.join(tmpDir, `ego-reach-run-${stamp}.mjs`);

  const norm = (p) => p.replace(/\\/g, '/');
  fs.writeFileSync(reqFile, JSON.stringify(payload ?? {}), 'utf8');
  const prelude = [
    `process.env.EGO_REACH_REQ_FILE = ${JSON.stringify(norm(reqFile))};`,
    `process.env.EGO_REACH_RES_FILE = ${JSON.stringify(norm(resFile))};`,
    `await import(${JSON.stringify(pathToFileURL(path.resolve(adapterFile)).href)});`,
  ].join('\n');
  fs.writeFileSync(runnerFile, `${prelude}\n`, 'utf8');

  const cleanup = () => {
    for (const f of [reqFile, resFile, runnerFile]) {
      try {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      } catch {
        /* ignore */
      }
    }
  };

  return new Promise((resolve, reject) => {
    const runnerExpr = `await import('${pathToFileURL(runnerFile).href}')`;
    const child = spawn(exe, ['nodejs', '-e', runnerExpr], {
      env: scrubbedEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    child.stdout.on('data', (d) => {
      if (stdout.length < 32_000) stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      if (stderr.length < 32_000) stderr += d.toString('utf8');
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        child.kill();
      }
    }, timeoutMs);

    child.on('error', (err) => {
      clearTimeout(timer);
      cleanup();
      reject(new ReachError('NEED_SETUP', `启动 ego-browser 失败: ${err.message}`));
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      let resData = null;
      if (fs.existsSync(resFile)) {
        try {
          resData = JSON.parse(fs.readFileSync(resFile, 'utf8'));
        } catch {
          resData = null;
        }
      }
      cleanup();

      if (timedOut) {
        reject(new ReachError('TIMEOUT', `Ego 执行超时 (${Math.round(timeoutMs / 1000)}s)`));
        return;
      }
      if (resData && typeof resData === 'object') {
        if (resData.ok) {
          resolve(resData);
          return;
        }
        const errObj = resData.error || {};
        reject(
          new ReachError(errObj.code || 'UPSTREAM_BROKEN', scrubCredentials(errObj.message || 'Ego adapter failed'), {
            hint: errObj.hint || null,
          }),
        );
        return;
      }

      const detail = scrubCredentials((stderr || stdout || '').trim()).slice(-600);
      reject(
        new ReachError(
          'UPSTREAM_BROKEN',
          `ego-browser 退出异常 (code=${code})${detail ? `: ${detail}` : ''}`,
        ),
      );
    });
  });
}

export async function runEgoAdapter(adapterName, payload, { profileId = null, timeoutMs = 90_000, keepOpen = false } = {}) {
  const adapterFile = path.join(EGO_ADAPTER_DIR, `${adapterName}.mjs`);
  return runEgoFile(
    adapterFile,
    {
      ...payload,
      profileId: profileId || null,
      timeoutMs,
      keepOpen: Boolean(keepOpen),
    },
    { timeoutMs: timeoutMs + 5000 },
  );
}

export async function listLocalEgoProfiles(timeoutMs = 15_000) {
  const out = await runEgoFile(path.join(EGO_ADAPTER_DIR, 'list_profiles.mjs'), {}, { timeoutMs });
  return Array.isArray(out.profiles) ? out.profiles : [];
}
