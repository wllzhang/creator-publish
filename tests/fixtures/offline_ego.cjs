// Preloaded only by the concurrent social CLI test. Never execute an Ego binary.
const childProcess = require('node:child_process');
const { syncBuiltinESMExports } = require('node:module');
const path = require('node:path');

const spawnSync = childProcess.spawnSync;
const writer = path.resolve(__dirname, '../../runtime/write_job.mjs');
const dir = process.env.TEMP;
const marker = path.join(dir, '.local/share/ego/active_version_dir/ego-browser.exe');
childProcess.spawnSync = (command, args, options) => {
  if (command === process.execPath && args[0] === writer) {
    return spawnSync(command, ['--require', __filename, ...args], options);
  }
  if (command === marker && args[0] === 'nodejs' && args[1] === '-e') {
    return spawnSync(process.execPath, [path.join(dir, 'fake ego.cjs')], options);
  }
  throw new Error('Unexpected offline test command: ' + command);
};
syncBuiltinESMExports();
