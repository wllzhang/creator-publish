#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  getConfigPath,
  loadConfig,
  setChannelProfile,
  setConfigKey,
} from './lib/config.mjs';
import { dispatch } from './lib/dispatch.mjs';
import { findEgoExe, listLocalEgoProfiles } from './lib/ego_runner.mjs';
import { checkSearxngHealth } from './lib/public_web.mjs';
import { loadChannels, matchUrlToChannel } from './lib/registry.mjs';
import { makeEnvelope, ReachError } from './lib/result.mjs';
import { scrubCredentials } from './lib/security.mjs';
import { getCooldown, getRegressions, loadState, recordCheck } from './lib/state.mjs';

function parseCliTokens(tokens) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok.startsWith('--')) {
      positionals.push(tok);
      continue;
    }
    const raw = tok.slice(2);
    const eq = raw.indexOf('=');
    if (eq !== -1) {
      flags[raw.slice(0, eq)] = raw.slice(eq + 1);
      continue;
    }
    const next = tokens[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags[raw] = next;
      i++;
    } else {
      flags[raw] = true;
    }
  }
  return { positionals, flags };
}

function cmdExists(name) {
  const tool = process.platform === 'win32' ? 'where' : 'which';
  try {
    const r = spawnSync(tool, [name], { encoding: 'utf8', timeout: 3000 });
    if (r.status !== 0) return null;
    return (r.stdout || '').split(/\r?\n/).map((s) => s.trim()).find(Boolean) || null;
  } catch {
    return null;
  }
}

function printJson(obj) {
  process.stdout.write(`${JSON.stringify(scrubCredentials(obj))}\n`);
}

function usageHelp(channelsMap) {
  const names = [...channelsMap.keys()].join(', ');
  return {
    usage: [
      'node reach/cli.mjs read <url> [--profile-id <id>] [--compact]',
      'node reach/cli.mjs <channel> <action> [args...] [--limit N] [--profile-id <id>] [--via <backend>] [--timeout S] [--compact] [--allow-fallback]',
      'node reach/cli.mjs channels',
      'node reach/cli.mjs profiles',
      'node reach/cli.mjs config show | set <key> <val> | set-channel <channel> <profileId> | unset-channel <channel>',
      'node reach/cli.mjs doctor',
      'node reach/cli.mjs check [channel]',
    ],
    channels: names,
  };
}

function mapActionParams(actionSpec, positionals, flags) {
  const reserved = new Set(['profile-id', 'via', 'timeout', 'compact', 'no-fallback', 'allow-fallback', 'pretty']);
  const params = {};
  const order = actionSpec.paramOrder || Object.keys(actionSpec.params || {});
  positionals.forEach((val, idx) => {
    const key = order[idx];
    if (key) params[key] = val;
  });
  for (const [k, v] of Object.entries(flags)) {
    if (reserved.has(k)) continue;
    const mapped = k.replace(/-/g, '_');
    if (actionSpec.params && mapped in actionSpec.params) {
      params[mapped] = v;
    } else if (actionSpec.params && k in actionSpec.params) {
      params[k] = v;
    } else {
      params[k] = v;
    }
  }
  return params;
}

