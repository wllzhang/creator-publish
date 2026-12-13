/**
 * X (Twitter) ready/draft-only adapter via Ego Lite.
 * Supports text posts, up to 4 images, or a single MP4 video.
 *
 * STRICT SAFETY GATE:
 *   Never clicks X's Post/Publish button (`tweetButton` / `tweetButtonInline`).
 *   - Step A: Closes composer -> Save to `/compose/post/unsent/drafts` -> verifies draft persisted.
 *   - Step B (`mode=ready` default): Clicks the uniquely added matching draft in `/unsent/drafts` to reopen
 *     the filled composer and leaves the tab open for user review and final Post click!
 *   - `mode=draft`: Keeps or closes tab per `keepOpen`.
 */
import { xContentMatches, draftUrls, readSavedDraftId, inspectDraftList, uniqueNewDraft } from '../lib/draft_list.mjs';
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
import { muteAndPauseMedia } from '../lib/media_hygiene.mjs';
import {
  calcUploadTimeoutMs,
  isDurationMatch,
  probeVideoMeta,
  validateScheduleForPlatform,
} from '../lib/preflight.mjs';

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
const coverPath =
  (job.cover && fs.existsSync(abs(job.cover).replace(/\//g, path.sep)) && abs(job.cover)) ||
  (job.coverHorizontal && fs.existsSync(abs(job.coverHorizontal).replace(/\//g, path.sep)) && abs(job.coverHorizontal)) ||
  (job.coverVertical && fs.existsSync(abs(job.coverVertical).replace(/\//g, path.sep)) && abs(job.coverVertical)) ||
  null;
const schedCheck = job.scheduleTime ? validateScheduleForPlatform('x', job.scheduleTime, { skipWindowCheck: true }) : null;
const schedule = schedCheck?.schedule || null;
const useMediaStudio = Boolean(videoPath && (job.xStudio === true || coverPath || schedule));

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

/**
 * X Media Studio video pipeline (`https://studio.x.com/library`):
 * - Uploads video via file chooser on 「上传媒体 / Upload media」
 * - Locks exact `media_key` via `/1/library/list.json` (`!tweeted` + filename + duration)
 * - Detects `MetadataUnavailable` (10-bit HEVC + PCM / >25Mbps / tmcd .mov) with clear guidance
 * - Sets media title (<=70) and two-step orientation-matched custom thumbnail (`更改缩略图` -> `a:text-is("上传")`)
 * - Verifies `pbs.twimg.com/media/...` via `/1/library/get.json`
 * - Navigates to `/library/<mediaKey>/compose`, optionally fills tweet text and frontend schedule popover
 * - STRICT SAFETY GATE: NEVER clicks `button.tweetbtn` (「帖子」 or 「完成」)!
 */
async function runXMediaStudioFlow(page, human) {
  await page.goto('https://studio.x.com/library', { waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => {});
  await suppressNativeFileDialog(page);
  await human.pause(2400, 3800, 'X Media Studio加载');

  const audit = await runRuntimeFingerprintProbe(page, { platform: 'x', profileId: job.profileId });
  telemetry.setFingerprintAudit(audit);
  telemetry.assertSafeToProceed({ allowRisk: job.allowFingerprintRisk, resultFile: job.resultFile });

  const pre = await page.evaluate(() => {
    const t = (document.body?.innerText || '').replace(/\s+/g, ' ');
    return {
      url: location.href,
      hasUploadBtn: t.includes('上传媒体') || t.includes('Upload media'),
      needLogin:
        location.href.includes('/login') ||
        location.href.includes('/flow/login') ||
        t.includes('登录 X') ||
        t.includes('Sign in to X'),
    };
  });
  if (pre.needLogin || !pre.hasUploadBtn) {
    console.log('NEED_LOGIN_X_MEDIA_STUDIO', pre.url);
    handoffForUser = true;
    telemetry.emitReport({ status: 'need_login', url: pre.url, draftBackedUp: false, resultFile: job.resultFile });
    throw new Error('NEED_LOGIN_X');
  }

  let videoMeta = null;
  try {
    videoMeta = probeVideoMeta(videoPath);
  } catch {
    videoMeta = { durationSec: 0, sizeBytes: fs.statSync(videoPath.replace(/\//g, path.sep)).size };
  }
  const fileName = path.basename(videoPath);
  const mediaTitle = String(job.title || path.parse(fileName).name).trim().slice(0, 70);

  const uploadBtnBox = await page.evaluate(() => {
    const btn = Array.from(document.querySelectorAll('button')).find(
      (b) => /^(上传媒体|Upload media)$/i.test((b.innerText || '').trim()) && b.getBoundingClientRect().width > 20,
    );
    if (!btn) return null;
    const r = btn.getBoundingClientRect();
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  });
  if (!uploadBtnBox) throw new Error('X_STUDIO_UPLOAD_BUTTON_NOT_FOUND');

  const chooserPromise = page.waitForFileChooser({ timeout: 12_000 });
  await human.clickBox(uploadBtnBox, { kind: 'button' });
  const chooser = await chooserPromise;
  await chooser.setFiles(videoPath);
  console.log('[x-studio] 视频已注入 Media Studio，等待上传处理完成...');
  await human.pause(1800, 2600);
  await muteAndPauseMedia(page);

  const uploadTimeoutMs = Number(job.uploadTimeoutMs || calcUploadTimeoutMs(videoMeta.sizeBytes, 180_000, 600_000));
  const waitStart = Date.now();
  let itemReady = false;
  while (Date.now() - waitStart < uploadTimeoutMs) {
    const st = await page.evaluate((fn) => {
      const t = (document.body?.innerText || '').replace(/\s+/g, ' ');
      const idx = t.indexOf(fn);
      const win = idx >= 0 ? t.slice(Math.max(0, idx - 60), idx + 120) : t.slice(0, 260);
      const uploading = /正在载入|正在上传|正在处理|处理中|Uploading|Processing|\d+%/.test(win);
      return { found: idx >= 0, uploading };
    }, fileName);
    if (st.found && !st.uploading) {
      itemReady = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  if (!itemReady) throw new Error(`X_STUDIO_UPLOAD_TIMEOUT: ${fileName}`);

  // Match exact media_key via /1/library/list.json (!tweeted + filename + duration)
  const apiMatch = await page.evaluate(
    async ({ fn, expDur }) => {
      const csrf = (document.cookie.match(/(?:^|;\s*)ct0=([^;]+)/) || [])[1] || '';
      const uid = (document.cookie.match(/(?:^|;\s*)twid=u%3D(\d+)/) || [])[1] || '';
      const res = await fetch(`/1/library/list.json?user_id=${uid}&count=10`, {
        credentials: 'include',
        headers: {
          'x-csrf-token': csrf,
          'x-twitter-active-user': 'yes',
          'x-twitter-auth-type': 'OAuth2Session',
        },
      });
      if (!res.ok) return { ok: false, status: res.status };
      const parsed = await res.json().catch(() => null);
      const rows = (parsed?.results || []).map((item) => ({
        mediaKey: item?.media_key || null,
        filename: item?.metadata?.filename || item?.metadata?.name || '',
        title: item?.metadata?.title || '',
        tweeted: Boolean(item?.metadata?.tweeted),
        durSec: Number(item?.content?.duration || 0) > 0 ? Number((Number(item.content.duration) / 1000).toFixed(2)) : null,
      }));
      const durOk = (d) => {
        if (!expDur || !d) return true;
        return Math.abs(d - expDur) <= Math.max(4, expDur * 0.1);
      };
      const picked =
        rows.find((r) => r.mediaKey && !r.tweeted && r.filename === fn && durOk(r.durSec)) ||
        rows.find((r) => r.mediaKey && r.filename === fn && durOk(r.durSec)) ||
        rows.find((r) => r.mediaKey && !r.tweeted && durOk(r.durSec) && !r.title) ||
        null;
      return { ok: Boolean(picked), picked };
    },
    { fn: fileName, expDur: Number(videoMeta.durationSec || 0) },
  );

  const mediaKey = apiMatch?.picked?.mediaKey;
  if (!mediaKey) throw new Error(`X_STUDIO_MEDIA_KEY_NOT_FOUND: ${fileName}`);

  await page.goto(`https://studio.x.com/library/${mediaKey}/edit`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  await human.pause(1800, 2600, '进入媒体详情页');
  await muteAndPauseMedia(page);

  // Fill media title (<=70)
  await human.fillInput(
    () =>
      page.evaluate(() => {
        const inp = document.querySelector('input[name="media.metadata.title"]');
        if (!inp) return null;
        const r = inp.getBoundingClientRect();
        return r.width > 20 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
      }),
    mediaTitle,
    { clearFirst: true, step: 'x_studio_media_title' },
  );
  await human.pressKey('Tab');
  await human.pause(450, 750);

  // Check for MetadataUnavailable before attempting custom thumbnail
  const preStatus = await page.evaluate(async (mk) => {
    try {
      const csrf = (document.cookie.match(/(?:^|;\s*)ct0=([^;]+)/) || [])[1] || '';
      const uid = (document.cookie.match(/(?:^|;\s*)twid=u%3D(\d+)/) || [])[1] || '';
      const res = await fetch(`/1/library/get.json?user_id=${uid}&media_key=${mk}`, {
        credentials: 'include',
        headers: { 'x-csrf-token': csrf, 'x-twitter-active-user': 'yes', 'x-twitter-auth-type': 'OAuth2Session' },
      });
      if (!res.ok) return null;
      const j = await res.json();
      return { statusCode: j?.result?.status?.code || null, hasContent: Boolean(j?.result?.content) };
    } catch {
      return null;
    }
  }, mediaKey);

  if (preStatus?.statusCode === 'MetadataUnavailable' && !preStatus.hasContent) {
    throw new Error(
      `X_STUDIO_METADATA_UNAVAILABLE (mediaKey=${mediaKey}): 建议仅为 X 用 h264_nvenc(yuv420p/bt709, -maxrate 20M) + AAC-LC + -dn -write_tmcd 0 + -movflags +faststart 转标准 MP4 重传`,
    );
  }

  // Two-step custom thumbnail upload: 「更改缩略图」 -> waitForFileChooser + 「上传」 link
  if (coverPath) {
    const openThumb = await human.clickWithScroll(
      () =>
        page.evaluate(() => {
          const btn = Array.from(document.querySelectorAll('button')).find(
            (b) => /更改缩略图|Change thumbnail/i.test((b.innerText || '').trim()) && b.getBoundingClientRect().width > 20,
          );
          if (!btn) return null;
          const r = btn.getBoundingClientRect();
          return { x: r.left, y: r.top, width: r.width, height: r.height };
        }),
      { kind: 'button', step: 'x_studio_open_thumb' },
    );
    if (openThumb.ok) {
      await human.pause(900, 1400);
      const uploadLinkBox = await page.evaluate(() => {
        const a = Array.from(document.querySelectorAll('a, button')).find(
          (el) => /^(上传|Upload)$/i.test((el.innerText || '').trim()) && el.getBoundingClientRect().width > 12,
        );
        if (!a) return null;
        const r = a.getBoundingClientRect();
        return { x: r.left, y: r.top, width: r.width, height: r.height };
      });
      if (uploadLinkBox) {
        const thumbChooserPromise = page.waitForFileChooser({ timeout: 10_000 });
        await human.clickBox(uploadLinkBox, { kind: 'button' });
        const thumbChooser = await thumbChooserPromise;
        await thumbChooser.setFiles(coverPath);
        await human.pause(4500, 5800, '等待自定义缩略图上传落盘');
      }
    }
  }

  // Click 「保存 / Save」 if enabled on edit page
  await human.clickWithScroll(
    () =>
      page.evaluate(() => {
        const btn = Array.from(document.querySelectorAll('button')).find(
          (b) => /^(保存|Save)$/i.test((b.innerText || '').trim()) && !b.disabled && b.getBoundingClientRect().height > 0,
        );
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        return { x: r.left, y: r.top, width: r.width, height: r.height };
      }),
    { kind: 'button', step: 'x_studio_save_meta' },
  );
  await human.pause(2000, 2800);

  // Verify persisted metadata & thumbnail via /1/library/get.json
  const apiVerify = await page.evaluate(async (mk) => {
    const csrf = (document.cookie.match(/(?:^|;\s*)ct0=([^;]+)/) || [])[1] || '';
    const uid = (document.cookie.match(/(?:^|;\s*)twid=u%3D(\d+)/) || [])[1] || '';
    const res = await fetch(`/1/library/get.json?user_id=${uid}&media_key=${mk}`, {
      credentials: 'include',
      headers: { 'x-csrf-token': csrf, 'x-twitter-active-user': 'yes', 'x-twitter-auth-type': 'OAuth2Session' },
    });
    const text = await res.text();
    const parsed = (() => { try { return JSON.parse(text); } catch { return null; } })();
    const meta = parsed?.result?.metadata || parsed?.metadata || null;
    const content = parsed?.result?.content || parsed?.content || null;
    const durMs = Number(content?.duration || 0);
    return {
      status: res.status,
      title: meta?.title || null,
      durSec: durMs > 0 ? Number((durMs / 1000).toFixed(2)) : null,
      hasCustomThumb: /https:\/\/pbs\.twimg\.com\/media\//.test(text),
    };
  }, mediaKey);
  if (apiVerify?.durSec && videoMeta.durationSec && !isDurationMatch(apiVerify.durSec, videoMeta.durationSec)) {
    throw new Error(`X_STUDIO_DURATION_MISMATCH: actual=${apiVerify.durSec}s expected=${videoMeta.durationSec}s`);
  }

  // Open compose page `/library/<mediaKey>/compose` (NEVER click button.tweetbtn!)
  const composeUrl = `https://studio.x.com/library/${mediaKey}/compose`;
  await page.goto(composeUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  await human.pause(2000, 3000, '进入X Media Studio撰写页');
  await muteAndPauseMedia(page);

  if (job.body) {
    await human.fillInput(
      () =>
        page.evaluate(() => {
          const ta = document.querySelector('textarea');
          if (!ta) return null;
          const r = ta.getBoundingClientRect();
          return r.width > 40 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
        }),
      postText,
      { clearFirst: false, step: 'x_studio_tweet_text' },
    );
    await human.pause(400, 700);
  }

  // Optional schedule popover prefill (12h AM/PM); clicks ONLY popover 「保存」 next to 「清除」, NEVER button.tweetbtn!
  if (schedule) {
    const openedSched = await human.clickWithScroll(
      () =>
        page.evaluate(() => {
          const btn =
            document.querySelector('button.iOWTLxsI') ||
            Array.from(document.querySelectorAll('button')).find(
              (b) => /定时发送排期|Schedule/i.test((b.innerText || '').trim()) && b.getBoundingClientRect().width > 20,
            );
          if (!btn) return null;
          const r = btn.getBoundingClientRect();
          return { x: r.left, y: r.top, width: r.width, height: r.height };
        }),
      { kind: 'button', step: 'x_studio_open_schedule' },
    );
    if (openedSched.ok) {
      await human.pause(600, 950);
      await page.evaluate(
        ({ targetYear, targetMonthIdx }) => {
          const picker = document.querySelector('.DatePicker');
          if (!picker) return;
          const sels = Array.from(picker.querySelectorAll('select'));
          const yearSel = sels.find((s) => Array.from(s.options).some((o) => o.value === String(targetYear)));
          if (yearSel && yearSel.value !== String(targetYear)) {
            yearSel.value = String(targetYear);
            yearSel.dispatchEvent(new Event('change', { bubbles: true }));
          }
          const monthSel = sels.find((s) => s !== yearSel && Array.from(s.options).some((o) => o.value === String(targetMonthIdx)));
          if (monthSel && monthSel.value !== String(targetMonthIdx)) {
            monthSel.value = String(targetMonthIdx);
            monthSel.dispatchEvent(new Event('change', { bubbles: true }));
          }
        },
        { targetYear: schedule.year, targetMonthIdx: schedule.month - 1 },
      );
      await human.pause(350, 550);
      await human.clickWithScroll(
        () =>
          page.evaluate((targetDay) => {
            const body = document.querySelector('.Calendar-body');
            if (!body) return null;
            const cell = Array.from(body.querySelectorAll('td, button')).find((el) => {
              if ((el.innerText || '').trim() !== String(targetDay)) return false;
              const cls = `${el.className || ''} ${el.parentElement?.className || ''}`;
              return !el.disabled && !/disabled|outside|adjacent|other/i.test(cls);
            });
            if (!cell) return null;
            const r = cell.getBoundingClientRect();
            return r.width > 10 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
          }, schedule.day),
        { kind: 'button', step: 'x_studio_pick_day' },
      );
      await human.pause(350, 550);
      await human.fillInput(
        () =>
          page.evaluate(() => {
            const inp = document.querySelector('input.KwmPsjZt, .DatePicker input[type="text"]');
            if (!inp) return null;
            const r = inp.getBoundingClientRect();
            return r.width > 20 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
          }),
        schedule.time12,
        { clearFirst: true, step: 'x_studio_schedule_time12' },
      );
      await human.pressKey('Enter');
      await human.pause(450, 700);
      // Strictly click ONLY popover internal 「保存」 adjacent to 「清除」 (0 network submit, NEVER button.tweetbtn!)
      await human.clickWithScroll(
        () =>
          page.evaluate(() => {
            const btn = Array.from(document.querySelectorAll('button')).find(
              (b) =>
                !b.classList.contains('tweetbtn') &&
                /^(保存|Save)$/i.test((b.innerText || '').trim()) &&
                /清除|Clear/i.test(b.parentElement?.innerText || '') &&
                !b.disabled,
            );
            if (!btn) return null;
            const r = btn.getBoundingClientRect();
            return r.width > 16 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
          }),
        { kind: 'button', step: 'x_studio_save_schedule_popover' },
      );
      await human.pause(550, 850);
    }
  }

  await safeShot(page, path.join(shotDir, 'x_studio_ready_open.png'));
  console.log('X_MEDIA_STUDIO_READY_OPEN:', JSON.stringify({ mediaKey, hasCustomThumb: apiVerify?.hasCustomThumb }));
  telemetry.emitReport({
    status: 'ready_open',
    url: await page.url(),
    draftBackedUp: false,
    resultFile: job.resultFile,
    extra: { mediaKey, mediaStudio: true, hasCustomThumb: Boolean(apiVerify?.hasCustomThumb) },
  });
}

const spaceCtx = await openPublishTab({
  spaceName: job.spaceName,
  spaceId: job.spaceId,
  profileId: job.profileId,
  platform: 'x',
});
const { task, page, existingLabels } = spaceCtx;
const telemetry = createTelemetryReporter({
  runId: job.runId,
  profileId: job.profileId,
  platform: 'x',
  mode,
  spaceId: spaceCtx.spaceId,
  spaceName: spaceCtx.spaceName,
  pageLabel: spaceCtx.pageLabel,
});
const human = createHumanSession(page, { preset: job.humanPreset, telemetry, tag: 'x' });

let handoffForUser = false;

try {
  if (useMediaStudio) {
    await runXMediaStudioFlow(page, human);
  } else {
  const before = await inspectDraftList(page, 'x');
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

  const expected = postText.replace(/\s+/g, ' ').trim();
  const savedId = await readSavedDraftId(page);
  const after = await inspectDraftList(page, 'x');
  const target = uniqueNewDraft(before, after, [expected.slice(0, 24)], savedId);
  let reopened = false;
  if (mode === 'ready' && target) {
    const click = await human.clickWithScroll(async () => {
      const rows = await inspectDraftList(page, 'x', { navigate: false });
      const current = uniqueNewDraft(before, rows, [expected.slice(0, 24)], savedId);
      return current && current.id === target.id && current.text === target.text ? current.row : null;
    }, { kind: 'button', step: 'x_reopen_draft' });
    await human.pause(1200, 2000, '等待发帖框恢复');
    reopened = click.ok && await page.evaluate(xContentMatches, {text: expected, video: Boolean(videoPath), imageCount: images.length});
    if (!reopened) await page.goto(draftUrls.x);
  }
  const verified = mode === 'ready' ? reopened : Boolean(target);
  handoffForUser = !verified;
  await safeShot(page, path.join(shotDir, reopened ? 'x_ready_open.png' : 'x_after_draft.png'));
  telemetry.emitReport({
    status: verified ? (reopened ? 'ready_reopened' : 'draft_saved') : 'draft_unconfirmed',
    url: await page.url(),
    draftBackedUp: verified,
    resultFile: job.resultFile,
  });
  if (!verified) throw new Error('X_DRAFT_UNCONFIRMED');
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
