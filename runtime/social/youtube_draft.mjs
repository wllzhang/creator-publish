/**
 * YouTube Studio ready/draft-only adapter via Ego Lite.
 * - Uploads video, fills title/description/#tags, optional thumbnail, audience Not-Made-For-Kids,
 *   optional AI disclosure & Tags, and waits until YouTube Studio auto-saves as Draft.
 * - `mode=ready` (default): Leaves the auto-saved Draft upload dialog open for user review & manual Publish.
 * - `mode=draft`: Closes dialog (draft-only, NEVER clicking Next/Publish) and verifies in Content list.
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

function sanitizeYouTubeText(raw) {
  return String(raw || '')
    .replace(/->/g, '→')
    .replace(/<-/g, '←')
    .replace(/</g, '‹')
    .replace(/>/g, '›');
}

function clampTitle(raw, maxLen = 100) {
  const s = sanitizeYouTubeText(raw).trim();
  if (s.length <= maxLen) return s;
  let cut = s.slice(0, maxLen);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut.trimEnd();
}

function buildDescription(body, topics) {
  const cleanBody = body ? sanitizeYouTubeText(body).trim() : '';
  const lowerBody = cleanBody.toLowerCase();
  const hashtags = [];
  for (const t of topics) {
    const cleanTag = sanitizeYouTubeText(String(t || '').replace(/^#/, '').replace(/\s+/g, '')).trim();
    if (!cleanTag) continue;
    const hash = `#${cleanTag}`;
    if (!lowerBody.includes(hash.toLowerCase())) hashtags.push(hash);
  }
  const parts = [];
  if (cleanBody) parts.push(cleanBody);
  if (hashtags.length) parts.push(hashtags.join(' '));
  return parts.join('\n\n').slice(0, 5000);
}

const { job } = loadJob();
const mode = job.mode || 'ready';
if (mode === 'submit') {
  throw new Error('YOUTUBE_SUBMIT_FORBIDDEN_DRAFT_ONLY');
}

const videoPath = abs(job.video);
const rawTitle = String(job.title || '').trim();
if (!videoPath || !rawTitle) throw new Error('job 需要 video + title');
if (!fs.existsSync(videoPath.replace(/\//g, path.sep))) {
  throw new Error(`视频文件不存在: ${videoPath}`);
}

const title = clampTitle(rawTitle, 100);
const topics = normalizeTopics(job.topics);
const description = buildDescription(job.body, topics);
const coverPath = job.cover ? abs(job.cover) : null;
const aiGenerated = job.aiGenerated === true;
const shotDir = resolveShotDir(job);

async function checkStudioAuthAndShell(page) {
  return page.evaluate(() => {
    const href = location.href || '';
    const origin = location.origin || 'https://studio.youtube.com';
    const host = location.hostname || '';
    const mChan = href.match(/\/channel\/(UC[\w-]+|[^/?#]+)/);
    let channelId = mChan ? mChan[1] : null;
    if (!channelId) {
      const link = document.querySelector('a[href*="/channel/"]');
      const lm = link?.getAttribute('href')?.match(/\/channel\/(UC[\w-]+|[^/?#]+)/);
      if (lm) channelId = lm[1];
    }
    const bodyText = (document.body?.innerText || '').slice(0, 2500);
    const isGoogleAuth =
      /accounts\.google\.com/i.test(host) ||
      /ServiceLogin|signin\/v2|identifier|challenge\/|accounts\/Login/i.test(href);
    const hasCaptcha = Boolean(
      document.querySelector('iframe[src*="recaptcha"], #captchaimg, [id*="captcha"], [class*="captcha"]'),
    );
    const hasStudioShell = Boolean(
      document.querySelector('ytcp-app, ytcp-header, button[aria-label="Create"], #upload-icon, #upload-button, ytcp-uploads-dialog'),
    );
    const hasSignInCta =
      !hasStudioShell &&
      /(?:Sign in|Use your Google Account|Verify it['’]s you|登录|验证您的身份)/i.test(bodyText);
    return { href, origin, channelId, needLogin: isGoogleAuth || hasCaptcha || hasSignInCta, hasStudioShell };
  });
}

async function waitForStudioReady(page, human) {
  const deadline = Date.now() + 25_000;
  let lastState = null;
  while (Date.now() < deadline) {
    lastState = await checkStudioAuthAndShell(page);
    if (lastState.needLogin) return lastState;
    if (lastState.hasStudioShell && /studio\.youtube\.com/i.test(lastState.href)) return lastState;
    await human.pause(650, 1050);
  }
  return lastState;
}

async function openUploadDialogAndSelectVideo(page, human, studioInfo) {
  const hasUploadInput = () =>
    page.evaluate(() =>
      Boolean(
        document.querySelector('ytcp-uploads-dialog input[type="file"], input[type="file"][name="Filedata"], input[type="file"][accept*="video"]'),
      ),
    );

  if (!(await hasUploadInput())) {
    const createClicked = await human.clickWithScroll(
      () =>
        page.evaluate(() => {
          const candidates = [...document.querySelectorAll('button[aria-label="Create"], button[aria-label="创建"], ytcp-button')];
          const hit = candidates.find((el) => {
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return false;
            const lbl = (el.getAttribute('aria-label') || '').trim();
            const txt = (el.innerText || '').replace(/\s+/g, ' ').trim();
            return /^(Create|创建)$/i.test(lbl) || /^(Create|创建)$/i.test(txt);
          });
          if (!hit) return null;
          const r = hit.getBoundingClientRect();
          return { x: r.left, y: r.top, width: r.width, height: r.height };
        }),
      { kind: 'button', step: 'yt_click_create' },
    );
    if (createClicked.ok) {
      await human.pause(650, 1150, '点击Create菜单');
      await human.clickWithScroll(
        () =>
          page.evaluate(() => {
            const direct = document.querySelector('#text-item-0');
            const candidates = [
              ...(direct ? [direct] : []),
              ...document.querySelectorAll('tp-yt-paper-item, ytcp-text-menu tp-yt-paper-item, [role="menuitem"]'),
            ];
            const hit = candidates.find((el) => {
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0 && (el.id === 'text-item-0' || /Upload videos|上传视频/i.test(el.innerText || ''));
            });
            if (!hit) return null;
            const r = hit.getBoundingClientRect();
            return { x: r.left, y: r.top, width: r.width, height: r.height };
          }),
        { kind: 'button', step: 'yt_click_upload_menu' },
      );
      await human.pause(950, 1600, '点击Upload videos菜单项');
    }
  }

  if (!(await hasUploadInput())) {
    const origin = studioInfo?.origin || 'https://studio.youtube.com';
    const uploadUrl = studioInfo?.channelId
      ? `${origin}/channel/${studioInfo.channelId}/videos/upload?d=ud`
      : `${origin}/?d=ud`;
    await page.goto(uploadUrl, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    await suppressNativeFileDialog(page);
    await human.pause(1400, 2200);
  }

  await human.attachFiles({
    files: videoPath,
    readOnlyInputSelectors: [
      'ytcp-uploads-dialog input[type="file"][name="Filedata"]',
      'ytcp-uploads-dialog input[type="file"]',
      'input[type="file"][name="Filedata"]',
      'input[type="file"][accept*="video"]',
    ],
    getUploadTriggerBox: () =>
      page.evaluate(() => {
        const deepAll = (root, sel) => {
          const out = [];
          const walk = (n) => {
            if (!n || typeof n.querySelectorAll !== 'function') return;
            for (const el of n.querySelectorAll(sel)) out.push(el);
            for (const el of n.querySelectorAll('*')) if (el.shadowRoot) walk(el.shadowRoot);
          };
          walk(root);
          return out;
        };
        const btn = deepAll(document, '#select-files-button, button[aria-label="Select files"], button[aria-label="选择文件"]').find(
          (el) => el.getBoundingClientRect().width > 0,
        );
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        return { x: r.left, y: r.top, width: r.width, height: r.height };
      }),
    step: 'yt_upload_video',
  });
  console.log('[yt] video file attached:', path.basename(videoPath));
}

async function waitForDetailsForm(page, human) {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    const ready = await page.evaluate(() => {
      const deepAll = (root, sel) => {
        const out = [];
        const walk = (n) => {
          if (!n || typeof n.querySelectorAll !== 'function') return;
          for (const el of n.querySelectorAll(sel)) out.push(el);
          for (const el of n.querySelectorAll('*')) if (el.shadowRoot) walk(el.shadowRoot);
        };
        walk(root);
        return out;
      };
      return deepAll(document, '#title-textarea, #textbox[contenteditable="true"]').some(
        (el) => el.getBoundingClientRect().width > 0,
      );
    });
    if (ready) {
      await human.pause(1400, 2200, 'Details表单就绪');
      return;
    }
    await human.pause(700, 1100);
  }
  throw new Error('YOUTUBE_DETAILS_STEP_TIMEOUT');
}

function getEditableBoxFn(page, kind) {
  return () =>
    page.evaluate((targetKind) => {
      const deepAll = (root, sel) => {
        const out = [];
        const walk = (n) => {
          if (!n || typeof n.querySelectorAll !== 'function') return;
          for (const el of n.querySelectorAll(sel)) out.push(el);
          for (const el of n.querySelectorAll('*')) if (el.shadowRoot) walk(el.shadowRoot);
        };
        walk(root);
        return out;
      };
      const isVis = (el) => {
        const r = el?.getBoundingClientRect();
        return Boolean(r && r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden');
      };
      const container = deepAll(document, targetKind === 'title' ? '#title-textarea' : '#description-textarea').find(isVis);
      let box = container ? deepAll(container, '#textbox, [contenteditable="true"]').find(isVis) : null;
      if (!box) {
        const dlg = document.querySelector('ytcp-uploads-dialog') || document;
        const all = deepAll(dlg, 'ytcp-social-suggestions-textbox #textbox, #textbox[contenteditable="true"]').filter(isVis);
        box = targetKind === 'title' ? all[0] : all[1];
      }
      if (!box) return null;
      const r = box.getBoundingClientRect();
      return { x: r.left, y: r.top, width: r.width, height: r.height };
    }, kind);
}

async function selectRadioDeep(page, human, { exactNames, textRegex, sectionRegex, excludeRegex, step }) {
  const getRadioBox = () =>
    page.evaluate(
      ({ names, textPat, secPat, excPat }) => {
        const deepAll = (root, sel) => {
          const out = [];
          const walk = (n) => {
            if (!n || typeof n.querySelectorAll !== 'function') return;
            for (const el of n.querySelectorAll(sel)) out.push(el);
            for (const el of n.querySelectorAll('*')) if (el.shadowRoot) walk(el.shadowRoot);
          };
          walk(root);
          return out;
        };
        const isVis = (el) => {
          const r = el?.getBoundingClientRect();
          return Boolean(r && r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden');
        };
        const tRe = textPat ? new RegExp(textPat, 'i') : null;
        const sRe = secPat ? new RegExp(secPat, 'i') : null;
        const eRe = excPat ? new RegExp(excPat, 'i') : null;

        let hit = null;
        for (const name of names) {
          hit = deepAll(document, `tp-yt-paper-radio-button[name="${name}"], [role="radio"][name="${name}"]`).find(isVis);
          if (hit) break;
        }
        if (!hit && tRe) {
          hit = deepAll(document, 'tp-yt-paper-radio-button, [role="radio"]').find((el) => {
            if (!isVis(el)) return false;
            const n = el.getAttribute('name') || '';
            if (eRe && eRe.test(n)) return false;
            const lbl = (el.innerText || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
            if (!tRe.test(lbl)) return false;
            if (!sRe) return true;
            const hostText = (el.closest('ytcp-video-audience-picker, ytcp-form-input-container, section, div')?.innerText || '').slice(0, 600);
            return sRe.test(hostText);
          });
        }
        if (!hit) return null;
        const checked = hit.hasAttribute('checked') || hit.getAttribute('aria-checked') === 'true';
        const r = hit.getBoundingClientRect();
        return { checked, x: r.left, y: r.top, width: Math.min(48, r.width), height: r.height };
      },
      {
        names: exactNames,
        textPat: textRegex?.source || null,
        secPat: sectionRegex?.source || null,
        excPat: excludeRegex?.source || null,
      },
    );

  const cur = await getRadioBox();
  if (!cur) return { ok: false };
  if (cur.checked) return { ok: true, already: true };
  return human.clickWithScroll(getRadioBox, { kind: 'button', step });
}

async function waitForUploadAndDraftSave(page, human) {
  const timeoutMs = Number(job.uploadTimeoutMs || process.env.YOUTUBE_UPLOAD_TIMEOUT_MS || 90_000);
  const start = Date.now();
  let lastSnapshot = {};
  while (Date.now() - start < timeoutMs) {
    const st = await page.evaluate(() => {
      const deepAll = (root, sel) => {
        const out = [];
        const walk = (n) => {
          if (!n || typeof n.querySelectorAll !== 'function') return;
          for (const el of n.querySelectorAll(sel)) out.push(el);
          for (const el of n.querySelectorAll('*')) if (el.shadowRoot) walk(el.shadowRoot);
        };
        walk(root);
        return out;
      };
      const dlg = document.querySelector('ytcp-uploads-dialog');
      if (!dlg) return { hasDialog: false };
      const headerTxt = deepAll(dlg, '.header, .header #title, [class*="saving"]')
        .filter((el) => !el.closest('#scrollable-content'))
        .map((el) => (el.innerText || '').replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .join(' | ');
      const statusTxt = deepAll(dlg, 'ytcp-video-upload-progress, #progress-status-text, .progress-label, .footer .status-container')
        .map((el) => (el.innerText || '').replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .join(' | ');
      const isUploading = /(?:uploading|正在上传)[^\n%]*\b([0-9]|[1-9][0-9])%/i.test(statusTxt) && !/100%|complete|上传完毕|上传完成/i.test(statusTxt);
      const uploadDone = /upload complete|100%|上传完毕|上传完成|processing|正在处理|checks|检查/i.test(statusTxt);
      const savedAsDraft = /saved as (?:draft|private)|draft saved|已保存为草稿|已保存为私享/i.test(headerTxt);
      return { hasDialog: true, isUploading, uploadDone, savedAsDraft, headerTxt: headerTxt.slice(0, 120), progressTxt: statusTxt.slice(0, 120) };
    });
    lastSnapshot = st;
    if (!st.hasDialog) break;
    if (!st.isUploading && (st.savedAsDraft || (st.uploadDone && Date.now() - start >= 6000))) {
      return st;
    }
    await human.pause(1600, 2300);
  }
  return lastSnapshot;
}

const spaceCtx = await openPublishTab({
  spaceName: job.spaceName,
  spaceId: job.spaceId,
  profileId: job.profileId,
  platform: 'youtube',
});
const { task, page, existingLabels } = spaceCtx;
const telemetry = createTelemetryReporter({
  runId: job.runId,
  profileId: job.profileId,
  platform: 'youtube',
  mode,
  spaceId: spaceCtx.spaceId,
  spaceName: spaceCtx.spaceName,
  pageLabel: spaceCtx.pageLabel,
});
const human = createHumanSession(page, { preset: job.humanPreset, telemetry, tag: 'yt' });

let handoffForUser = false;

try {
  await page.goto('https://studio.youtube.com', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  await suppressNativeFileDialog(page);
  await human.pause(2400, 4000, 'Studio页加载');

  const audit = await runRuntimeFingerprintProbe(page, { platform: 'youtube', profileId: job.profileId });
  telemetry.setFingerprintAudit(audit);
  telemetry.assertSafeToProceed({ allowRisk: job.allowFingerprintRisk, resultFile: job.resultFile });

  const studioInfo = await waitForStudioReady(page, human);
  if (studioInfo?.needLogin) {
    console.log('NEED_LOGIN_YOUTUBE');
    handoffForUser = true;
    telemetry.emitReport({ status: 'need_login', url: studioInfo.href || (await page.url()), draftBackedUp: false, resultFile: job.resultFile });
    throw new Error('NEED_LOGIN_YOUTUBE');
  }

  await openUploadDialogAndSelectVideo(page, human, studioInfo);
  await waitForDetailsForm(page, human);

  await human.fillRichText(getEditableBoxFn(page, 'title'), title, { clearFirst: true, step: 'yt_fill_title' });
  await human.pause(650, 1150, '标题填写后');

  if (description) {
    await human.fillRichText(getEditableBoxFn(page, 'description'), description, { clearFirst: true, step: 'yt_fill_desc' });
    await human.pause(650, 1150, '简介填写后');
  }

  if (coverPath && fs.existsSync(coverPath.replace(/\//g, path.sep))) {
    await human.attachFiles({
      files: coverPath,
      readOnlyInputSelectors: [
        'ytcp-thumbnail-uploader #file-loader',
        'ytcp-thumbnail-uploader input[type="file"]',
        'ytcp-uploads-dialog input[type="file"][accept*="image"]',
      ],
      step: 'yt_upload_thumbnail',
    }).catch((e) => console.warn('[yt] thumbnail optional skip:', e?.message || e));
    await human.pause(1400, 2400, '封面上传后');
  }

  await selectRadioDeep(page, human, {
    exactNames: ['VIDEO_MADE_FOR_KIDS_NOT_MFK', 'NOT_MADE_FOR_KIDS'],
    textRegex: /No,\s*it['’]?s not made for kids|不是，内容不是面向儿童的|不是面向儿童/i,
    sectionRegex: /Audience|Made for kids|观众|面向儿童/i,
    excludeRegex: /^VIDEO_MADE_FOR_KIDS_MFK$/i,
    step: 'yt_not_for_kids',
  });
  await human.pause(550, 950);

  if (aiGenerated || topics.length > 0) {
    await human.clickWithScroll(
      () =>
        page.evaluate(() => {
          const deepAll = (root, sel) => {
            const out = [];
            const walk = (n) => {
              if (!n || typeof n.querySelectorAll !== 'function') return;
              for (const el of n.querySelectorAll(sel)) out.push(el);
              for (const el of n.querySelectorAll('*')) if (el.shadowRoot) walk(el.shadowRoot);
            };
            walk(root);
            return out;
          };
          const details = deepAll(document, 'ytcp-uploads-details')[0] || document;
          const toggle =
            deepAll(details, '#toggle-button').find((el) => el.getBoundingClientRect().width > 0 && !/Show less|收起/i.test(el.innerText || '')) ||
            deepAll(details, 'ytcp-button, button').find((el) => /^(Show more|显示更多|展开更多)$/i.test((el.innerText || '').trim()));
          if (!toggle) return null;
          const r = toggle.getBoundingClientRect();
          return { x: r.left, y: r.top, width: r.width, height: r.height };
        }),
      { kind: 'button', step: 'yt_show_more' },
    );
    await human.pause(750, 1300, '展开Show more');

    if (aiGenerated) {
      await selectRadioDeep(page, human, {
        exactNames: ['VIDEO_ALTERED_CONTENT_YES'],
        textRegex: /^(Yes|是)\b/i,
        sectionRegex: /Altered content|altered or synthetic|经过修改|合成/i,
        excludeRegex: /KIDS|MFK|NO/i,
        step: 'yt_ai_declared',
      });
      await human.pause(450, 850);
    }

    for (const rawTag of topics.slice(0, 10)) {
      const tag = String(rawTag || '').replace(/,/g, '').trim();
      if (!tag) continue;
      const clicked = await human.clickWithScroll(
        () =>
          page.evaluate(() => {
            const deepAll = (root, sel) => {
              const out = [];
              const walk = (n) => {
                if (!n || typeof n.querySelectorAll !== 'function') return;
                for (const el of n.querySelectorAll(sel)) out.push(el);
                for (const el of n.querySelectorAll('*')) if (el.shadowRoot) walk(el.shadowRoot);
              };
              walk(root);
              return out;
            };
            const container = deepAll(document, '#tags-container')[0];
            if (!container) return null;
            const inp = deepAll(container, 'input#text-input, input[type="text"], input:not([type])').find(
              (el) => el.getBoundingClientRect().width > 0,
            );
            if (!inp) return null;
            const r = inp.getBoundingClientRect();
            return { x: r.left, y: r.top, width: r.width, height: r.height };
          }),
        { kind: 'input', step: 'yt_tag_input' },
      );
      if (!clicked.ok) break;
      await human.insertText(tag);
      await human.pressKey('Enter');
      await human.pause(320, 580, `标签 ${tag}`);
    }
  }

  const uploadStatus = await waitForUploadAndDraftSave(page, human);
  await safeShot(page, `${shotDir}/yt_before_draft.png`);

  // YouTube Studio auto-saves as Draft inside the upload dialog!
  // In `ready` mode, leave the auto-saved Draft dialog open right here for user review & Visibility/Publish.
  if (mode === 'ready') {
    console.log('YOUTUBE_READY_OPEN', JSON.stringify({ savedAsDraft: Boolean(uploadStatus?.savedAsDraft) }));
    console.log('spaceId', task.spaceId);
    telemetry.emitReport({
      status: 'ready_open',
      url: await page.url(),
      draftBackedUp: Boolean(uploadStatus?.savedAsDraft),
      resultFile: job.resultFile,
    });
  } else {
    // Classic draft mode: close dialog (NEVER clicking Next/Publish)
    await human.clickWithScroll(
      () =>
        page.evaluate(() => {
          const dlg = document.querySelector('ytcp-uploads-dialog');
          if (!dlg) return null;
          const btn = dlg.querySelector('#close-button, #ytcp-uploads-dialog-close-button, button[aria-label="Close"], button[aria-label="关闭"]');
          if (!btn) return null;
          const r = btn.getBoundingClientRect();
          return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
        }),
      { kind: 'button', step: 'yt_close_dialog_draft' },
    );
    await human.pause(2000, 3200);
    await safeShot(page, `${shotDir}/yt_after_draft.png`);
    console.log('YOUTUBE_DRAFT_SAVED');
    console.log('spaceId', task.spaceId);
    telemetry.emitReport({
      status: 'draft_saved',
      url: await page.url(),
      draftBackedUp: true,
      resultFile: job.resultFile,
    });
  }
} finally {
  await finalizePublishTab({
    task,
    page,
    keepCurrent: mode === 'ready' || Boolean(job.keepOpen),
    existingLabels,
    handoffForUser,
  });
}