export async function main(argv = process.argv.slice(2)) {
  const channelsMap = await loadChannels();
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    printJson(makeEnvelope({ ok: true, channel: 'system', action: 'help', items: [usageHelp(channelsMap)] }));
    return 0;
  }

  const sub = argv[0];

  if (sub === 'channels') {
    const items = [...channelsMap.values()].map((ch) => ({
      name: ch.name,
      description: ch.description,
      tier: ch.tier,
      read_only: true,
      login_url: ch.loginUrl || null,
      actions: Object.fromEntries(
        Object.entries(ch.actions).map(([k, v]) => [k, { description: v.description, params: v.params }]),
      ),
    }));
    printJson(makeEnvelope({ ok: true, channel: 'system', action: 'channels', items }));
    return 0;
  }

  if (sub === 'profiles') {
    const cfg = loadConfig();
    const localExe = findEgoExe();
    if (!localExe) {
      const delegateNode = String(process.env.EGO_DELEGATE_NODE || '').trim() || null;
      printJson(
        makeEnvelope({
          ok: false,
          channel: 'system',
          action: 'profiles',
          error: new ReachError('NEED_LOCAL_EGO', '当前节点未安装本地 Ego Lite，无法列出 Ego Profiles。', {
            details: {
              ...(delegateNode ? { recommended_node: delegateNode } : {}),
              delegation: 'T3 Code delegate_task',
            },
          }),
          meta: { execution_host: process.platform === 'win32' ? 'windows-local' : 'linux-headless' },
        }),
      );
      return 1;
    }
    try {
      const list = await listLocalEgoProfiles();
      printJson(
        makeEnvelope({
          ok: true,
          channel: 'system',
          action: 'profiles',
          items: list,
          meta: {
            execution_host: process.platform === 'win32' ? 'windows-local' : 'local-ego',
            default_profile: cfg.default_profile,
          },
        }),
      );
      return 0;
    } catch (err) {
      const rErr = err instanceof ReachError ? err : new ReachError('NEED_SETUP', err.message);
      printJson(makeEnvelope({ ok: false, channel: 'system', action: 'profiles', error: rErr }));
      return 1;
    }
  }

  if (sub === 'config') {
    const action = argv[1] || 'show';
    try {
      if (action === 'show') {
        const cfg = loadConfig();
        printJson(
          makeEnvelope({
            ok: true,
            channel: 'system',
            action: 'config.show',
            items: [cfg],
            meta: { config_path: getConfigPath(), exists: fs.existsSync(getConfigPath()) },
          }),
        );
        return 0;
      }
      if (action === 'set') {
        const cfg = setConfigKey(argv[2], argv[3]);
        printJson(makeEnvelope({ ok: true, channel: 'system', action: 'config.set', items: [cfg] }));
        return 0;
      }
      if (action === 'set-channel') {
        const cfg = setChannelProfile(argv[2], argv[3]);
        printJson(makeEnvelope({ ok: true, channel: 'system', action: 'config.set-channel', items: [cfg] }));
        return 0;
      }
      if (action === 'unset-channel') {
        const cfg = setChannelProfile(argv[2], null);
        printJson(makeEnvelope({ ok: true, channel: 'system', action: 'config.unset-channel', items: [cfg] }));
        return 0;
      }
      throw new ReachError('BAD_INPUT', `未知 config 子命令: ${action}`);
    } catch (err) {
      const rErr = err instanceof ReachError ? err : new ReachError('BAD_INPUT', err.message);
      printJson(makeEnvelope({ ok: false, channel: 'system', action: `config.${action}`, error: rErr }));
      return 1;
    }
  }

  if (sub === 'doctor') {
    const cfg = loadConfig();
    const state = loadState();
    const egoExe = findEgoExe();
    const searxng = await checkSearxngHealth({ configUrl: cfg.searxng_url, timeoutMs: 3000 });
    const ghPath = cmdExists('gh');
    const ytdlpPath = cmdExists('yt-dlp');
    const cuaDriverPath = cmdExists('cua-driver');
    const activeCooldowns = {};
    for (const chName of channelsMap.keys()) {
      const cd = getCooldown(chName, cfg.rate_limit_cooldown_sec);
      if (cd) activeCooldowns[chName] = cd;
    }
    const report = {
      node_version: process.version,
      platform: process.platform,
      execution_mode: egoExe ? 'local_ego_and_public' : 'headless_public_only',
      config_path: getConfigPath(),
      config_exists: fs.existsSync(getConfigPath()),
      default_profile: cfg.default_profile,
      channel_profiles: cfg.channel_profiles,
      local_ego_available: Boolean(egoExe),
      local_ego_exe: egoExe,
      searxng,
      optional_tools: {
        gh: Boolean(ghPath),
        yt_dlp: Boolean(ytdlpPath),
        cua_driver: Boolean(cuaDriverPath),
      },
      mcp_integrations: {
        captae: {
          doc: 'reach/docs/video-captae.md',
          tools: ['download', 'share_video', 'subtitle', 'library_query', 'search_cues', 'get_cues'],
          scope: 'Optional Agent-level MCP server for video download, local faster-whisper ASR/subtitles, and keyframe inspection',
        },
      },
      channels_loaded: channelsMap.size,
      active_cooldowns: activeCooldowns,
      regressions: getRegressions(),
      recorded_checks: state.checks || {},
    };
    printJson(makeEnvelope({ ok: true, channel: 'system', action: 'doctor', items: [report] }));
    return 0;
  }

  if (sub === 'check') {
    const targetChannel = argv[1] && !argv[1].startsWith('--') ? argv[1] : null;
    const list = targetChannel
      ? [channelsMap.get(targetChannel)].filter(Boolean)
      : [...channelsMap.values()].filter((c) => c.liveTest);
    if (list.length === 0) {
      printJson(
        makeEnvelope({
          ok: false,
          channel: targetChannel || 'system',
          action: 'check',
          error: new ReachError('BAD_INPUT', '未找到可执行验收的渠道'),
        }),
      );
      return 1;
    }
    const results = [];
    let allOk = true;
    for (const ch of list) {
      if (!ch.liveTest) continue;
      const env = await dispatch(
        {
          channel: ch.name,
          action: ch.liveTest.action,
          params: ch.liveTest.params || {},
          timeoutSec: 30,
        },
        { channelsMap },
      );
      const passed = Boolean(env.ok && env.items.length > 0);
      if (!passed) allOk = false;
      recordCheck(ch.name, ch.liveTest.action, passed, passed ? `items=${env.items.length}` : env.error?.code || 'failed');
      results.push({
        channel: ch.name,
        action: ch.liveTest.action,
        ok: passed,
        backend: env.backend,
        items_count: env.items.length,
        error: env.error,
      });
    }
    printJson(makeEnvelope({ ok: allOk, channel: targetChannel || 'system', action: 'check', items: results }));
    return allOk ? 0 : 1;
  }

  // `node reach/cli.mjs read <url>`
  if (sub === 'read') {
    const { positionals, flags } = parseCliTokens(argv.slice(1));
    const url = positionals[0] || flags.target || flags.url;
    if (!url) {
      printJson(
        makeEnvelope({
          ok: false,
          channel: 'web',
          action: 'read',
          error: new ReachError('BAD_INPUT', '用法: node reach/cli.mjs read <url>'),
        }),
      );
      return 1;
    }
    let chName;
    try {
      chName = matchUrlToChannel(url, channelsMap);
    } catch (err) {
      const rErr = err instanceof ReachError ? err : new ReachError('BAD_INPUT', err.message);
      printJson(makeEnvelope({ ok: false, channel: 'web', action: 'read', error: rErr }));
      return 1;
    }
    const ch = channelsMap.get(chName);
    const readAction = ch.actions?.read ? 'read' : Object.keys(ch.actions)[0];
    const params = mapActionParams(ch.actions[readAction], [url], flags);
    const env = await dispatch(
      {
        channel: chName,
        action: readAction,
        params,
        profileId: flags['profile-id'] || null,
        via: flags.via || null,
        timeoutSec: flags.timeout ? Number(flags.timeout) : 60,
        compact: Boolean(flags.compact),
        noFallback: Boolean(flags['no-fallback']),
        allowFallback: Boolean(flags['allow-fallback']),
      },
      { channelsMap },
    );
    printJson(env);
    return env.ok ? 0 : 1;
  }

  // `node reach/cli.mjs <channel> <action> ...`
  const channelName = sub;
  const actionName = argv[1];
  if (!channelsMap.has(channelName)) {
    printJson(
      makeEnvelope({
        ok: false,
        channel: channelName,
        action: actionName || null,
        error: new ReachError('BAD_INPUT', `未知命令或渠道: ${channelName}`),
      }),
    );
    return 1;
  }
  if (!actionName || actionName.startsWith('--')) {
    const ch = channelsMap.get(channelName);
    printJson(
      makeEnvelope({
        ok: false,
        channel: channelName,
        action: null,
        error: new ReachError('BAD_INPUT', `请指定动作: ${Object.keys(ch.actions).join(', ')}`),
      }),
    );
    return 1;
  }

  const ch = channelsMap.get(channelName);
  const actionSpec = ch.actions?.[actionName];
  if (!actionSpec) {
    printJson(
      makeEnvelope({
        ok: false,
        channel: channelName,
        action: actionName,
        error: new ReachError(
          'BAD_INPUT',
          `渠道 ${channelName} 不支持动作 "${actionName}" (支持: ${Object.keys(ch.actions).join(', ')})`,
        ),
      }),
    );
    return 1;
  }

  const { positionals, flags } = parseCliTokens(argv.slice(2));
  const params = mapActionParams(actionSpec, positionals, flags);
  const env = await dispatch(
    {
      channel: channelName,
      action: actionName,
      params,
      profileId: flags['profile-id'] || null,
      via: flags.via || null,
      timeoutSec: flags.timeout ? Number(flags.timeout) : 60,
      compact: Boolean(flags.compact),
      noFallback: Boolean(flags['no-fallback']),
      allowFallback: Boolean(flags['allow-fallback']),
    },
    { channelsMap },
  );
  printJson(env);
  return env.ok ? 0 : 1;
}

function isDirectCliRun() {
  if (!process.argv[1]) return false;
  try {
    const entry = fs.realpathSync(process.argv[1]);
    const self = fs.realpathSync(fileURLToPath(import.meta.url));
    return pathToFileURL(entry).href === pathToFileURL(self).href;
  } catch {
    return false;
  }
}

if (isDirectCliRun()) {
  const code = await main(process.argv.slice(2));
  process.exitCode = code;
}
