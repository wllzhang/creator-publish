import assert from 'node:assert/strict';
import test from 'node:test';
import { FINAL_CODES, makeEnvelope, makeItem, ReachError } from '../lib/result.mjs';
import {
  assertPublicHttpUrl,
  domainMatches,
  hostMatches,
  scrubCredentials,
} from '../lib/security.mjs';

test('makeEnvelope and ReachError classify final vs recoverable errors', () => {
  const err = new ReachError('NEED_LOGIN', '请先登录');
  assert.equal(err.isFinal, true);
  assert.ok(FINAL_CODES.has('NEED_LOGIN'));
  assert.ok(FINAL_CODES.has('NEED_LOCAL_EGO'));
  assert.ok(FINAL_CODES.has('PLATFORM_BLOCKED'));
  assert.ok(FINAL_CODES.has('RATE_LIMITED'));

  const localEgoErr = new ReachError('NEED_LOCAL_EGO', '无本地 Ego');
  assert.equal(localEgoErr.isFinal, true);
  assert.match(localEgoErr.hint, /本地 Ego Lite/);
  assert.match(localEgoErr.hint, /delegate_task/);

  const rec = new ReachError('TIMEOUT', '请求超时');
  assert.equal(rec.isFinal, false);

  const env = makeEnvelope({
    ok: true,
    channel: 'v2ex',
    action: 'hot',
    backend: 'v2ex_api',
    items: [makeItem({ title: '  hello\r\nworld  ', url: ' https://www.v2ex.com/t/1 ' })],
  });
  assert.equal(env.ok, true);
  assert.equal(env.meta.read_only, true);
  assert.equal(env.items[0].title, 'hello\nworld');
  assert.equal(env.items[0].url, 'https://www.v2ex.com/t/1');
  assert.equal(env.error, null);
});

test('hostMatches and domainMatches reject userinfo and suffix spoofing', () => {
  assert.equal(domainMatches('sub.x.com', 'x.com'), true);
  assert.equal(domainMatches('evilx.com', 'x.com'), false);

  assert.equal(hostMatches('https://x.com/user/status/1', 'x.com', 'twitter.com'), true);
  assert.equal(hostMatches('https://www.xiaohongshu.com/explore/123', 'xiaohongshu.com'), true);
  assert.equal(hostMatches('https://x.com@evil.test/status/1', 'x.com'), false);
  assert.equal(hostMatches('https://x.com.evil.test/status/1', 'x.com'), false);
  assert.equal(hostMatches('javascript:alert(1)', 'x.com'), false);
});

test('assertPublicHttpUrl blocks private/loopback/CGNAT/link-local SSRF targets', () => {
  assert.equal(assertPublicHttpUrl('https://example.com/a?b=1'), 'https://example.com/a?b=1');
  for (const bad of [
    'http://127.0.0.1:8080/health',
    'http://localhost:8080',
    'http://10.0.0.5/secret',
    'http://192.168.1.1/',
    'http://172.16.0.10/',
    'http://169.254.169.254/latest/meta-data/',
    'http://100.64.0.1:8080/health',
    'http://[::1]:8080/',
    'http://[fc00::1]/',
    'http://user:pass@example.com/',
    'file:///etc/passwd',
  ]) {
    assert.throws(() => assertPublicHttpUrl(bad), (e) => e instanceof ReachError && e.code === 'BAD_INPUT');
  }
});

test('scrubCredentials redacts bearer tokens, URL credentials, and cookies', () => {
  const scrubbed = scrubCredentials({
    message: 'Bearer super-secret-token-123 failed on https://alice:s3cr3t@example.com with cookie=abc123',
    token: 'raw-token',
    nested: { authorization: 'Bearer xyz999999' },
  });
  assert.equal(scrubbed.token, '[REDACTED]');
  assert.equal(scrubbed.nested.authorization, '[REDACTED]');
  assert.ok(!scrubbed.message.includes('super-secret-token-123'));
  assert.ok(!scrubbed.message.includes('s3cr3t'));
  assert.ok(!scrubbed.message.includes('abc123'));
});
