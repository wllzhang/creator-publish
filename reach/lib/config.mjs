import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ReachError } from './result.mjs';

export const DEFAULT_CONFIG = Object.freeze({
  default_profile: null,
  channel_profiles: {},
  blocked_profiles: [],
  searxng_url: null,
  browser_search_interval_sec: 10,
  site_concurrency: 2,
  browser_concurrency: 4,
  rate_limit_cooldown_sec: 3600,
});

export function getReachHome(overrideHome = null) {
  if (overrideHome) return path.resolve(overrideHome);
  const envHome = String(process.env.EGO_REACH_HOME || '').trim();
  if (envHome) return path.resolve(envHome);
  return path.join(os.homedir(), '.ego-reach');
}

export function getConfigPath(homeDir = null) {
  return path.join(getReachHome(homeDir), 'config.json');
}

export function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`,
  );
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

export function normalizeConfig(raw = {}) {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const channelProfiles = {};
  if (obj.channel_profiles && typeof obj.channel_profiles === 'object' && !Array.isArray(obj.channel_profiles)) {
    for (const [k, v] of Object.entries(obj.channel_profiles)) {
      if (typeof v === 'string' && v.trim()) {
        channelProfiles[String(k).trim()] = v.trim();
      }
    }
  }
  const blocked = Array.isArray(obj.blocked_profiles)
    ? obj.blocked_profiles.map((x) => String(x || '').trim()).filter(Boolean)
    : [];
  const num = (val, fallback, min = 0) => {
    const n = Number(val);
    return Number.isFinite(n) && n >= min ? n : fallback;
  };
  return {
    default_profile: typeof obj.default_profile === 'string' && obj.default_profile.trim() ? obj.default_profile.trim() : null,
    channel_profiles: channelProfiles,
    blocked_profiles: blocked,
    searxng_url: typeof obj.searxng_url === 'string' && obj.searxng_url.trim() ? obj.searxng_url.trim() : null,
    browser_search_interval_sec: num(obj.browser_search_interval_sec, DEFAULT_CONFIG.browser_search_interval_sec, 0),
    site_concurrency: Math.max(1, Math.floor(num(obj.site_concurrency, DEFAULT_CONFIG.site_concurrency, 1))),
    browser_concurrency: Math.max(1, Math.floor(num(obj.browser_concurrency, DEFAULT_CONFIG.browser_concurrency, 1))),
    rate_limit_cooldown_sec: num(obj.rate_limit_cooldown_sec, DEFAULT_CONFIG.rate_limit_cooldown_sec, 0),
  };
}

export function loadConfig(homeDir = null) {
  const cfgPath = getConfigPath(homeDir);
  if (!fs.existsSync(cfgPath)) return normalizeConfig({});
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  } catch (err) {
    throw new ReachError('BAD_INPUT', `配置文件解析失败 (${cfgPath}): ${err.message}`);
  }
  return normalizeConfig(parsed);
}

export function saveConfig(config, homeDir = null) {
  const normalized = normalizeConfig(config);
  const cfgPath = getConfigPath(homeDir);
  atomicWriteJson(cfgPath, normalized);
  return normalized;
}

export function resolveProfileId(channel, cliProfileId = null, config = null) {
  const cfg = config || loadConfig();
  const explicit = typeof cliProfileId === 'string' && cliProfileId.trim() ? cliProfileId.trim() : null;
  const mapped = channel && cfg.channel_profiles?.[channel] ? cfg.channel_profiles[channel] : null;
  const fallback = cfg.default_profile || null;
  const chosen = explicit || mapped || fallback || null;
  if (chosen && Array.isArray(cfg.blocked_profiles) && cfg.blocked_profiles.includes(chosen)) {
    throw new ReachError('BAD_INPUT', `Profile "${chosen}" 在用户配置的 blocked_profiles 中已被禁用`);
  }
  return chosen;
}

export function setConfigKey(key, rawValue, homeDir = null) {
  const cfg = loadConfig(homeDir);
  const cleanVal = rawValue === 'null' || rawValue === '' ? null : rawValue;
  if (key === 'default_profile') {
    cfg.default_profile = cleanVal ? String(cleanVal).trim() : null;
  } else if (key === 'searxng_url') {
    cfg.searxng_url = cleanVal ? String(cleanVal).trim() : null;
  } else if (key === 'browser_search_interval_sec' || key === 'rate_limit_cooldown_sec') {
    const n = Number(cleanVal);
    if (!Number.isFinite(n) || n < 0) throw new ReachError('BAD_INPUT', `${key} 必须为非负数字`);
    cfg[key] = n;
  } else if (key === 'site_concurrency' || key === 'browser_concurrency') {
    const n = Number(cleanVal);
    if (!Number.isInteger(n) || n < 1) throw new ReachError('BAD_INPUT', `${key} 必须为正整数`);
    cfg[key] = n;
  } else if (key === 'blocked_profiles') {
    cfg.blocked_profiles = cleanVal
      ? String(cleanVal).split(',').map((s) => s.trim()).filter(Boolean)
      : [];
  } else {
    throw new ReachError('BAD_INPUT', `不支持的配置项: ${key}`);
  }
  return saveConfig(cfg, homeDir);
}

export function setChannelProfile(channel, profileId, homeDir = null) {
  if (!channel || !String(channel).trim()) throw new ReachError('BAD_INPUT', '缺少 channel');
  const cfg = loadConfig(homeDir);
  const ch = String(channel).trim();
  if (!profileId || profileId === 'null') {
    delete cfg.channel_profiles[ch];
  } else {
    cfg.channel_profiles[ch] = String(profileId).trim();
  }
  return saveConfig(cfg, homeDir);
}
