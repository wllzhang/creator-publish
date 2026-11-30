import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { dispatch } from '../lib/dispatch.mjs';
import { withQuerySlots } from '../lib/locks.mjs';
import { makeItem, ReachError } from '../lib/result.mjs';

function makeTmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ego-reach-test-'));
}

test('dispatch enforces FINAL_CODES short-circuit and 1h rate limit cooldown', async () => {
  const homeDir = makeTmpHome();
  try {
    let fallbackCalled = 0;
    const channelsMap = new Map([
      [
        'demo',
        {
          name: 'demo',
          description: 'demo',
          tier: 'ego',
          readOnly: true,
          actions: {
            read: {
              params: { id: { required: true, type: 'string' } },
              backends: [
                {
                  name: 'ego',
                  mode: 'ego',
                  async run() {
                    throw new ReachError('RATE_LIMITED', 'HTTP 429 too fast');
                  },
                },
                {
                  name: 'pub_fb',
                  mode: 'public_fallback',
                  async run() {
                    fallbackCalled += 1;
                    return { items: [makeItem({ title: 'should-not-run' })] };
                  },
                },
              ],
            },
          },
        },
      ],
    ]);

    const env1 = await dispatch(
      { channel: 'demo', action: 'read', params: { id: '1' } },
      { channelsMap, homeDir, findEgoExe: () => 'fake-ego.exe' },
    );
    assert.equal(env1.ok, false);
    assert.equal(env1.error.code, 'RATE_LIMITED');
    assert.equal(fallbackCalled, 0);

    // Second call hits persisted cooldown without running backend
    let backendRan = 0;
    channelsMap.get('demo').actions.read.backends[0].run = async () => {
      backendRan += 1;
      return { items: [] };
    };
    const env2 = await dispatch(
      { channel: 'demo', action: 'read', params: { id: '1' } },
      { channelsMap, homeDir, findEgoExe: () => 'fake-ego.exe' },
    );
    assert.equal(env2.ok, false);
    assert.equal(env2.error.code, 'RATE_LIMITED');
    assert.equal(backendRan, 0);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('dispatch runs public_first without invoking local Ego', async () => {
  const homeDir = makeTmpHome();
  try {
    let egoCalled = 0;
    const channelsMap = new Map([
      [
        'pub',
        {
          name: 'pub',
          description: 'pub',
          tier: 'hybrid',
          readOnly: true,
          actions: {
            read: {
              params: { q: { required: true, type: 'string' } },
              backends: [
                {
                  name: 'public_api',
                  mode: 'public',
                  async run({ params }) {
                    return { items: [makeItem({ title: `ok:${params.q}` })] };
                  },
                },
                {
                  name: 'ego',
                  mode: 'ego',
                  async run() {
                    egoCalled += 1;
                    return { items: [] };
                  },
                },
              ],
            },
          },
        },
      ],
    ]);

    const env = await dispatch({ channel: 'pub', action: 'read', params: { q: 'hi' } }, { channelsMap, homeDir });
    assert.equal(env.ok, true);
    assert.equal(env.backend, 'public_api');
    assert.equal(env.items[0].title, 'ok:hi');
    assert.equal(egoCalled, 0);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('dispatch with noFallback ignores backend pause on sole remaining backend', async () => {
  const homeDir = makeTmpHome();
  try {
    let calls = 0;
    const channelsMap = new Map([
      [
        'nf',
        {
          name: 'nf',
          description: 'nf',
          tier: 'ego',
          readOnly: true,
          actions: {
            read: {
              params: { id: { required: true, type: 'string' } },
              backends: [
                {
                  name: 'ego',
                  mode: 'ego',
                  async run() {
                    calls += 1;
                    if (calls === 1) throw new ReachError('UPSTREAM_BROKEN', 'first transient failure');
                    return { items: [makeItem({ title: 'recovered' })] };
                  },
                },
                {
                  name: 'pub_fb',
                  mode: 'public_fallback',
                  async run() {
                    return { items: [makeItem({ title: 'fallback' })] };
                  },
                },
              ],
            },
          },
        },
      ],
    ]);

    const first = await dispatch(
      { channel: 'nf', action: 'read', params: { id: '1' }, noFallback: true },
      { channelsMap, homeDir, findEgoExe: () => 'fake-ego.exe' },
    );
    assert.equal(first.ok, false);
    assert.equal(first.error.code, 'UPSTREAM_BROKEN');

    const second = await dispatch(
      { channel: 'nf', action: 'read', params: { id: '1' }, noFallback: true },
      { channelsMap, homeDir, findEgoExe: () => 'fake-ego.exe' },
    );
    assert.equal(second.ok, true);
    assert.equal(second.items[0].title, 'recovered');
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('withQuerySlots limits concurrent slots and throws BUSY when full', async () => {
  const homeDir = makeTmpHome();
  try {
    let releaseHold;
    const holdPromise = new Promise((r) => (releaseHold = r));
    const started = new Promise((r) => {
      withQuerySlots(
        'testsite',
        async () => {
          r();
          await holdPromise;
        },
        { siteSlots: 1, browserSlots: 1, waitMs: 500, homeDir },
      );
    });
    await started;

    await assert.rejects(
      () =>
        withQuerySlots('testsite', async () => 'nope', {
          siteSlots: 1,
          browserSlots: 1,
          waitMs: 100,
          homeDir,
        }),
      (e) => e instanceof ReachError && e.code === 'BUSY',
    );
    releaseHold();
  } finally {
    await new Promise((r) => setTimeout(r, 50));
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
