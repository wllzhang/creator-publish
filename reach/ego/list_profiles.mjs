import fs from 'node:fs';

const resFile = process.env.EGO_REACH_RES_FILE;
if (!resFile) {
  throw new Error('Missing EGO_REACH_RES_FILE');
}

try {
  const list = await profiles();
  fs.writeFileSync(resFile, JSON.stringify({ ok: true, profiles: Array.isArray(list) ? list : [] }), 'utf8');
} catch (err) {
  fs.writeFileSync(
    resFile,
    JSON.stringify({ ok: false, error: { code: 'NEED_SETUP', message: String(err?.message || err) } }),
    'utf8',
  );
}
