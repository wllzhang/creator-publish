import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  normalizeFeedbackTexts,
  isFanqieLoginUrl,
  isFanqieDraftOrEditorUrl,
  isFanqieManageUrl,
  isFanqieLeftEditorToWriterUrl,
  classifyFanqieFeedback,
  evaluateFanqieSubmitSnapshot,
  finalizeFanqieSubmitTimeout,
  pollPostSubmitVerification,
  resolveNovelSubmitExitCode,
  resolvePublishMode,
  enforceSubmitResultExitCode,
  isXimalayaLoginUrl,
  isXimalayaUploadUrl,
  isXimalayaSuccessUrl,
  evaluateXimalayaSubmitSnapshot,
  finalizeXimalayaSubmitTimeout,
} from '../runtime/lib/submit_verify.mjs';

test('fanqie URL classifiers distinguish editor/draft-box, manage page, and login redirects', () => {
  const editorUrl = 'https://fanqienovel.com/main/writer/publish-short/7714642053920997950?enter_from=NEWCHAPTER_1';
  const newEditorUrl = 'https://fanqienovel.com/main/writer/publish-short/?enter_from=NEWCHAPTER_1';
  const draftBoxUrl = 'https://fanqienovel.com/main/writer/short-draft';
  const manageUrl = 'https://fanqienovel.com/main/writer/short-manage';
  const loginUrl = 'https://passport.fanqienovel.com/login?next=xxx';

  assert.equal(isFanqieDraftOrEditorUrl(editorUrl), true);
  assert.equal(isFanqieDraftOrEditorUrl(newEditorUrl), true);
  assert.equal(isFanqieDraftOrEditorUrl(draftBoxUrl), true);
  assert.equal(isFanqieDraftOrEditorUrl(manageUrl), false);

  assert.equal(isFanqieManageUrl(manageUrl), true);
  assert.equal(isFanqieManageUrl('https://fanqienovel.com/main/writer/book-manage'), true);
  assert.equal(isFanqieManageUrl(editorUrl), false);
  assert.equal(isFanqieManageUrl(draftBoxUrl), false);
  assert.equal(isFanqieManageUrl(loginUrl), false);

  assert.equal(isFanqieLoginUrl(loginUrl), true);
  assert.equal(isFanqieLoginUrl(manageUrl), false);

  assert.equal(isFanqieLeftEditorToWriterUrl('https://fanqienovel.com/main/writer/short-story'), true);
  assert.equal(isFanqieLeftEditorToWriterUrl(editorUrl), false);
  assert.equal(isFanqieLeftEditorToWriterUrl(draftBoxUrl), false);
});

test('Issue #6 regression: Fanqie daily limit Toast while stuck on /publish-short/<id> returns rate_limited & submitted=false', () => {
  const editorUrl = 'https://fanqienovel.com/main/writer/publish-short/7714642053920997950?enter_from=NEWCHAPTER_1';

  for (const toast of [
    '今日发布短故事已达上限，请明日再试',
    '单日最多发布5篇短故事',
    '已达到今日发布次数限制',
    '操作过于频繁，请稍后再试',
  ]) {
    const verdict = evaluateFanqieSubmitSnapshot({
      url: editorUrl,
      toasts: [toast],
      errorToasts: [toast],
      modals: [],
      bodyText: '短故事编辑页 存草稿 下一步',
      confirmModalVisible: false,
      confirmClicked: true,
    });
    assert.equal(verdict.state, 'rate_limited', `expected rate_limited for toast: ${toast}`);
    assert.equal(verdict.message, toast);
  }
});

