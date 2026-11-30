import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getReachHome } from './config.mjs';
import { ReachError } from './result.mjs';

const DEFAULT_STALE_MS = 600_000;
const POLL_MS = 200;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function lockFilePath(name, locksDir) {
  const hash = crypto.createHash('sha256').update(String(name)).digest('hex').slice(0, 32);
  return path.join(locksDir, `${hash}.lock`);
}

function tryAcquireLock(filePath, name, staleMs) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const payload = JSON.stringify({ pid: process.pid, createdAt: Date.now(), name });
  try {
    const fd = fs.openSync(filePath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, payload, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const meta = JSON.parse(raw);
      const age = Date.now() - Number(meta.createdAt || 0);
      if (!isPidAlive(Number(meta.pid)) || age > staleMs) {
        fs.unlinkSync(filePath);
        return tryAcquireLock(filePath, name, staleMs);
      }
    } catch {
      try {
        const stat = fs.statSync(filePath);
        if (Date.now() - stat.mtimeMs > staleMs) {
          fs.unlinkSync(filePath);
          return tryAcquireLock(filePath, name, staleMs);
        }
      } catch {
        /* ignore race */
      }
    }
    return false;
  }
}

export async function acquireAnyLock(names, {
  locksDir = null,
  waitMs = 120_000,
  staleMs = DEFAULT_STALE_MS,
  busyMessage = '共享浏览器并发槽位已满',
} = {}) {
  const dir = locksDir || path.join(getReachHome(), 'locks');
  const deadline = Date.now() + Math.max(0, waitMs);
  while (true) {
    for (const name of names) {
      const fp = lockFilePath(name, dir);
      if (tryAcquireLock(fp, name, staleMs)) {
        return () => {
          try {
            const cur = JSON.parse(fs.readFileSync(fp, 'utf8'));
            if (cur.pid === process.pid) fs.unlinkSync(fp);
          } catch {
            try {
              fs.unlinkSync(fp);
            } catch {
              /* ignore */
            }
          }
        };
      }
    }
    if (Date.now() >= deadline) {
      throw new ReachError('BUSY', busyMessage);
    }
    await sleep(POLL_MS);
  }
}

export async function paceBrowserSearch(channel, intervalSec = 10, { homeDir = null, locksDir = null } = {}) {
  if (!Number.isFinite(intervalSec) || intervalSec <= 0) return;
  const dir = locksDir || path.join(getReachHome(homeDir), 'locks');
  const release = await acquireAnyLock([`pace-lock:${channel}`], {
    locksDir: dir,
    waitMs: Math.max(30_000, intervalSec * 2000),
    busyMessage: `${channel} 搜索节流等待超时`,
  });
  try {
    const stampPath = path.join(dir, `pace-${channel.replace(/[^a-z0-9_-]/gi, '_')}.json`);
    let lastAt = 0;
    try {
      const data = JSON.parse(fs.readFileSync(stampPath, 'utf8'));
      lastAt = Number(data.lastAt || 0);
    } catch {
      lastAt = 0;
    }
    const waitNeeded = lastAt + intervalSec * 1000 - Date.now();
    if (waitNeeded > 0) {
      await sleep(waitNeeded);
    }
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${stampPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ lastAt: Date.now() }), 'utf8');
    fs.renameSync(tmp, stampPath);
  } finally {
    release();
  }
}

export async function withQuerySlots(channel, fn, {
  siteSlots = 2,
  browserSlots = 4,
  waitMs = 120_000,
  isSearch = false,
  searchIntervalSec = 10,
  homeDir = null,
  locksDir = null,
} = {}) {
  const dir = locksDir || path.join(getReachHome(homeDir), 'locks');
  const siteNames = Array.from({ length: siteSlots }, (_, i) => `site:${channel}:${i}`);
  const browserNames = Array.from({ length: browserSlots }, (_, i) => `browser:slot:${i}`);

  const releaseSite = await acquireAnyLock(siteNames, {
    locksDir: dir,
    waitMs,
    busyMessage: `${channel} 已有 ${siteSlots} 个浏览器查询在执行，请稍后再试`,
  });
  let releaseBrowser = null;
  try {
    releaseBrowser = await acquireAnyLock(browserNames, {
      locksDir: dir,
      waitMs,
      busyMessage: `共享 Ego 浏览器已达 ${browserSlots} 并发上限，请稍后再试`,
    });
    if (isSearch && searchIntervalSec > 0) {
      await paceBrowserSearch(channel, searchIntervalSec, { homeDir, locksDir: dir });
    }
    return await fn();
  } finally {
    if (releaseBrowser) releaseBrowser();
    releaseSite();
  }
}
