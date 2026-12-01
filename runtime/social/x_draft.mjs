/**
 * X (Twitter) ready/draft-only adapter via Ego Lite.
 * Supports text posts, up to 4 images, or a single MP4 video.
 *
 * STRICT SAFETY GATE:
 *   Never clicks X's Post/Publish button (`tweetButton` / `tweetButtonInline`).
 *   - Step A: Closes composer -> Save to `/compose/post/unsent/drafts` -> verifies draft persisted.
 *   - Step B (`mode=ready` default): Clicks the top matching draft in `/unsent/drafts` to reopen
 *     the filled composer and leaves the tab open for user review and final Post click!
 *   - `mode=draft`: Keeps or closes tab per `keepOpen`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadJob, abs } from '../lib/load_job.mjs';
import { createHumanSession } from '../lib/human_ego.mjs';
import { openPublishTab, finalizePublishTab } from '../lib/space_manager.mjs';
import { runRuntimeFingerprintProbe, createTelemetryReporter } from '../lib/fingerprint_guard.mjs';
import {
  resolveShotDir,
  safeShot,
  normalizeTopics,
  suppressNativeFileDialog,
} from '../lib/ego_dom.mjs';

const { job } = loadJob();
const mode = job.mode || 'ready';
if (mode === 'submit') {
  throw new Error('X_SUBMIT_FORBIDDEN_DRAFT_ONLY');
}

const videoPath = job.video ? abs(job.video) : null;
const rawImages = Array.isArray(job.images) ? job.images : [];
const allImages = rawImages.map((p) => abs(p)).filter(Boolean);
const images = allImages.slice(0, 4);
const shotDir = resolveShotDir(job);

if (videoPath && !fs.existsSync(videoPath.replace(/\//g, path.sep))) {
  throw new Error(`X_VIDEO_NOT_FOUND: ${videoPath}`);
}
if (!videoPath && allImages.length > 4) {
  console.warn(`[x] X single post supports up to 4 images; using first 4 of ${allImages.length}`);
}
if (!videoPath && images.length) {
  for (const img of images) {
    if (!fs.existsSync(img.replace(/\//g, path.sep))) {
      throw new Error(`X_IMAGE_NOT_FOUND: ${img}`);
    }
  }
}

function xWeightedLength(str) {
  let total = 0;
  for (const ch of String(str || '')) {
    total += ch.codePointAt(0) <= 0x024f ? 1 : 2;
  }
  return total;
}

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildPostText(jobObj) {
  const title = String(jobObj.title || '').trim();
  const body = String(jobObj.body || '').trim();
  let text = '';
  if (title && body) {
    text = body.includes(title) ? body : `${title}\n\n${body}`;
  } else {
    text = body || title;
  }

  const topics = normalizeTopics(jobObj.topics);
  const softLimit = xWeightedLength(text) <= 280 ? 280 : 25000;

  for (const topic of topics) {
    const cleanTag = String(topic || '').replace(/^#+/, '').replace(/\s+/g, '');
    if (!cleanTag) continue;
    const tagRe = new RegExp(`(^|\\s)#${escapeRegex(cleanTag)}(?=$|\\s|[.,!?;:，。！？；：])`, 'i');
    if (tagRe.test(text)) continue;

    const sep = text ? (/\s$/.test(text) ? '' : ' ') : '';
    const candidate = `${text}${sep}#${cleanTag}`;
    if (xWeightedLength(candidate) <= softLimit) {
      text = candidate;
    } else {
      console.warn(`[x] skipping hashtag #${cleanTag} to respect X character limit (${softLimit})`);
    }
  }
  return text.trim();
}

const postText = buildPostText(job);
if (!postText && !videoPath && !images.length) {
  throw new Error('X_EMPTY_POST: require non-empty text (body/title), video, or images');
}

async function detectAuthOrChallenge(page) {
  return page.evaluate(() => {
    const url = location.href || '';
    if (/\/(i\/flow\/login|login|i\/flow\/signup|account\/access|account\/begin_password_reset)/i.test(url)) {
      return { blocked: true, reason: `login_redirect:${url}` };
    }
    const hasComposer = Boolean(
      document.querySelector('[role="dialog"] [data-testid="tweetTextarea_0"], [data-testid="tweetTextarea_0"]'),
    );
    const hasLoginEl = Boolean(
      document.querySelector(
        '[data-testid="loginButton"], input[autocomplete="username"], input[name="password"], [data-testid="ocfEnterTextTextInput"]',
      ),
    );
    if (hasLoginEl && !hasComposer) {
      return { blocked: true, reason: `login_form:${url}` };
    }
    const bodyText = (document.body?.innerText || '').replace(/\s+/g, ' ');
    if (
      !hasComposer &&
      /(Verify you are human|Are you a robot|Suspicious login|Enter your phone number or username|Sign in to X|登录 X)/i.test(
        bodyText,
      )
    ) {
      return { blocked: true, reason: `auth_or_challenge:${url}` };
    }
    return { blocked: false, url };
  });
}

async function waitForComposerTextbox(page, timeoutMs = 25_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const auth = await detectAuthOrChallenge(page);
    if (auth.blocked) return { authBlocked: true, reason: auth.reason };
    const box = await page.evaluate(() => {
      const dlg = document.querySelector('[role="dialog"]');
      const candidates = [
        dlg?.querySelector('[data-testid="tweetTextarea_0"]'),
        dlg?.querySelector('div[role="textbox"]'),
        document.querySelector('[data-testid="tweetTextarea_0"]'),
        document.querySelector('div[role="textbox"]'),
      ].filter(Boolean);
      for (const el of candidates) {
        const r = el.getBoundingClientRect();
        if (r.width > 20 && r.height > 15) {
          return { x: r.left, y: r.top, width: r.width, height: r.height };
        }
      }
      return null;
    });
    if (box) return { authBlocked: false, box };
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('X_COMPOSER_TEXTBOX_NOT_FOUND');
}

async function focusAndInsertPostText(page, human, box, text) {
  if (!text) return;
  await human.clickBox(box, { kind: 'input' });
  await human.pause(240, 480, '聚焦发帖框');
  await human.insertText(text);
  await human.pause(480, 900, '正文输入完成');

  const hasTypeahead = await page.evaluate(() =>
    Boolean(document.querySelector('[data-testid="typeaheadDropdownWrapped"], [role="dialog"] [role="listbox"]')),
  );
  if (hasTypeahead) {
    await human.pressKey('Escape');
    await human.pause(240, 420);
  }
}

async function uploadMediaAndWait(page, human, files, isVideo) {
  await human.attachFiles({
    files,
    readOnlyInputSelectors: [
      '[role="dialog"] input[data-testid="fileInput"]',
      'input[data-testid="fileInput"]',
      '[role="dialog"] input[type="file"]',
      'input[type="file"]',
    ],
    getUploadTriggerBox: () =>
      page.evaluate(() => {
        const btn = document.querySelector('[role="dialog"] [data-testid="fileInput"]')?.parentElement;
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
      }),
    step: isVideo ? 'x_upload_video' : 'x_upload_images',
  });

  const timeoutMs = Number(isVideo ? process.env.X_UPLOAD_TIMEOUT_MS || 120_000 : process.env.X_IMAGE_TIMEOUT_MS || 60_000);
  const start = Date.now();
  let settledTicks = 0;

  while (Date.now() - start < timeoutMs) {
    const st = await page.evaluate((countExpect) => {
      const dlg = document.querySelector('[role="dialog"]') || document;
      const attachments = dlg.querySelector('[data-testid="attachments"]');
      const hasVideo = Boolean(attachments?.querySelector('video'));
      const imgs = Array.from(attachments?.querySelectorAll('img') || []);
      const loadedCount = imgs.filter((img) => img.complete && img.naturalWidth > 0).length;
      const attachProgressCount = attachments ? attachments.querySelectorAll('[role="progressbar"]').length : 0;
      const attachText = (attachments?.innerText || '').replace(/\s+/g, ' ').trim();
      const uploadingText = /\b\d{1,3}%|uploading|processing|transcoding|正在上传|上传中|处理中|转码中/i.test(attachText);
      return {
        hasAttachments: Boolean(attachments),
        hasVideo,
        loadedCount,
        attachProgressCount,
        uploadingText,
        enoughImages: loadedCount >= countExpect,
      };
    }, isVideo ? 0 : files.length);

    const ready =
      st.hasAttachments &&
      (isVideo ? st.hasVideo || st.loadedCount > 0 : st.enoughImages) &&
      st.attachProgressCount === 0 &&
      !st.uploadingText;
    if (ready) {
      settledTicks++;
      if (settledTicks >= 2) return;
    } else {
      settledTicks = 0;
    }
    await new Promise((r) => setTimeout(r, 1200));
  }
  throw new Error(isVideo ? 'X_VIDEO_UPLOAD_TIMEOUT' : 'X_IMAGE_UPLOAD_TIMEOUT');
}

async function clickComposerCloseAndSave(page, human) {
  const closed = await human.clickWithScroll(
    () =>
      page.evaluate(() => {
        const dialogs = Array.from(document.querySelectorAll('[role="dialog"]'));
        const composeDlg =
          dialogs.find((d) => d.querySelector('[data-testid="tweetTextarea_0"], [data-testid="tweetButton"]')) ||
          dialogs[0] ||
          document;
        const btn =
          composeDlg.querySelector('[data-testid="app-bar-close"]') ||
          composeDlg.querySelector('button[aria-label="Close"], button[aria-label="关闭"]');
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
      }),
    { kind: 'button', step: 'x_close_composer' },
  );
  if (!closed.ok) throw new Error('X_CLOSE_BUTTON_NOT_FOUND');

  for (let i = 0; i < 15; i++) {
    const confirmBox = await page.evaluate(() => {
      const byTestId = document.querySelector('[data-testid="confirmationSheetConfirm"]');
      if (byTestId) {
        const r = byTestId.getBoundingClientRect();
        if (r.width > 0) return { x: r.left, y: r.top, width: r.width, height: r.height };
      }
      const sheet =
        document.querySelector('[data-testid="confirmationSheetDialog"]') ||
        Array.from(document.querySelectorAll('[role="dialog"]')).slice(-1)[0];
      const byText = Array.from(sheet?.querySelectorAll('button, [role="button"]') || []).find((el) =>
        /^(Save|保存)$/i.test((el.innerText || '').replace(/\s+/g, ' ').trim()),
      );
      if (!byText) return null;
      const r = byText.getBoundingClientRect();
      return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
    });
    if (confirmBox) {
      await human.pause(320, 650, '确认保存草稿');
      await human.clickBox(confirmBox, { kind: 'button' });
      return;
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  throw new Error('X_SAVE_CONFIRM_NOT_FOUND');
}

async function openUnsentDraftsAndOptionallyReopen(page, human, expectedText, shouldReopen) {
  await human.pause(1400, 2400, '等待草稿落库');
  if (!(await page.url()).includes('/unsent/drafts')) {
    await page
      .goto('https://x.com/compose/post/unsent/drafts', { waitUntil: 'domcontentloaded', timeout: 45_000 })
      .catch(() => {});
  }
  const snippet = String(expectedText || '').replace(/\s+/g, ' ').trim().slice(0, 24);

  let summary = null;
  const start = Date.now();
  while (Date.now() - start < 15_000) {
    summary = await page.evaluate((snip) => {
      const dlg = document.querySelector('[role="dialog"]');
      const root = dlg || document.body;
      const hasEmptyState = Boolean(root?.querySelector('[data-testid="emptyState"]'));
      const dialogText = (root?.innerText || '').replace(/\s+/g, ' ').trim();
      const rowEls = Array.from(
        (dlg || document).querySelectorAll('[data-testid="unsentTweet"], [role="listitem"], [role="button"], button'),
      ).filter((el) => {
        if (el.closest('[role="tablist"]')) return false;
        const tid = el.getAttribute('data-testid') || '';
        if (['app-bar-back', 'app-bar-close', 'unsentButton'].includes(tid)) return false;
        const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
        if (!t && !el.querySelector('img, video, svg')) return false;
        if (/^(Edit|Done|Delete|Select all|Deselect all|编辑|完成|删除|全选|取消全选)$/i.test(t)) return false;
        const r = el.getBoundingClientRect();
        return r.width > 120 && r.height >= 36;
      });
      const hit = rowEls.find((el) => snip && (el.innerText || '').includes(snip)) || rowEls[0] || null;
      const hr = hit ? hit.getBoundingClientRect() : null;
      return {
        url: location.href,
        hasDialog: Boolean(dlg),
        hasEmptyState,
        draftCount: rowEls.length,
        snippetMatched: Boolean(snip && dialogText.includes(snip)),
        firstRowBox: hr && hr.width > 0 ? { x: hr.left, y: hr.top, width: hr.width, height: hr.height } : null,
      };
    }, snippet);
    if (summary.hasDialog && !summary.hasEmptyState && (summary.draftCount > 0 || summary.snippetMatched)) {
      break;
    }
    await new Promise((r) => setTimeout(r, 700));
  }

  let reopened = false;
  if (shouldReopen && summary?.firstRowBox) {
    await human.pause(450, 800, '重新打开刚存X草稿');
    await human.clickBox(summary.firstRowBox, { kind: 'button' });
    await human.pause(1200, 2000, '等待发帖框恢复');
    reopened = await page.evaluate(() =>
      Boolean(document.querySelector('[role="dialog"] [data-testid="tweetTextarea_0"], [data-testid="tweetTextarea_0"]')),
    );
  }
  return { summary, reopened };
}

const spaceCtx = await openPublishTab({
  spaceName: job.spaceName,
  spaceId: job.spaceId,
  profileId: job.profileId,
  platform: 'x',
});
const { task, page, existingLabels } = spaceCtx;
const telemetry = createTelemetryReporter({
  platform: 'x',
  mode,
  spaceId: spaceCtx.spaceId,
  spaceName: spaceCtx.spaceName,
  pageLabel: spaceCtx.pageLabel,
});
const human = createHumanSession(page, { preset: job.humanPreset, telemetry, tag: 'x' });

let handoffForUser = false;

try {
  await page.goto('https://x.com/compose/post', { waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => {});
  await suppressNativeFileDialog(page);
  await human.pause(1500, 2600, 'X发帖页加载');

  const audit = await runRuntimeFingerprintProbe(page, { platform: 'x', profileId: job.profileId });
  telemetry.setFingerprintAudit(audit);
  telemetry.assertSafeToProceed({ allowRisk: job.allowFingerprintRisk, resultFile: job.resultFile });

  const composer = await waitForComposerTextbox(page, 25_000);
  if (composer.authBlocked) {
    console.log('NEED_LOGIN_X', composer.reason);
    handoffForUser = true;
    telemetry.emitReport({ status: 'need_login', url: await page.url(), draftBackedUp: false, resultFile: job.resultFile });
    throw new Error('NEED_LOGIN_X');
  }

  await focusAndInsertPostText(page, human, composer.box, postText);

  if (videoPath) {
    await uploadMediaAndWait(page, human, [videoPath], true);
  } else if (images.length) {
    await uploadMediaAndWait(page, human, images, false);
  }

  await human.pause(700, 1400, '保存草稿前检查');
  await safeShot(page, path.join(shotDir, 'x_before_draft.png'));

  // STRICT SAFETY GATE: NEVER click tweetButton / tweetButtonInline.
  await clickComposerCloseAndSave(page, human);

  const { summary: draftSummary, reopened } = await openUnsentDraftsAndOptionallyReopen(
    page,
    human,
    postText,
    mode === 'ready',
  );
  await safeShot(page, path.join(shotDir, mode === 'ready' ? 'x_ready_open.png' : 'x_after_draft.png'));
  if (!draftSummary || (draftSummary.hasEmptyState && !draftSummary.snippetMatched && draftSummary.draftCount === 0)) {
    throw new Error('X_DRAFT_NOT_FOUND_IN_UNSENT_DRAFTS');
  }

  console.log('X_DRAFT_SAVED', JSON.stringify({ draftCount: draftSummary.draftCount, reopened }));
  console.log('spaceId', task.spaceId);
  telemetry.emitReport({
    status: mode === 'ready' ? (reopened ? 'ready_reopened' : 'ready_draft_list_fallback') : 'draft_saved',
    url: await page.url(),
    draftBackedUp: true,
    resultFile: job.resultFile,
  });
} finally {
  await finalizePublishTab({
    task,
    page,
    keepCurrent: mode === 'ready' || Boolean(job.keepOpen),
    existingLabels,
    handoffForUser,
  });
}
