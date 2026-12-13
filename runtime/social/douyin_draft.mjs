/**
 * 抖音发布适配（无真草稿箱平台 · 无感兼容）：
 * - mode=ready（默认）：上传视频 → CloakBrowser 级拟人填满标题/正文/≤5话题/关联热点/官方活动/AI声明/定时发布
 *   → 不点「暂存离开」，直接保留 /content/publish 发布页移交用户核对并点击最终发布（支持多标签页批量互不覆盖）。
 * - mode=draft：兼容旧逻辑，点击「暂存离开」并验证恢复横幅，结束后按 keepOpen 决定留页或关页。
 *
 * job: profileId, mode?, spaceName?, spaceId?, humanPreset?, allowFingerprintRisk?, resultFile?,
 *      video, title, topics[]（最多 5 个）, body?, hotspot?, activity?, autoHotspot?, aiGenerated?, scheduleTime?, shotDir?
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadJob, abs } from '../lib/load_job.mjs';
import { createHumanSession } from '../lib/human_ego.mjs';
import { openPublishTab, finalizePublishTab } from '../lib/space_manager.mjs';
import { runRuntimeFingerprintProbe, createTelemetryReporter } from '../lib/fingerprint_guard.mjs';
import {
  analyzeCaptionHashtagState,
  resolveShotDir,
  safeShot,
  normalizeTopics,
  deriveHotspotKeywords,
  cleanSuggestLabel,
  scoreCandidateMatch,
  scoreHotspotRelevance,
  parseScheduleTime,
  matchesScheduleTime,
  isDouyinPublishEditorUrl,
  suppressNativeFileDialog,
  readImageDimensions,
  createUploadWatchdog,
} from '../lib/ego_dom.mjs';
import { declareDouyinAiGenerated } from '../lib/ai_declare.mjs';

import { guardDouyinStash } from '../lib/douyin_stash.mjs';
import { assertSupportedMode } from '../lib/social_modes.mjs';
import { muteAndPauseMedia } from '../lib/media_hygiene.mjs';
import { calcDouyinTitleLength } from '../lib/preflight.mjs';

const { job } = loadJob();
const mode = job.mode || 'ready';
assertSupportedMode('douyin', mode, job.submit);
const videoPath = job.video ? abs(job.video) : null;
const imagePaths = Array.isArray(job.images) ? job.images.map((p) => abs(p)).filter(Boolean) : [];
const isImageMode = !videoPath && imagePaths.length > 0;
const titleMaxLen = isImageMode ? 20 : 30;
const rawTitle = String(job.title || '').trim();
function clampDouyinTitle(raw, maxLen) {
  let acc = 0;
  let out = '';
  for (const ch of String(raw || '').trim()) {
    const w = /\p{Extended_Pictographic}/u.test(ch) ? 2 : 1;
    if (acc + w > maxLen) break;
    acc += w;
    out += ch;
  }
  return out.replace(/[，。；：、,\s]+$/, '');
}
const rawTitleLen = calcDouyinTitleLength(rawTitle);
const title = rawTitleLen > titleMaxLen ? clampDouyinTitle(rawTitle, titleMaxLen) : rawTitle;
const rawTopics = Array.isArray(job.topics) ? job.topics : [];
const topics = normalizeTopics(rawTopics, { max: 5 });
const bodyText = job.body ? String(job.body).trim() : '';
const autoHotspot = job.autoHotspot !== false;
const hotspotKeywords = deriveHotspotKeywords(job);
const shotDir = resolveShotDir(job);
const schedule = parseScheduleTime(job.scheduleTime);
const allowDownload = job.allowDownload === undefined ? null : job.allowDownload;
const musicQuery = job.music ? String(job.music).trim() : '';

function existingFileOrNull(p) {
  if (!p) return null;
  const full = abs(p);
  return full && fs.existsSync(full.replace(/\//g, path.sep)) ? full : null;
}

// Resolve Douyin dual-cover slots (竖封面 3:4 + 横封面 4:3)
let coverVertical = existingFileOrNull(job.coverVertical);
let coverHorizontal = existingFileOrNull(job.coverHorizontal);
const singleCover = existingFileOrNull(job.cover);
if (singleCover && (!coverVertical || !coverHorizontal)) {
  const dim = readImageDimensions(singleCover);
  if (dim?.orientation === 'vertical') {
    if (!coverVertical) coverVertical = singleCover;
  } else if (dim?.orientation === 'horizontal') {
    if (!coverHorizontal) coverHorizontal = singleCover;
  } else {
    if (!coverVertical) coverVertical = singleCover;
    else if (!coverHorizontal) coverHorizontal = singleCover;
  }
}

if ((!videoPath && !isImageMode) || !title) throw new Error('job 需要 (video 或 images[]) + title');
if (rawTitleLen > titleMaxLen) {
  console.warn(`[dy] 抖音${isImageMode ? '图文' : '视频'}标题上限 ${titleMaxLen} 字，已智能截断为: ${title}`);
}
if (rawTopics.length > 5) {
  console.warn(`[dy] 抖音单条最多支持 5 个 #话题，已截断前 5 个: ${topics.join(', ')}`);
}

async function dismissDouyinNoticeBubble(page, human) {
  const box = await page
    .evaluate(() => {
      const btn = Array.from(document.querySelectorAll('button, span, div')).find((el) => {
        if (el.childElementCount > 1) return false;
        const t = (el.innerText || '').trim();
        if (t !== '知道了' && t !== '我知道了') return false;
        const r = el.getBoundingClientRect();
        return r.width > 16 && r.height > 12 && r.height < 56;
      });
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: r.left, y: r.top, width: r.width, height: r.height };
    })
    .catch(() => null);
  if (box) {
    await human.clickBox(box, { kind: 'button' });
    await human.pause(300, 500, '关闭抖音提示气泡');
  }
}

/**
 * Switch right-side preview card back to 「预览视频」 after setting covers
 * (setting covers switches to 「预览封面/标题」 and unmounts `<video>`).
 */
async function ensureDouyinVideoPreviewTab(page, human) {
  const res = await human.clickWithScroll(
    () =>
      page.evaluate(() => {
        const el = Array.from(document.querySelectorAll('div, span, button')).find((n) => {
          if (n.childElementCount > 1) return false;
          const t = (n.innerText || '').trim();
          if (t !== '预览视频') return false;
          const r = n.getBoundingClientRect();
          return r.width > 20 && r.height > 12 && r.height < 60;
        });
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.left, y: r.top, width: r.width, height: r.height };
      }),
    { kind: 'button', step: 'dy_switch_video_preview_tab' },
  );
  if (res.ok) {
    await human.pause(800, 1200, '切回视频预览');
    await muteAndPauseMedia(page);
  }
  return res.ok;
}

/**
 * Set Douyin 「保存权限」 (允许 / 不允许) via `<label data-checked>` pseudo-radios.
 */
async function setDouyinSavePermission(page, human, allow) {
  const target = allow ? '允许' : '不允许';
  const readState = () =>
    page.evaluate(() => {
      const titleEl = Array.from(document.querySelectorAll('div, span, label, p')).find(
        (el) => el.childElementCount === 0 && (el.innerText || '').trim() === '保存权限' && el.getBoundingClientRect().height > 0,
      );
      if (!titleEl) return { found: false, selected: '', labels: [] };
      let row = titleEl.parentElement;
      for (let i = 0; i < 6 && row; i++) {
        const t = row.innerText || '';
        const r = row.getBoundingClientRect();
        if (t.includes('允许') && t.includes('不允许') && r.height < 260) break;
        row = row.parentElement;
      }
      if (!row) return { found: false, selected: '', labels: [] };
      const labels = Array.from(row.querySelectorAll('label'))
        .map((lb) => {
          const inp = lb.querySelector('input');
          const r = lb.getBoundingClientRect();
          const text = (lb.innerText || '').trim();
          const checked = lb.getAttribute('data-checked') === 'true' || Boolean(inp?.checked);
          return { text, checked, x: r.left, y: r.top, width: r.width, height: r.height };
        })
        .filter((x) => (x.text === '允许' || x.text === '不允许') && x.width > 0 && x.height > 0);
      return { found: labels.length > 0, selected: labels.find((l) => l.checked)?.text || '', labels };
    });

  const before = await readState();
  if (!before.found || before.selected === target) {
    return { found: before.found, target, selected: before.selected };
  }
  await human.clickWithScroll(
    () => readState().then((st) => st.labels.find((l) => l.text === target) || null),
    { kind: 'button', step: 'dy_save_permission' },
  );
  await human.pause(400, 650, `切换抖音保存权限为${target}`);
  const after = await readState();
  console.log(`DOUYIN_SAVE_PERMISSION: ${after.selected || 'unknown'} (target=${target})`);
  return { found: true, target, selected: after.selected };
}

/**
 * Search and attach background music in Douyin image mode (`--music <query>`).
 */
