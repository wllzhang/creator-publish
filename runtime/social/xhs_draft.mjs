/**
 * 小红书发布适配（有真草稿箱平台 · 支持图文 images[] 与视频 video + cover? 双模式 · 无感兼容）：
 * - Step A（通用）：上传媒体 → CloakBrowser 级拟人填标题/正文（零 innerHTML 覆写）/蓝色 tiptap-topic 话题
 *   /原创声明/AI声明/定时 → 拟人点击「暂存离开」安全落库草稿箱。
 * - Step B（mode=ready 默认）：自动进入草稿箱定位刚存草稿 → 拟人点击「编辑」重开笔记发布编辑页
 *   → 校验/补填定时 → 保留发布页移交用户核对并点击「发布」。
 * - mode=draft：存草稿后按 keepOpen 决定关闭或留页。
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadJob, abs } from '../lib/load_job.mjs';
import { createHumanSession } from '../lib/human_ego.mjs';
import {
  openPublishTab,
  finalizePublishTab,
  snapshotSpaceTabs,
  adoptNewTabIfOpened,
} from '../lib/space_manager.mjs';
import { runRuntimeFingerprintProbe, createTelemetryReporter } from '../lib/fingerprint_guard.mjs';
import {
  resolveShotDir,
  safeShot,
  normalizeTopics,
  deriveHotspotKeywords,
  cleanSuggestLabel,
  scoreCandidateMatch,
  parseScheduleTime,
  suppressNativeFileDialog,
} from '../lib/ego_dom.mjs';
import { declareXhsAiGenerated } from '../lib/ai_declare.mjs';
import { muteAndPauseMedia } from '../lib/media_hygiene.mjs';

const { job } = loadJob();
const mode = job.mode || 'ready';
const videoPath = job.video ? abs(job.video) : null;
const coverPath = job.cover ? abs(job.cover) : (job.coverVertical ? abs(job.coverVertical) : null);
const coverCrop = job.coverCrop ? String(job.coverCrop).trim() : null;
let images = (job.images || []).map((p) => abs(p)).filter(Boolean);
const isVideoMode = Boolean(videoPath);
// In graphic mode, if caller passed an explicit --cover not already at images[0], prepend it as the note cover (#1).
if (!isVideoMode && coverPath && fs.existsSync(coverPath.replace(/\//g, path.sep))) {
  const normCover = coverPath.toLowerCase();
  if (!images.length || images[0].toLowerCase() !== normCover) {
    images = [coverPath, ...images.filter((p) => p.toLowerCase() !== normCover)];
  }
}
const aiGenerated = job.aiGenerated === true;
const rawTitle = String(job.title || '').trim();
const descText = String(job.body || '')
  .replace(/<br\s*\/?>/gi, '\n')
  .replace(/<\/p>\s*<p>/gi, '\n\n')
  .replace(/<[^>]+>/g, '')
  .trim();
const topicsList = normalizeTopics(job.topics);
const autoHotspot = job.autoHotspot !== false;
const hotspotKeywords = deriveHotspotKeywords(job);
const shotDir = resolveShotDir(job);
const schedule = parseScheduleTime(job.scheduleTime);

if (!isVideoMode && !images.length) throw new Error('job 需要 images[] 或 video（绝对路径）');
if (isVideoMode && !fs.existsSync(videoPath.replace(/\//g, path.sep))) {
  throw new Error(`视频文件不存在: ${videoPath}`);
}
if (!rawTitle) throw new Error('job 需要 title');

const spaceCtx = await openPublishTab({
  spaceName: job.spaceName,
  spaceId: job.spaceId,
  profileId: job.profileId,
  platform: 'xiaohongshu',
});
const { task, existingLabels } = spaceCtx;
let page = spaceCtx.page;
const telemetry = createTelemetryReporter({
  runId: job.runId,
  profileId: job.profileId,
  platform: 'xiaohongshu',
  mode,
  spaceId: spaceCtx.spaceId,
  spaceName: spaceCtx.spaceName,
  pageLabel: spaceCtx.pageLabel,
});
let human = createHumanSession(page, { preset: job.humanPreset, telemetry, tag: 'xhs' });

let handoffForUser = false;

function truncateWeightedTitle(text, limit = 20) {
  const chars = Array.from(String(text || '').trim());
  const weightOf = (ch) => (ch.codePointAt(0) <= 0x7f ? 0.5 : 1);
  let total = chars.reduce((s, c) => s + weightOf(c), 0);
  if (total <= limit) return chars.join('');
  const compact = chars.join('').replace(/\s*([｜|：:·—-])\s*/g, '$1').replace(/\s+/g, '');
  const compactChars = Array.from(compact);
  total = compactChars.reduce((s, c) => s + weightOf(c), 0);
  if (total <= limit) return compact;
  let acc = 0;
  let out = '';
  for (const ch of compactChars) {
    const w = weightOf(ch);
    if (acc + w > limit) break;
    acc += w;
    out += ch;
  }
  return out;
}

async function dismissPopups() {
  for (let i = 0; i < 4; i++) {
    const res = await human.clickWithScroll(
      () =>
        page.evaluate(() => {
          const btn = Array.from(document.querySelectorAll('button, span, div')).find((el) => {
            if (el.closest('.main-cover-editor-modal, .cover-modal')) return false;
            const dlg = el.closest('.d-modal, [role="dialog"]');
            if (dlg && /原创声明须知|笔记完成原创声明/.test(dlg.innerText || '')) return false;
            const r = el.getBoundingClientRect();
            const t = (el.innerText || '').replace(/\s+/g, '').trim();
            return r.width > 0 && r.height > 0 && el.childElementCount <= 1 && /^(我知道了|知道了)$/.test(t);
          });
          if (!btn) return null;
          const r = btn.getBoundingClientRect();
          return { x: r.left, y: r.top, width: r.width, height: r.height };
        }),
      { kind: 'button', step: 'xhs_dismiss_popup' },
    );
    if (!res.ok) break;
    await human.pause(450, 750);
  }
}