test('Issue #6 regression: silent timeout still on /publish-short/<id> or /short-draft refuses submitted=true', () => {
  const editorUrl = 'https://fanqienovel.com/main/writer/publish-short/7714642053920997950?enter_from=NEWCHAPTER_1';
  const pending = evaluateFanqieSubmitSnapshot({
    url: editorUrl,
    toasts: ['草稿已自动保存'],
    errorToasts: [],
    modals: [],
    bodyText: '短故事正文 存草稿 下一步',
    confirmModalVisible: false,
    confirmClicked: true,
  });
  assert.equal(pending.state, 'pending');
  assert.equal(pending.reason, 'still_on_draft_editor');

  const timedOut = finalizeFanqieSubmitTimeout({
    lastSnapshot: { url: editorUrl, toasts: ['草稿已自动保存'], bodyText: '短故事正文' },
    collectedToasts: ['草稿已自动保存'],
    confirmClicked: true,
    timeoutMs: 20000,
  });
  assert.equal(timedOut.status, 'submit_unconfirmed');
  assert.equal(timedOut.submitted, false);
  assert.match(timedOut.error, /草稿\/编辑页/);
  assert.match(timedOut.error, /publish-short\/7714642053920997950/);

  // Draft box URL with sidebar text "已发布 / 审核中" MUST NOT falsely report submitted
  const draftBoxSnap = evaluateFanqieSubmitSnapshot({
    url: 'https://fanqienovel.com/main/writer/short-draft',
    toasts: [],
    errorToasts: [],
    modals: [],
    bodyText: '短故事草稿箱 作品管理 已发布 审核中',
    confirmModalVisible: false,
    confirmClicked: true,
  });
  assert.equal(draftBoxSnap.state, 'pending');
});

test('Fanqie error/validation toasts, failed confirm click, and session expiry fail closed', () => {
  const editorUrl = 'https://fanqienovel.com/main/writer/publish-short/7714642053920997950';

  const errVerdict = evaluateFanqieSubmitSnapshot({
    url: editorUrl,
    toasts: ['标题包含敏感词，请修改后重试'],
    errorToasts: ['标题包含敏感词，请修改后重试'],
    confirmClicked: true,
  });
  assert.equal(errVerdict.state, 'failed');
  assert.equal(errVerdict.message, '标题包含敏感词，请修改后重试');

  const styledErrVerdict = evaluateFanqieSubmitSnapshot({
    url: editorUrl,
    toasts: ['当前短故事状态不允许提交'],
    errorToasts: ['当前短故事状态不允许提交'],
    confirmClicked: true,
  });
  assert.equal(styledErrVerdict.state, 'failed');

  const unclicked = evaluateFanqieSubmitSnapshot({
    url: editorUrl,
    confirmClicked: false,
  });
  assert.equal(unclicked.state, 'failed');
  assert.equal(unclicked.reason, 'confirm_button_not_clicked');

  const expired = evaluateFanqieSubmitSnapshot({
    url: 'https://passport.fanqienovel.com/login',
    confirmClicked: true,
  });
  assert.equal(expired.state, 'failed');
  assert.equal(expired.reason, 'session_expired_login_redirect');
});

test('Fanqie real success signals confirm submitted only when free of error/rate-limit feedback', () => {
  // 1. Redirected to short-manage
  const redirected = evaluateFanqieSubmitSnapshot({
    url: 'https://fanqienovel.com/main/writer/short-manage',
    toasts: [],
    errorToasts: [],
    modals: [],
    bodyText: '短故事管理 审核中',
    confirmModalVisible: false,
    confirmClicked: true,
  });
  assert.equal(redirected.state, 'submitted');
  assert.equal(redirected.reason, 'redirected_to_manage');

  // 2. Explicit publish success toast/receipt after confirm modal closes
  const receipt = evaluateFanqieSubmitSnapshot({
    url: 'https://fanqienovel.com/main/writer/publish-short/7714642053920997950',
    toasts: ['发布成功'],
    errorToasts: [],
    modals: [],
    bodyText: '发布成功',
    confirmModalVisible: false,
    confirmClicked: true,
  });
  assert.equal(receipt.state, 'submitted');
  assert.equal(receipt.reason, 'explicit_success_receipt');

  // 3. Benign draft-save toast must NOT count as publish success
  const benign = classifyFanqieFeedback({
    toasts: ['草稿保存成功', '封面上传成功'],
    errorToasts: [],
    modals: [],
    bodyText: '编辑短故事',
  });
  assert.equal(benign.kind, 'none');

  // 4. Pre-confirm actionable agreement/check modals must NOT trigger false error abort
  const preConfirm = classifyFanqieFeedback({
    toasts: [],
    errorToasts: [],
    modals: ['请先阅读并同意以下内容检测协议，避免存在违规词。我已阅读并同意'],
    bodyText: '',
    phase: 'pre_confirm',
  });
  assert.equal(preConfirm.kind, 'none');

  // 5. But rate-limit modal even in pre_confirm MUST abort immediately
  const preLimit = classifyFanqieFeedback({
    toasts: [],
    errorToasts: [],
    modals: ['提交确认：今日发布短故事已达上限，请明日再试'],
    bodyText: '',
    phase: 'pre_confirm',
  });
  assert.equal(preLimit.kind, 'rate_limited');
});