async function selectDouyinImageMusic(page, human, query) {
  if (!query || query.toLowerCase() === 'none' || query === '不添加音乐') return;
  const openDrawer = await human.clickWithScroll(
    () =>
      page.evaluate(() => {
        const el =
          document.querySelector('.action-Q1y01k') ||
          Array.from(document.querySelectorAll('div, span, button')).find(
            (n) => n.childElementCount <= 1 && /^(选择音乐|修改音乐)$/.test((n.innerText || '').trim()) && n.getBoundingClientRect().height > 0 && n.getBoundingClientRect().height < 60,
          );
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.left, y: r.top, width: r.width, height: r.height };
      }),
    { kind: 'button', step: 'dy_image_open_music' },
  );
  if (!openDrawer.ok) return;
  await human.pause(1200, 1800, '打开抖音配乐抽屉');

  const filled = await human.fillInput(
    () =>
      page.evaluate(() => {
        const inp = Array.from(document.querySelectorAll('input')).find((i) => {
          const r = i.getBoundingClientRect();
          return r.width > 80 && r.height > 15 && /音乐|搜索|歌/.test(i.placeholder || '');
        });
        if (!inp) return null;
        const r = inp.getBoundingClientRect();
        return { x: r.left, y: r.top, width: r.width, height: r.height };
      }),
    query,
    { clearFirst: true, step: 'dy_image_search_music' },
  );
  if (!filled.ok) return;
  await human.pressKey('Enter');
  await human.pause(1800, 2400, `搜索抖音配乐 ${query}`);

  const chosen = await page.evaluate(() => {
    const box =
      document.querySelector('.music-collection-container-cTsB7J') ||
      document.querySelector('[class*="music-list"], [class*="music-search"]') ||
      document.body;
    const rows = Array.from(box.querySelectorAll('div')).filter((el) => {
      const r = el.getBoundingClientRect();
      const t = (el.innerText || '').trim();
      return r.height >= 44 && r.height <= 98 && r.width > 220 && /\d{2}:\d{2}/.test(t) && t.length < 160;
    });
    const leaf = rows.filter((el) => !rows.some((o) => o !== el && el.contains(o)));
    const mapped = leaf.slice(0, 8).map((el) => {
      const r = el.getBoundingClientRect();
      return { text: (el.innerText || '').replace(/\s+/g, ' ').trim(), x: r.left, y: r.top, width: r.width, height: r.height };
    });
    return mapped.find((s) => !/原声|DJ|搞笑|伤感|鬼畜|离别/.test(s.text)) || mapped[0] || null;
  });
  if (!chosen) return;
  await human.moveTo(chosen.x + chosen.width / 2, chosen.y + chosen.height / 2);
  await human.pause(500, 750);
  const useBox = await page.evaluate((yTarget) => {
    const b = Array.from(document.querySelectorAll('button, span, div')).find((el) => {
      if (el.childElementCount > 1) return false;
      const t = (el.innerText || '').trim();
      const r = el.getBoundingClientRect();
      return (t === '使用' || t === '使用音乐') && r.height > 14 && r.height < 55 && Math.abs(r.top + r.height / 2 - yTarget) < 55;
    });
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  }, chosen.y + chosen.height / 2);
  if (useBox) {
    await human.clickBox(useBox, { kind: 'button' });
    await human.pause(1000, 1500, '应用抖音配乐');
    await muteAndPauseMedia(page);
    console.log('DOUYIN_IMAGE_MUSIC_SET:', chosen.text);
  }
}

