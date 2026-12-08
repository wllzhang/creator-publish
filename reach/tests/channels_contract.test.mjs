import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { dispatch } from '../lib/dispatch.mjs';
import { loadChannels } from '../lib/registry.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EGO_DIR = path.resolve(__dirname, '..', 'ego');

test('all registered channel plugins adhere to strict read-only and adapter contracts', async () => {
  const channels = await loadChannels();
  const expected = [
    'bilibili',
    'douyin',
    'github',
    'reddit',
    'v2ex',
    'web',
    'wechat',
    'weixin_channels',
    'x',
    'xiaohongshu',
    'xueqiu',
    'youtube',
    'zhihu',
  ];
  assert.deepEqual([...channels.keys()].sort(), expected);

  for (const ch of channels.values()) {
    assert.equal(ch.readOnly, true, `${ch.name} must be strictly readOnly: true`);
    assert.ok(typeof ch.description === 'string' && ch.description.length > 0);
    for (const [actName, act] of Object.entries(ch.actions)) {
      assert.ok(Array.isArray(act.backends) && act.backends.length > 0, `${ch.name}.${actName} needs backends`);
      for (const b of act.backends) {
        if (b.mode === 'ego') {
          const adapterName = b.adapter || ch.name;
          assert.ok(
            fs.existsSync(path.join(EGO_DIR, `${adapterName}.mjs`)),
            `Missing Ego adapter reach/ego/${adapterName}.mjs for ${ch.name}.${actName}`,
          );
        } else {
          assert.equal(typeof b.run, 'function', `${ch.name}.${actName}.${b.name} needs run()`);
        }
      }
    }
  }
});

test('channel validators reject SSRF or wrong-domain inputs immediately', async () => {
  const channels = await loadChannels();
  const checks = [
    ['xiaohongshu', 'read', { target: 'https://evil.test/explore/123' }],
    ['x', 'read', { target: 'https://x.com@evil.test/user/status/123' }],
    ['wechat', 'read', { url: 'https://evil.test/s/123' }],
    ['weixin_channels', 'read', { url: 'https://evil.test/sph/abc' }],
    ['weixin_channels', 'read', { url: 'https://weixin.qq.com/other/path' }],
    ['zhihu', 'read', { url: 'http://127.0.0.1/question/1' }],
    ['douyin', 'read', { url: 'https://evil.test/video/1' }],
    ['web', 'read', { url: 'http://169.254.169.254/latest/meta-data/' }],
  ];
  for (const [channel, action, params] of checks) {
    const env = await dispatch({ channel, action, params }, { channelsMap: channels });
    assert.equal(env.ok, false, `${channel}.${action} must reject bad input`);
    assert.equal(env.error.code, 'BAD_INPUT');
  }
});
