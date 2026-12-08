import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { dispatch } from '../lib/dispatch.mjs';
import {
  checkSearxngHealth,
  DEFAULT_SEARXNG_URL,
  resolveSearxngUrl,
  searchSearxng,
} from '../lib/public_web.mjs';
import { loadChannels } from '../lib/registry.mjs';
import { makeItem, ReachError } from '../lib/result.mjs';

function startMockSearxngServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('OK');
        return;
      }
      if (u.pathname === '/search') {
        const q = u.searchParams.get('q') || '';
        const format = u.searchParams.get('format') || '';
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            query: q,
            format,
            results: [
              {
                title: `Result 1 for ${q}`,
                url: 'https://tailscale.com/kb/1081/magicdns',
                content: 'MagicDNS automatically registers DNS names for devices in your tailnet.',
                engine: 'google',
                engines: ['google', 'duckduckgo'],
                score: 9.5,
                category: 'general',
              },
              {
                title: `Result 2 for ${q}`,
                url: 'https://tailscale.com/docs',
                content: 'Tailscale documentation overview.',
                engine: 'brave',
                score: 7.2,
              },
              {
                title: `Result 3 for ${q}`,
                url: 'https://github.com/tailscale/tailscale',
                content: 'The easiest, most secure way to use WireGuard and 2FA.',
                engine: 'github',
                score: 6.1,
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test('resolveSearxngUrl is opt-in by default and honors env override, config fallback, normalization, and off switch', async () => {
  const saved = process.env.SEARXNG_URL;
  try {
    delete process.env.SEARXNG_URL;
    assert.equal(DEFAULT_SEARXNG_URL, null);
    assert.equal(resolveSearxngUrl(), null);
    const unconfiguredHealth = await checkSearxngHealth();
    assert.equal(unconfiguredHealth.configured, false);
    assert.equal(unconfiguredHealth.reachable, false);

    assert.equal(resolveSearxngUrl(null, 'http://127.0.0.1:40032'), 'http://127.0.0.1:40032/search?format=json');

    process.env.SEARXNG_URL = 'http://10.1.2.3:8080/search';
    assert.equal(
      resolveSearxngUrl(null, 'http://127.0.0.1:40032'),
      'http://10.1.2.3:8080/search?format=json',
    );

    process.env.SEARXNG_URL = 'off';
    assert.equal(resolveSearxngUrl(), null);

    process.env.SEARXNG_URL = 'ftp://invalid.example';
    assert.throws(() => resolveSearxngUrl(), (e) => e instanceof ReachError && e.code === 'BAD_INPUT');
  } finally {
    if (saved === undefined) delete process.env.SEARXNG_URL;
    else process.env.SEARXNG_URL = saved;
  }
});

test('web.search uses SearXNG backend when SEARXNG_URL is reachable', async () => {
  const { server, baseUrl } = await startMockSearxngServer();
  const saved = process.env.SEARXNG_URL;
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reach-searxng-'));
  try {
    process.env.SEARXNG_URL = `${baseUrl}/search?format=json`;
    const health = await checkSearxngHealth({ timeoutMs: 3000 });
    assert.equal(health.configured, true);
    assert.equal(health.reachable, true);
    assert.equal(health.status, 200);

    const directItems = await searchSearxng('tailscale magicdns', { limit: 2 });
    assert.equal(directItems.length, 2);
    assert.equal(directItems[0].url, 'https://tailscale.com/kb/1081/magicdns');

    const channelsMap = await loadChannels();
    const env = await dispatch(
      { channel: 'web', action: 'search', params: { query: 'tailscale magicdns', limit: 2 } },
      { channelsMap, homeDir, findEgoExe: () => null },
    );
    assert.equal(env.ok, true);
    assert.equal(env.backend, 'searxng');
    assert.equal(env.items.length, 2);
    assert.equal(env.meta.read_only, true);
    assert.equal(env.meta.access.mode, 'public_searxng');
    assert.equal(env.meta.access.degraded, false);
  } finally {
    if (saved === undefined) delete process.env.SEARXNG_URL;
    else process.env.SEARXNG_URL = saved;
    await new Promise((r) => server.close(r));
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('headless node returns NEED_LOCAL_EGO with generic delegation hint and optional EGO_DELEGATE_NODE on ego-only channels', async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reach-headless-'));
  const savedNode = process.env.EGO_DELEGATE_NODE;
  try {
    delete process.env.EGO_DELEGATE_NODE;
    const channelsMap = await loadChannels();
    for (const [channel, action, params] of [
      ['xiaohongshu', 'search', { query: 'agent' }],
      ['x', 'profile', { username: 'openai' }],
      ['zhihu', 'answers', { target: '123456' }],
      ['douyin', 'comments', { url: 'https://www.douyin.com/video/123456' }],
      ['xueqiu', 'quote', { symbol: 'AAPL' }],
      ['bilibili', 'subtitle', { target: 'BV1xx411c7mD' }],
    ]) {
      const env = await dispatch(
        { channel, action, params },
        { channelsMap, homeDir, findEgoExe: () => null },
      );
      assert.equal(env.ok, false, `${channel}.${action} should fail on headless node`);
      assert.equal(env.error.code, 'NEED_LOCAL_EGO');
      assert.match(env.error.hint, /本地 Ego Lite/);
      assert.match(env.error.hint, /T3 Code|delegate_task/);
      assert.equal(env.error.details.recommended_node, undefined);
    }

    process.env.EGO_DELEGATE_NODE = 'my-desktop';
    const withNode = await dispatch(
      { channel: 'x', action: 'profile', params: { username: 'openai' } },
      { channelsMap, homeDir, findEgoExe: () => null },
    );
    assert.equal(withNode.ok, false);
    assert.equal(withNode.error.details.recommended_node, 'my-desktop');
    assert.equal(withNode.error.details.captae_mcp_doc, undefined);

    const videoRead = await dispatch(
      { channel: 'douyin', action: 'read', params: { url: 'https://v.douyin.com/demo123/' } },
      { channelsMap, homeDir, findEgoExe: () => null },
    );
    assert.equal(videoRead.ok, false);
    assert.equal(videoRead.error.code, 'NEED_LOCAL_EGO');
    assert.equal(videoRead.error.details.captae_mcp_doc, 'reach/docs/video-captae.md');

    const biliSub = await dispatch(
      { channel: 'bilibili', action: 'subtitle', params: { target: 'BV1xx411c7mD' } },
      { channelsMap, homeDir, findEgoExe: () => null },
    );
    assert.equal(biliSub.ok, false);
    assert.equal(biliSub.error.code, 'NEED_LOCAL_EGO');
    assert.equal(biliSub.error.details.captae_mcp_doc, 'reach/docs/video-captae.md');
  } finally {
    if (savedNode === undefined) delete process.env.EGO_DELEGATE_NODE;
    else process.env.EGO_DELEGATE_NODE = savedNode;
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('headless node allows explicit opt-in to public_fallback via allowFallback flag', async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reach-optin-'));
  try {
    const channelsMap = new Map([
      [
        'demo_ego',
        {
          name: 'demo_ego',
          description: 'demo',
          tier: 'ego',
          readOnly: true,
          actions: {
            search: {
              params: { query: { required: true, type: 'string' } },
              backends: [
                { name: 'ego', mode: 'ego', async run() { return { items: [] }; } },
                {
                  name: 'public_search_fallback',
                  mode: 'public_fallback',
                  async run({ params }) {
                    return { items: [makeItem({ title: `fallback:${params.query}` })] };
                  },
                },
              ],
            },
          },
        },
      ],
    ]);

    const blocked = await dispatch(
      { channel: 'demo_ego', action: 'search', params: { query: 'ai' } },
      { channelsMap, homeDir, findEgoExe: () => null },
    );
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error.code, 'NEED_LOCAL_EGO');

    const degraded = await dispatch(
      { channel: 'demo_ego', action: 'search', params: { query: 'ai' }, allowFallback: true },
      { channelsMap, homeDir, findEgoExe: () => null },
    );
    assert.equal(degraded.ok, true);
    assert.equal(degraded.backend, 'public_search_fallback');
    assert.equal(degraded.meta.access.degraded, true);
    assert.equal(degraded.meta.access.completeness_verified, false);
    assert.equal(degraded.meta.access.fallback_reason, 'NEED_LOCAL_EGO');
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
