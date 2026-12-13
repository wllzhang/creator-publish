/**
 * Event-driven Ready-First Multi-Platform Pipeline Scheduler.
 *
 * Decoupled from browser APIs (all IO injected via callbacks) for deterministic testing and
 * clean reuse across multi-platform batch runs:
 * - Single foreground UI mutex: at most one platform holds foreground focus for `fillAndSave` or `verify`.
 * - Non-intrusive concurrent read-only upload probes across all uploading platforms.
 * - Priority scheduling to eliminate idle wait:
 *   P1. Saved platforms past `verifyCooldownMs` verify/reopen immediately while slow platforms keep uploading.
 *   P2. Probe-ready platforms immediately take foreground to fill & save.
 *   P3. Graceful fallback on stuck-at-0%, last-remaining platform, unknown probe state, or soft timeout.
 *   P4. Gentle foreground wakeup for hidden tabs (e.g. WeChat Channels `readyState === 0`), then exact sleep.
 * - Complete fault isolation: a single platform error/handoff terminates only that platform.
 */

export const DEFAULT_PLATFORM_PRIORITY = [
  'xiaohongshu',
  'douyin',
  'bilibili',
  'weixin_channels',
  'wechat_mp',
  'x',
  'youtube',
];

function sortByPriority(keys, priorityOrder = DEFAULT_PLATFORM_PRIORITY) {
  const rank = (k) => {
    const idx = priorityOrder.indexOf(k);
    return idx >= 0 ? idx : 999;
  };
  return [...keys].sort((a, b) => rank(a) - rank(b));
}

