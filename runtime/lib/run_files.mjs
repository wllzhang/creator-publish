import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function exportJson(destination, data) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const temporary = destination + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temporary, JSON.stringify(data, null, 2), { mode: 0o600, flag: 'wx' });
    for (let attempt = 0; ; attempt += 1) {
      try {
        fs.renameSync(temporary, destination);
        break;
      } catch (err) {
        if (!RETRYABLE_RENAME_CODES.has(err?.code) || attempt >= 10) throw err;
        sleepSync(10 * (attempt + 1));
      }
    }
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function readOwnedReceipt(filename, job) {
  const report = JSON.parse(fs.readFileSync(filename, 'utf8'));
  for (const key of ['runId', 'platform', 'profileId', 'mode']) {
    if (!job[key] || report?.[key] !== job[key]) throw new Error('receipt identity mismatch: ' + key);
  }
  if (typeof report.status !== 'string' || !report.status) throw new Error('missing receipt status');
  return report;
}