async function uploadVideoAndWait(fileAbs) {
  await human.clickWithScroll(
    () =>
      page.evaluate(() => {
        const els = Array.from(document.querySelectorAll('div, span, button')).filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && el.childElementCount <= 1;
        });
        const vidTab = els.find((el) => (el.innerText || '').trim() === '上传视频');
        if (!vidTab) return null;
        const r = vidTab.getBoundingClientRect();
        return { x: r.left, y: r.top, width: r.width, height: r.height };
      }),
    { kind: 'button', step: 'xhs_select_video_tab' },
  );
  await human.pause(1400, 2300, '确认视频Tab');

  let inputFound = false;
  for (let i = 0; i < 20; i++) {
    inputFound = await page.evaluate(() => document.querySelectorAll('input.upload-input, input[type="file"]').length > 0);
    if (inputFound) break;
    await human.pause(600, 1000);
  }
  if (!inputFound) throw new Error('XHS_VIDEO_INPUT_NOT_FOUND');

  await human.attachFiles({
    files: fileAbs,
    readOnlyInputSelectors: [
      'input.upload-input[accept*="video"]',
      'input[type="file"][accept*="mp4"]',
      'input.upload-input',
      'input[type="file"]',
    ],
    getUploadTriggerBox: () =>
      page.evaluate(() => {
        const btn = Array.from(document.querySelectorAll('button, div')).find((el) =>
          /上传视频|拖拽视频/.test((el.innerText || '').trim()) && el.getBoundingClientRect().width > 60,
        );
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        return { x: r.left, y: r.top, width: r.width, height: r.height };
      }),
    step: 'xhs_upload_video',
  });
  console.log('[xhs] 已注入视频文件，等待上传完成...');

  const timeoutMs = Number(job.uploadTimeoutMs || process.env.XHS_UPLOAD_TIMEOUT_MS || 360_000);
  const startMs = Date.now();
  let settledTicks = 0;
  let stuckZeroTicks = 0;
  let tick = 0;
  let formReady = false;
  while (Date.now() - startMs < timeoutMs) {
    await muteAndPauseMedia(page);
    const st = await page.evaluate(() => {
      const titleInp = document.querySelector('input[placeholder*="填写标题"]');
      const body = (document.body?.innerText || '').replace(/\s+/g, ' ');
      const idx = body.indexOf('视频文件');
      const vidSec = idx >= 0 ? body.slice(idx, idx + 240) : body.slice(0, 280);
      const hasEmptyPrompt = body.includes('暂未上传视频') || body.includes('拖拽或点击上传');
      const uploading =
        /正在上传|上传中|取消上传|转码中|解析中|视频处理中|已上传\s*\d+%/.test(vidSec) ||
        body.includes('取消上传') ||
        /正在上传|上传中|转码中|解析中|视频处理中/.test(body);
      const hasDoneSignal =
        /重新上传|替换视频|上传成功|检测为高清视频|高清视频/.test(vidSec) ||
        body.includes('检测为高清视频') ||
        body.includes('替换视频');
      const validVideo = Array.from(document.querySelectorAll('video')).some(
        (v) => Number.isFinite(v.duration) && v.duration > 0.5,
      );
      const stuckZero = /\b0%/.test(vidSec) || hasEmptyPrompt;
      return { hasTitle: !!titleInp, hasEmptyPrompt, uploading, hasDoneSignal, validVideo, stuckZero };
    });
    if (tick % 4 === 0 || (st.hasTitle && !st.uploading && (st.hasDoneSignal || st.validVideo))) {
      console.log('[xhs] upload wait', Math.round((Date.now() - startMs) / 1000) + 's', JSON.stringify(st));
    }
    if (st.hasTitle && !st.hasEmptyPrompt && !st.uploading && (st.hasDoneSignal || st.validVideo)) {
      settledTicks++;
      if (settledTicks >= 2) {
        formReady = true;
        break;
      }
    } else {
      settledTicks = 0;
    }
    if (st.stuckZero && Date.now() - startMs > 45_000) {
      stuckZeroTicks++;
      if (stuckZeroTicks >= 3) {
        throw new Error(
          'XHS_VIDEO_STUCK_AT_ZERO: 小红书上传超过 45 秒仍停在 0% 或空槽（若为 10-bit HEVC .mov，建议仅对小红书用 h264_nvenc 转 8-bit H.264 + AAC MP4 重试）',
        );
      }
    } else {
      stuckZeroTicks = 0;
    }
    tick++;
    await new Promise((r) => setTimeout(r, 2000));
  }
  if (!formReady) throw new Error('XHS_VIDEO_UPLOAD_TIMEOUT');
  await muteAndPauseMedia(page);
  await human.pause(1800, 3200, '视频表单就绪');
  await dismissPopups();
}

async function uploadVideoCover(coverFile) {
  await dismissPopups();

  let inputReady = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    const thumbBox = await human.scrollToBox(() =>
      page.evaluate(() => {
        const el = document.querySelector('.default--ai-cover-layout, .cover-edit-stack');
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
      }),
    );
    if (!thumbBox) {
      console.warn('[xhs] 未找到封面缩略图容器');
      return false;
    }
    await human.moveTo(thumbBox.x + thumbBox.width / 2, thumbBox.y + thumbBox.height / 2);
    await human.pause(600, 900);

    const entryBox = await page.evaluate(() => {
      const el = document.querySelector('.cover-edit-entry');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
    });
    await human.clickBox(entryBox || thumbBox, { kind: 'button' });

    for (let k = 0; k < 12; k++) {
      await new Promise((r) => setTimeout(r, 500));
      // If new cover editor reports video load failure, click official 「回退到旧版」 fallback
      const legacyBtn = await page.evaluate(() => {
        const fb = Array.from(document.querySelectorAll('a, button, span, div')).find(
          (el) => el.childElementCount <= 1 && (el.innerText || '').trim().includes('回退到旧版') && el.getBoundingClientRect().height > 0,
        );
        if (!fb) return null;
        const r = fb.getBoundingClientRect();
        return { x: r.left, y: r.top, width: r.width, height: r.height };
      });
      if (legacyBtn) {
        await human.clickBox(legacyBtn, { kind: 'button' });
        await human.pause(700, 1100, '回退旧版封面编辑器');
      }
      inputReady = await page.evaluate(() =>
        Boolean(document.querySelector('input[aria-label="上传封面图片"], .main-cover-editor-modal input[type="file"][accept*="image"]')),
      );
      if (inputReady) break;
    }
    if (inputReady) break;
    await dismissPopups();
  }

  if (!inputReady) {
    console.warn('[xhs] 封面弹窗上传 input 未出现');
    await safeShot(page, path.join(shotDir, 'xhs_cover_debug.png'));
    return false;
  }

  await human.attachFiles({
    files: coverFile,
    readOnlyInputSelectors: [
      'input[aria-label="上传封面图片"]',
      '.main-cover-editor-modal input[type="file"][accept*="image"]',
    ],
    step: 'xhs_upload_cover',
  });
  console.log('[xhs] 已注入封面图，等待上传与完成按钮解锁...');

  // If explicit --cover-crop (e.g. 3:4 or 4:3) was requested, switch left 裁剪 tab -> target ratio
  // so landscape videos using 3:4 vertical covers (or vice versa) are never mis-cropped!
  if (coverCrop && /^(3:4|4:3|1:1|原图)$/.test(coverCrop.replace(/[：]/g, ':'))) {
    const normRatio = coverCrop.replace(/[：]/g, ':');
    await human.pause(1200, 1800, '等待视频封面裁剪工具');
    const cropTab = await human.clickWithScroll(
      () =>
        page.evaluate(() => {
          const modal = document.querySelector('.main-cover-editor-modal, .d-modal');
          if (!modal) return null;
          const el = Array.from(modal.querySelectorAll('div, span, button')).find(
            (n) => n.childElementCount <= 1 && (n.innerText || '').trim() === '裁剪' && n.getBoundingClientRect().height > 0,
          );
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { x: r.left, y: r.top, width: r.width, height: r.height };
        }),
      { kind: 'button', step: 'xhs_video_cover_crop_tab' },
    );
    if (cropTab.ok) {
      await human.pause(450, 750);
      await human.clickWithScroll(
        () =>
          page.evaluate((want) => {
            const modal = document.querySelector('.main-cover-editor-modal, .d-modal');
            if (!modal) return null;
            const btn = Array.from(modal.querySelectorAll('div, span, button')).find(
              (n) => n.childElementCount <= 1 && (n.innerText || '').replace(/[：]/g, ':').trim() === want && n.getBoundingClientRect().height > 0,
            );
            if (!btn) return null;
            const r = btn.getBoundingClientRect();
            return { x: r.left, y: r.top, width: r.width, height: r.height };
          }, normRatio),
        { kind: 'button', step: 'xhs_video_cover_pick_ratio' },
      );
      await human.pause(450, 750, `选定视频封面裁剪比例 ${normRatio}`);
    }
  }

  let enabled = false;
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 1200));
    const st = await page.evaluate(() => {
      const m = document.querySelector('.main-cover-editor-modal, .cover-modal');
      const btn = m && Array.from(m.querySelectorAll('button')).find((b) => (b.innerText || '').replace(/\s+/g, '').trim() === '完成');
      return btn ? { disabled: !!btn.disabled || (btn.className || '').includes('disabled') || btn.getAttribute('aria-disabled') === 'true' } : { disabled: true };
    });
    if (st.disabled === false) {
      enabled = true;
      break;
    }
  }
  if (!enabled) {
    console.warn('[xhs] 封面完成按钮解锁超时');
    await safeShot(page, path.join(shotDir, 'xhs_cover_debug.png'));
    await human.pressKey('Escape');
    return false;
  }

  await human.pause(1400, 2000, '封面预览稳定');

  const clickModalDone = () =>
    human.clickWithScroll(
      () =>
        page.evaluate(() => {
          const m = document.querySelector('.main-cover-editor-modal, .cover-modal');
          const btn = m && Array.from(m.querySelectorAll('button')).find((b) => (b.innerText || '').replace(/\s+/g, '').trim() === '完成');
          if (!btn || btn.disabled) return null;
          const r = btn.getBoundingClientRect();
          return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
        }),
      { kind: 'button', step: 'xhs_cover_done' },
    );

  await clickModalDone();
  let closed = false;
  for (let sec = 0; sec < 15; sec++) {
    await new Promise((r) => setTimeout(r, 1000));
    const open = await page.evaluate(() => {
      const m = document.querySelector('.main-cover-editor-modal');
      return !!(m && m.getBoundingClientRect().width > 100);
    });
    if (!open) {
      closed = true;
      break;
    }
    if (sec === 4) await clickModalDone();
  }

  if (closed) {
    console.log('XHS_VIDEO_COVER_SET');
    await human.pause(750, 1300, '封面确认后');
    return true;
  }
  console.warn('[xhs] 封面弹窗未能自动关闭，跳过封面避免阻断草稿保存');
  await safeShot(page, path.join(shotDir, 'xhs_cover_debug.png'));
  await human.pressKey('Escape');
  await human.pause(600, 1000);
  return false;
}

