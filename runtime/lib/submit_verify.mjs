/**
 * Pure post-submit verification, Toast/Modal error classification, and fail-closed
 * CLI exit-code guards for Ego submit-capable adapters (`fanqie_short`, `ximalaya_audio`, etc.).
 *
 * Designed to prevent false-positive `submitted: true` reports when a platform rejects
 * submission via ephemeral Toast (e.g. daily quota limit) or leaves the page on the draft editor.
 */
import fs from 'node:fs';

const FANQIE_CONFIRM_DIALOG_RE = /提交确认/;
const FANQIE_PROGRESSION_MODAL_RE = /我已阅读并同意|仅基础检测|继续发布/;
const FANQIE_ACTIONABLE_MODAL_RE = /提交确认|我已阅读并同意|仅基础检测|继续发布/;

const BENIGN_FANQIE_TOAST_RE =
  /^(?:(?:草稿)?(?:自动)?保存成功|草稿已(?:自动)?保存|已(?:自动)?保存(?:草稿|至草稿箱?)?|存草稿成功|已存(?:至)?草稿箱?|封面上传成功|上传成功|操作成功)[！!。.,，\s]*$/;

const RATE_LIMIT_RE =
  /(?:单日|今日|每日|每天|当日|当天|本日|本周|每月|发布|提交|投稿).{0,12}(?:上限|限额|限制|最多|已满|超限)|(?<!(?:字数|字符|长度|大小|体积|尺寸|文件|图片|封面|标题|正文).{0,6})(?:达到|已达|超过|超出).{0,10}(?:上限|限额|限制|次数)|最多(?:发布|提交|发表)\s*\d+|限流|频率(?:过快|过高)|操作(?:过于)?频繁|提交(?:过于)?频繁|请?(?:明日|明天|次日)(?:再试|重试)|请稍后(?:再试|重试)|rate[\s_-]?limit|daily[\s_-]?limit|quota\s*exceeded|too\s*many\s*(?:requests|submissions|posts)/i;

const FIELD_LIMIT_VALIDATION_RE =
  /(?:字数|字符|长度|大小|体积|尺寸|文件|图片|封面|标题|正文).{0,8}(?:上限|限额|限制|超限|超出|超过|不足|不够)/;

const FANQIE_ERROR_FEEDBACK_RE =
  /(?:发布|提交|投稿|校验|检测|审核|请求|保存|操作)失败|未通过(?:审核|检测)?|审核不通过|存在(?:违规|敏感|风险)|包含(?:违规|敏感)|敏感词|违规|涉黄|涉政|抄袭|查重|字数(?:不足|不够|过少|超限|超过|上限)|不能(?:少于|超过|发布|提交)|不可(?:发布|提交)|无法(?:发布|提交)|禁止(?:发布|提交)|无(?:发布|操作)?权限|暂无权限|账号(?:异常|受限|封禁)|实名认证|系统(?:繁忙|异常|错误)|服务(?:繁忙|异常|错误)|网络(?:异常|错误)|参数错误|请先(?:填写|选择|上传|勾选|完成|绑定|认证|同意)|请勾选|请填写|请选择|请完善|请修改|请重试|不能为空|必填/i;

const NEGATED_OR_BLOCKED_PUBLISH_RE =
  /(?:发布|提交|投稿|审核|校验|检测|保存|操作)失败|未通过|审核不通过|无法(?:发布|提交|投稿)|不可(?:发布|提交|投稿)|不能(?:发布|提交|投稿)|未(?:能)?(?:发布|提交|投稿)成功|没有(?:发布|提交)成功|请先(?:填写|选择|上传|勾选|完成|绑定|认证|同意)|请修改|请重试|包含(?:违规|敏感)|存在(?:违规|敏感|风险)/;

const FANQIE_STRONG_SUCCESS_RE =
  /(?<!(?:未|未能|没有|没|尚未|无法|不可|不能|不|非|即可|以便|保证|确保))(?:(?:作品|短故事|短篇|文章|内容)?(?:发布成功|提交审核成功|投稿成功)|已提交审核|作品已提交(?:审核)?)/;

const FANQIE_SUBMIT_OK_TOAST_RE =
  /(?<!(?:未|未能|没有|没|尚未|无法|不可|不能|不|非|即可|以便|保证|确保))(?:^|[^\u4e00-\u9fa5A-Za-z0-9])提交成功(?:[！!。.,，]|$)/;
const FANQIE_NON_PUBLISH_SUCCESS_CONTEXT_RE = /草稿|保存|上传|封面|反馈|举报/;

