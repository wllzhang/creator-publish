import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export function exportJson(destination, data) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const temporary = destination + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temporary, JSON.stringify(data, null, 2), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, destination);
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
