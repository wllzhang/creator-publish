import { loadConfig, resolveProfileId } from './config.mjs';
import { findEgoExe, runEgoAdapter } from './ego_runner.mjs';
import { withQuerySlots } from './locks.mjs';
import { makeEnvelope, ReachError } from './result.mjs';
import { scrubCredentials } from './security.mjs';
import {
  getBackendPause,
  getCooldown,
  recordBackendHealth,
  setRateLimitCooldown,
} from './state.mjs';

function coerceParams(actionSpec, rawParams = {}) {
  const specs = actionSpec.params || {};
  const clean = {};
  const unknown = Object.keys(rawParams).filter((k) => !(k in specs));
  if (unknown.length > 0) {
    throw new ReachError('BAD_INPUT', `未知参数: ${unknown.join(', ')}`);
  }

  for (const [name, rule] of Object.entries(specs)) {
    let val = rawParams[name];
    if (typeof val === 'string') val = val.trim();
    if (val === undefined || val === null || val === '') {
      if (rule.required) {
        throw new ReachError('BAD_INPUT', `缺少必填参数: ${name}`);
      }
      if ('default' in rule) {
        clean[name] = rule.default;
      }
      continue;
    }
    if (rule.type === 'int') {
      const n = typeof val === 'number' ? val : Number(val);
      if (!Number.isInteger(n)) {
        throw new ReachError('BAD_INPUT', `参数 ${name} 必须为整数`);
      }
      if (rule.min !== undefined && n < rule.min) {
        throw new ReachError('BAD_INPUT', `参数 ${name} 不能小于 ${rule.min}`);
      }
      if (rule.max !== undefined && n > rule.max) {
        throw new ReachError('BAD_INPUT', `参数 ${name} 不能大于 ${rule.max}`);
      }
      clean[name] = n;
    } else if (rule.type === 'boolean') {
      if (typeof val === 'boolean') clean[name] = val;
      else if (val === 'true' || val === '1') clean[name] = true;
      else if (val === 'false' || val === '0') clean[name] = false;
      else throw new ReachError('BAD_INPUT', `参数 ${name} 必须为布尔值`);
    } else {
      const str = String(val);
      if (Array.isArray(rule.enum) && !rule.enum.includes(str)) {
        throw new ReachError('BAD_INPUT', `参数 ${name} 必须是 ${rule.enum.join(' | ')} 之一`);
      }
      clean[name] = str;
    }
  }
  return clean;
}

function finalizeItems(items = [], compact = false) {
  if (!compact) return items;
  return items.map((item) => ({
    title: item.title,
    url: item.url,
    author: item.author,
    published_at: item.published_at,
    text: item.text,
  }));
}

const CAPTAE_VIDEO_ACTIONS = {
  douyin: new Set(['read']),
  bilibili: new Set(['read', 'subtitle']),
  youtube: new Set(['read', 'subtitle']),
  xiaohongshu: new Set(['read']),
  x: new Set(['read']),
};

function supportsCaptaeVideoDoc(channel, action) {
  return Boolean(CAPTAE_VIDEO_ACTIONS[channel]?.has(action));
}

function currentExecutionHost(hasLocalEgo) {
  if (process.platform === 'win32') return 'windows-local';
  return hasLocalEgo ? 'local-ego' : 'linux-headless';
}