function isRateLimitText(text) {
  const s = String(text || '');
  if (!s || FIELD_LIMIT_VALIDATION_RE.test(s)) return false;
  return RATE_LIMIT_RE.test(s);
}

/**
 * Normalize and deduplicate UI feedback text arrays (toasts, alerts, modals).
 */
export function normalizeFeedbackTexts(items) {
  const list = Array.isArray(items) ? items : items != null ? [items] : [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const s = String(raw || '')
      .replace(/[\u200b\u200c\u200d\ufeff]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

export function sanitizeFanqieBodyText(rawBody) {
  return String(rawBody || '')
    .replace(/番茄审核工作时间[^\n]*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isFanqieLoginUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return false;
  try {
    const u = new URL(s);
    return /^passport\.fanqienovel\.com$/i.test(u.hostname) || /\/login(?:\/|$)/i.test(u.pathname);
  } catch {
    return /passport\.fanqienovel\.com|\/login(?:\/|\?|$)/i.test(s);
  }
}

export function isFanqieDraftOrEditorUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return false;
  try {
    const u = new URL(s);
    if (/\/publish-short(?:\/|$)|\/(?:short[-_]?)?draft(?:[-_a-z0-9]*)?(?:\/|$)/i.test(u.pathname)) {
      return true;
    }
    for (const key of ['tab', 'status', 'type']) {
      const val = u.searchParams.get(key);
      if (val && /^draft/i.test(val.trim())) return true;
    }
    return false;
  } catch {
    return /publish-short|(?:short[-_]?)?draft(?:[-_a-z0-9]*)?(?:\/|\?|$)|[?&](?:tab|status|type)=draft/i.test(s);
  }
}

export function isFanqieManageUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s || isFanqieLoginUrl(s) || isFanqieDraftOrEditorUrl(s)) return false;
  try {
    const u = new URL(s);
    if (!/(^|\.)fanqienovel\.com$/i.test(u.hostname)) return false;
    return /\/short-manage(?:\/|$)|\/short[-_]story[-_]manage(?:\/|$)|\/book-manage(?:\/|$)|\/publish[-_]success(?:\/|$)/i.test(
      u.pathname,
    );
  } catch {
    return false;
  }
}

const FANQIE_NON_PUBLISH_WRITER_PATH_RE =
  /^\/main\/writer\/(?:home|workbench|account|real[-_]?name|auth|cert|verify|setting|settings|message|messages|notice|violation|punish|create|apply|contract|income|data|stats)(?:\/|$)/i;

export function isFanqieLeftEditorToWriterUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s || isFanqieLoginUrl(s) || isFanqieDraftOrEditorUrl(s)) return false;
  try {
    const u = new URL(s);
    if (!/(^|\.)fanqienovel\.com$/i.test(u.hostname)) return false;
    if (!/^\/main\/writer\//i.test(u.pathname)) return false;
    if (FANQIE_NON_PUBLISH_WRITER_PATH_RE.test(u.pathname)) return false;
    return true;
  } catch {
    return false;
  }
}

function isFanqieSuccessText(text, { allowGenericSubmitOk = false } = {}) {
  const s = String(text || '').trim();
  if (!s || BENIGN_FANQIE_TOAST_RE.test(s) || NEGATED_OR_BLOCKED_PUBLISH_RE.test(s)) return false;
  if (FANQIE_STRONG_SUCCESS_RE.test(s)) return true;
  if (
    allowGenericSubmitOk &&
    FANQIE_SUBMIT_OK_TOAST_RE.test(s) &&
    !FANQIE_NON_PUBLISH_SUCCESS_CONTEXT_RE.test(s)
  ) {
    return true;
  }
  return false;
}

/**
 * Classify visible Fanqie toasts, error-styled toasts, modals, and body text into:
 *   - `{ kind: 'rate_limited', message, source }`
 *   - `{ kind: 'error', message, source }`
 *   - `{ kind: 'success_receipt', message, source }`
 *   - `{ kind: 'none', message: '', source: null }`
 */