export async function runReadyFirstPipeline({
  platforms,
  injectResults,
  verifyEnabled = false,
  needsVerify = () => true,
  probeUploadReady,
  fillAndSave,
  verify,
  afterVerify = null,
  wakeUpPage = null,
  pollIntervalMs = 2000,
  verifyCooldownMs = 4000,
  probeFallbackAfterMs = 240_000,
  probeUnknownFallbackMs = 45_000,
  stuckZeroFallbackMs = 42_000,
  wakeupIntervalMs = 15_000,
  maxWakeupsPerPlatform = 2,
  priorityOrder = DEFAULT_PLATFORM_PRIORITY,
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  onEvent = null,
}) {
  const startAt = now();
  const ordered = sortByPriority(platforms, priorityOrder);
  const timeline = [];

  const emit = (platform, event, extra = {}) => {
    const entry = {
      atMs: Math.max(0, now() - startAt),
      platform,
      event,
      ...extra,
    };
    timeline.push(entry);
    if (typeof onEvent === 'function') {
      try {
        onEvent(entry);
      } catch {
        /* ignore listener errors */
      }
    }
  };

  // states: "uploading" | "saved" | "done" | "failed"
  const state = {};
  const fillResults = {};
  const verifyResults = {};
  const audioRestored = {};

  for (const key of ordered) {
    const inj = injectResults?.[key];
    if (inj?.status !== 'injected') {
      state[key] = {
        phase: 'failed',
        injectedAt: startAt,
        savedAt: null,
        readyAt: null,
        stuckZeroSince: null,
        unknownSince: null,
        lastWakeupAt: startAt,
        wakeups: 0,
      };
      fillResults[key] = { inject: inj, status: inj?.status || 'needs_agent_fallback' };
      emit(key, 'inject_skipped', { status: fillResults[key].status });
    } else {
      state[key] = {
        phase: 'uploading',
        injectedAt: startAt,
        savedAt: null,
        readyAt: null,
        stuckZeroSince: null,
        unknownSince: null,
        lastWakeupAt: startAt,
        wakeups: 0,
      };
    }
  }

  const executeFill = async (key, triggerReason) => {
    emit(key, 'fill_start', { triggerReason });
    let res;
    try {
      res = await fillAndSave(key);
    } catch (err) {
      res = {
        status: 'needs_agent_fallback',
        failedStep: 'fill_exception',
        reason: err?.message || String(err),
      };
    }
    fillResults[key] = { inject: injectResults[key], ...res };
    if (res?.status === 'ok') {
      state[key].savedAt = now();
      if (verifyEnabled && needsVerify(key)) {
        state[key].phase = 'saved';
        emit(key, 'fill_ok', { next: 'cooldown_verify', cooldownMs: verifyCooldownMs });
      } else {
        state[key].phase = 'done';
        if (verifyEnabled && !needsVerify(key)) {
          verifyResults[key] = { status: 'ok', note: 'no_reopen_needed' };
          if (typeof afterVerify === 'function') {
            audioRestored[key] = await afterVerify(key).catch(() => []);
          }
        }
        emit(key, 'fill_ok', { next: 'done' });
      }
    } else {
      state[key].phase = 'failed';
      emit(key, 'fill_failed', { status: res?.status || 'needs_agent_fallback', failedStep: res?.failedStep || null });
    }
  };

  const executeVerify = async (key) => {
    emit(key, 'verify_start');
    let res;
    try {
      res = await verify(key);
    } catch (err) {
      res = {
        status: 'needs_agent_fallback',
        failedStep: 'verify_exception',
        reason: err?.message || String(err),
      };
    }
    verifyResults[key] = res;
    if (typeof afterVerify === 'function') {
      audioRestored[key] = await afterVerify(key).catch(() => []);
    }
    if (res?.status === 'ok') {
      state[key].phase = 'done';
      emit(key, 'verify_ok');
    } else {
      state[key].phase = 'failed';
      emit(key, 'verify_failed', { status: res?.status || 'needs_agent_fallback', failedStep: res?.failedStep || null });
    }
  };

  while (true) {
    const uploadingKeys = ordered.filter((k) => state[k].phase === 'uploading');
    const savedKeys = ordered.filter((k) => state[k].phase === 'saved');
    if (uploadingKeys.length === 0 && savedKeys.length === 0) break;

    const currentTs = now();

    // P1: Saved & cooldown-elapsed platforms verify first
    if (verifyEnabled && savedKeys.length > 0) {
      const readyToVerify = savedKeys
        .filter((k) => currentTs - state[k].savedAt >= verifyCooldownMs)
        .sort((a, b) => state[a].savedAt - state[b].savedAt);
      if (readyToVerify.length > 0) {
        await executeVerify(readyToVerify[0]);
        continue;
      }
    }

    // P2: Concurrent read-only probes on all uploading platforms
    let probeMap = {};
    if (uploadingKeys.length > 0) {
      const entries = await Promise.all(
        uploadingKeys.map(async (key) => {
          const p = await probeUploadReady(key).catch((err) => ({
            ready: false,
            reason: 'probe_exception',
            error: err?.message || String(err),
          }));
          return [key, p || { ready: false }];
        }),
      );
      probeMap = Object.fromEntries(entries);

      const readyNow = [];
      const stuckFallback = [];
      const unknownFallback = [];
      const nowAfterProbe = now();

      for (const key of uploadingKeys) {
        const pr = probeMap[key];
        if (pr?.ready) {
          if (state[key].readyAt == null) {
            state[key].readyAt = nowAfterProbe;
            emit(key, 'upload_ready', { reason: pr.reason || 'ready' });
          }
          state[key].stuckZeroSince = null;
          state[key].unknownSince = null;
          readyNow.push(key);
        } else if (pr?.stuckZero) {
          state[key].unknownSince = null;
          if (state[key].stuckZeroSince == null) state[key].stuckZeroSince = nowAfterProbe;
          if (nowAfterProbe - state[key].stuckZeroSince >= stuckZeroFallbackMs) {
            stuckFallback.push(key);
          }
        } else {
          state[key].stuckZeroSince = null;
          if (pr?.activelyUploading || pr?.needsWakeup) {
            state[key].unknownSince = null;
          } else {
            if (state[key].unknownSince == null) state[key].unknownSince = nowAfterProbe;
            if (nowAfterProbe - state[key].unknownSince >= probeUnknownFallbackMs) {
              unknownFallback.push(key);
            }
          }
        }
      }

      if (readyNow.length > 0) {
        await executeFill(readyNow[0], probeMap[readyNow[0]]?.reason || 'upload_ready');
        continue;
      }

      if (stuckFallback.length > 0) {
        await executeFill(stuckFallback[0], 'stuck_zero_fallback');
        continue;
      }

      // P3a: Sole remaining uploading platform with no pending verifications
      if (savedKeys.length === 0 && uploadingKeys.length === 1) {
        await executeFill(uploadingKeys[0], 'last_remaining_platform');
        continue;
      }

      // P3b: Prolonged unknown probe or soft timeout
      if (unknownFallback.length > 0 && savedKeys.length === 0) {
        await executeFill(unknownFallback[0], 'probe_unknown_fallback');
        continue;
      }
      const overdue = uploadingKeys.filter((k) => nowAfterProbe - state[k].injectedAt >= probeFallbackAfterMs);
      if (overdue.length > 0 && savedKeys.length === 0) {
        await executeFill(overdue[0], 'probe_soft_timeout_fallback');
        continue;
      }

      // P4a: Gentle tab wakeup when idle (e.g. WeChat Channels readyState === 0)
      if (typeof wakeUpPage === 'function') {
        const wakeTarget = uploadingKeys.find(
          (k) =>
            probeMap[k]?.needsWakeup &&
            state[k].wakeups < maxWakeupsPerPlatform &&
            nowAfterProbe - state[k].lastWakeupAt >= wakeupIntervalMs,
        );
        if (wakeTarget) {
          state[wakeTarget].wakeups += 1;
          state[wakeTarget].lastWakeupAt = nowAfterProbe;
          emit(wakeTarget, 'wakeup_tab', { count: state[wakeTarget].wakeups });
          await wakeUpPage(wakeTarget).catch(() => {});
          continue;
        }
      }
    }

    // P4b: Sleep exact step (never oversleep past earliest cooldown deadline)
    let waitMs = pollIntervalMs;
    if (verifyEnabled && savedKeys.length > 0) {
      const minRemainingCooldown = Math.min(
        ...savedKeys.map((k) => Math.max(0, verifyCooldownMs - (now() - state[k].savedAt))),
      );
      waitMs = Math.min(waitMs, minRemainingCooldown);
    }
    if (waitMs > 0) {
      await sleep(waitMs);
    }
  }

  return {
    ordered,
    fillResults,
    verifyResults,
    audioRestored,
    timeline,
    elapsedMs: Math.max(0, now() - startAt),
  };
}