async function fillTitle(textToWrite) {
  const getTitleBox = () =>
    page.evaluate(() => {
      const inp = document.querySelector('input[placeholder*="填写标题"]');
      if (!inp) return null;
      const r = inp.getBoundingClientRect();
      return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
    });

  await human.fillInput(getTitleBox, textToWrite, { clearFirst: true, step: 'xhs_fill_title' });
  await human.pause(450, 850);

  const counterInfo = await page.evaluate(() => {
    const inp = document.querySelector('input[placeholder*="填写标题"]');
    const box = inp?.closest('[class*="title"], [class*="input"], div')?.parentElement;
    const m = (box?.innerText || '').match(/(\d+)\s*\/\s*(\d+)/);
    return {
      value: inp?.value || '',
      over: m ? Number(m[1]) > Number(m[2]) : false,
      limit: m ? Number(m[2]) : 20,
      counter: m ? m[0] : null,
    };
  });
  if (counterInfo.over || (counterInfo.value && counterInfo.value !== textToWrite)) {
    const safeTitle = truncateWeightedTitle(textToWrite, counterInfo.limit || 20);
    if (safeTitle && safeTitle !== counterInfo.value) {
      await human.fillInput(getTitleBox, safeTitle, { clearFirst: true, step: 'xhs_fill_title_clamped' });
      console.log(`[xhs] 标题长度超出上限(${counterInfo.counter || 'maxLength'})，已智能调整为: ${safeTitle}`);
    }
  }
}

async function focusEditorEnd({ clickFirst = false } = {}) {
  if (clickFirst) {
    await human.clickWithScroll(
      () =>
        page.evaluate(() => {
          const editor = document.querySelector('.tiptap.ProseMirror');
          if (!editor) return null;
          const r = editor.getBoundingClientRect();
          return r.width > 20 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
        }),
      { kind: 'input', step: 'xhs_focus_editor' },
    );
    await human.pause(180, 320);
  }
  await page.evaluate(() => {
    const editor = document.querySelector('.tiptap.ProseMirror');
    if (!editor) return false;
    editor.focus();
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
    return true;
  });
}