export function classifyFanqieFeedback({
  toasts = [],
  errorToasts = [],
  modals = [],
  bodyText = '',
  url = '',
  editorVisible = null,
  phase = 'post_confirm',
} = {}) {
  const normToasts = normalizeFeedbackTexts(toasts);
  const normErrorToasts = normalizeFeedbackTexts(errorToasts);
  const normModals = normalizeFeedbackTexts(modals);
  const cleanBody = sanitizeFanqieBodyText(bodyText);

  const nonBenignToasts = normToasts.filter((t) => !BENIGN_FANQIE_TOAST_RE.test(t));
  const nonBenignErrorToasts = normErrorToasts.filter((t) => !BENIGN_FANQIE_TOAST_RE.test(t));

  // 1. Rate-limit / daily quota check (highest priority across toasts and non-progression modals)
  for (const t of [...nonBenignErrorToasts, ...nonBenignToasts]) {
    if (isRateLimitText(t)) {
      return { kind: 'rate_limited', message: t, source: 'toast' };
    }
  }
  for (const m of normModals) {
    // Skip pre-confirm agreement / check progression modals whose policy prose may mention daily limits
    if (phase === 'pre_confirm' && FANQIE_PROGRESSION_MODAL_RE.test(m)) continue;
    if (isRateLimitText(m)) {
      return { kind: 'rate_limited', message: m.slice(0, 240), source: 'modal' };
    }
  }

  // 2. Explicit error/warning styled toasts
  for (const t of nonBenignErrorToasts) {
    if (!isFanqieSuccessText(t, { allowGenericSubmitOk: true })) {
      return { kind: 'error', message: t, source: 'error_toast' };
    }
  }

  // 3. Neutral-styled toasts containing error/rejection text
  for (const t of nonBenignToasts) {
    if (FANQIE_ERROR_FEEDBACK_RE.test(t) && !isFanqieSuccessText(t, { allowGenericSubmitOk: true })) {
      return { kind: 'error', message: t, source: 'toast' };
    }
  }

  // 4. Error modals (skip pre-confirm actionable progression modals and post-confirm 提交确认 disclaimer modal)
  for (const m of normModals) {
    if (phase === 'pre_confirm' && FANQIE_ACTIONABLE_MODAL_RE.test(m)) continue;
    if (phase === 'post_confirm' && FANQIE_CONFIRM_DIALOG_RE.test(m)) continue;
    if (FANQIE_ERROR_FEEDBACK_RE.test(m) && !isFanqieSuccessText(m, { allowGenericSubmitOk: true })) {
      return { kind: 'error', message: m.slice(0, 240), source: 'modal' };
    }
  }

  // 5. Explicit publish-success receipt (only when zero rate-limit / error signals exist)
  for (const t of nonBenignToasts) {
    if (isFanqieSuccessText(t, { allowGenericSubmitOk: true })) {
      return { kind: 'success_receipt', message: t, source: 'toast' };
    }
  }
  for (const m of normModals) {
    if (FANQIE_CONFIRM_DIALOG_RE.test(m)) continue;
    if (phase === 'pre_confirm' && FANQIE_ACTIONABLE_MODAL_RE.test(m)) continue;
    if (isFanqieSuccessText(m, { allowGenericSubmitOk: true })) {
      return { kind: 'success_receipt', message: m.slice(0, 240), source: 'modal' };
    }
  }
  // Never match bodyText while in pre_confirm or while still on the draft editor with editor visible
  const allowBodySuccess =
    phase === 'post_confirm' && (!isFanqieDraftOrEditorUrl(url) || editorVisible === false);
  if (allowBodySuccess && isFanqieSuccessText(cleanBody, { allowGenericSubmitOk: false })) {
    const match = cleanBody.match(FANQIE_STRONG_SUCCESS_RE);
    return { kind: 'success_receipt', message: match ? match[0] : '发布成功', source: 'body' };
  }

  return { kind: 'none', message: '', source: null };
}

/**
 * Evaluate a single DOM/URL snapshot after (or before) Fanqie final submission confirmation.
 * Returns `{ state: 'submitted' | 'rate_limited' | 'failed' | 'pending', reason, message, feedback }`.
 */
