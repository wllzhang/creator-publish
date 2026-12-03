/**
 * 微信视频号发布适配（有真草稿箱平台 · 支持 document / iframe / wujie-app shadowRoot · 无感兼容）：
 * - Step A（通用）：上传视频 → CloakBrowser 级拟人填短标题/描述/蓝色 #话题/推荐话题/活动/关定位/AI声明
 *   → 保持「不定时」点击「保存草稿」安全落库至 draftListManager 并核验。
 * - Step B（mode=ready 默认）：在 draftListManager 定位刚存草稿点击「继续编辑/编辑」重开编辑页
 *   → 若传了 --schedule-time，此时在编辑页补填「定时发表」日期时间（彻底打破草稿与定时互斥限制！）
 *   → 保留编辑页移交用户核对并点击「发表」。
 * - mode=draft：存草稿并核验后按 keepOpen 决定关闭或留页。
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
  evalAllRoots,
  normalizeTopics,
  deriveHotspotKeywords,
  cleanSuggestLabel,
  scoreCandidateMatch,
  parseScheduleTime,
  suppressNativeFileDialog,
  readImageDimensions,
  toChannelsShortTitle,
  createUploadWatchdog,
} from '../lib/ego_dom.mjs';
import { declareChannelsAiGenerated } from '../lib/ai_declare.mjs';

function existingFileOrNull(p) {
  if (!p) return null;
  const full = abs(p);
  return full && fs.existsSync(full.replace(/\//g, path.sep)) ? full : null;
}

const { job } = loadJob();
const mode = job.mode || 'ready';
const videoPath = abs(job.video);
const shortTitle = toChannelsShortTitle(job.shortTitle || job.title);
const topics = normalizeTopics(job.topics);
const postContent =
  job.body === ''
    ? ''
    : job.body != null
      ? String(job.body).trim()
      : String(job.title || '').trim();
const autoHotspot = job.autoHotspot !== false;
const hotspotKeywords = deriveHotspotKeywords(job);
const shotDir = resolveShotDir(job);
const schedule = parseScheduleTime(job.scheduleTime);

// Resolve WeChat Channels dual covers: 个人主页卡片 (3:4 vertical) + 分享卡片 (4:3 horizontal)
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
    if (!coverHorizontal) coverHorizontal = singleCover;
  }
}

if (!videoPath || !shortTitle) throw new Error('job 需要 video + title');

const spaceCtx = await openPublishTab({
  spaceName: job.spaceName,
  spaceId: job.spaceId,
  profileId: job.profileId,
  platform: 'weixin_channels',
});
const { task, existingLabels } = spaceCtx;
let page = spaceCtx.page;
const telemetry = createTelemetryReporter({
  platform: 'weixin_channels',
  mode,
  spaceId: spaceCtx.spaceId,
  spaceName: spaceCtx.spaceName,
  pageLabel: spaceCtx.pageLabel,
});
let human = createHumanSession(page, { preset: job.humanPreset, telemetry, tag: 'wxch' });

let handoffForUser = false;

async function uploadVideo(fileAbs) {
  // Wait for wujie-app micro-frontend to mount its upload card / file input
  for (let i = 0; i < 20; i++) {
    const mounted = await evalAllRoots(page, (roots) =>
      roots.some(
        ({ root }) =>
          Boolean(root.querySelector('input[type="file"][accept*="video"], input[type="file"]')) ||
          /支持上传|不超过20GB|上传视频/.test(root.body?.innerText || root.textContent || ''),
      ),
    ).catch(() => false);
    if (mounted) break;
    await human.pause(650, 950);
  }

  return human.attachFiles({
    files: fileAbs,
    readOnlyInputSelectors: [
      'input[type="file"][accept*="video"]',
      'input[type="file"]',
    ],
    getUploadTriggerBox: () =>
      evalAllRoots(page, (roots) => {
        for (const { root, offsetX, offsetY } of roots) {
          const inp = root.querySelector('input[type="file"][accept*="video"], input[type="file"]');
          if (inp) {
            const p = inp.parentElement || inp;
            const r = p.getBoundingClientRect();
            if (r.width > 40 && r.height > 40 && r.width < 600) {
              return { x: r.left + (offsetX || 0), y: r.top + (offsetY || 0), width: r.width, height: r.height };
            }
          }
          const cards = Array.from(root.querySelectorAll('div, section, label, span, button')).filter((el) => {
            const r = el.getBoundingClientRect();
            return (
              /支持上传|不超过20GB|点击上传|上传视频|添加视频/.test(el.innerText || '') &&
              r.width >= 80 &&
              r.width <= 460 &&
              r.height >= 40 &&
              r.height <= 560
            );
          });
          cards.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
          if (cards[0]) {
            const r = cards[0].getBoundingClientRect();
            return { x: r.left + (offsetX || 0), y: r.top + (offsetY || 0), width: r.width, height: r.height };
          }
        }
        return null;
      }),
    step: 'wxch_upload_video',
  });
}

async function waitUploadDone(
  timeoutMs = Number(job.uploadTimeoutMs || process.env.WEIXIN_CHANNELS_UPLOAD_TIMEOUT_MS || 600_000),
) {
  const watchdog = createUploadWatchdog({
    baseTimeoutMs: timeoutMs,
    stallTimeoutMs: 240_000,
    maxTotalTimeoutMs: Math.max(timeoutMs, 1_800_000),
  });
  let ticks = 0;
  let lastReady = false;
  while (true) {
    const st = await evalAllRoots(page, (roots) => {
      for (const { name, root } of roots) {
        const text = (root.body?.innerText || root.textContent || '').replace(/\s+/g, ' ');
        const videos = root.querySelectorAll('video').length;
        const hasEditor = !!root.querySelector('.input-editor, [contenteditable="true"]');
        const nearPct =
          text.match(/(?:上传中|正在上传|处理中|转码中|生成中|裁剪中|校验中|上传进度)[^%]{0,25}?(\d{1,3}(?:\.\d+)?)\s*%/) ||
          text.match(/(\d{1,3}(?:\.\d+)?)\s*%[^%]{0,20}?(?:上传中|正在上传|处理中|转码中|校验中)/);
        const progBar = root.querySelector('[role="progressbar"], [class*="progress-bar"], [class*="upload-progress"]');
        const barVal = progBar ? (progBar.getAttribute('aria-valuenow') || progBar.style?.width || '').trim() : '';
        const uploading = /上传中|正在上传|处理中|转码中|生成中|裁剪中|校验中/.test(text) || Boolean(nearPct);
        const ready = (videos > 0 || /删除视频|更换视频|编辑封面|删除/.test(text)) && hasEditor;
        const progressKey = [nearPct ? `${nearPct[1]}%` : '', barVal].filter(Boolean).join('|') || null;
        if (ready || uploading) {
          return { root: name, videos, uploading, ready, progressKey, snippet: text.slice(0, 120) };
        }
      }
      return { videos: 0, uploading: false, ready: false, progressKey: null, snippet: '' };
    });
    const wd = watchdog.update({ uploading: st.uploading, progressKey: st.progressKey });
    if (ticks % 5 === 0 || st.ready !== lastReady || wd.renewed) {
      console.log('upload wait', Math.round(wd.elapsedMs / 1000) + 's', st, wd.renewed ? '(deadline renewed)' : '');
    }
    lastReady = !!st.ready;
    if (st.ready && !st.uploading && ticks >= 4) return st;
    if (wd.expired) {
      throw new Error(
        wd.stalled
          ? `WEIXIN_CHANNELS_UPLOAD_STALLED (last=${wd.lastProgressKey || 'unknown'})`
          : `WEIXIN_CHANNELS_UPLOAD_TIMEOUT (${Math.round(wd.elapsedMs / 1000)}s, progress=${st.progressKey || 'none'})`,
      );
    }
    ticks++;
    await new Promise((r) => setTimeout(r, 2000));
  }
}

async function declareChannelsOriginal() {
  try {
    const readOrig = () =>
      evalAllRoots(page, (roots) => {
        for (const { name, root, offsetX, offsetY } of roots) {
          if (name === 'document') continue;
          const lbl = Array.from(root.querySelectorAll('label.ant-checkbox-wrapper, label')).find((l) =>
            /声明后，作品将展示原创标记|声明原创/.test((l.innerText || '').trim()),
          );
          if (!lbl) continue;
          // Antd/Vue controlled checkbox: NEVER trust raw `input.checked` (may drift if modal dismissed);
          // the visual checked class `.ant-checkbox-wrapper-checked` / `.ant-checkbox-checked` is authoritative!
          const checked = Boolean(
            lbl.classList?.contains('ant-checkbox-wrapper-checked') ||
              lbl.querySelector('.ant-checkbox-checked'),
          );
          const r = lbl.getBoundingClientRect();
          if (r.width > 10 && r.height > 10) {
            return {
              found: true,
              checked,
              x: r.left + (offsetX || 0),
              y: r.top + (offsetY || 0),
              width: Math.min(r.width, 40),
              height: r.height,
            };
          }
        }
        return { found: false, checked: false };
      });

    const st = await readOrig();
    if (!st.found) {
      console.warn('[wxch] 未找到「声明原创」勾选控件');
      return false;
    }
    if (st.checked) {
      console.log('WXCH_ORIGINAL_ALREADY_ON');
      return true;
    }

    const clickedBox = await human.clickWithScroll(
      () => readOrig().then((s) => (s.found ? { x: s.x, y: s.y, width: s.width, height: s.height } : null)),
      { kind: 'button', step: 'wxch_check_original' },
    );
    if (!clickedBox.ok) return false;
    await human.pause(950, 1500, '等待视频号原创权益弹窗');

    // Inside `.weui-desktop-dialog` (原创权益): ensure agreement checkbox is checked, then click primary 「声明原创」
    const needAgree = await evalAllRoots(page, (roots) => {
      for (const { name, root, offsetX, offsetY } of roots) {
        if (name === 'document') continue;
        const dlg = Array.from(root.querySelectorAll('.weui-desktop-dialog')).find(
          (d) => d.getBoundingClientRect().width > 200 && /原创权益|原创声明须知/.test(d.innerText || ''),
        );
        if (!dlg) continue;
        const cbLbl = dlg.querySelector('label.ant-checkbox-wrapper');
        const checked = Boolean(
          cbLbl?.classList?.contains('ant-checkbox-wrapper-checked') ||
            cbLbl?.querySelector('.ant-checkbox-checked'),
        );
        const r = cbLbl?.getBoundingClientRect();
        return {
          hasDialog: true,
          checked,
          box: r && r.width > 10 ? { x: r.left + (offsetX || 0), y: r.top + (offsetY || 0), width: r.width, height: r.height } : null,
        };
      }
      return { hasDialog: false, checked: false, box: null };
    });

    if (needAgree.hasDialog && !needAgree.checked && needAgree.box) {
      await human.clickBox(needAgree.box, { kind: 'button' });
      await human.pause(450, 750, '勾选视频号原创协议');
    }

    if (needAgree.hasDialog) {
      await human.clickWithScroll(
        () =>
          evalAllRoots(page, (roots) => {
            for (const { name, root, offsetX, offsetY } of roots) {
              if (name === 'document') continue;
              const dlg = Array.from(root.querySelectorAll('.weui-desktop-dialog')).find(
                (d) => d.getBoundingClientRect().width > 200 && /原创权益|原创声明须知/.test(d.innerText || ''),
              );
              if (!dlg) continue;
              const btn = Array.from(dlg.querySelectorAll('button.weui-desktop-btn_primary, button')).find(
                (b) => (b.innerText || '').trim() === '声明原创' && !b.disabled && b.getBoundingClientRect().width > 30,
              );
              if (!btn) continue;
              const r = btn.getBoundingClientRect();
              return { x: r.left + (offsetX || 0), y: r.top + (offsetY || 0), width: r.width, height: r.height };
            }
            return null;
          }),
        { kind: 'button', step: 'wxch_confirm_original_modal' },
      );
      await human.pause(900, 1400, '确认视频号声明原创');
    }

    const after = await readOrig();
    if (after.checked) {
      console.log('WXCH_ORIGINAL_DECLARED');
      return true;
    }
    console.warn('[wxch] 声明原创状态未确认:', JSON.stringify(after));
    return false;
  } catch (e) {
    console.warn('[wxch] 声明原创异常:', String(e?.message || e).slice(0, 120));
    return false;
  }
}

async function applyChannelsScheduleOnReopenedPage(sched) {
  if (!sched) return;
  try {
    console.log(`[wxch] mode=ready 重开草稿后补填定时发表: ${sched.dateTimeStr}`);
    const radioClick = await human.clickWithScroll(
      () =>
        evalAllRoots(page, (roots) => {
          for (const { name, root, offsetX, offsetY } of roots) {
            if (name === 'document') continue;
            const label = Array.from(root.querySelectorAll('label.weui-desktop-form__check-label, label, span')).find((el) => {
              const t = (el.innerText || '').replace(/\s+/g, '').trim();
              return t === '定时' && el.childElementCount <= 3 && el.getBoundingClientRect().width > 10;
            });
            if (label) {
              const target = label.closest('label, [class*="radio"]') || label;
              const r = target.getBoundingClientRect();
              return { x: r.left + (offsetX || 0), y: r.top + (offsetY || 0), width: r.width, height: r.height };
            }
          }
          return null;
        }),
      {
        kind: 'button',
        step: 'wxch_schedule_radio',
        fallbackFn: () =>
          evalAllRoots(page, (roots) => {
            for (const { name, root } of roots) {
              if (name === 'document') continue;
              const label = Array.from(root.querySelectorAll('label.weui-desktop-form__check-label, label')).find(
                (el) => (el.innerText || '').replace(/\s+/g, '').trim() === '定时',
              );
              if (label) {
                label.click(); // @fingerprint-fallback: wujie shadowRoot schedule radio fallback
                return true;
              }
            }
            return false;
          }),
      },
    );
    if (!radioClick.ok) {
      console.warn('[wxch] 未找到「定时发表」单选框，请在页面手动核对定时');
      return;
    }
    await human.pause(700, 1100, '开启定时发表单选');

    // Open `.weui-desktop-picker__date-time` calendar + time popup via `input[placeholder="请选择发表时间"]`
    const opened = await human.clickWithScroll(
      () =>
        evalAllRoots(page, (roots) => {
          for (const { name, root, offsetX, offsetY } of roots) {
            if (name === 'document') continue;
            const inp = root.querySelector('input[placeholder="请选择发表时间"], .weui-desktop-picker__date-time input');
            if (!inp) continue;
            const r = inp.getBoundingClientRect();
            if (r.width > 30 && r.height > 14) {
              return { x: r.left + (offsetX || 0), y: r.top + (offsetY || 0), width: r.width, height: r.height };
            }
          }
          return null;
        }),
      { kind: 'input', step: 'wxch_open_schedule_picker' },
    );
    if (!opened.ok) {
      console.warn('[wxch] 未找到「请选择发表时间」输入框');
      return;
    }
    await human.pause(700, 1100, '打开视频号发表时间弹窗');

    // Pick target day cell in calendar (skip `.weui-desktop-picker__faded` / `.weui-desktop-picker__disabled`)
    await human.clickWithScroll(
      () =>
        evalAllRoots(
          page,
          (roots, dayStr) => {
            for (const { name, root, offsetX, offsetY } of roots) {
              if (name === 'document') continue;
              const pop = root.querySelector('.weui-desktop-picker__date-time, .weui-desktop-picker__panel');
              if (!pop) continue;
              const tds = Array.from(pop.querySelectorAll('td')).filter((td) => {
                const a = td.querySelector('a') || td;
                const cls = `${td.className || ''} ${a.className || ''}`;
                if (/faded|disabled/.test(cls)) return false;
                const r = td.getBoundingClientRect();
                return r.width > 12 && (td.innerText || '').trim() === dayStr;
              });
              if (tds[0]) {
                const r = tds[0].getBoundingClientRect();
                return { x: r.left + (offsetX || 0), y: r.top + (offsetY || 0), width: r.width, height: r.height };
              }
            }
            return null;
          },
          String(sched.day),
        ),
      { kind: 'button', step: 'wxch_pick_schedule_day' },
    );
    await human.pause(450, 750, '选定视频号定时日期');

    // Fill editable `input[placeholder="请选择时间"]` (`HH:MM`) inside popup
    const filledTime = await human.fillInput(
      () =>
        evalAllRoots(page, (roots) => {
          for (const { name, root, offsetX, offsetY } of roots) {
            if (name === 'document') continue;
            const inp = root.querySelector('input[placeholder="请选择时间"]');
            if (!inp) continue;
            const r = inp.getBoundingClientRect();
            if (r.width > 20 && r.height > 14) {
              return { x: r.left + (offsetX || 0), y: r.top + (offsetY || 0), width: r.width, height: r.height };
            }
          }
          return null;
        }),
      sched.timeStr,
      { clearFirst: true, step: 'wxch_schedule_time_input' },
    );
    if (filledTime.ok) {
      await human.pressKey('Enter');
      await human.pause(500, 850, '视频号定时时间输入完成');
    }

    // Click neutral label 「定时发表」 to close picker popup & commit value
    await human.clickWithScroll(
      () =>
        evalAllRoots(page, (roots) => {
          for (const { name, root, offsetX, offsetY } of roots) {
            if (name === 'document') continue;
            const lbl = Array.from(root.querySelectorAll('.post-time-wrap .label, .form-item .label')).find(
              (el) => (el.innerText || '').trim() === '定时发表',
            );
            if (!lbl) continue;
            const r = lbl.getBoundingClientRect();
            if (r.width > 10) return { x: r.left + (offsetX || 0), y: r.top + (offsetY || 0), width: r.width, height: r.height };
          }
          return null;
        }),
      { kind: 'button', step: 'wxch_close_schedule_picker' },
    );
    await human.pause(450, 750);

    const finalVal = await evalAllRoots(page, (roots) => {
      for (const { name, root } of roots) {
        if (name === 'document') continue;
        const inp = root.querySelector('input[placeholder="请选择发表时间"]');
        if (inp) return (inp.value || '').trim();
      }
      return '';
    });
    console.log('WXCH_SCHEDULE_SET:', finalVal || sched.dateTimeStr);
  } catch (e) {
    console.warn('[wxch] 补填定时发表异常:', String(e?.message || e).slice(0, 120));
  }
}

async function uploadSingleChannelsCoverSlot(slotKind, filePath) {
  const isVert = slotKind === 'vertical';
  const labelHint = isVert ? '个人主页卡片' : '分享卡片';
  const ratioHint = isVert ? '3:4' : '4:3';

  const getCardBox = () =>
    evalAllRoots(
      page,
      (roots, cfg) => {
        for (const { name, root, offsetX, offsetY } of roots) {
          if (name === 'document') continue;
          const wrapSel = cfg.isVert
            ? '.vertical-cover-wrap .edit-btn, .vertical-cover-wrap .vertical-img-wrap, .vertical-cover-wrap'
            : '.horizon-cover-wrap .edit-btn, .horizontal-cover-wrap .edit-btn, .horizon-cover-wrap .horizon-img-wrap, .horizontal-cover-wrap .horizontal-img-wrap, .horizon-cover-wrap, .horizontal-cover-wrap';
          let target = root.querySelector(wrapSel);
          if (!target) {
            const allCards = Array.from(root.querySelectorAll('[class*="cover-wrap"], [class*="img-popover-wrap"]')).filter(
              (el) => el.getBoundingClientRect().width > 30 && el.getBoundingClientRect().height > 30,
            );
            target = allCards.find((el) => (el.innerText || '').includes(cfg.labelHint) || (el.innerText || '').includes(cfg.ratioHint));
            if (!target && allCards.length >= 2) {
              target = cfg.isVert ? allCards[0] : allCards[1];
            }
          }
          if (target) {
            const r = target.getBoundingClientRect();
            if (r.width > 20 && r.height > 20) {
              return { x: r.left + (offsetX || 0), y: r.top + (offsetY || 0), width: r.width, height: r.height };
            }
          }
        }
        return null;
      },
      { isVert, labelHint, ratioHint },
    );

  // Wait briefly if this cover slot still shows 「生成中」 right after video upload
  for (let w = 0; w < 10; w++) {
    const readyCard = await getCardBox();
    if (readyCard && readyCard.width > 20 && readyCard.height >= 14) break;
    await human.pause(500, 800);
  }

  const openClick = await human.clickWithScroll(getCardBox, {
    kind: 'button',
    step: `wxch_open_cover_${slotKind}`,
  });
  if (!openClick.ok) {
    console.warn(`[wxch] 未找到${labelHint}(${ratioHint})封面编辑入口`);
    return false;
  }

  // Wait for cover editor dialog (.crop-area / 「上传封面」)
  let uploadBtnBox = null;
  for (let i = 0; i < 12; i++) {
    await human.pause(450, 750);
    uploadBtnBox = await evalAllRoots(page, (roots) => {
      for (const { name, root, offsetX, offsetY } of roots) {
        if (name === 'document') continue;
        const wrap = Array.from(root.querySelectorAll('.crop-area .wrap, .cover-slider-wrap .wrap, div, span')).find((el) => {
          const t = (el.innerText || '').replace(/\s+/g, '').trim();
          const r = el.getBoundingClientRect();
          return r.width >= 30 && r.height >= 20 && el.childElementCount <= 2 && t === '上传封面';
        });
        if (wrap) {
          const r = wrap.getBoundingClientRect();
          return { x: r.left + (offsetX || 0), y: r.top + (offsetY || 0), width: r.width, height: r.height };
        }
      }
      return null;
    });
    if (uploadBtnBox) break;
  }

  if (!uploadBtnBox) {
    console.warn(`[wxch] ${labelHint}封面弹窗未出现「上传封面」入口`);
    await human.pressKey('Escape');
    return false;
  }

  let attached = false;
  try {
    const chooserPromise = page.waitForFileChooser({ timeout: 10_000 });
    await human.clickBox(uploadBtnBox, { kind: 'button' });
    const chooser = await chooserPromise;
    await chooser.setFiles(filePath);
    attached = true;
  } catch (e) {
    console.warn(`[wxch] ${labelHint} fileChooser note:`, String(e?.message || e).slice(0, 100));
  }

  if (!attached) {
    await human.pressKey('Escape');
    return false;
  }

  await human.pause(2200, 3400, `${labelHint}封面上传与裁剪预览`);

  // Click 「确认」 in `.cover-set-footer`
  const confirmed = await human.clickWithScroll(
    () =>
      evalAllRoots(page, (roots) => {
        for (const { name, root, offsetX, offsetY } of roots) {
          if (name === 'document') continue;
          const btn =
            root.querySelector('.cover-set-footer button.weui-desktop-btn_primary') ||
            Array.from(root.querySelectorAll('.weui-desktop-dialog__ft button, .finder-dialog-footer button, button')).find(
              (b) => /^(确认|确定|完成)$/.test((b.innerText || '').trim()) && !b.disabled && b.getBoundingClientRect().width > 20,
            );
          if (btn) {
            const r = btn.getBoundingClientRect();
            return { x: r.left + (offsetX || 0), y: r.top + (offsetY || 0), width: r.width, height: r.height };
          }
        }
        return null;
      }),
    { kind: 'button', step: `wxch_cover_confirm_${slotKind}` },
  );

  await human.pause(1400, 2200, `${labelHint}封面确认后`);
  if (!confirmed.ok) {
    await human.pressKey('Escape');
    await human.pause(500, 800);
    return false;
  }
  console.log(`WXCH_COVER_SET:${slotKind} (${labelHint} ${ratioHint})`);
  return true;
}

async function uploadChannelsCovers() {
  if (!coverVertical && !coverHorizontal) return;
  console.log('[wxch] 设置视频号自定义封面:', JSON.stringify({ vertical: !!coverVertical, horizontal: !!coverHorizontal }));
  if (coverVertical) {
    await uploadSingleChannelsCoverSlot('vertical', coverVertical);
  }
  if (coverHorizontal) {
    await uploadSingleChannelsCoverSlot('horizontal', coverHorizontal);
  }
}

async function reopenChannelsDraftForReady(needles) {
  console.log('[wxch] mode=ready: 正在从视频号草稿箱重新打开刚存草稿编辑页...');
  if (!/draftListManager/.test(await page.url())) {
    await page
      .goto('https://channels.weixin.qq.com/platform/post/draftListManager', { waitUntil: 'load' })
      .catch(() => {});
  }

  // Wait for wujie-shadow draft rows (`.post-draft-item` inside `.post-list-body`) to render
  let targetRowBox = null;
  for (let i = 0; i < 20; i++) {
    targetRowBox = await evalAllRoots(
      page,
      (roots, nList) => {
        for (const { name, root, offsetX, offsetY } of roots) {
          if (name === 'document') continue;
          const rows = Array.from(
            root.querySelectorAll('.post-draft-item, .draft-list-wrapper .post-list-body > *, .post-list-body'),
          ).filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 120 && r.height > 40;
          });
          if (!rows.length) continue;
          const matched = rows.find((row) => nList.some((n) => n && (row.innerText || '').includes(n))) || rows[0];
          const r = matched.getBoundingClientRect();
          return { x: r.left + (offsetX || 0), y: r.top + (offsetY || 0), width: r.width, height: r.height };
        }
        return null;
      },
      needles,
    );
    if (targetRowBox) break;
    await human.pause(700, 1000);
  }

  if (!targetRowBox) {
    console.warn('[wxch] 草稿箱未找到草稿行，保留草稿箱列表页供人工打开');
    return false;
  }

  // Hover matched row so WeChat Channels reveals the `.opr-item` edit icon (`svg.icon-edit`)!
  const hoverX = Math.min(700, targetRowBox.x + targetRowBox.width * 0.4);
  const hoverY = targetRowBox.y + Math.min(55, targetRowBox.height * 0.5);
  await human.moveTo(hoverX, hoverY);
  await human.pause(600, 950, '悬停视频号草稿行显示编辑图标');

  const beforeTabs = await snapshotSpaceTabs(task);
  const clickedEdit = await human.clickWithScroll(
    () =>
      evalAllRoots(
        page,
        (roots, nList) => {
          for (const { name, root, offsetX, offsetY } of roots) {
            if (name === 'document') continue;
            const rows = Array.from(
              root.querySelectorAll('.post-draft-item, .draft-list-wrapper .post-list-body > *, .post-list-body'),
            ).filter((el) => el.getBoundingClientRect().width > 120 && el.getBoundingClientRect().height > 40);
            const matched = rows.find((row) => nList.some((n) => n && (row.innerText || '').includes(n))) || rows[0];
            if (!matched) continue;
            // Live-verified selector: `.opr-item` containing `svg.icon-edit` (NEVER `weui-icon-outlined-delete`!)
            const oprItems = Array.from(matched.querySelectorAll('.opr-item'));
            const editItem =
              oprItems.find(
                (el) =>
                  (el.querySelector('svg.icon-edit, use[href="#icon-edit"], use[xlink\\:href="#icon-edit"]') ||
                    /icon-edit/.test(el.innerHTML)) &&
                  !/delete/i.test(el.innerHTML),
              ) ||
              oprItems.find((el) => !/delete/i.test(el.innerHTML) && el.getBoundingClientRect().width > 10);
            if (editItem) {
              const r = editItem.getBoundingClientRect();
              if (r.width > 10 && r.height > 10) {
                return { x: r.left + (offsetX || 0), y: r.top + (offsetY || 0), width: r.width, height: r.height };
              }
            }
          }
          return null;
        },
        needles,
      ),
    {
      kind: 'button',
      step: 'wxch_reopen_draft_edit',
      fallbackFn: () =>
        evalAllRoots(
          page,
          (roots, nList) => {
            for (const { name, root } of roots) {
              if (name === 'document') continue;
              const rows = Array.from(
                root.querySelectorAll('.post-draft-item, .draft-list-wrapper .post-list-body > *, .post-list-body'),
              );
              const matched = rows.find((row) => nList.some((n) => n && (row.innerText || '').includes(n))) || rows[0];
              const editItem = Array.from(matched?.querySelectorAll('.opr-item') || []).find(
                (el) => /icon-edit/.test(el.innerHTML) && !/delete/i.test(el.innerHTML),
              );
              if (editItem) {
                editItem.click(); // @fingerprint-fallback: wujie shadowRoot draft edit icon fallback
                return true;
              }
            }
            return false;
          },
          needles,
        ),
    },
  );

  if (!clickedEdit.ok) {
    console.warn('[wxch] 未定位到草稿编辑图标（svg.icon-edit），保留草稿箱列表页供人工打开');
    return false;
  }

  const popupPage = await adoptNewTabIfOpened(task, beforeTabs, { waitMs: 3500 });
  if (popupPage) {
    await page.close().catch(() => {});
    page = popupPage;
    human = createHumanSession(page, { preset: job.humanPreset, telemetry, tag: 'wxch' });
  }

  for (let i = 0; i < 25; i++) {
    await human.pause(700, 1100);
    const ready = await evalAllRoots(page, (roots) => {
      for (const { root } of roots) {
        if (root.querySelector('input[placeholder*="短标题"], .post-desc-box [contenteditable="true"], .input-editor')) {
          return true;
        }
      }
      return false;
    }).catch(() => false);
    if (ready) {
      await human.pause(1200, 2000, '视频号草稿编辑页就绪');
      return true;
    }
  }
  return false;
}

try {
  await page.goto('https://channels.weixin.qq.com/platform/post/create', { waitUntil: 'load' }).catch(() => {});
  await suppressNativeFileDialog(page);
  await human.pause(3200, 5200, '创建页加载');

  const audit = await runRuntimeFingerprintProbe(page, { platform: 'weixin_channels', profileId: job.profileId });
  telemetry.setFingerprintAudit(audit);
  telemetry.assertSafeToProceed({ allowRisk: job.allowFingerprintRisk, resultFile: job.resultFile });

  const curUrl = await page.url();
  console.log('Weixin Channels URL:', curUrl);
  if (curUrl.includes('login')) {
    console.log('NEED_LOGIN_WEIXIN_CHANNELS');
    handoffForUser = true;
    telemetry.emitReport({ status: 'need_login', url: curUrl, draftBackedUp: false, resultFile: job.resultFile });
    throw new Error('NEED_LOGIN_WEIXIN_CHANNELS');
  }

  const how = await uploadVideo(videoPath);
  console.log('upload via', how.via);
  await waitUploadDone();
  await human.pause(1800, 3400, '上传完成后');

  // 0.5) Optional custom covers (个人主页卡片 3:4 竖封面 + 分享卡片 4:3 横封面)
  if (coverVertical || coverHorizontal) {
    try {
      await uploadChannelsCovers();
    } catch (e) {
      console.warn('[wxch] 自定义封面设置 note:', String(e?.message || e).slice(0, 120));
    }
  }

  // 1) Short title (humanized fill, no prototype setter)
  const titleFilled = await human.fillInput(
    () =>
      evalAllRoots(page, (roots) => {
        for (const { root, offsetX, offsetY } of roots) {
          const input = root.querySelector(
            'input[placeholder="填写短标题有机会获得更多流量"], input[placeholder*="短标题"]',
          );
          if (input) {
            const r = input.getBoundingClientRect();
            if (r.width > 20 && r.height > 14) {
              return { x: r.left + (offsetX || 0), y: r.top + (offsetY || 0), width: r.width, height: r.height };
            }
          }
        }
        return null;
      }),
    shortTitle,
    { clearFirst: true, step: 'wxch_short_title' },
  );
  if (!titleFilled.ok) throw new Error('WEIXIN_CHANNELS_NO_SHORT_TITLE_INPUT');
  await human.pause(900, 1750, '短标题后');

  // 2) Description editor + topics
  const editorClicked = await human.clickWithScroll(
    () =>
      evalAllRoots(page, (roots) => {
        for (const { root, offsetX, offsetY } of roots) {
          const editor = root.querySelector(
            '.post-desc-box [contenteditable="true"], .input-editor, [contenteditable="true"]',
          );
          if (editor) {
            const r = editor.getBoundingClientRect();
            if (r.width > 20 && r.height > 14) {
              return { x: r.left + (offsetX || 0), y: r.top + (offsetY || 0), width: r.width, height: r.height };
            }
          }
        }
        return null;
      }),
    { kind: 'input', step: 'wxch_desc_editor' },
  );

  if (editorClicked.ok) {
    await human.pause(240, 440);
    await human.clearFocused();
    await human.pause(240, 440);

    if (postContent) {
      await human.insertText(postContent);
      await human.pause(240, 460);
    }

    if (topics.length) {
      if (postContent) {
        await human.pressKey('Enter');
        await human.pause(200, 400);
      }
      for (const kw of topics) {
        const beforeSpanCount = await evalAllRoots(page, (roots) => {
          for (const { root } of roots) {
            const ed = root.querySelector(
              '.post-desc-box [contenteditable="true"], .input-editor, [contenteditable="true"]',
            );
            if (ed) return ed.querySelectorAll('span.hl.topic, span[data-type="topic"]').length;
          }
          return 0;
        });

        const clickedTopicBtn = await human.clickWithScroll(
          () =>
            evalAllRoots(page, (roots) => {
              for (const { root, offsetX, offsetY } of roots) {
                const btn = Array.from(root.querySelectorAll('div, button, span')).find(
                  (el) => (el.innerText || '').trim() === '#话题' && el.getBoundingClientRect().width > 0,
                );
                if (btn) {
                  const r = btn.getBoundingClientRect();
                  return { x: r.left + (offsetX || 0), y: r.top + (offsetY || 0), width: r.width, height: r.height };
                }
              }
              return null;
            }),
          { kind: 'button', step: 'wxch_topic_btn' },
        );
        if (!clickedTopicBtn.ok) await human.typeAscii('#');
        await human.pause(280, 480);
        await human.insertText(kw);
        await human.pause(550, 900);

        const suggestItems = await evalAllRoots(page, (roots) => {
          const out = [];
          const sels = [
            '[class*="topic-suggest"] [class*="item"]',
            '[class*="suggest"] [class*="item"]',
            '[class*="mention"] [class*="item"]',
            '[class*="topic"] ul li',
            '[class*="popover"] li',
            '[role="option"]',
          ];
          for (const { name, root, offsetX, offsetY } of roots) {
            const seen = new Set();
            for (const sel of sels) {
              for (const el of Array.from(root.querySelectorAll(sel))) {
                if (seen.has(el) || el.closest('[contenteditable="true"]')) continue;
                seen.add(el);
                const r = el.getBoundingClientRect();
                const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
                if (r.width <= 20 || r.height <= 14 || r.height > 72 || !t || t === '#话题') continue;
                out.push({
                  root: name,
                  text: t,
                  x: r.left + (offsetX || 0),
                  y: r.top + (offsetY || 0),
                  width: r.width,
                  height: r.height,
                });
              }
            }
          }
          return out.slice(0, 15);
        });

        let pickedSuggest = false;
        if (suggestItems.length) {
          const ranked = suggestItems
            .map((it) => ({
              ...it,
              score: scoreCandidateMatch(cleanSuggestLabel(it.text), [kw, ...hotspotKeywords]),
            }))
            .filter((it) => it.score >= 350)
            .sort((a, b) => b.score - a.score);
          const pick = ranked[0];
          if (pick) {
            await human.clickBox(pick, { kind: 'button' });
            pickedSuggest = true;
            console.log('WXCH_TOPIC_SUGGEST_PICKED:', pick.text);
            await human.pause(250, 450);
          }
        }

        const afterSpanCount = await evalAllRoots(page, (roots) => {
          for (const { root } of roots) {
            const ed = root.querySelector(
              '.post-desc-box [contenteditable="true"], .input-editor, [contenteditable="true"]',
            );
            if (ed) return ed.querySelectorAll('span.hl.topic, span[data-type="topic"]').length;
          }
          return 0;
        });

        if (!pickedSuggest || afterSpanCount <= beforeSpanCount) {
          await human.pressKey('Space');
        }
        await human.pause(350, 620);
      }

      const topicSpans = await evalAllRoots(page, (roots) => {
        for (const { root } of roots) {
          const ed = root.querySelector(
            '.post-desc-box [contenteditable="true"], .input-editor, [contenteditable="true"]',
          );
          if (ed) return ed.querySelectorAll('span.hl.topic, span[data-type="topic"]').length;
        }
        return 0;
      });
      console.log('topic spans rendered:', topicSpans, 'of', topics.length);

      if (autoHotspot && topicSpans < 5) {
        const recTopics = await evalAllRoots(page, (roots) => {
          const out = [];
          for (const { root, offsetX, offsetY } of roots) {
            const ed = root.querySelector('.post-desc-box [contenteditable="true"], .input-editor');
            const box = ed?.closest('.post-desc-box') || ed?.parentElement?.parentElement;
            if (!box) continue;
            for (const el of Array.from(box.querySelectorAll('span, div, button, a'))) {
              if (el.closest('[contenteditable="true"]') || el.childElementCount > 1) continue;
              const t = (el.innerText || '').trim();
              const r = el.getBoundingClientRect();
              if (r.width > 0 && /^#[^\s]{2,16}$/.test(t) && t !== '#话题') {
                out.push({ text: t, x: r.left + (offsetX || 0), y: r.top + (offsetY || 0), width: r.width, height: r.height });
              }
            }
          }
          return out.slice(0, 12);
        });
        const seenRec = new Set(topics.map((t) => t.toLowerCase()));
        const rankedRec = recTopics
          .filter((item) => !seenRec.has(item.text.replace(/^#/, '').toLowerCase()))
          .map((item) => ({ ...item, score: scoreCandidateMatch(item.text, hotspotKeywords, { includeGeneralHints: true }) }))
          .filter((x) => x.score >= 100)
          .sort((a, b) => b.score - a.score)
          .slice(0, Math.min(2, 5 - topicSpans));
        for (const rItem of rankedRec) {
          await human.clickBox(rItem, { kind: 'button' });
          console.log('WXCH_RECOMMEND_TOPIC_ADDED:', rItem.text);
          await human.pause(300, 520);
        }
      }
    }
  } else {
    console.warn('[wxch] description editor not found; skipping body/topics');
  }

  // 3) Optional activity
  if (autoHotspot) {
    try {
      const activityCandidates = await evalAllRoots(page, (roots) => {
        for (const { root, offsetX, offsetY } of roots) {
          const lbl = Array.from(root.querySelectorAll('div, span, label')).find((el) => {
            const t = (el.innerText || '').replace(/\s+/g, '').trim();
            return /^(?:参加活动|参与活动|活动)$/.test(t) && el.childElementCount <= 1 && el.getBoundingClientRect().width > 0;
          });
          if (!lbl) continue;
          let box = lbl.parentElement;
          for (let d = 0; d < 2 && box; d++) {
            const items = Array.from(box.querySelectorAll('div, span, button, li')).filter((el) => {
              if (el === lbl || el.childElementCount > 2) return false;
              if (el.closest('[contenteditable="true"], .post-desc-box')) return false;
              const r = el.getBoundingClientRect();
              const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
              return r.width > 24 && r.height > 16 && r.height < 52 && t && !/活动|选择|请选择|不参加|不参与/.test(t);
            });
            if (items.length) {
              return items.slice(0, 12).map((el) => {
                const r = el.getBoundingClientRect();
                return {
                  text: (el.innerText || '').replace(/\s+/g, ' ').trim(),
                  x: r.left + (offsetX || 0),
                  y: r.top + (offsetY || 0),
                  width: r.width,
                  height: r.height,
                };
              });
            }
            box = box.parentElement;
          }
        }
        return [];
      });
      const bestAct = activityCandidates
        .map((it) => ({ ...it, score: scoreCandidateMatch(it.text, hotspotKeywords, { includeGeneralHints: true }) }))
        .filter((x) => x.score >= 100)
        .sort((a, b) => b.score - a.score)[0];
      if (bestAct) {
        await human.clickBox(bestAct, { kind: 'button' });
        console.log('WXCH_ACTIVITY_ASSOCIATED:', bestAct.text);
      }
    } catch (e) {
      console.warn('[wxch] activity probe note:', String(e?.message || e).slice(0, 100));
    }
  }
  await human.pause(1000, 1800, '正文话题后');

  // 4) Clear auto-detected location -> 「不显示位置」
  try {
    const locCheck = await evalAllRoots(page, (roots) => {
      for (const { root, offsetX, offsetY } of roots) {
        const posDisplay = root.querySelector('.post-position-wrap .position-display');
        const locNameEl = root.querySelector('.post-position-wrap .location-name');
        const currentLoc = locNameEl ? (locNameEl.innerText || '').trim() : '';
        if (posDisplay && currentLoc && currentLoc !== '不显示位置') {
          const r = posDisplay.getBoundingClientRect();
          return { ok: true, currentLoc, x: r.left + (offsetX || 0), y: r.top + (offsetY || 0), width: r.width, height: r.height };
        }
      }
      return { ok: false };
    });
    if (locCheck?.ok) {
      await human.clickWithScroll(
        () =>
          evalAllRoots(page, (roots) => {
            for (const { root, offsetX, offsetY } of roots) {
              const posDisplay = root.querySelector('.post-position-wrap .position-display');
              if (!posDisplay) continue;
              const r = posDisplay.getBoundingClientRect();
              if (r.width > 0) return { x: r.left + (offsetX || 0), y: r.top + (offsetY || 0), width: r.width, height: r.height };
            }
            return null;
          }),
        { kind: 'button', step: 'wxch_open_location' },
      );
      await human.pause(550, 950);
      await human.clickWithScroll(
        () =>
          evalAllRoots(page, (roots) => {
            for (const { root, offsetX, offsetY } of roots) {
              const target = Array.from(root.querySelectorAll('.option-item')).find((el) =>
                /不显示位置/.test((el.innerText || '').trim()),
              );
              if (target) {
                const r = target.getBoundingClientRect();
                if (r.width > 0) return { x: r.left + (offsetX || 0), y: r.top + (offsetY || 0), width: r.width, height: r.height };
              }
            }
            return null;
          }),
        { kind: 'button', step: 'wxch_clear_location' },
      );
      console.log(`[wxch] 已清除默认位置 (${locCheck.currentLoc} -> 不显示位置)`);
      await human.pause(450, 750);
    }
  } catch (e) {
    console.warn('[wxch] 位置设置 note:', String(e?.message || e).slice(0, 100));
  }

  if (job.noOriginal !== true) {
    await declareChannelsOriginal();
  }

  if (job.aiGenerated === true) {
    try {
      await declareChannelsAiGenerated(page, { human });
    } catch (e) {
      console.warn('[wxch] 视频标注 note:', String(e?.message || e).slice(0, 120));
    }
  }

  if (schedule && mode !== 'ready') {
    console.warn(
      `[wxch] 平台限制：微信视频号选择「定时发表」将无法保存草稿。当前 draft 模式先保存草稿，预定时间: ${schedule.dateTimeStr}（改用 --mode ready 可在存草稿重开后自动补填定时）`,
    );
  }

  await safeShot(page, path.join(shotDir, 'channels_before_draft.png'));

  // Wait until 「保存草稿」 button is enabled
  let saveBtnReady = null;
  for (let i = 0; i < 40; i++) {
    saveBtnReady = await evalAllRoots(page, (roots) => {
      const compact = (el) => (el.innerText || '').replace(/\s+/g, '').trim();
      for (const { name, root } of roots) {
        const btn = Array.from(root.querySelectorAll('button')).find((el) => compact(el) === '保存草稿');
        if (btn) {
          const disabled =
            btn.disabled ||
            btn.className.includes('weui-desktop-btn_disabled') ||
            btn.getAttribute('aria-disabled') === 'true';
          return { ok: true, root: name, disabled };
        }
      }
      return { ok: false, reason: 'no button' };
    });
    if (i % 4 === 0 || (saveBtnReady.ok && !saveBtnReady.disabled)) {
      console.log('saveBtn', i, JSON.stringify(saveBtnReady));
    }
    if (saveBtnReady.ok && !saveBtnReady.disabled) break;
    await new Promise((r) => setTimeout(r, 1500));
  }
  if (!saveBtnReady?.ok || saveBtnReady.disabled) {
    throw new Error('WEIXIN_CHANNELS_SAVE_DRAFT_DISABLED');
  }

  // Step A: Save draft FIRST via humanized click
  const clicked = await human.clickWithScroll(
    () =>
      evalAllRoots(page, (roots) => {
        const compact = (el) => (el.innerText || '').replace(/\s+/g, '').trim();
        for (const { root, offsetX, offsetY } of roots) {
          const btn = Array.from(root.querySelectorAll('button')).find((el) => compact(el) === '保存草稿');
          if (btn) {
            const r = btn.getBoundingClientRect();
            if (r.width > 0) return { x: r.left + (offsetX || 0), y: r.top + (offsetY || 0), width: r.width, height: r.height };
          }
        }
        return null;
      }),
    {
      kind: 'button',
      step: 'wxch_save_draft',
      fallbackFn: () =>
        evalAllRoots(page, (roots) => {
          const compact = (el) => (el.innerText || '').replace(/\s+/g, '').trim();
          for (const { root } of roots) {
            const btn = Array.from(root.querySelectorAll('button')).find((el) => compact(el) === '保存草稿');
            if (btn) {
              btn.click(); // @fingerprint-fallback: wujie shadowRoot save draft fallback
              return true;
            }
          }
          return false;
        }),
    },
  );
  console.log('保存草稿点击:', JSON.stringify(clicked));
  if (!clicked.ok) throw new Error('WEIXIN_CHANNELS_NO_SAVE_DRAFT_BUTTON');

  await human.pause(1500, 2600);
  await human.clickWithScroll(
    () =>
      evalAllRoots(page, (roots) => {
        for (const { root, offsetX, offsetY } of roots) {
          const btn = Array.from(
            root.querySelectorAll('button, [role="button"], span, .weui-desktop-dialog__close-btn'),
          ).find((el) => {
            const t = (el.innerText || '').replace(/\s+/g, '').trim();
            const r = el.getBoundingClientRect();
            return (
              r.width > 0 &&
              (t === '确定' ||
                t === '知道了' ||
                t === '我知道了' ||
                el.classList?.contains('weui-desktop-dialog__close-btn') ||
                el.getAttribute('aria-label') === '关闭')
            );
          });
          if (btn) {
            const r = btn.getBoundingClientRect();
            return { x: r.left + (offsetX || 0), y: r.top + (offsetY || 0), width: r.width, height: r.height };
          }
        }
        return null;
      }),
    { kind: 'button', step: 'wxch_dismiss_save_dialog' },
  );

  let saved = false;
  let lastErr = '';
  for (let w = 0; w < 20; w++) {
    await human.pause(600, 950);
    const state = await evalAllRoots(
      page,
      (roots, expectTitle) => {
        const toastNodes = [];
        for (const { root } of roots) {
          for (const el of Array.from(
            root.querySelectorAll('[class*="toast"], [class*="message"], [class*="tips"], .weui-desktop-tips'),
          )) {
            const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
            if (t && el.getBoundingClientRect().height > 0) toastNodes.push(t);
          }
        }
        const toast = toastNodes.join(' | ');
        const href = location.href || '';
        const text = roots
          .map((r) => {
            const el = r.root.body || r.root;
            return el.innerText || el.textContent || '';
          })
          .join('\n')
          .slice(0, 12000);
        const hasErr = /不成功|失败|超过\d+字|限制/.test(toast);
        const toastOk = !hasErr && /草稿.*成功|保存成功|已保存至草稿|成功保存/.test(toast);
        const leftCreate = /draftListManager|草稿箱/.test(href) || !/post\/create/.test(href);
        const titleSeen = expectTitle && text.includes(expectTitle);
        return { toast, hasErr, toastOk, leftCreate, titleSeen, href };
      },
      shortTitle,
    );
    if (state.hasErr) {
      lastErr = state.toast;
      console.warn('WEIXIN_CHANNELS_SAVE_WARNING:', state.toast);
      continue;
    }
    if (state.toastOk || (state.leftCreate && state.titleSeen)) {
      saved = true;
      console.log('WEIXIN_CHANNELS_DRAFT_SAVED', JSON.stringify(state));
      break;
    }
  }

  const listNeedle = (postContent || (topics.length ? topics[0] : shortTitle)).replace(/\s+/g, ' ').trim().slice(0, 16);
  const needles = [shortTitle, listNeedle, ...topics.map((t) => '#' + t)];

  if (!/draftListManager/.test(await page.url())) {
    await page
      .goto('https://channels.weixin.qq.com/platform/post/draftListManager', { waitUntil: 'load' })
      .catch(() => {});
  }

  // Poll up to ~18s for wujie-app draftListManager micro-frontend to mount & verify saved draft
  if (!saved) {
    for (let i = 0; i < 18; i++) {
      await human.pause(750, 1100, i === 0 ? '核验草稿箱' : '');
      const inList = await evalAllRoots(
        page,
        (roots, ns) => {
          const text = roots
            .filter((r) => r.name !== 'document')
            .map((r) => {
              const el = r.root.body || r.root;
              return el.innerText || el.textContent || '';
            })
            .join('\n');
          return text.trim().length > 20 && ns.some((n) => n && text.includes(n));
        },
        needles,
      ).catch(() => false);
      if (inList) {
        saved = true;
        console.log('WEIXIN_CHANNELS_DRAFT_VERIFIED_IN_LIST:', listNeedle || shortTitle);
        break;
      }
    }
  }

  await safeShot(page, path.join(shotDir, 'channels_after_draft.png'));
  console.log(saved ? 'WEIXIN_CHANNELS_DRAFT_DONE' : 'WEIXIN_CHANNELS_DRAFT_UNCONFIRMED');
  if (!saved) {
    throw new Error(`WEIXIN_CHANNELS_DRAFT_NOT_SAVED: ${lastErr || 'not found in draftListManager'}`);
  }

  // Step B (mode=ready): Reopen the saved draft into the edit tab + re-apply non-persisted fields!
  if (mode === 'ready') {
    const reopened = await reopenChannelsDraftForReady(needles);
    if (reopened) {
      // Ensure 「声明原创」 & 「视频标注」 (AI disclosure) are active on reopened draft!
      if (job.noOriginal !== true) {
        await declareChannelsOriginal();
      }
      if (job.aiGenerated === true) {
        try {
          await declareChannelsAiGenerated(page, { human });
        } catch (e) {
          console.warn('[wxch] 重开草稿补填视频标注 note:', String(e?.message || e).slice(0, 120));
        }
      }
      if (schedule) {
        await applyChannelsScheduleOnReopenedPage(schedule);
      }
    }
    await human.scrollToTop();
    await human.pause(450, 800, '回顶便于核对');
    await safeShot(page, path.join(shotDir, 'channels_ready_open.png'));
    console.log(reopened ? 'WEIXIN_CHANNELS_READY_REOPENED' : 'WEIXIN_CHANNELS_READY_DRAFT_LIST_FALLBACK');
    console.log('spaceId', task.spaceId);
    telemetry.emitReport({
      status: reopened ? 'ready_reopened' : 'ready_draft_list_fallback',
      url: await page.url(),
      draftBackedUp: true,
      resultFile: job.resultFile,
    });
  } else {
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