async function uploadDouyinCovers(page, human, { vertical, horizontal }) {
  if (!vertical && !horizontal) return { ok: false, skipped: true };
  console.log('[dy] 设置自定义封面:', JSON.stringify({ vertical: !!vertical, horizontal: !!horizontal }));

  const firstSlotKeyword = vertical ? '竖封面' : '横封面';
  const opened = await human.clickWithScroll(
    () =>
      page.evaluate((kw) => {
        const cards = Array.from(document.querySelectorAll('[class*="coverControl"]'));
        const card = cards.find((el) => (el.innerText || '').includes(kw)) || cards[0];
        const target = card?.querySelector('[class*="cover-"]') || card;
        if (!target) return null;
        const r = target.getBoundingClientRect();
        return r.width > 20 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
      }, firstSlotKeyword),
    { kind: 'button', step: 'dy_open_cover_modal' },
  );
  if (!opened.ok) {
    console.warn('[dy] 未找到封面设置卡片，跳过自定义封面');
    return { ok: false, reason: 'cover_card_not_found' };
  }

  // Wait for cover editor modal
  let modalOpen = false;
  for (let i = 0; i < 12; i++) {
    await human.pause(350, 550);
    modalOpen = await page.evaluate(() =>
      Array.from(document.querySelectorAll('.semi-modal, [role="dialog"], [class*="modal"]')).some(
        (m) => m.getBoundingClientRect().width > 400 && /设置竖封面|设置横封面|上传封面/.test(m.innerText || ''),
      ),
    );
    if (modalOpen) break;
  }
  if (!modalOpen) {
    console.warn('[dy] 封面编辑弹窗未打开');
    return { ok: false, reason: 'cover_modal_not_opened' };
  }

  const uploadedSlots = [];

  async function uploadSingleSlot(tabText, filePath) {
    // Switch top tab inside modal (「设置竖封面」 or 「设置横封面」)
    await human.clickWithScroll(
      () =>
        page.evaluate((lbl) => {
          const modals = Array.from(document.querySelectorAll('.semi-modal, [role="dialog"], [class*="modal"]')).filter(
            (m) => m.getBoundingClientRect().width > 400 && /设置竖封面|设置横封面|上传封面/.test(m.innerText || ''),
          );
          const modal = modals[modals.length - 1];
          if (!modal) return null;
          // Top header tabs have smaller y than bottom action button ("设置横封面")
          const hits = Array.from(modal.querySelectorAll('div, span, button'))
            .filter((el) => el.childElementCount <= 1 && (el.innerText || '').trim() === lbl && el.getBoundingClientRect().width > 20)
            .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
          const tab = hits[0];
          if (!tab) return null;
          const r = tab.getBoundingClientRect();
          return { x: r.left, y: r.top, width: r.width, height: r.height };
        }, tabText),
      { kind: 'button', step: `dy_cover_tab_${tabText}` },
    );
    await human.pause(650, 1050, `切换${tabText}`);

    // Dismiss optional 「使用此素材作为封面？」 -> 「直接编辑」 intermediate prompt
    const directEditBox = await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('button, div, span')).find((el) => {
        if (el.childElementCount > 1) return false;
        const r = el.getBoundingClientRect();
        return (el.innerText || '').trim() === '直接编辑' && r.width > 24 && r.height > 16;
      });
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: r.left, y: r.top, width: r.width, height: r.height };
    });
    if (directEditBox) {
      await human.clickBox(directEditBox, { kind: 'button' });
      await human.pause(750, 1100, '点击直接编辑');
    }

    const getUploadBtnBox = () =>
      page.evaluate(() => {
        const modals = Array.from(document.querySelectorAll('.semi-modal, [role="dialog"], [class*="modal"]')).filter(
          (m) => m.getBoundingClientRect().width > 400 && /设置竖封面|设置横封面|上传封面/.test(m.innerText || ''),
        );
        const modal = modals[modals.length - 1];
        if (!modal) return null;
        const btn = Array.from(modal.querySelectorAll('div, span, button')).find((el) => {
          const t = (el.innerText || '').replace(/\s+/g, '').trim();
          const r = el.getBoundingClientRect();
          return r.width > 30 && r.height > 20 && el.childElementCount <= 2 && /^\+?上传封面$|更换封面/.test(t);
        });
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        return { x: r.left, y: r.top, width: r.width, height: r.height };
      });

    const uploadBtnBox = await getUploadBtnBox();
    if (!uploadBtnBox) {
      console.warn(`[dy] ${tabText} 未找到「上传封面」按钮`);
      return false;
    }

    // Douyin cover modal creates dynamic file chooser on "+ 上传封面" click (verified live!)
    let attached = false;
    try {
      const chooserPromise = page.waitForFileChooser({ timeout: 10_000 });
      await human.clickBox(uploadBtnBox, { kind: 'button' });
      const chooser = await chooserPromise;
      await chooser.setFiles(filePath);
      attached = true;
    } catch {
      // Fallback: if an inline image input is present inside modal, set files directly
      const hasInlineInput = await page.evaluate(() => {
        const modals = Array.from(document.querySelectorAll('.semi-modal, [role="dialog"], [class*="modal"]')).filter(
          (m) => m.getBoundingClientRect().width > 400 && /设置竖封面|设置横封面|上传封面/.test(m.innerText || ''),
        );
        const modal = modals[modals.length - 1];
        return Boolean(modal?.querySelector('input[type="file"][accept*="image"]'));
      });
      if (hasInlineInput) {
        await page.setInputFiles('.semi-modal input[type="file"][accept*="image"], [role="dialog"] input[type="file"][accept*="image"]', filePath);
        attached = true;
      }
    }

    if (!attached) {
      console.warn(`[dy] ${tabText} 文件注入失败`);
      return false;
    }

    await human.pause(2200, 3400, `${tabText}上传渲染`);

    // If an intermediate crop confirmation ("确定" / "下一步" / "应用") pops up, click it
    await human.clickWithScroll(
      () =>
        page.evaluate(() => {
          const modals = Array.from(document.querySelectorAll('.semi-modal, [role="dialog"], [class*="modal"]')).filter(
            (m) => m.getBoundingClientRect().width > 240,
          );
          const topModal = modals[modals.length - 1];
          if (!topModal) return null;
          const btn = Array.from(topModal.querySelectorAll('button')).find((b) => {
            const t = (b.innerText || '').replace(/\s+/g, '').trim();
            return /^(确定|下一步|确认裁剪)$/.test(t) && !b.disabled && b.getBoundingClientRect().width > 20;
          });
          if (!btn) return null;
          const r = btn.getBoundingClientRect();
          return { x: r.left, y: r.top, width: r.width, height: r.height };
        }),
      { kind: 'button', step: `dy_cover_subconfirm_${tabText}` },
    );
    await human.pause(600, 1000);
    uploadedSlots.push(tabText);
    return true;
  }

  const hasBothTabs = await page.evaluate(() => {
    const texts = Array.from(document.querySelectorAll('div, span, button'))
      .filter((n) => n.childElementCount === 0 && n.getBoundingClientRect().width > 0)
      .map((n) => (n.textContent || '').trim());
    return texts.includes('设置竖封面') && texts.includes('设置横封面');
  });

  if (hasBothTabs) {
    if (vertical) await uploadSingleSlot('设置竖封面', vertical);
    if (horizontal) await uploadSingleSlot('设置横封面', horizontal);
  } else {
    // Independent single-slot modal (landscape videos): finish first slot, then open second card separately
    if (firstSlotKeyword === '竖封面' && vertical) {
      await uploadSingleSlot('设置竖封面', vertical);
    } else if (firstSlotKeyword === '横封面' && horizontal) {
      await uploadSingleSlot('设置横封面', horizontal);
    }
  }

  // Confirm cover modal with 「完成」
  const readCoverModalState = () =>
    page.evaluate(() => {
      const modals = Array.from(document.querySelectorAll('.semi-modal, .dy-creator-content-modal, [role="dialog"], [class*="modal"]')).filter(
        (m) => m.getBoundingClientRect().width > 400 && /设置竖封面|设置横封面|上传封面/.test(m.innerText || ''),
      );
      const modal = modals[modals.length - 1];
      if (!modal) {
        return { open: false, saving: false, doneBox: null, doneDisabled: false, closeBox: null, vw: window.innerWidth || 1280, vh: window.innerHeight || 720 };
      }
      const btn = Array.from(modal.querySelectorAll('button')).find(
        (b) => (b.innerText || '').replace(/\s+/g, '').trim() === '完成' && b.getBoundingClientRect().width > 20,
      );
      const doneDisabled = Boolean(btn && (btn.disabled || /disabled|loading/i.test(String(btn.className || ''))));
      const hasSpinner = Array.from(modal.querySelectorAll('.semi-spin, .semi-spin-wrapper, [class*="spin"], [class*="loading"]')).some((el) => {
        if (el.closest('[class*="recommend"]')) return false;
        const r = el.getBoundingClientRect();
        return r.width > 12 && r.height > 12;
      });
      let doneBox = null;
      if (btn && !doneDisabled) {
        let scroller = null;
        for (let el = btn.parentElement; el && el !== document.body; el = el.parentElement) {
          try {
            const st = getComputedStyle(el);
            if (/(auto|scroll)/.test(st.overflowY) && el.scrollHeight - el.clientHeight > 8) {
              scroller = el;
              break;
            }
          } catch {
            /* ignore */
          }
        }
        const container = scroller || modal.closest('.semi-modal-wrap, .dy-creator-content-modal-wrap, [class*="modal-wrap"]') || modal;
        const cr = container.getBoundingClientRect();
        const containerBox =
          cr.width > 120 && cr.height > 120
            ? { x: cr.left, y: cr.top, width: cr.width, height: cr.height }
            : null;
        const r = btn.getBoundingClientRect();
        doneBox = { x: r.left, y: r.top, width: r.width, height: r.height, containerBox };
      }
      const closeEl = Array.from(
        modal.querySelectorAll('.semi-modal-close, .dy-creator-content-modal-close, [class*="modal-close"], [aria-label="close"], [aria-label="关闭"]'),
      ).find((el) => {
        const r = el.getBoundingClientRect();
        return r.width >= 12 && r.height >= 12;
      });
      const cr2 = closeEl?.getBoundingClientRect();
      const closeBox = cr2 ? { x: cr2.left, y: cr2.top, width: cr2.width, height: cr2.height } : null;
      return {
        open: true,
        saving: doneDisabled || hasSpinner,
        doneBox,
        doneDisabled,
        closeBox,
        vw: window.innerWidth || 1280,
        vh: window.innerHeight || 720,
      };
    });

  const getDoneBtnBox = () => readCoverModalState().then((st) => st?.doneBox || null);

  const waitCoverModalClosed = async (maxTicks = 35) => {
    for (let i = 0; i < maxTicks; i++) {
      await human.pause(700, 1000);
      const st = await readCoverModalState();
      if (!st.open) return true;
    }
    return false;
  };

  let doneClicked = { ok: false };
  const preDoneState = await readCoverModalState();
  if (preDoneState.doneBox) {
    const b = preDoneState.doneBox;
    const inVp = b.x >= 4 && b.y >= 4 && b.x + b.width <= preDoneState.vw - 4 && b.y + b.height <= preDoneState.vh - 4;
    if (inVp) {
      await human.clickBox(b, { kind: 'button' });
      doneClicked = { ok: true, via: 'human_mouse', box: b };
    } else {
      doneClicked = await human.clickWithScroll(getDoneBtnBox, {
        kind: 'button',
        step: 'dy_cover_modal_done',
      });
    }
  } else {
    doneClicked = await human.clickWithScroll(getDoneBtnBox, {
      kind: 'button',
      step: 'dy_cover_modal_done',
    });
  }

  let closed = doneClicked.ok ? await waitCoverModalClosed(35) : false;

  // Recovery ONLY if modal is still open AND NOT actively saving/uploading (never interrupt active save!)
  if (!closed) {
    const postState = await readCoverModalState();
    if (postState.open && !postState.saving && postState.doneBox && !postState.doneDisabled) {
      const centered = await page.evaluate(() => {
        const modals = Array.from(document.querySelectorAll('.semi-modal, .dy-creator-content-modal, [role="dialog"], [class*="modal"]')).filter(
          (m) => m.getBoundingClientRect().width > 400 && /设置竖封面|设置横封面|上传封面/.test(m.innerText || ''),
        );
        const modal = modals[modals.length - 1];
        if (!modal) return null;
        const btn = Array.from(modal.querySelectorAll('button')).find((b) => {
          const t = (b.innerText || '').replace(/\s+/g, '').trim();
          return t === '完成' && !b.disabled && b.getBoundingClientRect().width > 20;
        });
        if (!btn) return null;
        btn.scrollIntoView({ block: 'center', inline: 'center' }); // @fingerprint-fallback: semi-modal cover confirm below viewport
        const r = btn.getBoundingClientRect();
        return {
          x: r.left,
          y: r.top,
          width: r.width,
          height: r.height,
          vw: window.innerWidth || 1280,
          vh: window.innerHeight || 720,
        };
      });

      if (centered) {
        await human.pause(240, 420);
        const latest = (await getDoneBtnBox()) || centered;
        const visLeft = Math.max(4, latest.x);
        const visRight = Math.min(centered.vw - 4, latest.x + latest.width);
        const visTop = Math.max(4, latest.y);
        const visBottom = Math.min(centered.vh - 4, latest.y + latest.height);
        const visW = visRight - visLeft;
        const visH = visBottom - visTop;
        if (visW >= Math.min(18, latest.width * 0.55) && visH >= Math.min(14, latest.height * 0.55)) {
          await human.clickBox({ x: visLeft, y: visTop, width: visW, height: visH }, { kind: 'button' });
        } else {
          human.telemetry?.recordFallback({
            code: 'FALLBACK_DOM_CLICK',
            severity: 'high',
            step: 'dy_cover_modal_done',
            message: '抖音封面弹窗「完成」按钮在 scrollIntoView 后仍被视口裁剪，已降级为 DOM click',
            recommendation: '建议保持 Ego Lite 窗口高度 >= 760px',
          });
          await page.evaluate(() => {
            const modals = Array.from(document.querySelectorAll('.semi-modal, .dy-creator-content-modal, [role="dialog"], [class*="modal"]')).filter(
              (m) => m.getBoundingClientRect().width > 400 && /设置竖封面|设置横封面|上传封面/.test(m.innerText || ''),
            );
            const modal = modals[modals.length - 1];
            const btn = modal && Array.from(modal.querySelectorAll('button')).find((b) => {
              const t = (b.innerText || '').replace(/\s+/g, '').trim();
              return t === '完成' && !b.disabled;
            });
            if (btn) btn.click(); // @fingerprint-fallback: semi-modal cover confirm clipped after scrollIntoView
          });
        }
        closed = await waitCoverModalClosed(20);
      }
    } else if (!postState.open) {
      closed = true;
    }
  }

  // Ensure a stuck cover modal never stays open and blocks downstream steps (e.g. 「自主声明」)
  if (!closed) {
    const stuck = await readCoverModalState();
    if (stuck.open && stuck.closeBox) {
      await human.clickBox(stuck.closeBox, { kind: 'button' });
      closed = await waitCoverModalClosed(6);
    }
    if (!closed) {
      await human.pressKey('Escape');
      closed = await waitCoverModalClosed(4);
    }
  }
  if (uploadedSlots.length) {
    console.log('DOUYIN_COVER_SET:', JSON.stringify({ slots: uploadedSlots, closed, dualTab: hasBothTabs }));
  }

  // In independent single-slot mode, open and upload the second cover card if provided
  if (!hasBothTabs && closed) {
    const secondNeeded = firstSlotKeyword === '竖封面' ? horizontal : vertical;
    if (secondNeeded) {
      const secondRes = await uploadDouyinCovers(page, human, {
        vertical: firstSlotKeyword === '横封面' ? vertical : null,
        horizontal: firstSlotKeyword === '竖封面' ? horizontal : null,
      });
      if (secondRes?.slots?.length) uploadedSlots.push(...secondRes.slots);
      return {
        ok: uploadedSlots.length > 0 && Boolean(secondRes?.ok),
        slots: uploadedSlots,
        reason: secondRes?.reason || null,
      };
    }
  }
  return {
    ok: uploadedSlots.length > 0 && closed,
    slots: uploadedSlots,
    reason: uploadedSlots.length === 0 ? 'no_slots_uploaded' : closed ? null : 'cover_modal_not_closed',
  };
}