export function evaluateFanqieSubmitSnapshot(snapshot = {}) {
  const {
    url = '',
    toasts = [],
    errorToasts = [],
    modals = [],
    bodyText = '',
    editorVisible = null,
    confirmModalVisible = false,
    confirmClicked = true,
    submitRequested = true,
    phase = 'post_confirm',
  } = snapshot;

  if (phase === 'post_confirm' && confirmClicked === false) {
    return {
      state: 'failed',
      reason: 'confirm_button_not_clicked',
      message: '未能点击「提交确认」弹窗中的「确定」按钮',
      feedback: { kind: 'none', message: '', source: null },
    };
  }

  if (isFanqieLoginUrl(url)) {
    return {
      state: 'failed',
      reason: 'session_expired_login_redirect',
      message: `提交过程中跳转至登录页（会话已失效）: ${url}`,
      feedback: { kind: 'none', message: '', source: null },
    };
  }

  const feedback = classifyFanqieFeedback({
    toasts,
    errorToasts,
    modals,
    bodyText,
    url,
    editorVisible,
    phase,
  });
  if (feedback.kind === 'rate_limited') {
    return {
      state: 'rate_limited',
      reason: 'platform_rate_limited',
      message: feedback.message,
      feedback,
    };
  }
  if (feedback.kind === 'error') {
    return {
      state: 'failed',
      reason: 'platform_error_feedback',
      message: feedback.message,
      feedback,
    };
  }

  // Draft mode (submitRequested === false) must never short-circuit to submitted
  if (submitRequested === false) {
    return {
      state: 'pending',
      reason: isFanqieDraftOrEditorUrl(url) ? 'still_on_draft_editor' : 'draft_mode_awaiting_review',
      message: '',
      feedback,
    };
  }

  if (isFanqieManageUrl(url)) {
    return {
      state: 'submitted',
      reason: 'redirected_to_manage',
      message: `已跳转至番茄短篇管理页: ${url}`,
      feedback,
    };
  }

  if (phase === 'post_confirm' && feedback.kind === 'success_receipt' && !confirmModalVisible) {
    return {
      state: 'submitted',
      reason: 'explicit_success_receipt',
      message: feedback.message,
      feedback,
    };
  }

  const cleanBody = sanitizeFanqieBodyText(bodyText);
  if (
    phase === 'post_confirm' &&
    isFanqieLeftEditorToWriterUrl(url) &&
    !confirmModalVisible &&
    /(?:已发布|审核中|发布成功)/.test(cleanBody)
  ) {
    return {
      state: 'submitted',
      reason: 'left_editor_to_writer_page',
      message: `已离开编辑页并进入作家后台: ${url}`,
      feedback,
    };
  }

  return {
    state: 'pending',
    reason: isFanqieDraftOrEditorUrl(url) ? 'still_on_draft_editor' : 'awaiting_confirmation',
    message: '',
    feedback,
  };
}

/**
 * Produce the fail-closed terminal verdict when post-submit or pre-confirm polling expires without confirmation.
 */
export function finalizeFanqieSubmitTimeout({
  lastSnapshot = {},
  collectedToasts = [],
  collectedErrorToasts = [],
  collectedModals = [],
  confirmClicked = true,
  phase = 'post_confirm',
  timeoutMs = 20000,
} = {}) {
  const mergedToasts = normalizeFeedbackTexts([...collectedToasts, ...(lastSnapshot.toasts || [])]);
  const mergedErrorToasts = normalizeFeedbackTexts([
    ...collectedErrorToasts,
    ...(lastSnapshot.errorToasts || []),
  ]);
  const mergedModals = normalizeFeedbackTexts([...collectedModals, ...(lastSnapshot.modals || [])]);

  const finalCheck = evaluateFanqieSubmitSnapshot({
    ...lastSnapshot,
    toasts: mergedToasts,
    errorToasts: mergedErrorToasts,
    modals: mergedModals,
    confirmClicked: phase === 'post_confirm' ? confirmClicked : true,
    submitRequested: true,
    phase,
  });

  if (finalCheck.state === 'submitted') {
    return {
      status: 'submitted',
      submitted: true,
      reason: finalCheck.reason,
      error: null,
      toasts: mergedToasts,
      errorToasts: mergedErrorToasts,
    };
  }

  if (finalCheck.state === 'rate_limited' || finalCheck.state === 'failed') {
    return {
      status: finalCheck.state,
      submitted: false,
      reason: finalCheck.reason,
      error: finalCheck.message,
      toasts: mergedToasts,
      errorToasts: mergedErrorToasts,
    };
  }

  const url = String(lastSnapshot.url || '');
  const onDraft = isFanqieDraftOrEditorUrl(url);
  const toastHint = mergedToasts.length ? `；捕获提示: ${mergedToasts.join(' | ')}` : '';
  const locHint = onDraft
    ? `页面仍停留在草稿/编辑页 (${url})`
    : url
      ? `当前页面 (${url}) 未出现发布成功回执`
      : '页面状态未知且未出现发布成功回执';
  const waitPrefix =
    phase === 'pre_confirm'
      ? `点击「下一步」后等待 ${Math.round(timeoutMs / 1000)}s 未到达「提交确认」或未检测到发布成功回执`
      : `点击提交确认后等待 ${Math.round(timeoutMs / 1000)}s 未检测到成功跳转或发布成功回执`;

  return {
    status: 'submit_unconfirmed',
    submitted: false,
    reason:
      phase === 'pre_confirm'
        ? 'pre_confirm_timeout'
        : onDraft
          ? 'timeout_still_on_draft_editor'
          : 'timeout_without_confirmation',
    error: `${waitPrefix}，${locHint}${toastHint}`,
    toasts: mergedToasts,
    errorToasts: mergedErrorToasts,
  };
}

