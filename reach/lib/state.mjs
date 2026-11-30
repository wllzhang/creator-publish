import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, getReachHome } from './config.mjs';
import { RECOVERABLE_CODES } from './result.mjs';

export const BACKEND_PAUSE_SECONDS = {
  TIMEOUT: 60,
  UPSTREAM_BROKEN: 120,
  NEED_SETUP: 60,
};

export function getStatePath(homeDir = null) {
  return path.join(getReachHome(homeDir), 'state.json');
}

export function loadState(homeDir = null) {
  const fp = getStatePath(homeDir);
  if (!fs.existsSync(fp)) {
    return { cooldowns: {}, backend_health: {}, checks: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return { cooldowns: {}, backend_health: {}, checks: {} };
    return {
      cooldowns: parsed.cooldowns || {},
      backend_health: parsed.backend_health || {},
      checks: parsed.checks || {},
    };
  } catch {
    return { cooldowns: {}, backend_health: {}, checks: {} };
  }
}

export function mutateState(mutator, homeDir = null) {
  const state = loadState(homeDir);
  mutator(state);
  atomicWriteJson(getStatePath(homeDir), state);
  return state;
}

export function getCooldown(channel, cooldownSec = 3600, homeDir = null) {
  if (!cooldownSec || cooldownSec <= 0) return null;
  const entry = loadState(homeDir).cooldowns?.[channel];
  if (!entry || entry.code !== 'RATE_LIMITED' || !entry.at) return null;
  const elapsedSec = (Date.now() - Number(entry.at)) / 1000;
  const remaining = Math.ceil(cooldownSec - elapsedSec);
  if (remaining <= 0) return null;
  return {
    code: 'RATE_LIMITED',
    message: entry.message || `${channel} 正处于限流冷却期内`,
    retry_after_seconds: remaining,
  };
}

export function setRateLimitCooldown(channel, message, homeDir = null) {
  mutateState((state) => {
    state.cooldowns[channel] = {
      code: 'RATE_LIMITED',
      message: String(message || 'Rate limited'),
      at: Date.now(),
    };
  }, homeDir);
}

export function clearCooldown(channel = null, homeDir = null) {
  mutateState((state) => {
    if (channel) delete state.cooldowns[channel];
    else state.cooldowns = {};
  }, homeDir);
}

export function getBackendPause(channel, action, backend, homeDir = null) {
  const entry = loadState(homeDir).backend_health?.[channel]?.[action]?.[backend];
  if (!entry || !entry.code || !entry.at) return null;
  const ttl = BACKEND_PAUSE_SECONDS[entry.code] || 0;
  if (!ttl) return null;
  const remaining = Math.ceil(ttl - (Date.now() - Number(entry.at)) / 1000);
  if (remaining <= 0) return null;
  return {
    code: entry.code,
    message: `${backend} 因上次 ${entry.code} 暂避中，请 ${remaining}s 后再试`,
    retry_after_seconds: remaining,
  };
}

export function recordBackendHealth(channel, action, backend, error = null, homeDir = null) {
  mutateState((state) => {
    const chMap = (state.backend_health[channel] ||= {});
    const actMap = (chMap[action] ||= {});
    if (!error) {
      delete actMap[backend];
    } else if (RECOVERABLE_CODES.has(error.code) && BACKEND_PAUSE_SECONDS[error.code]) {
      actMap[backend] = {
        code: error.code,
        message: String(error.message || ''),
        at: Date.now(),
      };
    }
  }, homeDir);
}

export function recordCheck(channel, action, ok, detail = '', homeDir = null) {
  mutateState((state) => {
    const prev = state.checks[channel] || {};
    state.checks[channel] = {
      action,
      ok: Boolean(ok),
      detail: String(detail || ''),
      at: new Date().toISOString(),
      previously_ok: Boolean(prev.ok || prev.previously_ok),
    };
  }, homeDir);
}

export function getRegressions(homeDir = null) {
  const checks = loadState(homeDir).checks || {};
  const list = [];
  for (const [channel, rec] of Object.entries(checks)) {
    if (rec && rec.previously_ok && !rec.ok) {
      list.push({ channel, ...rec });
    }
  }
  return list;
}