async function pickDouyinTopicSuggestion(page, human, keyword) {
  for (let attempt = 0; attempt < 6; attempt++) {
    await human.pause(300, 460);
    const candidates = await page.evaluate(() => {
      const sels = [
        '.mention-suggest-item-container-TVOZMl > div',
        '[class*="mention-suggest-item"]',
        '[class*="mention-suggest"] [role="option"]',
        'div[class*="suggest-list"] > div',
      ];
      const seen = new Set();
      const rows = [];
      for (const sel of sels) {
        for (const el of Array.from(document.querySelectorAll(sel))) {
          if (seen.has(el)) continue;
          seen.add(el);
          const r = el.getBoundingClientRect();
          if (r.width <= 10 || r.height <= 10 || r.width > 520 || r.height > 72) continue;
          const text = (el.innerText || '').trim();
          if (!text) continue;
          rows.push({ idx: rows.length, text, x: r.left, y: r.top, width: r.width, height: r.height });
        }
      }
      if (!rows.length) {
        for (const el of Array.from(document.querySelectorAll('div[class*="suggest"] div, div[class*="mention"] div'))) {
          if (el.childElementCount > 4) continue;
          const r = el.getBoundingClientRect();
          if (r.width <= 40 || r.height <= 16 || r.width > 520 || r.height > 64) continue;
          const text = (el.innerText || '').trim();
          if (!text || !text.startsWith('#')) continue;
          rows.push({ idx: rows.length, text, x: r.left, y: r.top, width: r.width, height: r.height });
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
      if (score === 0) {
        const kwLower = keyword.toLowerCase();
        const cLower = clean.toLowerCase();
        if (cLower.includes(kwLower.slice(0, Math.min(4, kwLower.length))) && kwLower.length >= 2) {
          score = 220;
        }
      }
      if (!allowActivityTags && /活动|任务|激励|有奖|挑战赛|征集/.test(item.text) && score > 0) {
        score = Math.max(10, score - 260);
      }
      if (score > bestScore) {
        bestScore = score;
        best = { ...item, clean, score };
      }
    }

    if (best) {
      await human.clickBox(best, { kind: 'button' });
      return best;
    }
  }
  return null;
}

async function topUpRecommendedTopics(page, human, maxTotal = 5) {
  const existing = await page.evaluate(() => {
    const ed = document.querySelector('.zone-container.editor-kit-container');
    const txt = (ed?.innerText || '').replace(/\u00a0/g, ' ');
    const tags = txt.match(/#[^\s#]+/g) || [];
    return { count: tags.length, tags: tags.map((t) => t.replace(/^#/, '')) };
  });
  if (existing.count >= maxTotal) return;

  const chips = await page.evaluate(() => {
    const ed = document.querySelector('.zone-container.editor-kit-container');
    const box = ed?.closest('[class*="desc"], [class*="editor"]')?.parentElement || document;
    const nodes = Array.from(box.querySelectorAll('span, div, button, a')).filter((el) => {
      if (el.childElementCount > 1 || el.offsetWidth <= 0 || el.offsetHeight <= 0) return false;
      const t = (el.innerText || '').trim();
      return /^#[^\s]{2,16}$/.test(t) && t !== '#添加话题';
    });
    return nodes.slice(0, 20).map((el) => {
      const r = el.getBoundingClientRect();
      return { text: (el.innerText || '').trim(), x: r.left, y: r.top, width: r.width, height: r.height };
    });
  });

  const existingSet = new Set(existing.tags.map((t) => t.toLowerCase()));
  const ranked = chips
    .filter((c) => !existingSet.has(c.text.replace(/^#/, '').toLowerCase()))
    .map((c) => ({ ...c, score: scoreCandidateMatch(c.text, hotspotKeywords, { includeGeneralHints: true }) }))
    .filter((c) => c.score >= 100)
    .sort((a, b) => b.score - a.score);

  let added = 0;
  for (const chip of ranked) {
    if (existing.count + added >= maxTotal) break;
    await human.clickBox(chip, { kind: 'button' });
    added++;
    console.log('[dy] DOUYIN_RECOMMEND_TOPIC_ADDED:', chip.text);
    await human.pause(280, 560);
  }
}

async function associateDouyinHotspotAndActivity(page, human) {
  const hasHotspotVisible = await page.evaluate(() =>
    Array.from(document.querySelectorAll('*')).some(
      (el) => el.childElementCount === 0 && /关联热点/.test((el.innerText || '').trim()) && el.offsetWidth > 0,
    ),
  );
  if (!hasHotspotVisible) {
    const getExpandBox = () =>
      page.evaluate(() => {
        const header = Array.from(document.querySelectorAll('div, span, button')).find((el) => {
          const t = (el.innerText || '').replace(/\s+/g, '').trim();
          return (t === '扩展信息' || t === '展开扩展信息' || t === '展开更多') && el.offsetWidth > 0;
        });
        if (!header) return null;
        const r = header.getBoundingClientRect();
        return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
      });
    const exp = await human.clickWithScroll(getExpandBox, { kind: 'button', step: 'dy_expand_info' });
    if (exp.ok) await human.pause(600, 1000, '展开扩展信息');
  }

  const formProbe = await page.evaluate(() => {
    const labels = Array.from(document.querySelectorAll('div, span, label, p'))
      .filter((el) => el.childElementCount <= 1 && el.offsetWidth > 0)
      .map((el) => (el.innerText || '').replace(/\s+/g, ' ').trim())
      .filter((t) => /热点|活动|合集|扩展/.test(t) && t.length <= 32);
    return [...new Set(labels)].slice(0, 15);
  });
  console.log('[dy] hotspot/activity form labels:', JSON.stringify(formProbe));

  let hotspotAssociated = false;
  const getHotspotTrigger = () =>
    page.evaluate(() => {
      const lbl = Array.from(document.querySelectorAll('div, span, label')).find((el) => {
        const t = (el.innerText || '').replace(/\s+/g, '').trim();
        return (/^(?:申请)?关联热点/.test(t) || t === '热点') && el.childElementCount <= 2 && el.offsetWidth > 0;
      });

      const directPh = Array.from(document.querySelectorAll('input[placeholder*="热点"], div, span')).find((el) => {
        if (el.closest('.zone-container, [contenteditable="true"]')) return false;
        if (el.matches('input[placeholder*="热点"]')) return el.offsetWidth > 40;
        const t = (el.innerText || '').replace(/\s+/g, '').trim();
        return el.childElementCount <= 1 && (t === '点击输入热点词' || t === '请输入热点词') && el.offsetWidth > 40;
      });
      if (directPh) {
        const r = directPh.getBoundingClientRect();
        return { x: r.left, y: r.top, width: r.width, height: r.height, kind: 'direct' };
      }

      if (!lbl) return null;
      let box = lbl.parentElement;
      for (let d = 0; d < 2 && box; d++) {
        const br = box.getBoundingClientRect();
        if (br.height > 110 || box.querySelector('.zone-container')) break;
        const inp = box.querySelector('input:not([type="checkbox"]):not([type="radio"]):not([type="file"]), [role="combobox"], .semi-select');
        if (inp) {
          const ir = inp.getBoundingClientRect();
          if (ir.width > 40) {
            return { x: ir.left, y: ir.top, width: ir.width, height: ir.height, kind: 'row-control' };
          }
        }
        box = box.parentElement;
      }
      return null;
    });

  const initialTrigger = await getHotspotTrigger();
  if (initialTrigger) {
    for (const kw of hotspotKeywords.slice(0, 4)) {
      await human.clickWithScroll(getHotspotTrigger, { kind: 'input', step: 'dy_hotspot_input' });
      await human.pause(420, 640);
      await page.evaluate(() => {
        const active = document.activeElement;
        if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) return;
        const inp = Array.from(document.querySelectorAll('input[placeholder*="热点"], .semi-portal input, .semi-popover input')).find(
          (el) => el.offsetWidth > 30 && !el.closest('.zone-container'),
        );
        inp?.focus();
      });
      await human.clearFocused();
      await human.insertText(kw);
      await human.pause(1200, 1750, `热点搜索 ${kw}`);

      const opts = await page.evaluate(() => {
        const sels = [
          '.semi-portal .semi-select-option',
          '.semi-popover .semi-select-option',
          '.semi-select-option-list > *',
          '[role="listbox"] [role="option"]',
          '[class*="select-option"]',
          '[class*="hotspot"] [class*="item"]',
        ];
        const out = [];
        const seen = new Set();
        for (const sel of sels) {
          for (const el of Array.from(document.querySelectorAll(sel))) {
            if (seen.has(el) || el.closest('.zone-container, [contenteditable="true"]')) continue;
            seen.add(el);
            const r = el.getBoundingClientRect();
            if (r.width <= 30 || r.height <= 16) continue;
            const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
            if (!t || /暂无|无匹配|加载中|没有找到|未找到|点击输入热点词|请输入热点词/.test(t)) continue;
            out.push({ text: t, x: r.left, y: r.top, width: r.width, height: r.height });
          }
        }
        return out.slice(0, 15);
      });
      console.log(`[dy] hotspot options for "${kw}":`, JSON.stringify(opts.map((o) => o.text.slice(0, 40))));

      if (opts.length) {
        const ranked = opts
          .map((o) => {
            const rel = scoreHotspotRelevance(o.text, {
              title: rawTitle || title,
              body: bodyText,
              topics,
              explicitHotspot: job.hotspot || '',
              keywords: hotspotKeywords,
            });
            return { ...o, ...rel };
          })
          .sort((a, b) => Number(b.accepted) - Number(a.accepted) || b.score - a.score);
        const pick = ranked[0];
        if (pick && pick.accepted) {
          await human.clickBox(pick, { kind: 'button' });
          console.log(
            'DOUYIN_HOTSPOT_ASSOCIATED:',
            pick.text,
            JSON.stringify({ score: pick.score, matched: pick.matchedConcepts, coverage: pick.coverageRatio }),
          );
          hotspotAssociated = true;
          await human.pause(400, 700);
          break;
        }
        if (pick) {
          console.log(
            `[dy] skipped low-relevance hotspot "${pick.text.slice(0, 40)}" (reason=${pick.reason}, matched=${JSON.stringify(pick.matchedConcepts)}, coverage=${pick.coverageRatio})`,
          );
        }
      }
    }
    await human.pressKey('Escape');
    await human.pause(220, 420);
  }
  if (!hotspotAssociated) {
    console.log('[dy] no hotspot dropdown match available on current form');
  }

  // 2) 官方活动
  const activityMatch = await page.evaluate(() => {
    const lbl = Array.from(document.querySelectorAll('div, span, label')).find((el) => {
      const t = (el.innerText || '').replace(/\s+/g, '').trim();
      return /^官方活动/.test(t) && el.childElementCount <= 2 && el.offsetWidth > 0;
    });
    if (!lbl) return null;
    let box = lbl.parentElement;
    for (let d = 0; d < 2 && box; d++) {
      const br = box.getBoundingClientRect();
      if (br.height > 120 || box.querySelector('.zone-container')) break;
      const pills = Array.from(box.querySelectorAll('div, span, button')).filter((el) => {
        if (el === lbl || el.childElementCount > 2 || el.closest('.zone-container, [contenteditable="true"]')) return false;
        const r = el.getBoundingClientRect();
        const t = (el.innerText || '').trim();
        return r.width > 30 && r.height > 16 && r.height < 56 && t && !/^官方活动|活动详情|参与活动可|更多|\+\d+$/.test(t);
      });
      if (pills.length) {
        return pills.slice(0, 12).map((p) => {
          const r = p.getBoundingClientRect();
          return { text: (p.innerText || '').replace(/\s+/g, ' ').trim(), x: r.left, y: r.top, width: r.width, height: r.height };
        });
      }
      box = box.parentElement;
    }
    return null;
  });

  if (Array.isArray(activityMatch) && activityMatch.length) {
    console.log('[dy] official activity candidates:', JSON.stringify(activityMatch.map((a) => a.text.slice(0, 36))));
    const bestAct = activityMatch
      .map((a) => ({ ...a, score: scoreCandidateMatch(a.text, hotspotKeywords, { includeGeneralHints: true }) }))
      .filter((a) => a.score >= 100)
      .sort((a, b) => b.score - a.score)[0];
    if (bestAct) {
      await human.clickWithScroll(
        () =>
          page.evaluate((target) => {
            const hit = Array.from(document.querySelectorAll('div, span, button')).find(
              (el) => !el.closest('.zone-container') && (el.innerText || '').replace(/\s+/g, ' ').trim() === target && el.offsetWidth > 0,
            );
            if (!hit) return null;
            const r = hit.getBoundingClientRect();
            return { x: r.left, y: r.top, width: r.width, height: r.height };
          }, bestAct.text),
        { kind: 'button', step: 'dy_pick_activity' },
      );
      console.log('DOUYIN_ACTIVITY_ASSOCIATED:', bestAct.text);
      await human.pause(400, 700);
    }
  }
}

async function uploadDouyinVideoWithRetry(page, human, filePath) {
  const maxAttempts = Number(process.env.DOUYIN_UPLOAD_RETRIES || 3);
  const baseUploadTimeoutMs = Number(job.uploadTimeoutMs || process.env.DOUYIN_UPLOAD_TIMEOUT_MS || 600_000);
  const maxUploadTimeoutMs = Math.max(baseUploadTimeoutMs, 1_800_000);

  let lastReason = 'unknown';
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1) {
      console.warn(`[dy] 上传重试第 ${attempt}/${maxAttempts} 次（上次原因: ${lastReason}）...`);
      await page
        .goto('https://creator.douyin.com/creator-micro/content/upload', {
          waitUntil: 'domcontentloaded',
          timeout: 60000,
        })
        .catch(() => {});
      await suppressNativeFileDialog(page);
      await human.pause(2400, 4100, '重试上传页加载');
    }


    await guardDouyinStash(page, human, attempt === 1 && job.replaceStash === true);
    let inputReady = false;
    for (let i = 0; i < 20; i++) {
      inputReady = await page.evaluate(() => document.querySelectorAll('input[type="file"]').length > 0);
      if (inputReady) break;
      await new Promise((r) => setTimeout(r, 800));
    }
    if (!inputReady) {
      lastReason = 'file input not found on upload page';
      continue;
    }

    await guardDouyinStash(page, human, false);
    const attached = await human.attachFiles({
      files: filePath,
      readOnlyInputSelectors: [
        'input[type="file"][accept*="video"]',
        'input[type="file"][accept*=".mp4"]',
        'input[type="file"]',
      ],
      getUploadTriggerBox: () =>
        page.evaluate(() => {
          const btn = Array.from(document.querySelectorAll('button, label, div')).find((el) =>
            /点击上传|上传视频|拖拽视频/.test((el.innerText || '').trim()) && el.getBoundingClientRect().width > 60,
          );
          if (!btn) return null;
          const r = btn.getBoundingClientRect();
          return { x: r.left, y: r.top, width: r.width, height: r.height };
        }),
      step: 'dy_upload_video',
    });
    console.log('[dy] upload attached via:', attached.via);

    let enteredPost = false;
    for (let w = 0; w < 30; w++) {
      const st = await page.evaluate(() => {
        const url = location.href;
        const body = document.body?.innerText || '';
        const onPost = url.includes('/content/publish') || url.includes('/content/post/video');
        const hasTitle = !!document.querySelector('input[placeholder*="填写作品标题"]');
        const failed = /上传失败|上传异常|网络错误|格式不支持|文件损坏/.test(body);
        return { url, onPost, hasTitle, failed };
      });
      if (st.failed) {
        lastReason = 'upload failed immediately after file selection';
        break;
      }
      if (st.onPost || st.hasTitle) {
        console.log('publish page:', st.url);
        enteredPost = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
    if (!enteredPost) {
      if (lastReason === 'unknown') lastReason = 'did not enter publish page after file attach';
      continue;
    }

    const watchdog = createUploadWatchdog({
      baseTimeoutMs: baseUploadTimeoutMs,
      stallTimeoutMs: 240_000,
      maxTotalTimeoutMs: maxUploadTimeoutMs,
    });
    let ticks = 0;
    let settledTicks = 0;
    let uploadSucceeded = false;
    let uploadFailed = false;
    let lastWd = null;

    while (true) {
      const st = await page.evaluate(() => {
        const body = (document.body?.innerText || '').replace(/\s+/g, ' ');
        const hasTitle = !!document.querySelector('input[placeholder*="填写作品标题"]');
        const failed = /上传失败|上传异常|上传中断|网络异常|网络错误|转码失败/.test(body);
        const hasCancel = /取消上传/.test(body);
        const explicitDone = /上传成功|重新上传|更换视频/.test(body) && !hasCancel;
        const progEl = document.querySelector('[class*="upload"] [class*="progress"], [class*="upload"] [role="progressbar"]');
        const progTxt = progEl ? (progEl.innerText || progEl.getAttribute('aria-valuenow') || '').trim() : '';
        const pctMatch =
          body.match(/(?:已上传|上传中|正在上传|上传进度)[^\d%]{0,8}(\d{1,3})\s*%/) ||
          ((hasCancel || /上传中|正在上传/.test(body)) && progTxt ? progTxt.match(/(\d{1,3})\s*%?/) : null);
        const pct = pctMatch ? Number(pctMatch[1]) : null;
        const uploading =
          !failed &&
          !explicitDone &&
          (hasCancel ||
            /上传中|正在上传|上传过程中|等待上传|校验中|转码中|视频处理中/.test(body) ||
            (pct !== null && pct < 100));
        const doneSignal =
          explicitDone ||
          Array.from(document.querySelectorAll('video')).some((v) => v.readyState >= 1 || !!(v.currentSrc || v.src));
        return { hasTitle, failed, uploading, pct, doneSignal };
      });

      if (st.failed) {
        console.warn('[dy] 检测到视频上传失败状态:', JSON.stringify(st));
        lastReason = 'douyin reported upload failure';
        uploadFailed = true;
        break;
      }

      const progressKey = st.pct != null ? `${st.pct}%` : null;
      const wd = watchdog.update({ uploading: st.uploading, progressKey });
      lastWd = wd;

      if (ticks % 5 === 0 || wd.renewed || (st.uploading && ticks % 3 === 0)) {
        console.log('[dy] upload wait', Math.round(wd.elapsedMs / 1000) + 's', JSON.stringify(st), wd.renewed ? '(deadline renewed)' : '');
      }

      if (st.hasTitle && !st.uploading) {
        settledTicks++;
        if (st.doneSignal || settledTicks >= 3) {
          uploadSucceeded = true;
          break;
        }
      } else {
        settledTicks = 0;
      }

      if (wd.expired) {
        break;
      }

      ticks++;
      await new Promise((r) => setTimeout(r, 2000));
    }

    if (uploadSucceeded) {
      console.log('[dy] DOUYIN_UPLOAD_COMPLETE');
      return;
    }
    if (!uploadFailed) {
      lastReason = lastWd?.stalled
        ? `upload stalled for ${Math.round(watchdog.stallTimeoutMs / 1000)}s (last=${lastWd.lastProgressKey || 'unknown'})`
        : `upload timeout after ${Math.round((lastWd?.elapsedMs || baseUploadTimeoutMs) / 1000)}s`;
    }
  }

  throw new Error(`DOUYIN_UPLOAD_FAILED: ${lastReason}`);
}

const spaceCtx = await openPublishTab({
  spaceName: job.spaceName,
  spaceId: job.spaceId,
  profileId: job.profileId,
  platform: 'douyin',
});
const { task, page, existingLabels } = spaceCtx;
const telemetry = createTelemetryReporter({
  runId: job.runId,
  profileId: job.profileId,
  platform: 'douyin',
  mode,
  spaceId: spaceCtx.spaceId,
  spaceName: spaceCtx.spaceName,
  pageLabel: spaceCtx.pageLabel,
});
const human = createHumanSession(page, { preset: job.humanPreset, telemetry, tag: 'dy' });

let handoffForUser = false;

try {
  const uploadEntryUrl = isImageMode
    ? 'https://creator.douyin.com/creator-micro/content/upload?default-tab=3&enter_from=publish'
    : 'https://creator.douyin.com/creator-micro/content/upload';
  console.log(`Navigating Douyin upload (${isImageMode ? 'image' : 'video'})...`);
  await page
    .goto(uploadEntryUrl, {
      waitUntil: 'domcontentloaded',
      timeout: 60000,
    })
    .catch((e) => console.warn('[dy] goto note:', String(e?.message || e).slice(0, 140)));
  await suppressNativeFileDialog(page);
  await human.pause(2400, 4200, '上传页加载');
  await dismissDouyinNoticeBubble(page, human);

  const audit = await runRuntimeFingerprintProbe(page, { platform: 'douyin', profileId: job.profileId });
  telemetry.setFingerprintAudit(audit);
  telemetry.assertSafeToProceed({ allowRisk: job.allowFingerprintRisk, resultFile: job.resultFile });

  const curUrl = await page.url();
  console.log('Douyin URL:', curUrl);
  if (curUrl.includes('login') || curUrl.includes('passport')) {
    console.log('NEED_LOGIN_DOUYIN');
    handoffForUser = true;
    telemetry.emitReport({ status: 'need_login', url: curUrl, draftBackedUp: false, resultFile: job.resultFile });
    throw new Error('NEED_LOGIN_DOUYIN');
  }

  if (isImageMode) {
    await guardDouyinStash(page, human, job.replaceStash === true);
    let hasImgInput = await page.evaluate(() =>
      Array.from(document.querySelectorAll('input[type="file"]')).some((i) => (i.accept || '').includes('image')),
    );
    if (!hasImgInput) {
      await human.clickWithScroll(
        () =>
          page.evaluate(() => {
            const tab = Array.from(document.querySelectorAll('div, span, button')).find(
              (el) => el.childElementCount <= 1 && (el.innerText || '').trim() === '发布图文' && el.getBoundingClientRect().width > 20,
            );
            if (!tab) return null;
            const r = tab.getBoundingClientRect();
            return { x: r.left, y: r.top, width: r.width, height: r.height };
          }),
        { kind: 'button', step: 'dy_switch_image_tab' },
      );
      await human.pause(1500, 2200, '切换发布图文Tab');
    }
    await human.attachFiles({
      files: imagePaths,
      readOnlyInputSelectors: ['input[type="file"][accept*="image"]', 'input[type="file"]'],
      step: 'dy_upload_images',
    });
    console.log(`[dy] 已注入 ${imagePaths.length} 张图文图片，等待编辑页就绪...`);
    for (let w = 0; w < 30; w++) {
      const ready = await page.evaluate(() => Boolean(document.querySelector('input[placeholder*="作品标题"]'))).catch(() => false);
      if (ready) break;
      await new Promise((r) => setTimeout(r, 1500));
    }
    await muteAndPauseMedia(page);
    await human.pause(1800, 3000, '图文编辑页就绪');
  } else {
    await uploadDouyinVideoWithRetry(page, human, videoPath);
    await muteAndPauseMedia(page);
    await human.pause(2200, 3800, '上传处理');
  }

  // 1) Humanized title fill (zero prototype value setter)
  await human.fillInput(
    () =>
      page.evaluate(() => {
        const inp = document.querySelector('input[placeholder*="填写作品标题"]');
        if (!inp) return null;
        const r = inp.getBoundingClientRect();
        return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
      }),
    title,
    { clearFirst: true, step: 'dy_fill_title' },
  );
  await human.pause(750, 1650, '标题后');

  // 2) Focus description editor & write optional body
  await human.clickWithScroll(
    () =>
      page.evaluate(() => {
        const ed = document.querySelector('.zone-container.editor-kit-container');
        if (!ed) return null;
        const r = ed.getBoundingClientRect();
        return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
      }),
    { kind: 'input', step: 'dy_focus_desc' },
  );
  await human.pause(200, 450);
  await human.clearFocused();
  await human.pause(450, 900);

  if (bodyText) {
    // Line-by-line insertText + Enter prevents Douyin editor from injecting stray leading '*' on multiline paste
    const lines = bodyText.split(/\r?\n/);
    for (let li = 0; li < lines.length; li++) {
      if (lines[li]) await human.insertText(lines[li]);
      if (li < lines.length - 1 || topics.length) await human.pressKey('Enter');
      await human.pause(70, 130);
    }
    await human.pause(400, 800, '正文后');
  }

  // 3) Topics on one line (max 5) with explicit whitespace + `#` trigger guards to prevent hashtag gluing
  const readCaptionText = () =>
    page.evaluate(() => document.querySelector('.zone-container.editor-kit-container')?.innerText || '');

  for (let i = 0; i < topics.length; i++) {
    const t = topics[i];
    console.log(`topic #${t}`);

    // Ensure any preceding text or topic ends with whitespace so the previous hashtag is committed & separated.
    const preState = analyzeCaptionHashtagState(await readCaptionText(), t);
    if (!preState.endsWithWhitespace) {
      await human.pressKey('Space');
      await human.pause(140, 260);
    }

    const clickedTopicBtn = await human.clickWithScroll(
      () =>
        page.evaluate(() => {
          const btn = Array.from(document.querySelectorAll('*')).find(
            (el) => el.children.length === 0 && el.innerText?.trim() === '#添加话题' && el.offsetWidth > 0,
          );
          if (!btn) return null;
          const r = btn.getBoundingClientRect();
          return { x: r.left, y: r.top, width: r.width, height: r.height };
        }),
      { kind: 'button', step: 'dy_add_topic_btn' },
    );
    await human.pause(240, 480, '话题输入前');

    // Verify `#添加话题` actually injected a standalone `#` trigger; otherwise type `#` explicitly.
    const afterBtnState = analyzeCaptionHashtagState(await readCaptionText(), t);
    if (!clickedTopicBtn.ok || !afterBtnState.endsWithHashTrigger) {
      if (!afterBtnState.endsWithWhitespace) {
        await human.pressKey('Space');
        await human.pause(120, 220);
      }
      await human.typeAscii('#');
      await human.pause(180, 320);
    }
    await human.insertText(t);

    const matched = await pickDouyinTopicSuggestion(page, human, t);
    if (matched) {
      console.log(`[dy] DOUYIN_TOPIC_SUGGEST_PICKED: ${matched.text.replace(/\s+/g, ' ')}`);
      await human.pause(250, 450);
    } else {
      await human.pressKey('Escape');
      await human.pause(150, 350);
      const afterEscState = analyzeCaptionHashtagState(await readCaptionText(), t);
      if (!afterEscState.hasStandaloneTopic) {
        if (!afterEscState.endsWithWhitespace) {
          await human.pressKey('Space');
          await human.pause(100, 180);
        }
        await human.insertText(`#${t}`);
      }
    }

    const postState = analyzeCaptionHashtagState(await readCaptionText(), t);
    if (!postState.endsWithWhitespace) {
      await human.pressKey('Space');
    }
    await human.pause(420, 820, '话题间隔');
  }

  if (autoHotspot) {
    try {
      await topUpRecommendedTopics(page, human, 5);
    } catch (e) {
      console.warn('[dy] recommended topic top-up note:', String(e?.message || e).slice(0, 120));
    }
    try {
      await associateDouyinHotspotAndActivity(page, human);
    } catch (e) {
      console.warn('[dy] hotspot/activity note:', String(e?.message || e).slice(0, 120));
    }
    const postHotspotUrl = await page.url();
    if (!isDouyinPublishEditorUrl(postHotspotUrl)) {
      telemetry.recordFallback({
        code: 'UNEXPECTED_PAGE_NAVIGATION',
        severity: 'high',
        step: 'dy_auto_hotspot',
        message: `autoHotspot 执行后页面意外离开视频发布编辑页（当前 URL: ${postHotspotUrl}）`,
        recommendation: '建议重试时加上 --no-auto-hotspot，避免误点推荐卡片跳转离开编辑页',
      });
      telemetry.emitReport({
        status: 'editor_navigated_away',
        url: postHotspotUrl,
        draftBackedUp: false,
        resultFile: job.resultFile,
      });
      throw new Error(`DOUYIN_LEFT_PUBLISH_EDITOR_AFTER_HOTSPOT: ${postHotspotUrl}`);
    }
  }

  if (!isImageMode && (coverVertical || coverHorizontal)) {
    try {
      const coverRes = await uploadDouyinCovers(page, human, { vertical: coverVertical, horizontal: coverHorizontal });
      if (!coverRes?.ok && !coverRes?.skipped) {
        telemetry.recordFallback({
          code: 'COVER_UPLOAD_SLOT_FAILED',
          severity: 'medium',
          step: 'dy_cover_upload',
          message: `抖音自定义封面设置未确认（reason=${coverRes?.reason || 'unconfirmed'}, slots=${JSON.stringify(coverRes?.slots || [])}）`,
          recommendation: '请在保留打开的抖音发布页中手动检查并补传自定义封面',
        });
      }
      await ensureDouyinVideoPreviewTab(page, human);
    } catch (e) {
      const msg = String(e?.message || e).slice(0, 140);
      console.warn('[dy] 自定义封面设置 note:', msg);
      telemetry.recordFallback({
        code: 'COVER_UPLOAD_SLOT_FAILED',
        severity: 'medium',
        step: 'dy_cover_upload',
        message: `抖音自定义封面设置发生异常：${msg}`,
        recommendation: '请在保留打开的抖音发布页中手动检查并补传自定义封面',
      });
    }
  }

  if (isImageMode && musicQuery) {
    try {
      await selectDouyinImageMusic(page, human, musicQuery);
    } catch (e) {
      console.warn('[dy] 图文配乐 note:', String(e?.message || e).slice(0, 120));
    }
  }

  if (allowDownload !== null) {
    try {
      await setDouyinSavePermission(page, human, allowDownload);
    } catch (e) {
      console.warn('[dy] 保存权限设置 note:', String(e?.message || e).slice(0, 120));
    }
  }

  if (job.aiGenerated === true) {
    try {
      const aiRes = await declareDouyinAiGenerated(page, { human });
      if (!aiRes?.ok) {
        telemetry.recordFallback({
          code: 'AI_DECLARE_FAILED',
          severity: 'high',
          step: 'dy_ai_declare',
          message: `抖音「自主声明 → 内容由AI生成」设置失败（reason=${aiRes?.reason || 'unconfirmed'}, text="${aiRes?.text || ''}"）`,
          recommendation: '请在保留打开的抖音发布页中手动点击「自主声明 → 内容由AI生成」后再发布',
        });
      }
    } catch (e) {
      const msg = String(e?.message || e).slice(0, 120);
      console.warn('[dy] 自主声明 note:', msg);
      telemetry.recordFallback({
        code: 'AI_DECLARE_FAILED',
        severity: 'high',
        step: 'dy_ai_declare',
        message: `抖音「自主声明 → 内容由AI生成」设置异常：${msg}`,
        recommendation: '请在保留打开的抖音发布页中手动点击「自主声明 → 内容由AI生成」后再发布',
      });
    }
  }

  if (schedule) {
    try {
      console.log(`[dy] 设置定时发布: ${schedule.dateTimeStr}`);
      const radioClick = await human.clickWithScroll(
        () =>
          page.evaluate(() => {
            const hit = Array.from(document.querySelectorAll('label, div, span')).find(
              (el) => (el.innerText || '').trim() === '定时发布' && el.offsetWidth > 0,
            );
            const target = hit?.closest('label, [class*="radio"]') || hit;
            if (!target) return null;
            const r = target.getBoundingClientRect();
            return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
          }),
        { kind: 'button', step: 'dy_schedule_radio' },
      );
      if (radioClick.ok) {
        await human.pause(550, 950, '选择定时发布单选');
        const readScheduleInput = () =>
          page.evaluate(
            () => (document.querySelector('input[placeholder="日期和时间"], input[placeholder*="日期"]')?.value || '').trim(),
          );

        const applyDouyinScheduleOnce = async () => {
          const openInp = await human.clickWithScroll(
            () =>
              page.evaluate(() => {
                const inp = document.querySelector('input[placeholder="日期和时间"], input[placeholder*="日期"]');
                if (!inp) return null;
                const r = inp.getBoundingClientRect();
                return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
              }),
            { kind: 'input', step: 'dy_open_schedule_popover' },
          );
          if (!openInp.ok) return;
          await human.pause(550, 900, '打开抖音定时选择弹窗');
          // Pick target day cell in Semi-UI calendar (skip disabled / out-of-month cells)
          await human.clickWithScroll(
            () =>
              page.evaluate((dayStr) => {
                const pop = document.querySelector('.semi-datepicker-popover, .semi-popover-content');
                if (!pop) return null;
                const cells = Array.from(pop.querySelectorAll('.semi-datepicker-day:not(.semi-datepicker-day-disabled):not(.semi-datepicker-day-prev-month):not(.semi-datepicker-day-next-month), td'));
                const hit = cells.find((c) => {
                  const cls = String(c.className || '');
                  if (/disabled|prev|next|faded/i.test(cls)) return false;
                  const r = c.getBoundingClientRect();
                  return r.width > 12 && (c.innerText || '').trim() === dayStr;
                });
                if (!hit) return null;
                const r = hit.getBoundingClientRect();
                return { x: r.left, y: r.top, width: r.width, height: r.height };
              }, String(schedule.day)),
            { kind: 'button', step: 'dy_pick_schedule_day' },
          );
          await human.pause(350, 620);

          // Switch to time wheel via `.semi-datepicker-switch-time`
          const switchedTime = await human.clickWithScroll(
            () =>
              page.evaluate(() => {
                const pop = document.querySelector('.semi-datepicker-popover, .semi-popover-content');
                const tab = pop?.querySelector('.semi-datepicker-switch-time');
                if (!tab) return null;
                const r = tab.getBoundingClientRect();
                return r.width > 15 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
              }),
            { kind: 'button', step: 'dy_switch_schedule_time_tab' },
          );
          if (switchedTime.ok) {
            await human.pause(550, 850, '切换抖音时间滚轮');
            const hh = String(schedule.hour).padStart(2, '0');
            const mm = String(schedule.minute).padStart(2, '0');
            // Semi-UI `.semi-scrolllist-item-wheel` is a circular doubled wheel (48h / 120m):
            // always pick a visible matching `li` inside the wheel box, or spin via `human.smoothWheel`
            // in the shortest circular direction until a matching copy scrolls into view.
            const pickWheel = async (colIdx, val, unit, period) => {
              const targetNum = Number(val);
              for (let attempt = 0; attempt < 16; attempt++) {
                const st = await page.evaluate(
                  ({ idx, v, u }) => {
                    const pop = document.querySelector('.semi-datepicker-popover, .semi-popover-content');
                    const col = pop?.querySelectorAll('.semi-scrolllist-item-wheel')?.[idx];
                    if (!col) return null;
                    const cr = col.getBoundingClientRect();
                    const lis = Array.from(col.querySelectorAll('li'));
                    const selEl = lis.find((li) => /selected/i.test(li.className || ''));
                    const curNum = selEl ? Number((selEl.innerText || '').replace(/\D/g, '')) : NaN;
                    const matches = lis
                      .filter((li) => {
                        const t = (li.innerText || '').trim();
                        return t === v || t === `${v}${u}`;
                      })
                      .map((li) => {
                        const r = li.getBoundingClientRect();
                        return {
                          x: r.left,
                          y: r.top,
                          width: r.width,
                          height: r.height,
                          selected: /selected/i.test(li.className || ''),
                          inBox: r.width > 10 && r.top >= cr.top + 3 && r.bottom <= cr.bottom - 3,
                          dist: Math.abs((r.top + r.bottom) / 2 - (cr.top + cr.bottom) / 2),
                        };
                      })
                      .sort((a, b) => a.dist - b.dist);
                    return {
                      cr: { x: cr.left, y: cr.top, width: cr.width, height: cr.height },
                      curNum: Number.isFinite(curNum) ? curNum : null,
                      alreadySelected: matches.some((m) => m.selected),
                      visibleHit: matches.find((m) => m.inBox) || null,
                    };
                  },
                  { idx: colIdx, v: val, u: unit },
                );
                if (!st) break;
                if (st.alreadySelected) break;
                if (st.visibleHit) {
                  await human.clickBox(st.visibleHit, { kind: 'button' });
                  await human.pause(520, 780);
                  continue;
                }
                const diff =
                  st.curNum !== null
                    ? ((targetNum - st.curNum + period + period / 2) % period) - period / 2
                    : 6;
                const stepPx = Math.sign(diff || 1) * Math.max(110, Math.min(Math.abs(diff) * 36, 240));
                await human.smoothWheel(stepPx, { targetBox: st.cr });
                await human.pause(520, 760);
              }
            };
            await pickWheel(0, hh, '时', 24);
            await pickWheel(1, mm, '分', 60);
          }

          // Click neutral 「发布时间」 label directly via clickBox (NEVER clickWithScroll while
          // the Semi-UI wheel popover is open, or scrollToBox wheeling can spin the minute wheel!).
          const closeBox = await page.evaluate(() => {
            const lbl = Array.from(document.querySelectorAll('div, span, label')).find(
              (el) => el.childElementCount <= 1 && /^发布时间/.test((el.innerText || '').trim()) && el.getBoundingClientRect().width > 20,
            );
            if (!lbl) return null;
            const r = lbl.getBoundingClientRect();
            return r.top >= 0 && r.bottom <= window.innerHeight
              ? { x: r.left, y: r.top, width: r.width, height: r.height }
              : null;
          });
          if (closeBox) {
            await human.clickBox(closeBox, { kind: 'button' });
          } else {
            await human.pressKey('Escape');
          }
          await human.pause(450, 750);
        };

        let actualVal = '';
        let schedCheck = { matched: false, actualNormalized: null, expectedNormalized: schedule.dateTimeStr };
        for (let schedAttempt = 1; schedAttempt <= 2; schedAttempt++) {
          await applyDouyinScheduleOnce();
          actualVal = await readScheduleInput();
          schedCheck = matchesScheduleTime(actualVal, schedule);
          if (schedCheck.matched) {
            console.log(`DOUYIN_SCHEDULE_SET: ${actualVal} (verified=true, attempt=${schedAttempt})`);
            break;
          }
          console.warn(
            `[dy] 定时读回值不匹配 (attempt=${schedAttempt}/2): expected="${schedule.dateTimeStr}", actual="${actualVal || '<empty>'}"`,
          );
          if (schedAttempt < 2) await human.pause(450, 750, '重试抖音定时选择');
        }
        if (!schedCheck.matched) {
          telemetry.recordFallback({
            code: 'SCHEDULE_VERIFY_MISMATCH',
            severity: 'high',
            step: 'dy_schedule_verify',
            message: `抖音定时发布读回值不匹配：期望 "${schedule.dateTimeStr}"，实际 "${actualVal || '<empty>'}"`,
            recommendation: '请在保留打开的抖音页面中手动核对并修正定时发布时间后再点击发布',
          });
          console.warn(`DOUYIN_SCHEDULE_MISMATCH: expected="${schedule.dateTimeStr}" actual="${actualVal || '<empty>'}"`);
        }
      } else {
        console.warn('[dy] 未找到「定时发布」单选框');
      }
    } catch (e) {
      console.warn('[dy] 设置定时发布异常:', String(e?.message || e).slice(0, 120));
    }
  }

  // Guard: verify upload health before finalizing
  const preSaveHealth = await page.evaluate(() => {
    const body = (document.body?.innerText || '').replace(/\s+/g, ' ');
    return {
      failed: /上传失败|上传异常|上传中断|转码失败/.test(body),
      uploading: /取消上传|正在上传|上传中/.test(body),
    };
  });
  if (preSaveHealth.failed) {
    throw new Error('DOUYIN_UPLOAD_FAILED_BEFORE_READY');
  }
  if (preSaveHealth.uploading) {
    console.warn('[dy] 检测到仍在上传，追加等待完成...');
    for (let k = 0; k < 60; k++) {
      await new Promise((r) => setTimeout(r, 2000));
      const still = await page.evaluate(() => /取消上传|正在上传|上传中/.test(document.body?.innerText || ''));
      if (!still) break;
    }
  }

  // Seamless compatibility branch:
  // Douyin has NO real multi-draft box (only single-slot overwrite stash that drops hotspot/activity/schedule).
  // In `ready` mode, stay directly on `/content/publish` without clicking 「暂存离开」!
  if (mode === 'ready') {
    await human.scrollToTop();
    await human.pause(500, 900, '回顶便于核对');
    await safeShot(page, path.join(shotDir, 'douyin_ready_open.png'), { fullPage: true });
    const finalUrl = await page.url();
    if (!isDouyinPublishEditorUrl(finalUrl)) {
      telemetry.recordFallback({
        code: 'UNEXPECTED_PAGE_NAVIGATION',
        severity: 'high',
        step: 'dy_ready_final_url',
        message: `抖音 ready 模式结束时未停留在视频发布编辑页（当前 URL: ${finalUrl}）`,
        recommendation: '检查是否误触发页面跳转或被踢回作品管理页，重新在编辑页填表核对',
      });
      telemetry.emitReport({
        status: 'ready_unexpected_url',
        url: finalUrl,
        draftBackedUp: false,
        resultFile: job.resultFile,
      });
      throw new Error(`DOUYIN_READY_UNEXPECTED_URL: ${finalUrl}`);
    }
    console.log('DOUYIN_READY_OPEN_STOP_BEFORE_PUBLISH');
    console.log('spaceId', task.spaceId);
    telemetry.emitReport({
      status: 'ready_open',
      url: finalUrl,
      draftBackedUp: false,
      resultFile: job.resultFile,
    });
  } else {
    // Classic `draft` mode: click 「暂存离开」 and verify resume banner
    await human.scrollToBottom();
    await human.pause(900, 1600, '点暂存离开前');
    await safeShot(page, path.join(shotDir, 'douyin_before_draft.png'));

    const draftClick = await human.clickWithScroll(
      () =>
        page.evaluate(() => {
          const labels = ['暂存离开', '存草稿', '保存草稿', '保存为草稿'];
          const nodes = Array.from(document.querySelectorAll('button, [role="button"], span, div')).filter(
            (el) => el.offsetWidth > 0 && el.offsetHeight > 0,
          );
          for (const lbl of labels) {
            const hit = nodes
              .filter((el) => (el.innerText || '').replace(/\s+/g, '').trim() === lbl)
              .sort((a, b) => a.childElementCount - b.childElementCount)[0];
            if (hit) {
              const target = hit.closest('button, [role="button"]') || hit;
              const r = target.getBoundingClientRect();
              return { x: r.left, y: r.top, width: r.width, height: r.height };
            }
          }
          return null;
        }),
      { kind: 'button', step: 'dy_click_stash_leave' },
    );
    console.log('暂存离开点击:', JSON.stringify(draftClick));
    if (!draftClick.ok) throw new Error('DOUYIN_NO_STASH_LEAVE_BUTTON');

    await human.pause(1800, 3000, '等待暂存确认');
    await human.clickWithScroll(
      () =>
        page.evaluate(() => {
          const ok = Array.from(
            document.querySelectorAll('[class*="modal"] button, [role="dialog"] button, button'),
          ).find((b) => {
            const t = (b.innerText || '').replace(/\s+/g, '').trim();
            return (t === '确定' || t === '确认' || t === '暂存离开' || t === '保存') && b.offsetWidth > 0;
          });
          if (!ok) return null;
          const r = ok.getBoundingClientRect();
          return { x: r.left, y: r.top, width: r.width, height: r.height };
        }),
      { kind: 'button', step: 'dy_confirm_stash_modal' },
    );

    let draftSaved = false;
    for (let w = 0; w < 15; w++) {
      await new Promise((r) => setTimeout(r, 800));
      const st = await page.evaluate(() => {
        const body = (document.body?.innerText || '').replace(/\s+/g, ' ');
        return {
          url: location.href,
          hasResumeBanner: /上次未发布的视频|继续编辑/.test(body),
        };
      });
      if (st.hasResumeBanner) {
        draftSaved = true;
        break;
      }
      if (!st.url.includes('/content/upload') && !st.url.includes('/content/publish')) {
        break;
      }
    }
    await safeShot(page, path.join(shotDir, 'douyin_after_draft.png'));
    console.log(draftSaved ? 'DOUYIN_DRAFT_SAVED' : 'DOUYIN_DRAFT_UNCONFIRMED_CHECK_UPLOAD_BANNER');
    console.log('DOUYIN_STAGED_STOP_BEFORE_PUBLISH');
    console.log('spaceId', task.spaceId);
    telemetry.emitReport({
      status: draftSaved ? 'draft_saved' : 'draft_unconfirmed',
      url: await page.url(),
      draftBackedUp: draftSaved,
      resultFile: job.resultFile,
    });
  }
} catch (error) {
  if (/^DOUYIN_(EXISTING_STASH|STASH_)/.test(error.message)) {
    handoffForUser = true;
    telemetry.emitReport({ status: 'existing_stash', url: await page.url(), resultFile: job.resultFile });
  }
  throw error;
} finally {
  await finalizePublishTab({
    task,
    page,
    keepCurrent: mode === 'ready' || Boolean(job.keepOpen),
    existingLabels,
    handoffForUser,
  });
}