/**
 * Shared async post-submit polling engine.
 * Calls `probe()` frequently right after final submit click so ephemeral 2~3s Toasts
 * are captured before they auto-dismiss, tolerates transient `navigating: true` frames,
 * and falls back to `finalize()` on timeout.
 */
export async function pollPostSubmitVerification({
  probe,
  evaluate,
  finalize,
  timeoutMs = 20000,
  intervalMs = 350,
  initialDelayMs = 150,
  navigatingDelayMs = 450,
  seed = {},
  sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
  nowFn = () => Date.now(),
} = {}) {
  const toastsAcc = [...(seed.toasts || [])];
  const errorToastsAcc = [...(seed.errorToasts || [])];
  const modalsAcc = [...(seed.modals || [])];
  let lastSnapshot = seed.lastSnapshot || {
    url: '',
    toasts: [],
    errorToasts: [],
    modals: [],
    confirmModalVisible: false,
    bodyText: '',
  };

  const deadline = nowFn() + timeoutMs;
  if (initialDelayMs > 0) await sleepFn(initialDelayMs);

  while (nowFn() < deadline) {
    const snap = await probe();
    if (snap) {
      lastSnapshot = {
        ...snap,
        url: snap.url || lastSnapshot.url || '',
      };
    }
    if (Array.isArray(snap?.toasts) && snap.toasts.length) toastsAcc.push(...snap.toasts);
    if (Array.isArray(snap?.errorToasts) && snap.errorToasts.length) errorToastsAcc.push(...snap.errorToasts);
    if (Array.isArray(snap?.modals) && snap.modals.length) modalsAcc.push(...snap.modals);

    if (snap?.navigating) {
      await sleepFn(navigatingDelayMs);
      continue;
    }

    const verdict = evaluate(lastSnapshot);
    if (verdict.state === 'submitted') {
      return {
        status: 'submitted',
        submitted: true,
        reason: verdict.reason,
        message: verdict.message,
        error: null,
        url: lastSnapshot.url || '',
        toasts: normalizeFeedbackTexts(toastsAcc),
        errorToasts: normalizeFeedbackTexts(errorToastsAcc),
        modals: normalizeFeedbackTexts(modalsAcc),
      };
    }

    if (verdict.state === 'rate_limited' || verdict.state === 'failed') {
      return {
        status: verdict.state,
        submitted: false,
        reason: verdict.reason,
        message: verdict.message,
        error: verdict.message,
        url: lastSnapshot.url || '',
        toasts: normalizeFeedbackTexts(toastsAcc),
        errorToasts: normalizeFeedbackTexts(errorToastsAcc),
        modals: normalizeFeedbackTexts(modalsAcc),
      };
    }

    await sleepFn(intervalMs);
  }

  const finalVerdict = finalize({
    lastSnapshot,
    collectedToasts: toastsAcc,
    collectedErrorToasts: errorToastsAcc,
    collectedModals: modalsAcc,
    timeoutMs,
  });
  return {
    ...finalVerdict,
    url: lastSnapshot.url || '',
    toasts: normalizeFeedbackTexts(finalVerdict.toasts || toastsAcc),
    errorToasts: normalizeFeedbackTexts(finalVerdict.errorToasts || errorToastsAcc),
    modals: normalizeFeedbackTexts(modalsAcc),
  };
}

/**
 * Resolve process exit code for Fanqie / novel Ego runners (fail-closed when submit is requested).
 */
export function resolveNovelSubmitExitCode({ status, submitted = false, submitRequested = false } = {}) {
  if (status === 'not_logged_in') return 4;
  if (status === 'stopped_user_control') return 5;
  if (submitRequested) {
    return status === 'submitted' && submitted === true ? 0 : 1;
  }
  return status === 'ready_for_review' || status === 'draft' || status === 'submitted' ? 0 : 1;
}

/**
 * Resolve `--mode draft|submit` and `--submit` consistently across novel/email CLI wrappers.
 */
export function resolvePublishMode(args = {}, { defaultSubmit = false } = {}) {
  const rawMode = args.mode;
  if (rawMode !== undefined) {
    const m = String(rawMode).trim().toLowerCase();
    if (m !== 'draft' && m !== 'submit') {
      throw new Error(`invalid --mode (expected draft|submit): ${rawMode}`);
    }
    if (m === 'draft') {
      return { mode: 'draft', submit: false };
    }
    return { mode: 'submit', submit: true };
  }
  const explicitSubmit = args.submit === true || String(args.submit || '').trim().toLowerCase() === 'true';
  const submit = explicitSubmit || Boolean(defaultSubmit);
  return { mode: submit ? 'submit' : 'draft', submit };
}