async function clickTopicButton() {
  const res = await human.clickWithScroll(
    () =>
      page.evaluate(() => {
        const btn =
          document.querySelector('button.contentBtn.topic-btn, button.topic-btn') ||
          Array.from(document.querySelectorAll('button, [role="button"]')).find((b) => {
            const t = (b.innerText || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
            return /^#?\s*话题$/.test(t) && b.getBoundingClientRect().width > 20;
          });
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
      }),
    { kind: 'button', step: 'xhs_topic_button' },
  );
  if (!res.ok) {
    await human.typeAscii('#');
    return false;
  }
  return true;
}

async function waitTopicSuggestion(keyword, { tries = 15 } = {}) {
  for (let i = 0; i < tries; i++) {
    await human.pause(200, 340);
    const candidates = await page.evaluate(() => {
      const sels = ['.tippy-content .item', '.items .item', '[class*="topic-list"] [class*="item"]', '.tippy-box .item'];
      const seen = new Set();
      const rows = [];
      for (const sel of sels) {
        const list = Array.from(document.querySelectorAll(sel));
        for (let idx = 0; idx < list.length; idx++) {
          const el = list[idx];
          if (seen.has(el)) continue;
          seen.add(el);
          const r = el.getBoundingClientRect();
          if (r.width <= 10 || r.height <= 10) continue;
          const text = (el.innerText || '').trim().replace(/\s+/g, ' ');
          if (!text || /^创建新话题|^新建话题/.test(text)) continue;
          rows.push({
            text,
            isSelected: el.classList.contains('is-selected'),
            x: r.left,
            y: r.top,
            width: r.width,
            height: r.height,
          });
        }
      }
      return rows.slice(0, 20);
    });
    if (!candidates.length) continue;

    let best = null;
    let bestScore = 0;
    const allowActivityTags = Boolean(job.activity);
    for (const item of candidates) {
      const clean = cleanSuggestLabel(item.text);
      if (!clean) continue;
      let score = scoreCandidateMatch(clean, [keyword]);
      if (score === 0 && i >= 6) {
        const kwLower = keyword.toLowerCase();
        const cLower = clean.toLowerCase();
        if (kwLower.length >= 2 && cLower.includes(kwLower.slice(0, Math.min(4, kwLower.length)))) {
          score = 220;
        }
      }
      // Avoid activity/campaign tagged suggestions unless caller explicitly requested --activity
      const isActivityItem = /活动|参与|有奖|打卡|征集/.test(item.text);
      if (isActivityItem && !allowActivityTags && score > 0) {
        score = Math.max(10, score - 260);
      }
      if (item.isSelected && score > 0) score += 20;
      if (score > bestScore) {
        bestScore = score;
        best = { ...item, clean, score };
      }
    }
    if (best && (bestScore >= 700 || i >= 4)) return best;
  }
  return null;
}

async function countTiptapTopics() {
  return page.evaluate(() => document.querySelectorAll('.tiptap.ProseMirror a.tiptap-topic').length);
}

async function fillTopics(topics) {
  if (!topics.length) return;
  await focusEditorEnd({ clickFirst: true });
  await human.pause(240, 440, '话题前聚焦');
  const hasBody = await page.evaluate(() => {
    const editor = document.querySelector('.tiptap.ProseMirror');
    const text = (editor?.innerText || '').replace(/\u00a0/g, ' ').trim();
    return text.length > 0;
  });
  if (hasBody) {
    await human.pressKey('Enter');
    await human.pause(200, 380);
  }

  for (const kw of topics) {
    console.log(`topic #${kw}`);
    const beforeCount = await countTiptapTopics();
    await focusEditorEnd();
    // Prevent gluing right after previous [话题]# entity (which blocks the tippy suggestion panel)
    const needSpace = await page.evaluate(() => {
      const txt = document.querySelector('.tiptap.ProseMirror')?.innerText || '';
      return txt.trim().length > 0 && !/[\s\u00a0]$/.test(txt.replace(/\n$/, ''));
    });
    if (needSpace) {
      await human.pressKey('Space');
      await human.pause(120, 220);
    }
    await clickTopicButton();
    await human.pause(280, 520, '点话题后');
    await human.insertText(kw);
    const sug = await waitTopicSuggestion(kw);
    let insertedByClick = false;
    if (sug) {
      console.log('[xhs] XHS_HOTSPOT_SUGGEST_PICKED:', sug.text);
      await human.clickBox(sug, { kind: 'button' });
      await human.pause(350, 550);
      if ((await countTiptapTopics()) > beforeCount) {
        insertedByClick = true;
      }
    }
    if (!insertedByClick) {
      console.warn('[xhs] no tippy click confirmation, Space fallback:', kw);
      await human.pressKey('Space');
    }
    await human.pause(350, 620, '确认话题');
  }

  if (autoHotspot) {
    const currentCount = await countTiptapTopics();
    if (currentCount < 6) {
      const recChips = await page.evaluate(() => {
        const list = Array.from(
          document.querySelectorAll('[class*="topic-recommend"] span, [class*="recommend-topic"] span, [class*="recommend"] [class*="tag"]'),
        ).filter((el) => {
          if (el.closest('.tiptap.ProseMirror')) return false;
          const r = el.getBoundingClientRect();
          const t = (el.innerText || '').trim();
          return r.width > 16 && r.height > 14 && t && t !== '话题' && t.length <= 20;
        });
        return list.slice(0, 12).map((el) => {
          const r = el.getBoundingClientRect();
          return { text: (el.innerText || '').trim(), x: r.left, y: r.top, width: r.width, height: r.height };
        });
      });
      const existingNames = new Set(topics.map((t) => t.toLowerCase()));
      const pickedRecs = recChips
        .filter((c) => !existingNames.has(c.text.replace(/^#/, '').toLowerCase()))
        .map((c) => ({ ...c, score: scoreCandidateMatch(c.text, hotspotKeywords, { includeGeneralHints: true }) }))
        .filter((c) => c.score >= 100)
        .sort((a, b) => b.score - a.score)
        .slice(0, Math.min(2, 6 - currentCount));
      for (const chip of pickedRecs) {
        await human.clickBox(chip, { kind: 'button' });
        console.log('[xhs] XHS_RECOMMEND_TOPIC_ADDED:', chip.text);
        await human.pause(320, 540);
      }
    }
  }

  const topicNames = await page.evaluate(() =>
    Array.from(document.querySelectorAll('.tiptap.ProseMirror a.tiptap-topic')).map((a) => {
      try {
        return JSON.parse(a.getAttribute('data-topic') || '{}').name || '';
      } catch {
        return (a.innerText || '').replace(/\[话题\]#/g, '').replace(/^#/, '').trim();
      }
    }),
  );
  console.log('tiptap-topic:', topicNames.length, 'of', topics.length, topicNames);
}

/**
 * Unlink any platform auto-attached 「关联活动」 cards triggered by topic selection when
 * caller disabled auto-hotspot (`--no-auto-hotspot`) and did not specify `--activity`.
 */
async function unlinkAutoAttachedActivities() {
  if (autoHotspot || job.activity) return [];
  const unlinked = [];
  for (let guard = 0; guard < 5; guard++) {
    const getUnlinkBox = () =>
      page.evaluate(() => {
        const heading = Array.from(document.querySelectorAll('div, span, p, h2, h3, h4, label')).find(
          (el) => el.childElementCount === 0 && (el.innerText || '').trim() === '关联活动' && el.getBoundingClientRect().height > 0,
        );
        let scope = null;
        if (heading) {
          let cur = heading.parentElement;
          for (let i = 0; i < 6 && cur; i++) {
            const r = cur.getBoundingClientRect();
            const txt = cur.innerText || '';
            if (r.height >= 60 && r.height <= 560 && !txt.includes('商业组件') && !txt.includes('定时发布')) {
              scope = cur;
            }
            cur = cur.parentElement;
          }
        }
        const root = scope || document;
        const btns = Array.from(root.querySelectorAll('button, a, span, div')).filter((el) => {
          if (el.childElementCount > 1) return false;
          const t = (el.innerText || '').trim();
          if (t !== '取消关联') return false;
          const r = el.getBoundingClientRect();
          return r.width >= 12 && r.height >= 8 && r.height <= 64;
        });
        const leaf = btns.find((el) => !btns.some((o) => o !== el && el.contains(o)));
        if (!leaf) return null;
        const r = leaf.getBoundingClientRect();
        return { x: r.left, y: r.top, width: r.width, height: r.height };
      });
    const res = await human.clickWithScroll(getUnlinkBox, { kind: 'button', step: 'xhs_unlink_auto_activity' });
    if (!res.ok) break;
    unlinked.push('unlinked');
    await human.pause(450, 750, '取消自动关联活动');
  }
  if (unlinked.length) {
    console.log(`[xhs] 已解除 ${unlinked.length} 个话题触发的自动「关联活动」`);
  }
  return unlinked;
}

async function readOriginalOn() {
  return page.evaluate(() => {
    const wrap = document.querySelector('.original-wrapper');
    if (!wrap) return { found: false, on: false, modalOpen: false };
    const input = wrap.querySelector('input[type="checkbox"]');
    const sim = wrap.querySelector('.d-switch-simulator');
    const cls = (sim?.className?.toString?.() || '').split(/\s+/);
    const modalOpen = Array.from(document.querySelectorAll('.d-modal, [role="dialog"]')).some((d) => {
      const r = d.getBoundingClientRect();
      return r.width > 120 && r.height > 80 && /原创声明须知|笔记完成原创声明/.test(d.innerText || '');
    });
    const switchOn = !!input?.checked || cls.includes('checked');
    return { found: true, on: switchOn && !modalOpen, switchOn, modalOpen };
  });
}

async function confirmOriginalModalIfOpen() {
  const modalBox = await page.evaluate(() => {
    const modals = Array.from(document.querySelectorAll('.d-modal, [role="dialog"]')).filter((d) => {
      const r = d.getBoundingClientRect();
      return r.width > 120 && r.height > 80 && /原创声明须知|笔记完成原创声明/.test(d.innerText || '');
    });
    const dlg = modals[modals.length - 1];
    if (!dlg) return { open: false };
    const cbSim = dlg.querySelector('.d-checkbox-simulator');
    const cbInp = dlg.querySelector('input[type="checkbox"]');
    const isChecked = !!cbInp?.checked || (cbSim?.className?.toString?.() || '').split(/\s+/).includes('checked');
    const target = cbSim || cbInp;
    const r = target?.getBoundingClientRect();
    return {
      open: true,
      isChecked,
      cbBox: r && r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null,
    };
  });
  if (!modalBox.open) return false;

  if (!modalBox.isChecked && modalBox.cbBox) {
    await human.clickBox(modalBox.cbBox, { kind: 'button' });
    await human.pause(700, 1100, '勾选原创协议后');
  }

  await human.clickWithScroll(
    () =>
      page.evaluate(() => {
        const modals = Array.from(document.querySelectorAll('.d-modal, [role="dialog"]')).filter((d) => {
          const r = d.getBoundingClientRect();
          return r.width > 120 && r.height > 80 && /原创声明须知|笔记完成原创声明/.test(d.innerText || '');
        });
        const dlg = modals[modals.length - 1];
        if (!dlg) return null;
        const btn = Array.from(dlg.querySelectorAll('button')).find(
          (b) => (b.innerText || '').replace(/\s+/g, '').trim() === '声明原创' && !b.disabled && !(b.className || '').includes('disabled'),
        );
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
      }),
    { kind: 'button', step: 'xhs_confirm_original_modal' },
  );
  await human.pause(700, 1150, '确认声明原创弹窗');
  return true;
}

async function enableOriginalDeclaration() {
  let state = await readOriginalOn();
  if (!state.found) {
    console.warn('[xhs] 原创声明控件未找到');
    return false;
  }
  if (state.on) {
    console.log('[xhs] 原创声明已开启');
    return true;
  }

  await human.clickWithScroll(
    () =>
      page.evaluate(() => {
        const wrap = document.querySelector('.original-wrapper');
        const target =
          wrap?.querySelector('.d-switch-simulator') ||
          wrap?.querySelector('.d-switch') ||
          wrap?.querySelector('.d-switch-box');
        if (!target) return null;
        const r = target.getBoundingClientRect();
        return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
      }),
    { kind: 'button', step: 'xhs_original_toggle' },
  );
  await human.pause(750, 1300, '点击原创声明开关后');
  await confirmOriginalModalIfOpen();

  state = await readOriginalOn();
  console.log('[xhs] 原创声明:', state.on ? 'ON' : 'OFF', JSON.stringify(state));
  if (state.on) console.log('XHS_ORIGINAL_DECLARED');
  return state.on;
}

async function applyXhsSchedule(sched) {
  if (!sched) return;
  try {
    console.log(`[xhs] 设置定时发布: ${sched.dateTimeStr}`);
    const findSchedSwitch = () =>
      page.evaluate(() => {
        const rows = Array.from(
          document.querySelectorAll('.custom-switch-card, .custom-switch-wrapper, .publish-page-content-settings div'),
        ).filter(
          (c) =>
            /定时发布/.test(c.innerText || '') &&
            (c.innerText || '').trim().length < 48 &&
            c.querySelector('.d-switch-simulator, .d-switch, input[type="checkbox"]'),
        );
        rows.sort((a, b) => (a.innerText || '').length - (b.innerText || '').length);
        const row = rows[0];
        if (!row) return null;
        const sw = row.querySelector('.d-switch-simulator') || row.querySelector('.d-switch') || row.querySelector('input[type="checkbox"]');
        if (!sw) return null;
        const checked = Boolean(
          row.querySelector('.d-switch-checked') ||
            sw.classList?.contains('d-switch-checked') ||
            row.querySelector('input[type="checkbox"]')?.checked,
        );
        const r = sw.getBoundingClientRect();
        return r.width > 10 ? { checked, x: r.left, y: r.top, width: r.width, height: r.height } : null;
      });

    const swInit = await findSchedSwitch();
    if (swInit && !swInit.checked) {
      await human.clickWithScroll(
        () => findSchedSwitch().then((s) => (s ? { x: s.x, y: s.y, width: s.width, height: s.height } : null)),
        { kind: 'button', step: 'xhs_schedule_toggle' },
      );
      await human.pause(900, 1450, '开启定时开关后');
    }

    // Open the native `.post-time-date-picker-popover-class` by clicking the text input
    // (explicitly exclude toggle `input[type="checkbox"]`; never clear input to "" or Vue toggles schedule OFF!).
    const opened = await human.clickWithScroll(
      () =>
        page.evaluate(() => {
          const picker = document.querySelector(
            '.post-time-wrapper input.d-text:not([type="checkbox"]), .post-time-wrapper input[type="text"], .date-picker-container',
          );
          if (!picker) return null;
          const r = picker.getBoundingClientRect();
          return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
        }),
      { kind: 'input', step: 'xhs_open_date_picker' },
    );
    if (!opened.ok) return;
    await human.pause(650, 1050, '打开日期时间弹窗');

    const curValBefore = await page.evaluate(
      () => (document.querySelector('.post-time-wrapper input.d-text:not([type="checkbox"]), .post-time-wrapper input[type="text"]')?.value || '').trim(),
    );
    if (!curValBefore.startsWith(sched.dateStr)) {
      await human.clickWithScroll(
        () =>
          page.evaluate((targetDay) => {
            const pop = document.querySelector('.post-time-date-picker-popover-class, .d-datepicker-popover, .d-popover');
            if (!pop) return null;
            const cells = Array.from(pop.querySelectorAll('.d-datepicker-cell:not(.disabled)'));
            const hit = cells.find((c) => {
              const span = c.querySelector('.d-text.d-text-monospace') || c;
              return (span.innerText || '').trim() === String(targetDay);
            });
            if (!hit) return null;
            const r = hit.getBoundingClientRect();
            return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
          }, sched.day),
        { kind: 'button', step: 'xhs_pick_day' },
      );
      await human.pause(550, 900, '选定日期后');
    }

    const pickTimebar = async (barIdx, targetNum, stepName) => {
      const want2 = String(targetNum).padStart(2, '0');
      await human.clickWithScroll(
        () =>
          page.evaluate(
            ({ idx, w2 }) => {
              const pop = document.querySelector('.post-time-date-picker-popover-class, .d-datepicker-popover');
              const bar = pop?.querySelectorAll('.d-timepicker-timebar')?.[idx];
              if (!bar) return null;
              const br = bar.getBoundingClientRect();
              const hit = Array.from(bar.querySelectorAll('.d-timepicker-time')).find((el) => {
                const digits = (el.innerText || '').replace(/\D/g, '');
                return digits === w2 || digits === String(Number(w2));
              });
              if (!hit) return null;
              const r = hit.getBoundingClientRect();
              const clipped = r.top < br.top - 1 || r.bottom > br.bottom + 1;
              return r.width > 5
                ? {
                    x: r.left,
                    y: r.top,
                    width: r.width,
                    height: r.height,
                    containerBox: clipped && br.width > 20 ? { x: br.left, y: br.top, width: br.width, height: br.height } : null,
                  }
                : null;
            },
            { idx: barIdx, w2: want2 },
          ),
        { kind: 'button', step: stepName },
      );
      await human.pause(450, 750);
    };

    await pickTimebar(0, sched.hour, 'xhs_pick_hour');
    await pickTimebar(1, sched.minute, 'xhs_pick_minute');

    // Click neutral 「更多设置」 header directly to close popover without wheel-scrolling over it
    const blurBox = await page.evaluate(() => {
      const hdr = Array.from(document.querySelectorAll('div, span')).find(
        (el) => el.childElementCount === 0 && (el.innerText || '').trim() === '更多设置' && el.getBoundingClientRect().width > 20,
      );
      if (!hdr) return null;
      const r = hdr.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= window.innerHeight ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
    });
    if (blurBox) await human.clickBox(blurBox, { kind: 'button' });
    else await human.pressKey('Escape');
    await human.pause(450, 750);
    const actualVal = await page.evaluate(
      () => (document.querySelector('.post-time-wrapper input.d-text:not([type="checkbox"]), .post-time-wrapper input[type="text"]')?.value || '').trim(),
    );
    console.log('XHS_SCHEDULE_SET:', actualVal || sched.dateTimeStr);
  } catch (e) {
    console.warn('[xhs] 设置定时发布异常:', String(e?.message || e).slice(0, 120));
  }
}

async function waitGraphicImagesUploaded(expectedCount, timeoutMs = Number(process.env.XHS_IMAGE_UPLOAD_TIMEOUT_MS || 90_000)) {
  const start = Date.now();
  let settledTicks = 0;
  let tick = 0;
  while (Date.now() - start < timeoutMs) {
    const st = await page.evaluate(() => {
      const hasTitle = !!document.querySelector('input[placeholder*="填写标题"]');
      const imgs = Array.from(document.querySelectorAll('.img-preview-area .pr img.preview, .img-list img.preview'));
      const loaded = imgs.filter((im) => im.complete && im.naturalWidth > 0).length;
      const listTxt = (document.querySelector('.img-list')?.innerText || '').replace(/\s+/g, ' ');
      const uploading = /上传中|正在上传|解析中/.test(listTxt);
      return { hasTitle, total: imgs.length, loaded, uploading };
    });
    if (tick % 3 === 0 || (st.hasTitle && st.loaded >= expectedCount)) {
      console.log('[xhs] graphic upload wait', Math.round((Date.now() - start) / 1000) + 's', JSON.stringify(st));
    }
    if (st.hasTitle && st.loaded >= expectedCount && !st.uploading) {
      settledTicks++;
      if (settledTicks >= 2) {
        console.log(`XHS_GRAPHIC_IMAGES_UPLOADED (${st.loaded}/${expectedCount})`);
        await human.pause(1100, 1900, '图文预览稳定');
        return true;
      }
    } else {
      settledTicks = 0;
    }
    tick++;
    await new Promise((r) => setTimeout(r, 1500));
  }
  console.warn(`[xhs] 图文上传等待超时 (${expectedCount} 张)，继续执行后续填表`);
  return false;
}

/**
 * 图文封面微调：悬停首图(.img-preview-area .pr) → 点击「编辑」(button.edit-btn)
 * → 切换「裁剪」→ 按 --cover-crop (如 3:4 / 1:1 / 4:3 / 原图) 选择比例 → 点击「完成」。
 */
async function adjustGraphicCover(cropRatio) {
  if (!cropRatio) return false;
  console.log(`[xhs] 执行图文封面微调 (coverCrop=${cropRatio})...`);
  const img1Box = await human.scrollToBox(() =>
    page.evaluate(() => {
      const pr = document.querySelector('.img-preview-area .pr');
      if (!pr) return null;
      const r = pr.getBoundingClientRect();
      return r.width > 20 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
    }),
  );
  if (!img1Box) {
    console.warn('[xhs] 未找到首图卡片，跳过图文封面微调');
    return false;
  }

  await human.moveTo(img1Box.x + img1Box.width / 2, img1Box.y + img1Box.height / 2);
  await human.pause(550, 900, '悬停首图显示编辑按钮');

  const openedEdit = await human.clickWithScroll(
    () =>
      page.evaluate(() => {
        const b = document.querySelector('.img-preview-area .pr button.edit-btn');
        if (!b) return null;
        const r = b.getBoundingClientRect();
        return r.width > 10 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
      }),
    { kind: 'button', step: 'xhs_graphic_cover_open_editor' },
  );
  if (!openedEdit.ok) {
    console.warn('[xhs] 首图「编辑」按钮未出现，跳过图文封面微调');
    return false;
  }
  await human.pause(1600, 2400, '打开图片编辑弹窗');

  // Click 「裁剪」 in left category bar (`.category .item`)
  const cropTab = await human.clickWithScroll(
    () =>
      page.evaluate(() => {
        const item = Array.from(document.querySelectorAll('.category .item, [class*="category"] [class*="item"]')).find(
          (el) => (el.innerText || '').trim() === '裁剪' && el.getBoundingClientRect().width > 10,
        );
        if (!item) return null;
        const r = item.getBoundingClientRect();
        return { x: r.left, y: r.top, width: r.width, height: r.height };
      }),
    { kind: 'button', step: 'xhs_graphic_cover_crop_tab' },
  );
  if (cropTab.ok) {
    await human.pause(800, 1300, '进入裁剪面板');
    const ratioClicked = await human.clickWithScroll(
      () =>
        page.evaluate((want) => {
          const normWant = String(want || '').replace(/[：:]/g, ':').trim();
          const els = Array.from(document.querySelectorAll('div, span, button')).filter((el) => {
            if (el.childElementCount > 2) return false;
            const r = el.getBoundingClientRect();
            if (r.width <= 10 || r.height <= 10 || r.left > 480) return false;
            const t = (el.innerText || '').replace(/[：:]/g, ':').replace(/\s+/g, '').trim();
            return t === normWant;
          });
          els.sort((a, b) => a.childElementCount - b.childElementCount);
          const leaf = els[0];
          const card = leaf?.closest('[class*="ratio"], [class*="item"], button') || leaf?.parentElement || leaf;
          if (!card) return null;
          const r = card.getBoundingClientRect();
          return r.width > 12 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
        }, cropRatio),
      { kind: 'button', step: 'xhs_graphic_cover_pick_ratio' },
    );
    if (ratioClicked.ok) {
      await human.pause(700, 1200, `选定裁剪比例 ${cropRatio}`);
    } else {
      console.warn(`[xhs] 裁剪面板未找到比例选项 "${cropRatio}"，保留当前裁剪框`);
    }
  }

  const done = await human.clickWithScroll(
    () =>
      page.evaluate(() => {
        const btn = Array.from(document.querySelectorAll('.bottom-image button, .editor-panel button, button')).find(
          (b) => (b.innerText || '').replace(/\s+/g, '').trim() === '完成' && !b.disabled && b.getBoundingClientRect().width > 20,
        );
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        return { x: r.left, y: r.top, width: r.width, height: r.height };
      }),
    {
      kind: 'button',
      step: 'xhs_graphic_cover_done',
      fallbackFn: () =>
        page.evaluate(() => {
          const btn = Array.from(document.querySelectorAll('.bottom-image button, .editor-panel button, button')).find(
            (b) => (b.innerText || '').replace(/\s+/g, '').trim() === '完成' && !b.disabled,
          );
          if (btn) {
            btn.click(); // @fingerprint-fallback: narrow viewport clipped horizontal editor done button
            return true;
          }
          return false;
        }),
    },
  );
  await human.pause(1500, 2300, '图文封面微调确认');

  // Verify editor modal actually closed so it NEVER blocks downstream form controls!
  const stillOpen = await page
    .evaluate(() => {
      const p = document.querySelector('.editor-panel');
      return Boolean(p && p.getBoundingClientRect().width > 200);
    })
    .catch(() => false);
  if (stillOpen) {
    console.warn('[xhs] 图片编辑弹窗未关闭，执行 Escape 退出以免遮挡表单');
    await human.pressKey('Escape');
    await human.pause(600, 1000);
  }
  const closedOk = !(await page
    .evaluate(() => Boolean(document.querySelector('.editor-panel')?.getBoundingClientRect().width > 200))
    .catch(() => false));
  if (done.ok && closedOk) {
    console.log('XHS_GRAPHIC_COVER_ADJUSTED:', cropRatio);
    return true;
  }
  console.warn('[xhs] 图文封面微调未确认关闭:', JSON.stringify({ done: done.ok, closedOk }));
  return false;
}

async function reopenXhsDraftForReady(expectTitle) {
  console.log('[xhs] mode=ready: 正在从发布页右上角「草稿箱」抽屉重新打开刚存草稿编辑页...');
  const targetTab = isVideoMode ? 'video' : 'image';
  await page
    .goto(`https://creator.xiaohongshu.com/publish/publish?source=official&from=tab_switch&target=${targetTab}`, {
      waitUntil: 'domcontentloaded',
      timeout: 60000,
    })
    .catch(() => {});
  await human.pause(3000, 4400, '加载发布页以打开草稿箱');

  // Live-verified: 「草稿箱(N)」 sits in top-right `.header-draft` / `.draft-title-box`
  let draftBtnReady = false;
  for (let i = 0; i < 12; i++) {
    draftBtnReady = await page
      .evaluate(() => Boolean(document.querySelector('.header-draft, .draft-title-box')))
      .catch(() => false);
    if (draftBtnReady) break;
    await human.pause(500, 800);
  }
  const openedDrawer = await human.clickWithScroll(
    () =>
      page.evaluate(() => {
        const el =
          document.querySelector('.header-draft, .draft-title-box') ||
          Array.from(document.querySelectorAll('div, span, button')).find((n) => {
            const r = n.getBoundingClientRect();
            return (
              r.left >= 0 &&
              r.top >= 0 &&
              r.width > 20 &&
              n.childElementCount <= 2 &&
              /^草稿箱(?:\(\d+\))?$/.test((n.innerText || '').replace(/\s+/g, '').trim())
            );
          });
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.left, y: r.top, width: r.width, height: r.height };
      }),
    { kind: 'button', step: 'xhs_open_draft_drawer' },
  );
  if (!openedDrawer.ok) {
    console.warn('[xhs] 未找到发布页右上角「草稿箱」按钮，保留当前页供人工打开');
    return false;
  }

  let drawerVisible = false;
  for (let i = 0; i < 10; i++) {
    await human.pause(400, 700);
    drawerVisible = await page
      .evaluate(() => Boolean(document.querySelector('.d-drawer .tab-item, .draft-list')))
      .catch(() => false);
    if (drawerVisible) break;
  }
  if (!drawerVisible) {
    console.warn('[xhs] 草稿箱抽屉未展开');
    return false;
  }

  // Switch drawer tab to 「图文笔记」 (graphic) or 「视频笔记」 (video)
  const wantTabPrefix = isVideoMode ? '视频笔记' : '图文笔记';
  await human.clickWithScroll(
    () =>
      page.evaluate((prefix) => {
        const tab = Array.from(document.querySelectorAll('.d-drawer .tab-item, [class*="drawer"] .tab-item')).find(
          (el) => (el.innerText || '').trim().startsWith(prefix) && el.getBoundingClientRect().width > 20,
        );
        if (!tab) return null;
        const r = tab.getBoundingClientRect();
        return { x: r.left, y: r.top, width: r.width, height: r.height };
      }, wantTabPrefix),
    { kind: 'button', step: `xhs_draft_tab_${wantTabPrefix}` },
  );
  await human.pause(1500, 2300, `切换到${wantTabPrefix}草稿列表`);

  const needle = String(expectTitle || '').trim().slice(0, 12);
  const beforeTabs = await snapshotSpaceTabs(task);
  const clickedEdit = await human.clickWithScroll(
    () =>
      page.evaluate((n) => {
        const items = Array.from(document.querySelectorAll('.draft-list .draft-item'));
        const matched = items.find((c) => n && (c.innerText || '').includes(n)) || items[0];
        if (!matched) return null;
        const btn = Array.from(matched.querySelectorAll('.draft-actions .btn, button')).find(
          (el) => (el.innerText || '').replace(/\s+/g, '').trim() === '编辑' && el.getBoundingClientRect().width > 12,
        );
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        return { x: r.left, y: r.top, width: r.width, height: r.height };
      }, needle),
    { kind: 'button', step: 'xhs_reopen_draft_edit' },
  );

  if (!clickedEdit.ok) {
    console.warn('[xhs] 未定位到草稿「编辑」按钮，保留草稿箱抽屉供人工打开');
    return false;
  }

  const popupPage = await adoptNewTabIfOpened(task, beforeTabs, { waitMs: 3000 });
  if (popupPage) {
    await page.close().catch(() => {});
    page = popupPage;
    human = createHumanSession(page, { preset: job.humanPreset, telemetry, tag: 'xhs' });
  }

  for (let i = 0; i < 25; i++) {
    await human.pause(700, 1100);
    const ready = await page.evaluate(() => !!document.querySelector('input[placeholder*="填写标题"]')).catch(() => false);
    if (ready) {
      await human.pause(1200, 2000, '小红书草稿编辑页就绪');
      return true;
    }
  }
  return false;
}

try {
  const entryTarget = isVideoMode ? 'video' : 'image';
  try {
    await page.goto(
      `https://creator.xiaohongshu.com/publish/publish?source=official&from=tab_switch&target=${entryTarget}`,
      {
        waitUntil: 'domcontentloaded',
        timeout: 60000,
      },
    );
  } catch (e) {
    console.warn('[xhs] goto timeout:', e.message?.slice(0, 160));
  }
  await suppressNativeFileDialog(page);
  await human.pause(3600, 5600, '发布页加载');

  const audit = await runRuntimeFingerprintProbe(page, { platform: 'xiaohongshu', profileId: job.profileId });
  telemetry.setFingerprintAudit(audit);
  telemetry.assertSafeToProceed({ allowRisk: job.allowFingerprintRisk, resultFile: job.resultFile });

  const cur = await page.url();
  console.log('[xhs] URL:', cur);
  if (cur.includes('login') || cur.includes('passport')) {
    console.log('NEED_LOGIN_XHS');
    handoffForUser = true;
    telemetry.emitReport({ status: 'need_login', url: cur, draftBackedUp: false, resultFile: job.resultFile });
    throw new Error('NEED_LOGIN_XHS');
  }

  // Guard against XHS 100-item local draft box quota before uploading media
  const draftQuota = await page
    .evaluate(() => {
      const m = (document.body?.innerText || '').match(/草稿箱\s*\((\d+)\)/);
      return m ? Number(m[1]) : -1;
    })
    .catch(() => -1);
  if (draftQuota >= 100) {
    console.warn(`[xhs] 小红书本地草稿箱已满 (${draftQuota}/100)，需用户先清理旧草稿`);
    handoffForUser = true;
    telemetry.emitReport({ status: 'draft_quota_full', url: cur, draftBackedUp: false, resultFile: job.resultFile });
    throw new Error('XHS_DRAFT_QUOTA_FULL');
  }

  if (isVideoMode) {
    await uploadVideoAndWait(videoPath);
    if (coverPath && fs.existsSync(coverPath.replace(/\//g, path.sep))) {
      await uploadVideoCover(coverPath);
    }
  } else {
    // Wait for image upload input (`.jpg,.jpeg,.png,.webp`) to mount; click 「上传图文」 only if not already on image tab
    let imgInputReady = false;
    for (let i = 0; i < 12; i++) {
      imgInputReady = await page
        .evaluate(() =>
          Array.from(document.querySelectorAll('input[type="file"]')).some((inp) =>
            /\.jpg|image/i.test(inp.accept || ''),
          ),
        )
        .catch(() => false);
      if (imgInputReady) break;
      if (i === 3) {
        await human.clickWithScroll(
          () =>
            page.evaluate(() => {
              const tabs = Array.from(document.querySelectorAll('.creator-tab, div, span, button')).filter((el) => {
                const r = el.getBoundingClientRect();
                return (
                  r.left > 180 &&
                  r.top > 40 &&
                  r.top < 200 &&
                  r.width > 30 &&
                  r.height > 16 &&
                  el.childElementCount <= 1 &&
                  (el.innerText?.trim() === '上传图文' || el.innerText?.trim() === '图文')
                );
              });
              const imgTab = tabs[tabs.length - 1];
              if (!imgTab) return null;
              const r = imgTab.getBoundingClientRect();
              return { x: r.left, y: r.top, width: r.width, height: r.height };
            }),
          { kind: 'button', step: 'xhs_select_image_tab' },
        );
      }
      await human.pause(600, 1000);
    }
    if (!imgInputReady) throw new Error('XHS_IMAGE_UPLOAD_INPUT_NOT_FOUND');

    console.log(`准备上传 (${images.length})`);
    await human.attachFiles({
      files: images,
      readOnlyInputSelectors: [
        'input.upload-input[accept*=".jpg"]',
        'input[type="file"][accept*=".jpg"]',
        'input.upload-input[accept*="image"]',
        'input.upload-input',
        'input[type="file"]',
      ],
      getUploadTriggerBox: () =>
        page.evaluate(() => {
          const btn = Array.from(document.querySelectorAll('button, div')).find((el) =>
            /上传图片|拖拽图片/.test((el.innerText || '').trim()) && el.getBoundingClientRect().width > 60,
          );
          if (!btn) return null;
          const r = btn.getBoundingClientRect();
          return { x: r.left, y: r.top, width: r.width, height: r.height };
        }),
      step: 'xhs_upload_images',
    });
    await waitGraphicImagesUploaded(images.length);
    if (coverCrop) {
      await adjustGraphicCover(coverCrop);
    }
  }

  await human.pause(1200, 2200, '填标题前');
  await fillTitle(rawTitle);
  await human.pause(1800, 3200, '标题后');

  // Humanized rich text fill (zero innerHTML overwrite!)
  if (descText) {
    await human.fillRichText(
      () =>
        page.evaluate(() => {
          const editor = document.querySelector('.tiptap.ProseMirror');
          if (!editor) return null;
          const r = editor.getBoundingClientRect();
          return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
        }),
      descText,
      { clearFirst: true, step: 'xhs_fill_body' },
    );
    await human.pause(1200, 2200, '正文后');
  }

  await fillTopics(topicsList);
  await human.pause(750, 1400, '话题后');
  await unlinkAutoAttachedActivities();

  await enableOriginalDeclaration();
  await human.pause(750, 1400, '原创声明后');

  if (aiGenerated) {
    try {
      await declareXhsAiGenerated(page, { human });
    } catch (e) {
      console.warn('[xhs] 内容类型声明 note:', String(e?.message || e).slice(0, 120));
    }
    await human.pause(550, 1050, 'AI声明后');
  }

  if (schedule) {
    await applyXhsSchedule(schedule);
  }

  if (isVideoMode) {
    await human.scrollToTop();
    await human.pause(450, 750);
    await safeShot(page, path.join(shotDir, 'xhs_before_draft_top.png'));
  }
  await human.scrollToBottom();
  await human.pause(450, 750);
  await safeShot(page, path.join(shotDir, 'xhs_before_draft.png'));

  // Step A: Save draft via humanized click on 「暂存离开」 (plus closed shadow DOM <xhs-publish-btn> fallback)
  await human.pause(1800, 3200, '点暂存前');
  let clickSave = await human.clickWithScroll(
    () =>
      page.evaluate(() => {
        const el = document.querySelector('xhs-publish-btn');
        const srBtn = el?._sr
          ? Array.from(el._sr.querySelectorAll('button')).find((b) => b.innerText?.trim() === '暂存离开')
          : null;
        const btn =
          srBtn ||
          Array.from(document.querySelectorAll('button')).find((b) => b.innerText?.trim() === '暂存离开');
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
      }),
    {
      kind: 'button',
      step: 'xhs_save_draft',
      fallbackFn: () =>
        page.evaluate(() => {
          const el = document.querySelector('xhs-publish-btn');
          const srBtn = el?._sr
            ? Array.from(el._sr.querySelectorAll('button')).find((b) => b.innerText?.trim() === '暂存离开')
            : null;
          const btn =
            srBtn ||
            Array.from(document.querySelectorAll('button')).find((b) => b.innerText?.trim() === '暂存离开');
          if (btn) {
            btn.click(); // @fingerprint-fallback: custom shadowRoot xhs-publish-btn fallback
            return true;
          }
          return false;
        }),
    },
  );
  if (!clickSave.ok && typeof page.click === 'function') {
    try {
      await page.click('loc=role:button[name="暂存离开"]', { timeout: 5000 });
      clickSave = { ok: true, via: 'role_locator_closed_shadow' };
    } catch {
      /* ignore */
    }
  }
  console.log('保存点击:', JSON.stringify(clickSave));

  let savedOk = false;
  for (let w = 0; w < 15; w++) {
    await new Promise((r) => setTimeout(r, 1200));
    const st = await page.evaluate(() => {
      const toasts = Array.from(document.querySelectorAll('[class*="toast"], [class*="message"]'))
        .map((t) => t.innerText?.trim())
        .filter(Boolean);
      const returnedToEntry =
        Boolean(document.querySelector('.header-draft, .draft-title-box')) &&
        !document.querySelector('input[placeholder*="填写标题"]');
      return { toasts, returnedToEntry };
    });
    if (st.toasts.some((t) => /保存成功|草稿.*成功|已暂存/.test(t))) {
      console.log('XHS_DRAFT_SAVED', st.toasts.join(', '));
      savedOk = true;
      break;
    }
    if (st.returnedToEntry) {
      console.log('XHS_DRAFT_SAVED (returned to publish entry with 草稿箱 header)');
      savedOk = true;
      break;
    }
  }
  await human.pause(600, 1100);
  await safeShot(page, path.join(shotDir, 'xhs_after_draft.png'));
  if (!savedOk) console.warn('未检测到保存成功 toast，请人工看草稿箱');
  console.log('XHS_STAGED_DONE');

  // Step B (mode=ready): Reopen the saved draft into the publish edit tab and keep open!
  if (mode === 'ready') {
    const reopened = await reopenXhsDraftForReady(rawTitle);
    if (reopened) {
      await muteAndPauseMedia(page);
      await dismissPopups();
    }
    if (reopened && schedule) {
      await applyXhsSchedule(schedule);
    }
    await human.scrollToTop();
    await human.pause(450, 800, '回顶便于核对');
    await safeShot(page, path.join(shotDir, 'xhs_ready_open.png'));
    console.log(reopened ? 'XHS_READY_REOPENED' : 'XHS_READY_DRAFT_LIST_FALLBACK');
    console.log('spaceId', task.spaceId);
    telemetry.emitReport({
      status: reopened ? 'ready_reopened' : 'ready_draft_list_fallback',
      url: await page.url(),
      draftBackedUp: savedOk,
      resultFile: job.resultFile,
    });
  } else {
    console.log('spaceId', task.spaceId);
    telemetry.emitReport({
      status: savedOk ? 'draft_saved' : 'draft_unconfirmed',
      url: await page.url(),
      draftBackedUp: savedOk,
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