export async function dispatch(
  {
    channel,
    action,
    params = {},
    profileId: cliProfileId = null,
    via = null,
    timeoutSec = 60,
    compact = false,
    noFallback = false,
    allowFallback = false,
  },
  deps = {},
) {
  const startedAt = Date.now();
  const channelsMap = deps.channelsMap;
  if (!channelsMap || !channelsMap.has(channel)) {
    return makeEnvelope({
      ok: false,
      channel,
      action,
      error: new ReachError('BAD_INPUT', `未知渠道: ${channel}`),
    });
  }

  const ch = channelsMap.get(channel);
  const actionSpec = ch.actions?.[action];
  if (!actionSpec) {
    const valid = Object.keys(ch.actions || {}).join(', ');
    return makeEnvelope({
      ok: false,
      channel,
      action,
      error: new ReachError('BAD_INPUT', `渠道 ${channel} 不支持动作 "${action}" (支持: ${valid})`),
    });
  }

  const homeDir = deps.homeDir || null;
  const cfg = (deps.loadConfig || loadConfig)(homeDir);
  const _findEgo = deps.findEgoExe || findEgoExe;
  const _runEgo = deps.runEgoAdapter || runEgoAdapter;
  const _withSlots = deps.withQuerySlots || withQuerySlots;
  const _getCooldown = deps.getCooldown || ((c, sec) => getCooldown(c, sec, homeDir));
  const _setCooldown = deps.setRateLimitCooldown || ((c, msg) => setRateLimitCooldown(c, msg, homeDir));
  const _getPause = deps.getBackendPause || ((c, a, b) => getBackendPause(c, a, b, homeDir));
  const _recordHealth = deps.recordBackendHealth || ((c, a, b, e) => recordBackendHealth(c, a, b, e, homeDir));

  let cleanParams;
  let resolvedProfile = null;
  try {
    cleanParams = coerceParams(actionSpec, params);
    if (typeof actionSpec.validate === 'function') {
      actionSpec.validate(cleanParams);
    }
    resolvedProfile = resolveProfileId(channel, cliProfileId, cfg);
  } catch (err) {
    const rErr = err instanceof ReachError ? err : new ReachError('BAD_INPUT', err.message);
    return makeEnvelope({
      ok: false,
      channel,
      action,
      error: rErr,
      meta: { duration_ms: Date.now() - startedAt },
    });
  }

  const activeCooldown = _getCooldown(channel, cfg.rate_limit_cooldown_sec);
  if (activeCooldown) {
    return makeEnvelope({
      ok: false,
      channel,
      action,
      error: new ReachError('RATE_LIMITED', activeCooldown.message, {
        details: { retry_after_seconds: activeCooldown.retry_after_seconds },
      }),
      meta: { duration_ms: Date.now() - startedAt },
    });
  }

  const timeoutNum = Number(timeoutSec);
  const boundedTimeoutSec = Number.isFinite(timeoutNum) && timeoutNum > 0 ? Math.min(300, Math.max(5, timeoutNum)) : 60;
  const timeoutMs = boundedTimeoutSec * 1000;

  let candidates = [...actionSpec.backends];
  if (noFallback) {
    candidates = candidates.filter((b) => b.mode !== 'public_fallback');
  }
  if (via) {
    const chosen = candidates.filter((b) => b.name === via || b.mode === via);
    if (chosen.length === 0) {
      return makeEnvelope({
        ok: false,
        channel,
        action,
        error: new ReachError('BAD_INPUT', `动作 ${channel}.${action} 不存在指定后端 "${via}"`),
      });
    }
    candidates = chosen;
  }

  let lastRecoverableError = null;
  let attemptedNonFallback = false;

  for (let i = 0; i < candidates.length; i++) {
    const backend = candidates[i];
    if (backend.mode === 'public_fallback') {
      const explicitViaFallback = Boolean(via);
      if (noFallback) continue;
      if (!explicitViaFallback && ((!attemptedNonFallback && candidates.length > 1) || !lastRecoverableError)) {
        continue;
      }
    }

    const paused = _getPause(channel, action, backend.name);
    const hasMoreAfter = i < candidates.length - 1;
    if (paused && hasMoreAfter && backend.mode !== 'public_fallback') {
      lastRecoverableError = new ReachError(paused.code, paused.message);
      continue;
    }

    try {
      if (backend.mode === 'ego') {
        attemptedNonFallback = true;
        const localExe = _findEgo();
        if (!localExe) {
          const hasExplicitFallback =
            allowFallback && !noFallback && candidates.slice(i + 1).some((b) => b.mode === 'public_fallback');
          const delegateNode = String(process.env.EGO_DELEGATE_NODE || '').trim() || null;
          const needLocalErr = new ReachError(
            'NEED_LOCAL_EGO',
            `当前节点无本地 Ego Lite，渠道 ${channel}.${action} 需要本地 Ego 登录会话。`,
            {
              details: {
                ...(delegateNode ? { recommended_node: delegateNode } : {}),
                delegation: 'T3 Code delegate_task',
                ...(supportsCaptaeVideoDoc(channel, action) ? { captae_mcp_doc: 'reach/docs/video-captae.md' } : {}),
              },
            },
          );
          if (hasExplicitFallback) {
            lastRecoverableError = needLocalErr;
            continue;
          }
          throw needLocalErr;
        }

        const isSearch = Boolean(actionSpec.isSearch ?? action === 'search');
        const result = await _withSlots(
          channel,
          async () => {
            if (typeof backend.run === 'function') {
              return backend.run({
                channel,
                action,
                params: cleanParams,
                profileId: resolvedProfile,
                timeoutMs,
                config: cfg,
                runEgoAdapter: _runEgo,
              });
            }
            return _runEgo(
              backend.adapter || channel,
              { channel, action, params: cleanParams },
              { profileId: resolvedProfile, timeoutMs },
            );
          },
          {
            siteSlots: cfg.site_concurrency,
            browserSlots: cfg.browser_concurrency,
            isSearch,
            searchIntervalSec: cfg.browser_search_interval_sec,
            homeDir,
          },
        );

        _recordHealth(channel, action, backend.name, null);
        return makeEnvelope({
          ok: true,
          channel,
          action,
          backend: backend.name,
          items: finalizeItems(result?.items || [], compact),
          meta: {
            ...(result?.meta || {}),
            execution_host: currentExecutionHost(true),
            profile_id: result?.meta?.profile_id ?? resolvedProfile,
            access: result?.meta?.access || {
              mode: 'ego_authenticated',
              completeness_verified: true,
              degraded: false,
            },
            duration_ms: Date.now() - startedAt,
          },
        });
      }

      // Public or public_fallback backend runs directly on current machine
      if (backend.mode !== 'public_fallback') attemptedNonFallback = true;
      const result = await backend.run({
        channel,
        action,
        params: cleanParams,
        timeoutMs,
        profileId: resolvedProfile,
        config: cfg,
      });
      _recordHealth(channel, action, backend.name, null);

      const isFallback = backend.mode === 'public_fallback';
      const hasLocalEgo = Boolean(_findEgo());
      return makeEnvelope({
        ok: true,
        channel,
        action,
        backend: backend.name,
        items: finalizeItems(result?.items || [], compact),
        meta: {
          ...(result?.meta || {}),
          execution_host: currentExecutionHost(hasLocalEgo),
          access: isFallback
            ? {
                mode: 'public_web_fallback',
                degraded: true,
                fallback_reason: lastRecoverableError?.code || (via ? 'EXPLICIT_VIA' : 'UPSTREAM_BROKEN'),
                completeness_verified: false,
              }
            : result?.meta?.access || {
                mode: 'public_api',
                degraded: false,
                completeness_verified: true,
              },
          duration_ms: Date.now() - startedAt,
        },
      });
    } catch (err) {
      const rErr = err instanceof ReachError ? err : new ReachError('UPSTREAM_BROKEN', scrubCredentials(err?.message || String(err)));
      if (rErr.code === 'RATE_LIMITED') {
        _setCooldown(channel, rErr.message);
      }
      if (rErr.isFinal) {
        return makeEnvelope({
          ok: false,
          channel,
          action,
          backend: backend.name,
          error: rErr,
          meta: {
            execution_host: currentExecutionHost(Boolean(_findEgo())),
            profile_id: resolvedProfile,
            duration_ms: Date.now() - startedAt,
          },
        });
      }
      if (rErr.code === 'TIMEOUT' || rErr.code === 'UPSTREAM_BROKEN') {
        _recordHealth(channel, action, backend.name, rErr);
      }
      lastRecoverableError = rErr;
    }
  }

  return makeEnvelope({
    ok: false,
    channel,
    action,
    error: lastRecoverableError || new ReachError('UPSTREAM_BROKEN', '所有后端尝试均失败'),
    meta: {
      execution_host: currentExecutionHost(Boolean(_findEgo())),
      profile_id: resolvedProfile,
      duration_ms: Date.now() - startedAt,
    },
  });
}