/**
 * Defense-in-depth CLI wrapper guard: when `submitRequested` is true, refuse to exit 0
 * unless the written result JSON explicitly confirms `submitted === true` and an accepted status.
 */
export function enforceSubmitResultExitCode({
  exitCode,
  resultPath,
  submitRequested = false,
  acceptedSubmitStatuses = ['submitted'],
} = {}) {
  let result = null;
  let parseError = null;
  if (resultPath && fs.existsSync(resultPath)) {
    try {
      const raw = fs.readFileSync(resultPath, 'utf8').trim();
      if (raw) result = JSON.parse(raw);
    } catch (e) {
      parseError = String(e?.message || e);
    }
  }

  if (!submitRequested) {
    return { exitCode, result, forcedFailure: false, reason: null };
  }

  if (exitCode !== 0) {
    return { exitCode, result, forcedFailure: false, reason: null };
  }

  if (parseError) {
    return {
      exitCode: 1,
      result: null,
      forcedFailure: true,
      reason: `invalid_result_json: ${parseError}`,
    };
  }
  if (!result || typeof result !== 'object') {
    return {
      exitCode: 1,
      result: null,
      forcedFailure: true,
      reason: 'missing_result_file_after_submit',
    };
  }
  if (!acceptedSubmitStatuses.includes(result.status)) {
    return {
      exitCode: 1,
      result,
      forcedFailure: true,
      reason: `status_not_submitted:${result.status}`,
    };
  }
  if (result.submitted !== true) {
    return {
      exitCode: 1,
      result,
      forcedFailure: true,
      reason: `submitted_flag_not_true:${String(result.submitted)}`,
    };
  }
  return { exitCode: 0, result, forcedFailure: false, reason: null };
}

// ---------------------------------------------------------------------------
// Ximalaya Audio post-submit verification helpers
// ---------------------------------------------------------------------------

const BENIGN_XIMALAYA_TOAST_RE =
  /^(?:音频?上传成功|上传成功|封面上传成功|字幕格式合格|字幕.{0,6}成功|草稿已(?:自动)?保存|保存草稿成功|已保存草稿|操作成功)[！!。.,，\s]*$/;

const XIMALAYA_ERROR_FEEDBACK_RE =
  /(?:发布|提交|审核|校验|上传|请求|保存|操作)失败|未通过(?:审核|检测)?|审核不通过|违规|敏感词|侵权|抄袭|重复|不可(?:发布|提交)|无法(?:发布|提交)|禁止(?:发布|提交)|无(?:发布|操作)?权限|暂无权限|账号(?:异常|受限|封禁)|实名认证|系统(?:繁忙|异常|错误)|服务(?:繁忙|异常|错误)|网络(?:异常|错误)|参数错误|请先(?:填写|选择|上传|勾选|完成|同意)|请勾选|请填写|请选择|不能为空|必填|知识产权承诺/i;

const XIMALAYA_STRONG_SUCCESS_RE =
  /(?<!(?:未|未能|没有|没|尚未|无法|不可|不能|不|非|即可|以便|保证|确保))(?:(?:声音|音频|单集|作品)?(?:发布成功|提交审核成功|投稿成功)|已提交审核|作品已提交(?:审核)?)/;

const XIMALAYA_SUBMIT_OK_TOAST_RE =
  /(?<!(?:未|未能|没有|没|尚未|无法|不可|不能|不|非|即可|以便|保证|确保))(?:^|[^\u4e00-\u9fa5A-Za-z0-9])提交成功(?:[！!。.,，]|$)/;
const XIMALAYA_NON_PUBLISH_SUCCESS_CONTEXT_RE = /草稿|保存|上传|封面|字幕|反馈|举报/;

export function isXimalayaLoginUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return false;
  try {
    const u = new URL(s);
    return /^passport\.ximalaya\.com$/i.test(u.hostname) || /\/login(?:\/|$)/i.test(u.pathname);
  } catch {
    return /passport\.ximalaya\.com|\/login(?:\/|\?|$)/i.test(s);
  }
}

