import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  loadConfig,
  resolveProfileId,
  saveConfig,
  setChannelProfile,
  setConfigKey,
} from '../lib/config.mjs';
import { loadChannels, matchUrlToChannel } from '../lib/registry.mjs';
import { ReachError } from '../lib/result.mjs';

test('config and profileId precedence work without hard-blocking any profile', () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ego-reach-cfg-'));
  try {
    const initial = loadConfig(homeDir);
    assert.deepEqual(initial.blocked_profiles, []);
    assert.equal(initial.default_profile, null);

    setConfigKey('default_profile', 'Profile A', homeDir);
    setChannelProfile('xiaohongshu', 'Profile B', homeDir);
    const cfg = loadConfig(homeDir);

    assert.equal(resolveProfileId('x', null, cfg), 'Profile A');
    assert.equal(resolveProfileId('xiaohongshu', null, cfg), 'Profile B');
    assert.equal(resolveProfileId('xiaohongshu', 'Profile C', cfg), 'Profile C');
    // Verify arbitrary profile names (e.g., Profile 99) are NOT blocked by default
    assert.equal(resolveProfileId('x', 'Profile 99', cfg), 'Profile 99');

    // Only user-configured blocked_profiles rejects
    saveConfig({ ...cfg, blocked_profiles: ['BannedProfile'] }, homeDir);
    assert.throws(
      () => resolveProfileId('x', 'BannedProfile', loadConfig(homeDir)),
      (e) => e instanceof ReachError && e.code === 'BAD_INPUT',
    );
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('registry loads all channels and matchUrlToChannel routes URLs accurately', async () => {
  const channels = await loadChannels();
  assert.ok(channels.size >= 13);
  assert.equal(matchUrlToChannel('https://github.com/org/repo', channels), 'github');
  assert.equal(matchUrlToChannel('https://www.xiaohongshu.com/explore/abc', channels), 'xiaohongshu');
  assert.equal(matchUrlToChannel('https://x.com/user/status/123', channels), 'x');
  assert.equal(matchUrlToChannel('https://mp.weixin.qq.com/s/xyz', channels), 'wechat');
  assert.equal(matchUrlToChannel('https://weixin.qq.com/sph/AgsPqJ2T1U', channels), 'weixin_channels');
  assert.equal(
    matchUrlToChannel('https://channels.weixin.qq.com/finder-preview/pages/sph?id=AgsPqJ2T1U', channels),
    'weixin_channels',
  );
  assert.equal(matchUrlToChannel('https://www.zhihu.com/question/123', channels), 'zhihu');
  assert.equal(matchUrlToChannel('https://www.douyin.com/video/123', channels), 'douyin');
  assert.equal(matchUrlToChannel('https://www.bilibili.com/video/BV1xx411c7mD', channels), 'bilibili');
  assert.equal(matchUrlToChannel('https://www.youtube.com/watch?v=dQw4w9WgXcQ', channels), 'youtube');
  assert.equal(matchUrlToChannel('https://www.v2ex.com/t/100', channels), 'v2ex');
  assert.equal(matchUrlToChannel('https://www.reddit.com/r/LocalLLaMA/', channels), 'reddit');
  assert.equal(matchUrlToChannel('https://xueqiu.com/S/AAPL', channels), 'xueqiu');
  // Non-channel public URL routes to web, spoofing does NOT match x or weixin_channels
  assert.equal(matchUrlToChannel('https://x.com.evil.test/status/1', channels), 'web');
  assert.equal(matchUrlToChannel('https://weixin.qq.com.evil.test/sph/AgsPqJ2T1U', channels), 'web');
  assert.equal(matchUrlToChannel('https://weixin.qq.com/', channels), 'web');
});