test('finalizeFanqieSubmitTimeout preserves earlier captured rate-limit toast even if it vanished before timeout', () => {
  const editorUrl = 'https://fanqienovel.com/main/writer/publish-short/7714642053920997950';
  const verdict = finalizeFanqieSubmitTimeout({
    lastSnapshot: { url: editorUrl, toasts: [], errorToasts: [], modals: [], bodyText: '' },
    collectedToasts: ['今日发布次数已达上限，请明日再试'],
    collectedErrorToasts: ['今日发布次数已达上限，请明日再试'],
    confirmClicked: true,
  });
  assert.equal(verdict.status, 'rate_limited');
  assert.equal(verdict.submitted, false);
  assert.equal(verdict.error, '今日发布次数已达上限，请明日再试');
});

test('resolveNovelSubmitExitCode, resolvePublishMode, and enforceSubmitResultExitCode fail closed', () => {
  assert.equal(resolveNovelSubmitExitCode({ status: 'submitted', submitted: true, submitRequested: true }), 0);
  assert.equal(resolveNovelSubmitExitCode({ status: 'submitted', submitted: false, submitRequested: true }), 1);
  assert.equal(resolveNovelSubmitExitCode({ status: 'rate_limited', submitted: false, submitRequested: true }), 1);
  assert.equal(resolveNovelSubmitExitCode({ status: 'submit_unconfirmed', submitted: false, submitRequested: true }), 1);
  assert.equal(resolveNovelSubmitExitCode({ status: 'ready_for_review', submitted: false, submitRequested: true }), 1);
  assert.equal(resolveNovelSubmitExitCode({ status: 'ready_for_review', submitted: false, submitRequested: false }), 0);
  assert.equal(resolveNovelSubmitExitCode({ status: 'not_logged_in', submitted: false, submitRequested: true }), 4);
  assert.equal(resolveNovelSubmitExitCode({ status: 'stopped_user_control', submitted: false, submitRequested: true }), 5);

  assert.deepEqual(resolvePublishMode({}), { mode: 'draft', submit: false });
  assert.deepEqual(resolvePublishMode({ submit: true }), { mode: 'submit', submit: true });
  assert.deepEqual(resolvePublishMode({ mode: 'submit' }), { mode: 'submit', submit: true });
  assert.deepEqual(resolvePublishMode({ mode: 'draft', submit: true }), { mode: 'draft', submit: false });
  assert.throws(() => resolvePublishMode({ mode: 'ready' }), /invalid --mode/);

  assert.deepEqual(normalizeFeedbackTexts([' a ', 'a', '', '\u200b b  c ']), ['a', 'b c']);

  const tmpFile = path.join(os.tmpdir(), `cp-submit-verify-${Date.now()}.json`);
  try {
    // Missing result file with exitCode 0 when submitRequested -> force exit 1
    const missing = enforceSubmitResultExitCode({ exitCode: 0, resultPath: tmpFile, submitRequested: true });
    assert.equal(missing.exitCode, 1);
    assert.equal(missing.forcedFailure, true);

    // Result file with status=rate_limited & exitCode 0 -> force exit 1
    fs.writeFileSync(tmpFile, JSON.stringify({ status: 'rate_limited', submitted: false }), 'utf8');
    const badStatus = enforceSubmitResultExitCode({ exitCode: 0, resultPath: tmpFile, submitRequested: true });
    assert.equal(badStatus.exitCode, 1);
    assert.equal(badStatus.forcedFailure, true);

    // Result file with status=submitted & submitted=true -> allow exit 0
    fs.writeFileSync(tmpFile, JSON.stringify({ status: 'submitted', submitted: true }), 'utf8');
    const ok = enforceSubmitResultExitCode({ exitCode: 0, resultPath: tmpFile, submitRequested: true });
    assert.equal(ok.exitCode, 0);
    assert.equal(ok.forcedFailure, false);

    // Draft mode ignores submit check
    fs.writeFileSync(tmpFile, JSON.stringify({ status: 'ready_for_review', submitted: false }), 'utf8');
    const draftOk = enforceSubmitResultExitCode({ exitCode: 0, resultPath: tmpFile, submitRequested: false });
    assert.equal(draftOk.exitCode, 0);
    assert.equal(draftOk.forcedFailure, false);
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
});

test('pollPostSubmitVerification captures ephemeral Toast, tolerates navigating frame, and fails closed on timeout', async () => {
  const editorUrl = 'https://fanqienovel.com/main/writer/publish-short/7714642053920997950?enter_from=NEWCHAPTER_1';

  // 1. Ephemeral daily-limit Toast appears on 2nd poll frame -> immediate rate_limited
  {
    let clock = 0;
    const frames = [
      { url: editorUrl, toasts: [], errorToasts: [], modals: [], confirmModalVisible: true, bodyText: '' },
      {
        url: editorUrl,
        toasts: ['今日短故事发布次数已达上限'],
        errorToasts: ['今日短故事发布次数已达上限'],
        modals: [],
        confirmModalVisible: false,
        bodyText: '',
      },
    ];
    let idx = 0;
    const outcome = await pollPostSubmitVerification({
      probe: async () => frames[Math.min(idx++, frames.length - 1)],
      evaluate: (snap) => evaluateFanqieSubmitSnapshot({ ...snap, confirmClicked: true, phase: 'post_confirm' }),
      finalize: (ctx) => finalizeFanqieSubmitTimeout({ ...ctx, confirmClicked: true }),
      timeoutMs: 10000,
      intervalMs: 350,
      initialDelayMs: 150,
      sleepFn: async (ms) => { clock += ms; },
      nowFn: () => clock,
    });
    assert.equal(outcome.status, 'rate_limited');
    assert.equal(outcome.submitted, false);
    assert.equal(outcome.error, '今日短故事发布次数已达上限');
    assert.deepEqual(outcome.toasts, ['今日短故事发布次数已达上限']);
  }

  // 2. Transient navigation frame followed by short-manage redirect -> submitted=true
  {
    let clock = 0;
    const frames = [
      { url: editorUrl, toasts: [], errorToasts: [], modals: [], confirmModalVisible: false, bodyText: '', navigating: true },
      { url: 'https://fanqienovel.com/main/writer/short-manage', toasts: [], errorToasts: [], modals: [], confirmModalVisible: false, bodyText: '作品管理 审核中', navigating: false },
    ];
    let idx = 0;
    const outcome = await pollPostSubmitVerification({
      probe: async () => frames[Math.min(idx++, frames.length - 1)],
      evaluate: (snap) => evaluateFanqieSubmitSnapshot({ ...snap, confirmClicked: true, phase: 'post_confirm' }),
      finalize: (ctx) => finalizeFanqieSubmitTimeout({ ...ctx, confirmClicked: true }),
      timeoutMs: 10000,
      intervalMs: 350,
      initialDelayMs: 150,
      navigatingDelayMs: 450,
      sleepFn: async (ms) => { clock += ms; },
      nowFn: () => clock,
    });
    assert.equal(outcome.status, 'submitted');
    assert.equal(outcome.submitted, true);
    assert.equal(outcome.reason, 'redirected_to_manage');
  }

  // 3. Silent stay on draft editor until timeout -> submit_unconfirmed & submitted=false
  {
    let clock = 0;
    const outcome = await pollPostSubmitVerification({
      probe: async () => ({
        url: editorUrl,
        toasts: [],
        errorToasts: [],
        modals: [],
        confirmModalVisible: false,
        bodyText: '存草稿 下一步',
        navigating: false,
      }),
      evaluate: (snap) => evaluateFanqieSubmitSnapshot({ ...snap, confirmClicked: true, phase: 'post_confirm' }),
      finalize: (ctx) => finalizeFanqieSubmitTimeout({ ...ctx, confirmClicked: true }),
      timeoutMs: 2000,
      intervalMs: 500,
      initialDelayMs: 100,
      sleepFn: async (ms) => { clock += ms; },
      nowFn: () => clock,
    });
    assert.equal(outcome.status, 'submit_unconfirmed');
    assert.equal(outcome.submitted, false);
    assert.match(outcome.error, /publish-short\/7714642053920997950/);
  }
});

test('review regressions: editor prose/notices, long agreement modals, fading confirm modal, draft query URLs, and navigating URL preservation', async () => {
  const editorUrl = 'https://fanqienovel.com/main/writer/publish-short/7714642053920997950?enter_from=NEWCHAPTER_1';

  // P0 #1: Story prose or editor banner containing "发布成功" on /publish-short/<id> with editorVisible=true MUST NOT trigger submitted=true
  const proseOnEditor = evaluateFanqieSubmitSnapshot({
    url: editorUrl,
    toasts: [],
    errorToasts: [],
    modals: [],
    bodyText: '温馨提示：短故事发布成功后将自动进入审核队列。主角看到发布成功四个字笑了。',
    editorVisible: true,
    confirmModalVisible: false,
    confirmClicked: true,
    phase: 'post_confirm',
  });
  assert.equal(proseOnEditor.state, 'pending');

  // P0 #1b: Pre-confirm phase & draft mode MUST NOT short-circuit to submitted from bodyText or agreement modal
  const preConfirmModalSuccessPhrase = evaluateFanqieSubmitSnapshot({
    url: editorUrl,
    modals: ['请阅读并同意发布协议：作品发布成功后进入审核 [buttons: 我已阅读并同意]'],
    bodyText: '发布成功',
    editorVisible: true,
    submitRequested: false,
    phase: 'pre_confirm',
  });
  assert.equal(preConfirmModalSuccessPhrase.state, 'pending');

  // P0 #2: Long pre-confirm agreement modal with footer button summary mentioning policy daily limits & 违规词 MUST NOT false-abort
  const longAgreement = evaluateFanqieSubmitSnapshot({
    url: editorUrl,
    modals: ['短故事原创承诺书：严禁抄袭、违规、涉黄、敏感词，每位作者单日最多发布5篇，超出限制请明日再试... [buttons: 取消 | 我已阅读并同意]'],
    phase: 'pre_confirm',
  });
  assert.equal(longAgreement.state, 'pending');

  // P0 #3: Fading "提交确认" modal with compliance disclaimer text at +150ms post_confirm MUST NOT false-abort
  const fadingConfirm = evaluateFanqieSubmitSnapshot({
    url: editorUrl,
    modals: ['提交确认 请确认内容不含违规、敏感词或抄袭，否则审核不通过 [buttons: 取消 | 确定]'],
    confirmModalVisible: true,
    confirmClicked: true,
    phase: 'post_confirm',
  });
  assert.equal(fadingConfirm.state, 'pending');

  // P1 #4: "草稿已自动保存" is benign (neither error nor publish success)
  const benignDraft = classifyFanqieFeedback({
    toasts: ['草稿已自动保存'],
    errorToasts: ['草稿已自动保存'],
    url: editorUrl,
    phase: 'post_confirm',
  });
  assert.equal(benignDraft.kind, 'none');

  // P1 #5: Pre-confirm timeout does not misclassify dismissed agreement modal as post-confirm error
  const preTimeout = finalizeFanqieSubmitTimeout({
    lastSnapshot: { url: editorUrl, toasts: [], errorToasts: [], modals: [], bodyText: '' },
    collectedModals: ['原创协议：严禁违规抄袭 [buttons: 我已阅读并同意]'],
    confirmClicked: false,
    phase: 'pre_confirm',
    timeoutMs: 60000,
  });
  assert.equal(preTimeout.status, 'submit_unconfirmed');
  assert.equal(preTimeout.submitted, false);
  assert.equal(preTimeout.reason, 'pre_confirm_timeout');
  assert.match(preTimeout.error, /未到达「提交确认」/);

  // P2 #6: Draft-box URL variants & tab=draft query are rejected from manage/left-editor
  for (const draftVariant of [
    'https://fanqienovel.com/main/writer/short-draft-box',
    'https://fanqienovel.com/main/writer/draft-box',
    'https://fanqienovel.com/main/writer/short-manage?tab=draft',
    'https://fanqienovel.com/main/writer/short-manage?status=drafts',
  ]) {
    assert.equal(isFanqieDraftOrEditorUrl(draftVariant), true, `expected draft URL: ${draftVariant}`);
    assert.equal(isFanqieManageUrl(draftVariant), false, `must not treat as manage URL: ${draftVariant}`);
    assert.equal(isFanqieLeftEditorToWriterUrl(draftVariant), false, `must not treat as left-editor URL: ${draftVariant}`);
  }

  // P2 #8: pollPostSubmitVerification preserves last known URL across navigating frame with empty url
  {
    let clock = 0;
    const frames = [
      { url: editorUrl, toasts: [], errorToasts: [], modals: [], navigating: false },
      { url: '', toasts: [], errorToasts: [], modals: [], navigating: true },
    ];
    let idx = 0;
    const outcome = await pollPostSubmitVerification({
      probe: async () => frames[Math.min(idx++, frames.length - 1)],
      evaluate: (snap) => evaluateFanqieSubmitSnapshot({ ...snap, confirmClicked: true, phase: 'post_confirm' }),
      finalize: (ctx) => finalizeFanqieSubmitTimeout({ ...ctx, confirmClicked: true }),
      timeoutMs: 1200,
      intervalMs: 400,
      initialDelayMs: 100,
      navigatingDelayMs: 500,
      sleepFn: async (ms) => { clock += ms; },
      nowFn: () => clock,
    });
    assert.equal(outcome.status, 'submit_unconfirmed');
    assert.equal(outcome.url, editorUrl);
  }
});

test('ximalaya post-submit verification fails closed on unclicked/error/rate-limit/upload-stay and confirms redirect or receipt', () => {
  const uploadUrl = 'https://www.ximalaya.com/reform-upload/page/webCenter/upload?albumId=12345';
  const albumUrl = 'https://www.ximalaya.com/reform-upload/page/webCenter/album?albumId=12345';
  const loginUrl = 'https://passport.ximalaya.com/login';

  assert.equal(isXimalayaUploadUrl(uploadUrl), true);
  assert.equal(isXimalayaSuccessUrl(uploadUrl), false);
  assert.equal(isXimalayaSuccessUrl(albumUrl), true);
  assert.equal(isXimalayaSuccessUrl('https://www.ximalaya.com/reform-upload/page/webCenter/album?tab=draft'), false);
  assert.equal(isXimalayaLoginUrl(loginUrl), true);

  // Unclicked confirm button -> failed
  const unclicked = evaluateXimalayaSubmitSnapshot({ url: uploadUrl, submitClicked: false });
  assert.equal(unclicked.state, 'failed');
  assert.equal(unclicked.reason, 'confirm_button_not_clicked');

  // Validation error toast (e.g. IP checkbox unchecked) -> failed
  const ipErr = evaluateXimalayaSubmitSnapshot({
    url: uploadUrl,
    toasts: ['请先勾选知识产权承诺'],
    errorToasts: ['请先勾选知识产权承诺'],
    submitClicked: true,
  });
  assert.equal(ipErr.state, 'failed');
  assert.equal(ipErr.message, '请先勾选知识产权承诺');

  // Rate limit toast -> rate_limited
  const rateLimited = evaluateXimalayaSubmitSnapshot({
    url: uploadUrl,
    toasts: ['今日发布数量已达上限，请明日再试'],
    errorToasts: ['今日发布数量已达上限，请明日再试'],
    submitClicked: true,
  });
  assert.equal(rateLimited.state, 'rate_limited');

  // Benign upload/subtitle toasts + editor body mentioning 发布成功 while still on uploadUrl MUST NOT confirm submitted
  const stayedOnUpload = evaluateXimalayaSubmitSnapshot({
    url: uploadUrl,
    toasts: ['上传成功', '字幕格式合格'],
    bodyText: '声音标题 简介内容提到发布成功 确认发布',
    editorVisible: true,
    submitClicked: true,
  });
  assert.equal(stayedOnUpload.state, 'pending');

  const timeoutVerdict = finalizeXimalayaSubmitTimeout({
    lastSnapshot: { url: uploadUrl, toasts: ['上传成功'], bodyText: '', editorVisible: true },
    collectedToasts: ['上传成功'],
    submitClicked: true,
    timeoutMs: 20000,
  });
  assert.equal(timeoutVerdict.status, 'submit_unconfirmed');
  assert.equal(timeoutVerdict.submitted, false);
  assert.match(timeoutVerdict.error, /上传编辑页/);

  // Explicit publish success toast -> submitted
  const toastOk = evaluateXimalayaSubmitSnapshot({
    url: uploadUrl,
    toasts: ['声音发布成功'],
    submitClicked: true,
  });
  assert.equal(toastOk.state, 'submitted');

  // Redirect to album/manage page -> submitted
  const redirectOk = evaluateXimalayaSubmitSnapshot({
    url: albumUrl,
    submitClicked: true,
  });
  assert.equal(redirectOk.state, 'submitted');
  assert.equal(redirectOk.reason, 'redirected_from_upload');
});

test('Wave 2 review regressions: negated success phrases, utility/draft URL boundaries, countdown modals, and field-limit vs rate-limit bucketing', () => {
  const editorUrl = 'https://fanqienovel.com/main/writer/publish-short/7714642053920997950';
  const uploadUrl = 'https://www.ximalaya.com/reform-upload/page/webCenter/upload?albumId=12345';

  // P0 #1: Countdown-disabled agreement button "我已阅读并同意 (5s)" still exempts pre-confirm modal
  const countdownAgreement = evaluateFanqieSubmitSnapshot({
    url: editorUrl,
    modals: ['原创声明：严禁违规抄袭、涉黄、单日发布限制5篇 [buttons: 取消 | 我已阅读并同意 (5s)]'],
    phase: 'pre_confirm',
  });
  assert.equal(countdownAgreement.state, 'pending');

  // P1 #2: Negated / conditional error messages containing "发布成功" MUST return failed, NOT submitted
  for (const negated of [
    '未发布成功，请重试',
    '内容包含违规词，无法发布成功',
    '请先完成实名认证，认证后即可发布成功',
    '未通过审核，未能投稿成功',
  ]) {
    const fv = evaluateFanqieSubmitSnapshot({
      url: editorUrl,
      toasts: [negated],
      errorToasts: [negated],
      confirmClicked: true,
      phase: 'post_confirm',
    });
    assert.equal(fv.state, 'failed', `Fanqie must fail closed for: ${negated}`);

    const xv = evaluateXimalayaSubmitSnapshot({
      url: uploadUrl,
      toasts: [negated],
      errorToasts: [negated],
      submitClicked: true,
    });
    assert.equal(xv.state, 'failed', `Ximalaya must fail closed for: ${negated}`);
  }

  // P1 #3A: Fanqie utility /main/writer/* pages & sidebar "作品管理" MUST NOT confirm submitted
  for (const utilityUrl of [
    'https://fanqienovel.com/main/writer/home',
    'https://fanqienovel.com/main/writer/workbench',
    'https://fanqienovel.com/main/writer/real-name',
    'https://fanqienovel.com/main/writer/account',
    'https://fanqienovel.com/main/writer/violation',
  ]) {
    assert.equal(isFanqieLeftEditorToWriterUrl(utilityUrl), false, `must exclude utility route: ${utilityUrl}`);
    const v = evaluateFanqieSubmitSnapshot({
      url: utilityUrl,
      bodyText: '作品管理 审核中',
      confirmClicked: true,
      phase: 'post_confirm',
    });
    assert.equal(v.state, 'pending', `must not report submitted on ${utilityUrl}`);
  }
  const sidebarOnly = evaluateFanqieSubmitSnapshot({
    url: 'https://fanqienovel.com/main/writer/short-story',
    bodyText: '作品管理 草稿箱',
    confirmClicked: true,
    phase: 'post_confirm',
  });
  assert.equal(sidebarOnly.state, 'pending');

  // P1 #3B: Ximalaya draft/upload/utility URL boundaries + uploadSuccess & studio album support
  for (const nonSuccess of [
    'https://www.ximalaya.com/sound/draft-box',
    'https://studio.ximalaya.com/drafts',
    'https://studio.ximalaya.com/realname',
    'https://www.ximalaya.com/sound-upload',
  ]) {
    assert.equal(isXimalayaSuccessUrl(nonSuccess), false, `must not treat as Ximalaya success URL: ${nonSuccess}`);
  }
  for (const successUrl of [
    'https://www.ximalaya.com/reform-upload/page/webCenter/uploadSuccess?albumId=12345',
    'https://www.ximalaya.com/reform-upload/page/webCenter/album?albumId=12345',
    'https://studio.ximalaya.com/albums/12345',
  ]) {
    assert.equal(isXimalayaUploadUrl(successUrl), false, `must not treat as Ximalaya upload URL: ${successUrl}`);
    assert.equal(isXimalayaSuccessUrl(successUrl), true, `expected Ximalaya success URL: ${successUrl}`);
  }

  // P2 #8: Field/file validation limit errors bucket as failed, NOT rate_limited
  for (const fieldErr of ['标题字数超过上限', '封面图片大小超出限制', '请勾选原创发布协议']) {
    const v = evaluateFanqieSubmitSnapshot({
      url: editorUrl,
      toasts: [fieldErr],
      errorToasts: [fieldErr],
      confirmClicked: true,
      phase: 'post_confirm',
    });
    assert.equal(v.state, 'failed', `expected failed (not rate_limited) for: ${fieldErr}`);
  }
});