export function isXimalayaUploadUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return false;
  try {
    const u = new URL(s);
    if (!/(^|\.)ximalaya\.com$/i.test(u.hostname)) return false;
    for (const key of ['tab', 'status', 'type']) {
      const val = u.searchParams.get(key);
      if (val && /^draft/i.test(val.trim())) return true;
    }
    if (/\/(?:[a-z0-9_-]*[-_])?draft(?:[-_a-z0-9]*)?(?:\/|$)/i.test(u.pathname)) {
      return true;
    }
    if (/\/reform-upload\/page\/webCenter\/upload(?:\/|$)/i.test(u.pathname)) {
      return true;
    }
    if (/\/(?:sound|audio|track|episode)[-_]?upload(?:\/|$)|\/upload(?![-_]?success)(?:[-_](?:sound|audio|track|file|form|page))?(?:\/|$)/i.test(u.pathname)) {
      return true;
    }
    return false;
  } catch {
    return /webCenter\/upload(?:\/|\?|$)|\/(?:[a-z0-9_-]*[-_])?draft(?:[-_a-z0-9]*)?(?:\/|\?|$)|[?&](?:tab|status|type)=draft/i.test(
      s,
    );
  }
}

export function isXimalayaSuccessUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s || isXimalayaLoginUrl(s) || isXimalayaUploadUrl(s)) return false;
  try {
    const u = new URL(s);
    if (!/(^|\.)ximalaya\.com$/i.test(u.hostname)) return false;
    const p = u.pathname;
    if (/^studio\.ximalaya\.com$/i.test(u.hostname)) {
      return /^\/(?:albums?|sounds?|tracks?|manage|success|publish[-_]?success)(?:\/|$)/i.test(p);
    }
    return /\/(?:webCenter\/(?:album|albums|sound|sounds|track|tracks|manage|success|upload[-_]?success)|my\/albums?|albums?|sounds?|tracks?|manage|publish[-_]?success|upload[-_]?success)(?:\/|$)/i.test(
      p,
    );
  } catch {
    return false;
  }
}

function isXimalayaSuccessText(text, { allowGenericSubmitOk = false } = {}) {
  const s = String(text || '').trim();
  if (!s || BENIGN_XIMALAYA_TOAST_RE.test(s) || NEGATED_OR_BLOCKED_PUBLISH_RE.test(s)) return false;
  if (XIMALAYA_STRONG_SUCCESS_RE.test(s)) return true;
  if (
    allowGenericSubmitOk &&
    XIMALAYA_SUBMIT_OK_TOAST_RE.test(s) &&
    !XIMALAYA_NON_PUBLISH_SUCCESS_CONTEXT_RE.test(s)
  ) {
    return true;
  }
  return false;
}

export function classifyXimalayaFeedback({
  toasts = [],
  errorToasts = [],
  modals = [],
  bodyText = '',
  url = '',
  editorVisible = null,
} = {}) {
  const normToasts = normalizeFeedbackTexts(toasts);
  const normErrorToasts = normalizeFeedbackTexts(errorToasts);
  const normModals = normalizeFeedbackTexts(modals);
  const cleanBody = String(bodyText || '').replace(/\s+/g, ' ').trim();

  const nonBenignToasts = normToasts.filter((t) => !BENIGN_XIMALAYA_TOAST_RE.test(t));
  const nonBenignErrorToasts = normErrorToasts.filter((t) => !BENIGN_XIMALAYA_TOAST_RE.test(t));

  for (const t of [...nonBenignErrorToasts, ...nonBenignToasts]) {
    if (isRateLimitText(t)) {
      return { kind: 'rate_limited', message: t, source: 'toast' };
    }
  }
  for (const m of normModals) {
    if (isRateLimitText(m)) {
      return { kind: 'rate_limited', message: m.slice(0, 240), source: 'modal' };
    }
  }

  for (const t of nonBenignErrorToasts) {
    if (!isXimalayaSuccessText(t, { allowGenericSubmitOk: true })) {
      return { kind: 'error', message: t, source: 'error_toast' };
    }
  }
  for (const t of nonBenignToasts) {
    if (XIMALAYA_ERROR_FEEDBACK_RE.test(t) && !isXimalayaSuccessText(t, { allowGenericSubmitOk: true })) {
      return { kind: 'error', message: t, source: 'toast' };
    }
  }
  for (const m of normModals) {
    if (XIMALAYA_ERROR_FEEDBACK_RE.test(m) && !isXimalayaSuccessText(m, { allowGenericSubmitOk: true })) {
      return { kind: 'error', message: m.slice(0, 240), source: 'modal' };
    }
  }

  for (const t of nonBenignToasts) {
    if (isXimalayaSuccessText(t, { allowGenericSubmitOk: true })) {
      return { kind: 'success_receipt', message: t, source: 'toast' };
    }
  }
  for (const m of normModals) {
    if (isXimalayaSuccessText(m, { allowGenericSubmitOk: true })) {
      return { kind: 'success_receipt', message: m.slice(0, 240), source: 'modal' };
    }
  }

  const allowBodySuccess = !isXimalayaUploadUrl(url) || editorVisible === false;
  if (allowBodySuccess && isXimalayaSuccessText(cleanBody, { allowGenericSubmitOk: false })) {
    const match = cleanBody.match(XIMALAYA_STRONG_SUCCESS_RE);
    return { kind: 'success_receipt', message: match ? match[0] : '发布成功', source: 'body' };
  }

  return { kind: 'none', message: '', source: null };
}

