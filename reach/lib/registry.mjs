import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ReachError } from './result.mjs';
import { assertPublicHttpUrl } from './security.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const CHANNELS_DIR = path.resolve(__dirname, '..', 'channels');

export function validateChannelPlugin(plugin, sourceFile = '') {
  if (!plugin || typeof plugin !== 'object') {
    throw new Error(`Invalid channel plugin ${sourceFile}: missing default export`);
  }
  if (!plugin.name || !/^[a-z0-9_-]+$/.test(plugin.name)) {
    throw new Error(`Invalid channel name in ${sourceFile}: ${plugin.name}`);
  }
  if (plugin.readOnly === false) {
    throw new Error(`Channel ${plugin.name} must be strictly read-only`);
  }
  if (!['public', 'hybrid', 'ego'].includes(plugin.tier || 'public')) {
    throw new Error(`Invalid tier in ${plugin.name}: ${plugin.tier}`);
  }
  if (!plugin.actions || typeof plugin.actions !== 'object') {
    throw new Error(`Channel ${plugin.name} missing actions map`);
  }
  for (const [actName, act] of Object.entries(plugin.actions)) {
    if (!/^[a-z0-9_-]+$/.test(actName)) {
      throw new Error(`Invalid action name ${plugin.name}.${actName}`);
    }
    if (!Array.isArray(act.backends) || act.backends.length === 0) {
      throw new Error(`Action ${plugin.name}.${actName} must declare at least one backend`);
    }
  }
  return plugin;
}

export async function loadChannels(channelsDir = CHANNELS_DIR) {
  const map = new Map();
  if (!fs.existsSync(channelsDir)) return map;
  const entries = fs
    .readdirSync(channelsDir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith('.mjs') && !d.name.startsWith('_'))
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const full = path.join(channelsDir, entry.name);
    const mod = await import(pathToFileURL(full).href);
    const plugin = validateChannelPlugin(mod.default, entry.name);
    if (map.has(plugin.name)) {
      throw new Error(`Duplicate channel name: ${plugin.name}`);
    }
    map.set(plugin.name, plugin);
  }
  return map;
}

export function matchUrlToChannel(rawUrl, channelsMap) {
  const cleanUrl = assertPublicHttpUrl(rawUrl);
  for (const ch of channelsMap.values()) {
    if (ch.name === 'web') continue;
    if (typeof ch.matchUrl === 'function' && ch.matchUrl(cleanUrl)) {
      return ch.name;
    }
  }
  if (channelsMap.has('web')) return 'web';
  throw new ReachError('NOT_FOUND', `未找到可处理该链接的渠道插件: ${cleanUrl}`);
}