export function evaluateXimalayaSubmitSnapshot(snapshot = {}) {
  const {
    url = '',
    toasts = [],
    errorToasts = [],
    modals = [],
    bodyText = '',
    editorVisible = null,
    submitClicked = true,
  } = snapshot;

  if (submitClicked === false) {
    return {
      state: 'failed',
      reason: 'confirm_button_not_clicked',
      message: '未能找到或点击喜马拉雅「确认发布」按钮',
      feedback: { kind: 'none', message: '', source: null },
    };
  }

  if (isXimalayaLoginUrl(url)) {
    return {
      state: 'failed',
      reason: 'session_expired_login_redirect',
      message: `提交过程中跳转至登录页（会话已失效）: ${url}`,
      feedback: { kind: 'none', message: '', source: null },
    };
  }

  const feedback = classifyXimalayaFeedback({ toasts, errorToasts, modals, bodyText, url, editorVisible });
  if (feedback.kind === 'rate_limited') {
    return {
      state: 'rate_limited',
      reason: 'platform_rate_limited',
      message: feedback.message,
      feedback,
    };
  }
  if (feedback.kind === 'error') {
    return {
      state: 'failed',
      reason: 'platform_error_feedback',
      message: feedback.message,
      feedback,
    };
  }

  if (isXimalayaSuccessUrl(url)) {
    return {
      state: 'submitted',
      reason: 'redirected_from_upload',
      message: `已离开上传页并跳转至管理/结果页: ${url}`,
      feedback,
    };
  }

  if (feedback.kind === 'success_receipt') {
    return {
      state: 'submitted',
      reason: 'explicit_success_receipt',
      message: feedback.message,
      feedback,
    };
  }

  return {
    state: 'pending',
    reason: isXimalayaUploadUrl(url) ? 'still_on_upload_page' : 'awaiting_confirmation',
    message: '',
    feedback,
  };
}

export function finalizeXimalayaSubmitTimeout({
  lastSnapshot = {},
  collectedToasts = [],
  collectedErrorToasts = [],
  collectedModals = [],
  submitClicked = true,
  timeoutMs = 20000,
} = {}) {
  const mergedToasts = normalizeFeedbackTexts([...collectedToasts, ...(lastSnapshot.toasts || [])]);
  const mergedErrorToasts = normalizeFeedbackTexts([
    ...collectedErrorToasts,
    ...(lastSnapshot.errorToasts || []),
  ]);
  const mergedModals = normalizeFeedbackTexts([...collectedModals, ...(lastSnapshot.modals || [])]);

  const finalCheck = evaluateXimalayaSubmitSnapshot({
    ...lastSnapshot,
    toasts: mergedToasts,
    errorToasts: mergedErrorToasts,
    modals: mergedModals,
    submitClicked,
  });

  if (finalCheck.state === 'submitted') {
    return {
      status: 'submitted',
      submitted: true,
      reason: finalCheck.reason,
      error: null,
      toasts: mergedToasts,
      errorToasts: mergedErrorToasts,
    };
  }

  if (finalCheck.state === 'rate_limited' || finalCheck.state === 'failed') {
    return {
      status: finalCheck.state,
      submitted: false,
      reason: finalCheck.reason,
      error: finalCheck.message,
      toasts: mergedToasts,
      errorToasts: mergedErrorToasts,
    };
  }

  const url = String(lastSnapshot.url || '');
  const onUpload = isXimalayaUploadUrl(url);
  const toastHint = mergedToasts.length ? `；捕获提示: ${mergedToasts.join(' | ')}` : '';
  const locHint = onUpload
    ? `页面仍停留在上传编辑页 (${url})`
    : url
      ? `当前页面 (${url}) 未出现发布成功回执`
      : '页面状态未知且未出现发布成功回执';

  return {
    status: 'submit_unconfirmed',
    submitted: false,
    reason: onUpload ? 'timeout_still_on_upload_page' : 'timeout_without_confirmation',
    error: `点击「确认发布」后等待 ${Math.round(timeoutMs / 1000)}s 未检测到成功跳转或发布成功回执，${locHint}${toastHint}`,
    toasts: mergedToasts,
    errorToasts: mergedErrorToasts,
  };
}
