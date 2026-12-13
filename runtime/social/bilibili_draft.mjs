/**
 * B站发布适配（有真草稿箱平台 · 无感兼容）：
 * - Step A（通用）：上传视频 → CloakBrowser 级拟人填标题/分区/标签/封面/参与话题/推荐标签/创作声明/定时 → 点击「存草稿」安全落库。
 * - Step B（mode=ready 默认）：自动进入草稿箱定位刚存草稿 → 点击「编辑」重开投稿页 → 校验/补填定时 → 保留投稿页移交用户核对并点击「立即投稿」。
 * - mode=draft：存草稿后按 keepOpen 决定关闭或留页。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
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
  scoreCandidateMatch,
  parseScheduleTime,
  suppressNativeFileDialog,
  createUploadWatchdog,
} from '../lib/ego_dom.mjs';
import { declareBilibiliAiGenerated } from '../lib/ai_declare.mjs';
import {
  findBilibiliCoverConfirmButtonInDom,
  inspectBilibiliCoverStateInDom,
  selectBilibiliPartition,
} from '../lib/bilibili_form.mjs';
import { muteAndPauseMedia } from '../lib/media_hygiene.mjs';

function ensureCoverFile(videoFile, explicitCover) {
  if (explicitCover && fs.existsSync(explicitCover.replace(/\//g, path.sep))) {
    return explicitCover;
  }
  const outPath = path.join(os.tmpdir(), 'creator-publish-bili-frame0.jpg');
  const normVideo = videoFile.replace(/\//g, path.sep);
  try {
    execFileSync(
      'ffmpeg',
      ['-y', '-hwaccel', 'cuda', '-i', normVideo, '-frames:v', '1', '-q:v', '2', outPath],
      { stdio: 'ignore' },
    );
  } catch {
    try {
      execFileSync(
        'ffmpeg',
        ['-y', '-threads', '4', '-i', normVideo, '-frames:v', '1', '-q:v', '2', outPath],
        { stdio: 'ignore' },
      );
    } catch {
      return null;
    }
  }
  return fs.existsSync(outPath) ? outPath : null;
}

function inferBilibiliPartition(title = '', tags = []) {
  const combined = (title + ' ' + tags.join(' ')).toLowerCase();
  if (
    /汽车|车|特斯拉|比亚迪|蔚来|小鹏|理想|小米su7|召回|车机|续航|底盘|轮胎|轮毂|驾驶|驾考|机油|发动机|变速箱|新能源|电动车|混动|插混|增程|交通|车险|保费|交警/.test(
      combined,
    )
  ) {
    return '汽车';
  }
  if (
    /人工智能|\bai\b|大模型|chatgpt|claude|agent|智能体|提示词|深度学习|算力|gpu|英伟达|transformer|扩散模型/.test(
      combined,
    )
  ) {
    return '人工智能';
  }
  if (/数码|手机|芯片|半导体|显卡|cpu|电脑|平板|硬件|鸿蒙|安卓|ios|苹果|华为|小米/.test(combined)) {
    return '科技数码';
  }
  if (/猫|猫咪|狗|萌宠|宠物|三花|布偶|橘猫|汪星人|喵星人|动物/.test(combined)) {
    return '动物';
  }
  if (/动画|动漫|番剧|二次元|短剧|漫剧|手绘/.test(combined)) {
    return '动画';
  }
  return '知识';
}

const { job } = loadJob();
const mode = job.mode || 'ready';
const videoPath = abs(job.video);
const coverPath = job.cover ? abs(job.cover) : null;
const coverHorizontalPath = job.coverHorizontal ? abs(job.coverHorizontal) : null;
const coverVerticalPath = job.coverVertical ? abs(job.coverVertical) : null;
const title = job.title;
const autoHotspot = job.autoHotspot !== false;
const allTags = normalizeTopics(job.topics);
const tags = allTags.slice(0, 10);
const hotspotKeywords = deriveHotspotKeywords(job);
const shotDir = resolveShotDir(job);
const schedule = parseScheduleTime(job.scheduleTime);
if (!videoPath || !title) throw new Error('job 需要 video + title');

async function clearExistingTags(page, human) {
  for (let i = 0; i < 15; i++) {
    const getCloseBox = () =>
      page.evaluate(() => {
        const first = document.querySelector('.label-item-v2-container');
        if (!first) return null;
        const closeBtn = first.querySelector('.icon-close, [class*="close"], svg, i') || first;
        const r = closeBtn.getBoundingClientRect();
        return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
      });
    const res = await human.clickWithScroll(getCloseBox, { kind: 'button', step: 'bili_remove_stale_tag' });
    if (!res.ok) break;
    await human.pause(140, 260);
  }
}

async function addBilibiliRecommendedTags(page, human) {
  const info = await page.evaluate(() => {
    const existing = Array.from(document.querySelectorAll('.label-item-v2-container'))
      .map((el) => (el.innerText || '').replace(/[×x]/g, '').trim())
      .filter(Boolean);
    const bodyText = document.body?.innerText || '';
    const m = bodyText.match(/还可以添加\s*(\d+)\s*个标签/);
    const remain = m ? Number(m[1]) : Math.max(0, 10 - existing.length);

    const recLbl = Array.from(document.querySelectorAll('div, span, p')).find(
      (el) => el.childElementCount === 0 && /^推荐标签[:：]?$/.test((el.innerText || '').trim()),
    );
    if (!recLbl) return { existing, remain: 0, pills: [] };
    const row = recLbl.parentElement;
    const pills = Array.from(row.querySelectorAll('div, span, button'))
      .filter((el) => {
        if (el === recLbl || el.childElementCount > 1) return false;
        if (el.closest('.label-item-v2-container, [class*="activity"], [class*="topic"]')) return false;
        const r = el.getBoundingClientRect();
        const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
        const cls = `${el.className || ''} ${el.parentElement?.className || ''}`;
        const bg = getComputedStyle(el).backgroundColor;
        const pbg = el.parentElement ? getComputedStyle(el.parentElement).backgroundColor : '';
        if (r.width <= 16 || r.height <= 16 || r.height > 44) return false;
        if (/active|checked|selected|disabled|curr/i.test(cls)) return false;
        if (
          bg === 'rgb(0, 161, 214)' ||
          bg === 'rgb(0, 174, 236)' ||
          pbg === 'rgb(0, 161, 214)' ||
          pbg === 'rgb(0, 174, 236)'
        ) {
          return false;
        }
        return t && t.length <= 16 && !/^推荐标签/.test(t);
      })
      .sort((a, b) => a.childElementCount - b.childElementCount);
    const seenText = new Set();
    const uniquePills = [];
    for (const p of pills) {
      const t = (p.innerText || '').replace(/\s+/g, ' ').trim();
      const key = t.toLowerCase();
      if (seenText.has(key)) continue;
      seenText.add(key);
      const r = p.getBoundingClientRect();
      uniquePills.push({ text: t, x: r.left, y: r.top, width: r.width, height: r.height });
    }
    return { existing, remain, pills: uniquePills.slice(0, 20) };
  });

  if (!info.remain || !info.pills.length) return;

  const existingSet = new Set(info.existing.map((t) => t.toLowerCase()));
  const ranked = info.pills
    .filter((p) => !existingSet.has(p.text.toLowerCase()))
    .map((p, idx) => ({
      ...p,
      idx,
      score: scoreCandidateMatch(p.text, hotspotKeywords, { includeGeneralHints: true }),
    }))
    .sort((a, b) => b.score - a.score || a.idx - b.idx);

  const picked = [];
  const pickedSet = new Set();
  for (const pill of ranked) {
    if (picked.length >= info.remain) break;
    const key = pill.text.toLowerCase();
    if (pickedSet.has(key)) continue;
    pickedSet.add(key);
    await human.clickWithScroll(
      () =>
        page.evaluate((txt) => {
          const recLbl = Array.from(document.querySelectorAll('div, span, p')).find(
            (el) => el.childElementCount === 0 && /^推荐标签[:：]?$/.test((el.innerText || '').trim()),
          );
          const row = recLbl?.parentElement;
          const hit = Array.from(row?.querySelectorAll('div, span, button') || []).find(
            (el) => el.childElementCount <= 1 && (el.innerText || '').replace(/\s+/g, ' ').trim() === txt,
          );
          if (!hit) return null;
          const r = hit.getBoundingClientRect();
          return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
        }, pill.text),
      { kind: 'button', step: 'bili_rec_tag' },
    );
    picked.push(pill.text);
    await human.pause(280, 520);
  }
  if (picked.length) {
    console.log('BILIBILI_RECOMMENDED_TAGS_ADDED:', picked.join(', '));
  }
}

async function readVisibleTopicPills(page) {
  return page.evaluate(() => {
    const lbl = Array.from(document.querySelectorAll('div, span, p, label')).find(
      (el) => el.childElementCount === 0 && /^参与话题[:：]?$/.test((el.innerText || '').trim()),
    );
    if (!lbl) return { found: false, pills: [], searchMore: null };
    let row = lbl.parentElement;
    for (let d = 0; d < 2 && row; d++) {
      const more = Array.from(row.querySelectorAll('a, span, div, button')).find(
        (el) =>
          el.childElementCount <= 1 &&
          (el.innerText || '').replace(/\s+/g, '').trim().length <= 14 &&
          /搜索更多话题/.test((el.innerText || '').trim()) &&
          el.offsetWidth > 0 &&
          el.offsetWidth < 260,
      );
      const nodes = Array.from(row.querySelectorAll('div, span, button')).filter((el) => {
        if (el === lbl || el === more) return false;
        const r = el.getBoundingClientRect();
        if (r.width <= 30 || r.height <= 18 || r.height > 48) return false;
        const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
        if (!t || /^参与话题/.test(t) || /搜索更多话题/.test(t)) return false;
        const cls = String(el.className || '');
        return el.childElementCount <= 4 && (/topic|tag|pill|item/.test(cls) || t.startsWith('#'));
      });
      const pills = [];
      const seenText = new Set();
      for (const el of nodes) {
        const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
        if (seenText.has(t) || (t.match(/#/g) || []).length > 1) continue;
        seenText.add(t);
        const r = el.getBoundingClientRect();
        const cls = String(el.className || '');
        pills.push({
          text: t,
          selected: /active|checked|selected/.test(cls),
          x: r.left,
          y: r.top,
          width: r.width,
          height: r.height,
        });
      }
      if (pills.length || more) {
        const mr = more ? more.getBoundingClientRect() : null;
        return {
          found: true,
          pills: pills.slice(0, 15),
          searchMore: mr && mr.width > 0 ? { x: mr.left, y: mr.top, width: mr.width, height: mr.height } : null,
        };
      }
      row = row.parentElement;
    }
    return { found: true, pills: [], searchMore: null };
  });
}

async function associateBilibiliActivityTopic(page, human) {
  await human.scrollToBox(() =>
    page.evaluate(() => {
      const lbl = Array.from(document.querySelectorAll('div, span, p, label')).find(
        (el) => el.childElementCount === 0 && /^参与话题[:：]?$/.test((el.innerText || '').trim()),
      );
      if (!lbl) return null;
      const r = lbl.getBoundingClientRect();
      return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
    }),
  );

  const initial = await readVisibleTopicPills(page);
  if (!initial.found) {
    console.log('[bili] 参与话题 section not found on form');
    return;
  }
  if (initial.pills.some((p) => p.selected)) {
    console.log('BILIBILI_ACTIVITY_TOPIC_ASSOCIATED: already selected');
    return;
  }

  const directMatch = initial.pills
    .map((p, idx) => ({ ...p, idx, score: scoreCandidateMatch(p.text, hotspotKeywords) }))
    .filter((p) => p.score >= 500)
    .sort((a, b) => b.score - a.score)[0];
  if (directMatch) {
    await human.clickBox(directMatch, { kind: 'button' });
    console.log('BILIBILI_ACTIVITY_TOPIC_ASSOCIATED:', directMatch.text);
    await human.pause(400, 700);
    return;
  }

  let selectedViaSearch = false;
  if (initial.searchMore) {
    const clickedMore = await human.clickWithScroll(
      () => readVisibleTopicPills(page).then((r) => r.searchMore || null),
      { kind: 'button', step: 'bili_open_search_more_topics' },
    );
    if (clickedMore.ok) {
      await human.pause(850, 1350, '打开搜索更多话题');
    }

    for (const kw of clickedMore.ok ? hotspotKeywords.slice(0, 3) : []) {
      const getSearchInput = () =>
        page.evaluate(() => {
          const inp = Array.from(
            document.querySelectorAll(
              'input:not([type="file"]):not([type="checkbox"]):not([type="radio"]):not([type="hidden"])',
            ),
          ).find((el) => {
            const r = el.getBoundingClientRect();
            const ph = el.getAttribute('placeholder') || '';
            return (
              r.width > 50 &&
              r.height > 14 &&
              ph !== '请输入稿件标题' &&
              ph !== '按回车键Enter创建标签' &&
              (/话题|搜索|查找/.test(ph) ||
                el.closest('.bcc-dialog, [class*="modal"], [class*="topic"], [class*="popover"], [class*="dialog"]'))
            );
          });
          if (!inp) return null;
          const r = inp.getBoundingClientRect();
          return { x: r.left, y: r.top, width: r.width, height: r.height };
        });

      const filled = await human.fillInput(getSearchInput, kw, { clearFirst: true, step: 'bili_topic_search' });
      if (!filled.ok) break;
      await human.pause(1050, 1550, `搜索B站话题 ${kw}`);

      const searchItems = await page.evaluate(() => {
        const dialog = document.querySelector('.bcc-dialog, [class*="topic"][class*="dialog"], [class*="topic"][class*="modal"], [class*="popover"]');
        const scope = dialog || document;
        const nodes = Array.from(scope.querySelectorAll('li, [class*="topic-item"], [class*="search-item"], [class*="item"]')).filter((el) => {
          const r = el.getBoundingClientRect();
          const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
          return (
            r.width > 60 &&
            r.height >= 20 &&
            r.height <= 90 &&
            t &&
            t.length <= 80 &&
            !/暂无|没有找到|搜索更多|请输入|取消|确定/.test(t)
          );
        });
        const seen = new Set();
        const out = [];
        for (const el of nodes) {
          const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
          if (seen.has(t)) continue;
          seen.add(t);
          const r = el.getBoundingClientRect();
          out.push({ text: t, x: r.left, y: r.top, width: r.width, height: r.height });
        }
        return out.slice(0, 15);
      });

      if (searchItems.length) {
        const ranked = searchItems
          .map((it) => ({ ...it, score: scoreCandidateMatch(it.text, hotspotKeywords, { includeGeneralHints: true }) }))
          .filter((it) => it.score >= 100)
          .sort((a, b) => b.score - a.score);
        if (ranked[0]) {
          await human.clickBox(ranked[0], { kind: 'button' });
          await human.pause(450, 750);
          await human.clickWithScroll(
            () =>
              page.evaluate(() => {
                const dlg = document.querySelector('.bcc-dialog, [class*="topic"][class*="dialog"], [class*="modal"]');
                const ok = Array.from(dlg?.querySelectorAll('button, [role="button"]') || []).find((b) =>
                  /^(确定|确认|选择|完成)$/.test((b.innerText || '').replace(/\s+/g, '').trim()),
                );
                if (!ok) return null;
                const r = ok.getBoundingClientRect();
                return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
              }),
            { kind: 'button', step: 'bili_topic_dialog_ok' },
          );
          selectedViaSearch = true;
          console.log('BILIBILI_ACTIVITY_TOPIC_ASSOCIATED:', `${ranked[0].text} (search:${kw})`);
          await human.pause(450, 750);
          break;
        }
      }
    }

    if (clickedMore.ok && !selectedViaSearch) {
      await human.clickWithScroll(
        () =>
          page.evaluate(() => {
            const dlg = Array.from(
              document.querySelectorAll('.bcc-dialog, .bcc-dialog__wrap, [class*="topic"][class*="dialog"], [class*="modal"], [role="dialog"]'),
            ).find((el) => {
              const r = el.getBoundingClientRect();
              return r.width > 240 && r.height > 160 && /参与话题/.test(el.innerText || '');
            });
            const cancelBtn = dlg
              ? Array.from(dlg.querySelectorAll('button, [role="button"], .bcc-button, .button, span, div')).find((b) => {
                  const t = (b.innerText || '').replace(/\s+/g, '').trim();
                  const r = b.getBoundingClientRect();
                  return t === '取消' && b.childElementCount <= 1 && r.width > 20 && r.height > 16;
                })
              : null;
            const target =
              cancelBtn ||
              dlg?.querySelector('.bcc-dialog__close, [class*="close"], .icon-close') ||
              document.querySelector('.bcc-dialog__close, [class*="topic"] [class*="close"], .bcc-dialog .icon-close');
            if (!target) return null;
            const r = target.getBoundingClientRect();
            return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
          }),
        { kind: 'button', step: 'bili_close_topic_modal' },
      );
      await human.pause(550, 850, '关闭参与话题弹窗');
    }
  }

  if (!selectedViaSearch && initial.pills.length) {
    const explicitActivity = Boolean(job.activity && String(job.activity).trim());
    const rankedVisible = initial.pills
      .map((p, idx) => ({
        ...p,
        idx,
        score: scoreCandidateMatch(p.text, hotspotKeywords, { includeGeneralHints: true }),
      }))
      .sort((a, b) => b.score - a.score || a.idx - b.idx);
    const pick = rankedVisible[0];
    if (pick && (pick.score >= 100 || explicitActivity)) {
      await human.clickBox(pick, { kind: 'button' });
      console.log('BILIBILI_ACTIVITY_TOPIC_ASSOCIATED:', pick.text);
      await human.pause(400, 700);
    }
  }
}

async function applyBilibiliSchedule(page, human, sched) {
  if (!sched) return;
  try {
    console.log(`[bili] 设置定时发布: ${sched.dateTimeStr}`);
    const swState = await page.evaluate(() => {
      const sw = document.querySelector('.time-container .switch-container');
      if (!sw) return { ok: false };
      const isActive = /\b(on|active|checked)\b/.test(sw.className) || sw.className.includes('switch-container-active');
      const r = sw.getBoundingClientRect();
      return { ok: true, isActive, box: { x: r.left, y: r.top, width: r.width, height: r.height } };
    });
    if (swState.ok && !swState.isActive) {
      await human.clickWithScroll(
        () =>
          page.evaluate(() => {
            const sw = document.querySelector('.time-container .switch-container');
            if (!sw) return null;
            const r = sw.getBoundingClientRect();
            return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
          }),
        { kind: 'button', step: 'bili_schedule_toggle' },
      );
      await human.pause(750, 1250, '开启定时开关后');
    }

    const curDateText = await page.evaluate(() => (document.querySelector('.date-picker-date')?.innerText || '').trim());
    if (curDateText !== sched.dateStr) {
      const dateClicked = await human.clickWithScroll(
        () =>
          page.evaluate(() => {
            const btn = document.querySelector('.date-picker-date');
            if (!btn) return null;
            const r = btn.getBoundingClientRect();
            return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
          }),
        { kind: 'button', step: 'bili_open_date_panel' },
      );
      if (dateClicked.ok) {
        await human.pause(550, 900, '打开日期面板');
        // Step months if target year/month is ahead of current calendar header (Bilibili allows up to 15 days)
        for (let hop = 0; hop < 2; hop++) {
          const headerInfo = await page.evaluate(() => {
            const panel =
              document.querySelector('.d-time-container .date-picker-date-wrp .date-picker-panel') ||
              document.querySelector('.date-picker-container');
            const text = (panel?.innerText || '').slice(0, 80);
            const nextBtn = Array.from(panel?.querySelectorAll('i, button, span') || [])
              .filter((el) => /next|right|arrow/i.test(String(el.className || '')) && el.getBoundingClientRect().width > 0)
              .slice(-1)[0];
            const nr = nextBtn ? nextBtn.getBoundingClientRect() : null;
            return {
              text,
              nextBox: nr && nr.width > 0 ? { x: nr.left, y: nr.top, width: nr.width, height: nr.height } : null,
            };
          });
          const m1 = `${sched.month}月`;
          const m2 = `${String(sched.month).padStart(2, '0')}月`;
          if (headerInfo.text.includes(String(sched.year)) && (headerInfo.text.includes(m1) || headerInfo.text.includes(m2))) {
            break;
          }
          if (!headerInfo.nextBox) break;
          await human.clickBox(headerInfo.nextBox, { kind: 'button' });
          await human.pause(350, 550);
        }
        await human.clickWithScroll(
          () =>
            page.evaluate((targetDay) => {
              const cells = Array.from(
                document.querySelectorAll('.date-picker-container .date-wrp > div, .date-picker-container .date-wrp span, .date-picker-container [class*="date-item"], .date-picker-container li'),
              );
              const hit =
                cells.find(
                  (c) =>
                    (c.innerText || '').trim() === String(targetDay) &&
                    !/disabled|prev|next|other|gray/i.test(`${c.className || ''} ${c.parentElement?.className || ''}`),
                ) ||
                Array.from(document.querySelectorAll('.date-picker-container *')).find(
                  (c) =>
                    c.children.length === 0 &&
                    (c.innerText || '').trim() === String(targetDay) &&
                    !/disabled|prev|next|other|gray/i.test(`${c.className || ''} ${c.parentElement?.className || ''}`),
                );
              if (!hit) return null;
              const r = hit.getBoundingClientRect();
              return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
            }, sched.day),
          { kind: 'button', step: 'bili_pick_day' },
        );
        await human.pause(550, 900, '选定日期后');
      }
    }

    const timeClicked = await human.clickWithScroll(
      () =>
        page.evaluate(() => {
          const btn = document.querySelector('.date-picker-timer');
          if (!btn) return null;
          const r = btn.getBoundingClientRect();
          return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
        }),
      { kind: 'button', step: 'bili_open_time_panel' },
    );
    if (timeClicked.ok) {
      await human.pause(550, 900, '打开时间面板');
      const targetHourStr = String(sched.hour).padStart(2, '0');
      // Bilibili minutes are 5-minute steps (00, 05, 10, ..., 55)
      const snappedMin = Math.min(55, Math.round(sched.minute / 5) * 5);
      const targetMinStr = String(snappedMin).padStart(2, '0');
      await human.clickWithScroll(
        () =>
          page.evaluate((wantH) => {
            const cols = Array.from(document.querySelectorAll('.time-picker-panel-select-wrp'));
            const hourCol = cols[0];
            if (!hourCol) return null;
            const cr = hourCol.getBoundingClientRect();
            const hit = Array.from(hourCol.children).find(
              (el) =>
                !String(el.className || '').includes('disabled') &&
                ((el.innerText || '').trim() === wantH || (el.innerText || '').trim() === String(Number(wantH))),
            );
            if (!hit) return null;
            const r = hit.getBoundingClientRect();
            const clippedVert = r.top < cr.top - 1 || r.bottom > cr.bottom + 1;
            return r.width > 0
              ? {
                  x: r.left,
                  y: r.top,
                  width: r.width,
                  height: r.height,
                  containerBox: clippedVert && cr.width > 20 ? { x: cr.left, y: cr.top, width: cr.width, height: cr.height } : null,
                }
              : null;
          }, targetHourStr),
        { kind: 'button', step: 'bili_pick_hour' },
      );
      await human.pause(350, 620);
      await human.clickWithScroll(
        () =>
          page.evaluate((wantM) => {
            const cols = Array.from(document.querySelectorAll('.time-picker-panel-select-wrp'));
            const minCol = cols[1];
            if (!minCol) return null;
            const cr = minCol.getBoundingClientRect();
            const hit = Array.from(minCol.children).find(
              (el) =>
                !String(el.className || '').includes('disabled') &&
                ((el.innerText || '').trim() === wantM || (el.innerText || '').trim() === String(Number(wantM))),
            );
            if (!hit) return null;
            const r = hit.getBoundingClientRect();
            const clippedVert = r.top < cr.top - 1 || r.bottom > cr.bottom + 1;
            return r.width > 0
              ? {
                  x: r.left,
                  y: r.top,
                  width: r.width,
                  height: r.height,
                  containerBox: clippedVert && cr.width > 20 ? { x: cr.left, y: cr.top, width: cr.width, height: cr.height } : null,
                }
              : null;
          }, targetMinStr),
        { kind: 'button', step: 'bili_pick_minute' },
      );
      await human.pause(450, 800, '选定时间后');
    }

    // Click neutral label to close timer popover cleanly
    await human.clickWithScroll(
      () =>
        page.evaluate(() => {
          const lbl = Array.from(document.querySelectorAll('.section-title-content-main, h3')).find(
            (el) => (el.innerText || '').trim() === '定时发布',
          );
          if (!lbl) return null;
          const r = lbl.getBoundingClientRect();
          return r.width > 10 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
        }),
      { kind: 'button', step: 'bili_close_time_panel' },
    );
    await human.pause(350, 650);
    const verified = await page.evaluate(() => ({
      date: (document.querySelector('.date-picker-date')?.innerText || '').trim(),
      time: (document.querySelector('.date-picker-timer')?.innerText || '').trim(),
    }));
    console.log('BILIBILI_SCHEDULE_SET:', `${verified.date} ${verified.time}`);
  } catch (e) {
    console.warn('[bili] 设置定时发布异常:', String(e?.message || e).slice(0, 120));
  }
}

async function ensureBilibiliSelfMadeType(page, human) {
  try {
    // Layout A (classic): top-level 类型 -> 自制 radio
    const classicState = await page.evaluate(() => {
      const radio = Array.from(document.querySelectorAll('.check-radio-v2-container, [class*="radio"]')).find(
        (el) => (el.innerText || '').replace(/\s+/g, '').trim() === '自制' && el.getBoundingClientRect().width > 0,
      );
      if (!radio) return { found: false };
      const checked =
        /active|checked|selected/i.test(radio.className) ||
        Boolean(radio.querySelector('input:checked, [class*="active"], [class*="checked"]'));
      const r = radio.getBoundingClientRect();
      return { found: true, checked, x: r.left, y: r.top, width: r.width, height: r.height };
    });
    if (classicState.found) {
      if (!classicState.checked) {
        await human.clickWithScroll(
          () => Promise.resolve(classicState),
          { kind: 'button', step: 'bili_select_self_made' },
        );
        await human.pause(450, 750);
      }
      console.log('BILIBILI_TYPE_SELF_MADE_VERIFIED (classic)');
      return true;
    }

    // Layout B (2026 UI): Bilibili merged 自制/转载 into required 「* 创作声明」
    // (only「内容为转载」is repost;「含AI生成内容」/「内容无需标注」etc. are all 自制).
    const readStatement = () =>
      page.evaluate(() => {
        const container = document.querySelector('.creation-statement-container');
        if (!container) return { found: false };
        const inp = container.querySelector('.bcc-select-input-inner');
        const wrap = container.querySelector('.bcc-select-input-wrap') || container.querySelector('.bcc-select');
        const val = (inp?.value || '').trim();
        const r = wrap ? wrap.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
        return {
          found: r.width > 0 && r.height > 0,
          val,
          x: r.left,
          y: r.top,
          width: r.width,
          height: r.height,
        };
      });

    const stmt = await readStatement();
    if (stmt.found) {
      if (stmt.val && !/转载/.test(stmt.val)) {
        console.log(`BILIBILI_TYPE_SELF_MADE_VERIFIED (2026_statement: ${stmt.val})`);
        return true;
      }
      // Empty or set to 转载 -> choose 「内容无需标注」(self-made default when AI not declared)
      await human.clickWithScroll(readStatement, { kind: 'button', step: 'bili_open_stmt_for_self_made' });
      await human.pause(550, 900, '展开创作声明确认自制');
      const picked = await human.clickWithScroll(
        () =>
          page.evaluate(() => {
            const list = document.querySelector('.creation-statement-container .bcc-select-option-list') || document;
            const hit = Array.from(list.querySelectorAll('li.bcc-option, .bcc-option')).find(
              (el) => (el.innerText || '').replace(/\s+/g, '').trim() === '内容无需标注',
            );
            if (!hit) return null;
            const r = hit.getBoundingClientRect();
            return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
          }),
        { kind: 'button', step: 'bili_pick_self_made_default' },
      );
      if (picked.ok) {
        await human.pause(500, 850);
        const after = await readStatement();
        console.log(`BILIBILI_TYPE_SELF_MADE_VERIFIED (2026_statement: ${after.val || '内容无需标注'})`);
        return true;
      }
    }
    console.log('[bili] 自制类型控件当前表单默认隐藏或已是自制');
    return false;
  } catch (e) {
    console.warn('[bili] 自制类型校验 note:', String(e?.message || e).slice(0, 100));
    return false;
  }
}

async function reopenBilibiliDraftForReady(task, page, human, expectTitle) {
  console.log('[bili] mode=ready: 正在打开B站草稿箱 (?group=draft) 并重新进入刚存草稿编辑页...');
  await page
    .goto('https://member.bilibili.com/platform/upload-manager/article?group=draft&page=1', {
      waitUntil: 'domcontentloaded',
      timeout: 60000,
    })
    .catch(() => {});
  await human.pause(2600, 4000, '进入B站草稿箱列表');

  const needle = String(expectTitle || '').trim().slice(0, 16);
  const rowBox = await human.scrollToBox(() =>
    page.evaluate((n) => {
      const links = Array.from(document.querySelectorAll('a[href*="type=draft&draftId="]')).filter(
        (a) => a.getBoundingClientRect().width > 20 && !(a.className || '').includes('bcc-cmadc-btn'),
      );
      const matchedLink = links.find((a) => n && (a.innerText || '').includes(n)) || links[0];
      if (!matchedLink) return null;
      const row = matchedLink.closest('[class*="card"], [class*="item"], li') || matchedLink.parentElement;
      const r = (row || matchedLink).getBoundingClientRect();
      return { x: r.left, y: r.top, width: r.width, height: r.height };
    }, needle),
  );

  if (!rowBox) {
    console.warn('[bili] 草稿列表未找到匹配草稿行，保留草稿箱列表页供人工一键打开');
    return { reopened: false, page };
  }

  // Hover row so Bilibili reveals `<a class="bcc-cmadc-btn edit">编辑</a>`
  await human.moveTo(rowBox.x + rowBox.width * 0.45, rowBox.y + rowBox.height * 0.5);
  await human.pause(550, 900, '悬停草稿行显示编辑按钮');

  const beforeTabs = await snapshotSpaceTabs(task);
  const clickedEdit = await human.clickWithScroll(
    () =>
      page.evaluate((n) => {
        const editBtns = Array.from(document.querySelectorAll('a.bcc-cmadc-btn.edit, a[href*="type=draft&draftId="]')).filter(
          (el) => el.getBoundingClientRect().width > 16 && el.getBoundingClientRect().height > 14,
        );
        const editOnly = editBtns.filter((el) => (el.innerText || '').replace(/\s+/g, '').trim() === '编辑');
        let target = null;
        if (editOnly.length) {
          target =
            editOnly.find((b) => {
              const card = b.closest('[class*="card"], [class*="item"], li') || b.parentElement?.parentElement;
              return n && (card?.innerText || '').includes(n);
            }) || editOnly[0];
        } else {
          target = editBtns.find((a) => n && (a.innerText || '').includes(n)) || editBtns[0];
        }
        if (!target) return null;
        const r = target.getBoundingClientRect();
        return { x: r.left, y: r.top, width: r.width, height: r.height };
      }, needle),
    { kind: 'button', step: 'bili_reopen_draft_edit' },
  );

  if (!clickedEdit.ok) {
    console.warn('[bili] 未定位到草稿「编辑」按钮，保留草稿箱列表页供人工一键打开');
    return { reopened: false, page };
  }

  const popupPage = await adoptNewTabIfOpened(task, beforeTabs, { waitMs: 3500 });
  const targetPage = popupPage || page;
  if (popupPage) {
    await page.close().catch(() => {});
  }

  for (let i = 0; i < 35; i++) {
    await human.pause(700, 1100);
    const ready = await targetPage
      .evaluate(() => {
        const inp = document.querySelector('input[placeholder="请输入稿件标题"]');
        const bodyTxt = document.body?.innerText || '';
        const loading = /正在加载中/.test(bodyTxt);
        return Boolean(inp && inp.getBoundingClientRect().width > 50 && !loading && (inp.value || '').trim().length > 0);
      })
      .catch(() => false);
    if (ready) {
      await human.pause(1200, 2000, 'B站草稿编辑页就绪');
      return { reopened: true, page: targetPage };
    }
  }
  return { reopened: false, page: targetPage };
}

const spaceCtx = await openPublishTab({
  spaceName: job.spaceName,
  spaceId: job.spaceId,
  profileId: job.profileId,
  platform: 'bilibili',
});
const { task, existingLabels } = spaceCtx;
let page = spaceCtx.page;
const telemetry = createTelemetryReporter({
  runId: job.runId,
  profileId: job.profileId,
  platform: 'bilibili',
  mode,
  spaceId: spaceCtx.spaceId,
  spaceName: spaceCtx.spaceName,
  pageLabel: spaceCtx.pageLabel,
});
let human = createHumanSession(page, { preset: job.humanPreset, telemetry, tag: 'bili' });

let handoffForUser = false;

try {
  await page
    .goto('https://member.bilibili.com/platform/upload/video/frame', {
      waitUntil: 'domcontentloaded',
      timeout: 60000,
    })
    .catch((e) => console.warn('goto note', e.message?.slice(0, 120)));
  await suppressNativeFileDialog(page);
  await human.pause(2800, 5000, '上传页加载');

  const audit = await runRuntimeFingerprintProbe(page, { platform: 'bilibili', profileId: job.profileId });
  telemetry.setFingerprintAudit(audit);
  telemetry.assertSafeToProceed({ allowRisk: job.allowFingerprintRisk, resultFile: job.resultFile });

  const curUrl = await page.url();
  console.log('Bilibili URL:', curUrl);
  if (curUrl.includes('login') || curUrl.includes('passport')) {
    console.log('NEED_LOGIN_BILIBILI');
    handoffForUser = true;
    telemetry.emitReport({ status: 'need_login', url: curUrl, draftBackedUp: false, resultFile: job.resultFile });
    throw new Error('NEED_LOGIN_BILIBILI');
  }

  // Real session check via cross-subdomain nav API with credentials: "include" (catches "fake logged-in" -101 state before wasting upload!)
  if (typeof page.fetch === 'function') {
    const navCheck = await page
      .fetch('https://api.bilibili.com/x/web-interface/nav', { credentials: 'include' })
      .then((r) => {
        try {
          const j = JSON.parse(r.body || '{}');
          return { checked: true, isLogin: Boolean(j?.data?.isLogin), code: j?.code ?? null, uname: j?.data?.uname || '' };
        } catch {
          return { checked: false, isLogin: true };
        }
      })
      .catch(() => ({ checked: false, isLogin: true }));
    if (navCheck.checked && !navCheck.isLogin) {
      console.warn('[bili] B站登录会话已失效 (nav isLogin=false, code=' + navCheck.code + ')，阻止无效上传');
      console.log('NEED_LOGIN_BILIBILI');
      handoffForUser = true;
      telemetry.emitReport({ status: 'need_login', url: curUrl, draftBackedUp: false, resultFile: job.resultFile });
      throw new Error('NEED_LOGIN_BILIBILI');
    }
    if (navCheck.checked && navCheck.uname) {
      console.log(`[bili] session verified: ${navCheck.uname}`);
    }
  }

  let formReady = false;
  let lastUploadFailReason = 'BILIBILI_UPLOAD_FORM_NOT_LOADED';
  const baseUploadTimeoutMs = Number(job.uploadTimeoutMs || process.env.BILIBILI_UPLOAD_TIMEOUT_MS || 600_000);
  const maxUploadTimeoutMs = Math.max(baseUploadTimeoutMs, 1_800_000);

  for (let attempt = 1; attempt <= 2; attempt++) {
    if (attempt > 1) {
      console.warn(`[bili] ${lastUploadFailReason}，刷新上传页重试一次...`);
      await page.goto('https://member.bilibili.com/platform/upload/video/frame', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      await suppressNativeFileDialog(page);
      await human.pause(2800, 4800, '重试上传页加载');
    }

    let inputFound = false;
    for (let i = 0; i < 30; i++) {
      inputFound = await page.evaluate((allowFallback) => {
        if (document.querySelector('.bcc-upload-wrapper input[type="file"]')) return true;
        if (!allowFallback) return false;
        return Array.from(document.querySelectorAll('input[type="file"]')).some(
          (inp) => (inp.accept || '').includes('.mp4') || (inp.accept || '').includes('video'),
        );
      }, i >= 10);
      if (inputFound) break;
      await human.pause(700, 1100);
    }
    if (!inputFound) continue;

    const attached = await human.attachFiles({
      files: videoPath,
      readOnlyInputSelectors: [
        '.bcc-upload-wrapper input[type="file"][accept*=".mp4"]',
        '.bcc-upload-wrapper input[type="file"]',
        'input[type="file"][accept*=".mp4"]',
        'input[type="file"][accept*="video"]',
        'input[type="file"]',
      ],
      getUploadTriggerBox: () =>
        page.evaluate(() => {
          const btn =
            document.querySelector('.bcc-upload-wrapper .upload-btn, .upload-btn') ||
            Array.from(document.querySelectorAll('button, .bcc-button, div, span')).find(
              (el) =>
                el.childElementCount <= 1 &&
                /^上传视频$/.test((el.innerText || '').replace(/\s+/g, '').trim()) &&
                el.getBoundingClientRect().width > 40,
            );
          if (!btn) return null;
          const r = btn.getBoundingClientRect();
          return { x: r.left, y: r.top, width: r.width, height: r.height };
        }),
      step: 'bili_upload_video',
    });
    console.log('[bili] upload attached via:', attached.via);

    const watchdog = createUploadWatchdog({
      baseTimeoutMs: baseUploadTimeoutMs,
      stallTimeoutMs: 240_000,
      maxTotalTimeoutMs: maxUploadTimeoutMs,
    });
    let noFormTicks = 0;
    let tickCount = 0;
    let lastUploadWasTimeoutOrStall = false;
    let lastSt = { hasForm: false, uploading: false, progressKey: null };
    while (true) {
      const st = await page.evaluate(() => {
        const titleInp = document.querySelector('input[placeholder="请输入稿件标题"]');
        const body = (document.body?.innerText || '').replace(/\s+/g, ' ');
        const failed = /上传失败|上传异常|网络错误|上传中断/.test(body);
        const uploading = !failed && /上传中|转码中|处理中/.test(body);
        // Scope progress extraction strictly to upload/progress widgets or text near upload keywords
        const uploadNodes = Array.from(
          document.querySelectorAll('[role="progressbar"], [class*="upload"], [class*="progress"]'),
        );
        let pctStr = '';
        let sizeStr = '';
        let barVal = '';
        for (const el of uploadNodes) {
          const av = (el.getAttribute('aria-valuenow') || '').trim();
          const sw = (el.style?.width || '').trim();
          if (!barVal && (av || /^\d+(?:\.\d+)?%$/.test(sw))) {
            barVal = av || sw;
          }
          const txt = (el.innerText || '').replace(/\s+/g, ' ');
          if (!pctStr) {
            const m = txt.match(/(\d{1,3}(?:\.\d+)?)\s*%/);
            if (m) pctStr = `${m[1]}%`;
          }
          if (!sizeStr) {
            const sm = txt.match(/(\d+(?:\.\d+)?\s*[KMG]B\s*\/\s*\d+(?:\.\d+)?\s*[KMG]B)/i);
            if (sm) sizeStr = sm[1];
          }
        }
        if (!pctStr) {
          const nearPct =
            body.match(/(?:上传中|上传进度|已上传|转码中)[^%]{0,30}?(\d{1,3}(?:\.\d+)?)\s*%/) ||
            body.match(/(\d{1,3}(?:\.\d+)?)\s*%[^%]{0,20}?(?:上传中|已上传|转码中)/);
          if (nearPct) pctStr = `${nearPct[1]}%`;
        }
        if (!sizeStr) {
          const sm = body.match(/(\d+(?:\.\d+)?\s*[KMG]B\s*\/\s*\d+(?:\.\d+)?\s*[KMG]B)/i);
          if (sm) sizeStr = sm[1];
        }
        // Only emit a measurable progressKey; pass null when uploading/transcoding without numeric progress
        const progressKey = [pctStr, sizeStr, barVal].filter(Boolean).join('|') || null;
        return { hasForm: !!titleInp, uploading, failed, progressKey };
      });
      lastSt = st;
      const wd = watchdog.update({ uploading: st.uploading, progressKey: st.progressKey });
      if (tickCount % 5 === 0 || wd.renewed || st.failed || !st.uploading) {
        console.log('upload wait', Math.round(wd.elapsedMs / 1000) + 's', st, wd.renewed ? '(deadline renewed)' : '');
      }
      if (st.failed) {
        lastUploadFailReason = 'BILIBILI_UPLOAD_FAILED_IN_PAGE';
        break;
      }
      if (st.hasForm && !st.uploading) {
        formReady = true;
        break;
      }
      if (!st.hasForm && !st.uploading) {
        noFormTicks++;
        if (noFormTicks >= 12) {
          lastUploadFailReason = '上传后未出现表单';
          break;
        }
      } else {
        noFormTicks = 0;
      }
      if (wd.expired) {
        lastUploadWasTimeoutOrStall = true;
        lastUploadFailReason = wd.stalled
          ? `视频上传进度停滞超过 ${Math.round(watchdog.stallTimeoutMs / 1000)}s (last=${wd.lastProgressKey || 'unknown'})`
          : `视频上传超过上限 ${Math.round(wd.elapsedMs / 1000)}s (hasForm=${st.hasForm}, uploading=${st.uploading}, progress=${st.progressKey || 'unknown'})`;
        break;
      }
      tickCount++;
      await human.pause(1500, 2200);
    }
    if (formReady) break;
    // 若已在上传中但最终超时/停滞，不盲目二次重载打断；只有明确失败或未出表单才重试一次
    if (lastSt.hasForm && lastSt.uploading && lastUploadWasTimeoutOrStall) {
      break;
    }
  }
  if (!formReady) throw new Error(`BILIBILI_UPLOAD_FORM_NOT_LOADED: ${lastUploadFailReason}`);
  await muteAndPauseMedia(page);
  await human.pause(3200, 5600, '表单就绪');

  // 1) Humanized title fill (no prototype value setter)
  await human.fillInput(
    () =>
      page.evaluate(() => {
        const inp = document.querySelector('input[placeholder="请输入稿件标题"]');
        if (!inp) return null;
        const r = inp.getBoundingClientRect();
        return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
      }),
    title,
    { clearFirst: true, step: 'bili_fill_title' },
  );
  await human.pause(850, 1650, '标题后');

  // 2) Clear description via keyboard (or fill optional job.body)
  const descHasContent = await page.evaluate(() => {
    const desc = document.querySelector('.ql-editor');
    return Boolean(desc && (desc.innerText || '').trim().length > 0);
  });
  if (descHasContent || job.body) {
    await human.fillRichText(
      () =>
        page.evaluate(() => {
          const desc = document.querySelector('.ql-editor');
          if (!desc) return null;
          const r = desc.getBoundingClientRect();
          return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
        }),
      job.body ? String(job.body).trim() : '',
      { clearFirst: true, step: 'bili_desc_editor' },
    );
    await human.pause(450, 850);
  }

  // 3) Partition selection (verified with alias fallback + structured telemetry on mismatch)
  const explicitPartition = job.partition || job.category;
  const targetPartition = explicitPartition || inferBilibiliPartition(title, allTags);
  console.log(`[bili] 目标分区: ${targetPartition} (显式指定: ${explicitPartition ? '是' : '否，智能推断'})`);
  try {
    await selectBilibiliPartition(page, human, targetPartition, { telemetry });
  } catch (e) {
    console.warn('[bili] 分区选择 note:', String(e?.message || e).slice(0, 100));
    telemetry.recordFallback({
      code: 'BILIBILI_PARTITION_UNCONFIRMED',
      severity: 'medium',
      step: 'bili_pick_partition',
      message: `B站稿件分区选择异常（目标「${targetPartition}」）：${String(e?.message || e).slice(0, 100)}`,
      recommendation: `请在保留打开的B站投稿页中手动核对并切换分区为「${targetPartition}」`,
    });
  }

  await clearExistingTags(page, human);

  if (autoHotspot) {
    try {
      await associateBilibiliActivityTopic(page, human);
    } catch (e) {
      console.warn('[bili] 参与话题 note:', String(e?.message || e).slice(0, 120));
    }
  }

  // 4) Enter tags with real humanized typing + post-Enter chip verification retry
  for (const tag of tags) {
    const curState = await page.evaluate(() => {
      const chips = Array.from(document.querySelectorAll('.label-item-v2-container'))
        .map((el) => (el.innerText || '').replace(/[×x]/g, '').trim())
        .filter(Boolean);
      const inp = document.querySelector('input[placeholder="按回车键Enter创建标签"]');
      return {
        count: chips.length,
        chips,
        hasVal: Boolean(inp && (inp.value || '').length > 0),
      };
    });
    if (curState.count >= 10) break;
    if (curState.chips.some((c) => c.toLowerCase() === tag.trim().toLowerCase())) continue;

    for (let attempt = 0; attempt < 2; attempt++) {
      await human.clickWithScroll(
        () =>
          page.evaluate(() => {
            const inp = document.querySelector('input[placeholder="按回车键Enter创建标签"]');
            if (!inp) return null;
            const r = inp.getBoundingClientRect();
            return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
          }),
        { kind: 'input', step: 'bili_tag_input' },
      );
      const hasValNow = await page.evaluate(
        () => Boolean((document.querySelector('input[placeholder="按回车键Enter创建标签"]')?.value || '').length > 0),
      );
      // Never press Backspace on empty tag input (Bilibili deletes the previous chip!)
      if (hasValNow) {
        await human.clearFocused();
      }
      await human.insertText(tag);
      await human.pause(240, 420);
      await human.pressKey('Enter');
      await human.pause(480, 780, `标签 ${tag}`);

      const added = await page.evaluate(
        ({ beforeCnt, expectTag }) => {
          const chips = Array.from(document.querySelectorAll('.label-item-v2-container'))
            .map((el) => (el.innerText || '').replace(/[×x]/g, '').trim().toLowerCase())
            .filter(Boolean);
          return chips.length > beforeCnt || chips.includes(expectTag.toLowerCase());
        },
        { beforeCnt: curState.count, expectTag: tag.trim() },
      );
      if (added) break;
      if (attempt === 0) console.warn(`[bili] 标签 "${tag}" 未立即成 chip，拟人重试一次...`);
    }
  }

  // 5) Cover upload — Bilibili's 2026 封面制作 modal has dual slots: 首页推荐封面(4:3) + 个人空间封面(16:9)
  // Note: Bilibili has NO built-in frame-0 auto-detection; if --cover / --cover-horizontal is omitted,
  // we extract frame 0 via ffmpeg and explicitly upload & verify cover rendering.
  const explicitCover = coverHorizontalPath || coverPath || coverVerticalPath;
  const effectiveCover = ensureCoverFile(videoPath, explicitCover);
  const cover4x3 =
    (coverPath && fs.existsSync(coverPath.replace(/\//g, path.sep)) ? coverPath : null) || effectiveCover;
  const cover16x9 =
    (coverHorizontalPath && fs.existsSync(coverHorizontalPath.replace(/\//g, path.sep)) ? coverHorizontalPath : null) ||
    effectiveCover;

  if (effectiveCover && fs.existsSync(effectiveCover.replace(/\//g, path.sep))) {
    console.log(
      `[bili] 开始上传封面 (${explicitCover ? '显式封面' : 'ffmpeg 第 0 帧回退'}): 4:3=${path.basename(cover4x3)}, 16:9=${path.basename(cover16x9)}`,
    );
    try {
      await suppressNativeFileDialog(page);
      const openedCover = await human.clickWithScroll(
        () =>
          page.evaluate(() => {
            const target =
              document.querySelector('.cover-empty-pill, .cover-slot, .cover-empty, .cover-upload, [class*="cover-upload"], [class*="cover-select"]') ||
              Array.from(document.querySelectorAll('div, span, button, a, label')).find(
                (el) =>
                  el.childElementCount <= 1 &&
                  /^\+?\s*添加封面$|^更改封面$|^更换封面$|^封面设置$|^上传封面$/.test(
                    (el.innerText || '').replace(/\s+/g, ' ').trim(),
                  ) &&
                  el.getBoundingClientRect().width > 0,
              );
            if (!target) return null;
            const r = target.getBoundingClientRect();
            return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
          }),
        { kind: 'button', step: 'bili_open_cover_modal' },
      );
      if (!openedCover.ok) {
        telemetry.recordFallback({
          code: 'COVER_UPLOAD_SLOT_FAILED',
          severity: 'medium',
          step: 'bili_cover_upload',
          message: 'B站自定义封面入口未定位成功，未能打开封面制作弹窗',
          recommendation: '请在保留打开的B站投稿页中手动上传封面图片',
        });
      } else {
        await human.pause(1400, 2200, '等待封面制作弹窗');

        // Dismiss optional 「智能生成封面」 guide ("不使用") if present
        const skipSmart = await human.clickWithScroll(
          () =>
            page.evaluate(() => {
              const btn = Array.from(document.querySelectorAll('button, div, span')).find((el) => {
                if (el.childElementCount > 1) return false;
                const r = el.getBoundingClientRect();
                return (el.innerText || '').trim() === '不使用' && r.width > 24 && r.height > 16;
              });
              if (!btn) return null;
              const r = btn.getBoundingClientRect();
              return { x: r.left, y: r.top, width: r.width, height: r.height };
            }),
          { kind: 'button', step: 'bili_cover_skip_smart' },
        );
        if (skipSmart.ok) await human.pause(850, 1200, '跳过智能封面引导');

        // Poll briefly for 2026 `.cover-editor-panel-canvas` dual `<input type="file">` (4:3 + 16:9) to mount
        let canvasInputCount = 0;
        for (let m = 0; m < 6; m++) {
          canvasInputCount = await page
            .evaluate(() => document.querySelectorAll('.cover-editor-panel-canvas input[type="file"]').length)
            .catch(() => 0);
          if (canvasInputCount > 0) break;
          await human.pause(400, 600);
        }

        const hasDistinctDualCovers = Boolean(cover4x3 && cover16x9 && cover4x3 !== cover16x9);
        const hasSplitEditors = await page.evaluate(() => Boolean(document.querySelector('#editor_4_3') && document.querySelector('#editor_16_9'))).catch(() => false);

        if (canvasInputCount >= 2 && typeof page.locator === 'function') {
          await page.locator('.cover-editor-panel-canvas input[type="file"]').nth(0).setInputFiles(cover4x3);
          await human.pause(1600, 2500, '上传首页推荐封面(4:3)');
          await page.locator('.cover-editor-panel-canvas input[type="file"]').nth(1).setInputFiles(cover16x9);
          await human.pause(2000, 3000, '上传个人空间封面(16:9)');
        } else if (hasSplitEditors && hasDistinctDualCovers) {
          // Classic split editor with shared image input: strictly verify parentElement class token === "active"
          const isEditorActive = (id) =>
            page.evaluate((sel) => (document.querySelector(sel)?.parentElement?.className || '').split(/\s+/).includes('active'), id);
          const activateEditor = async (id, stepName) => {
            if (await isEditorActive(id)) return true;
            await human.clickWithScroll(
              () =>
                page.evaluate((sel) => {
                  const el = document.querySelector(sel);
                  if (!el) return null;
                  const r = el.getBoundingClientRect();
                  return r.width > 10 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
                }, id),
              { kind: 'button', step: stepName },
            );
            await human.pause(450, 750);
            return isEditorActive(id);
          };
          if (await activateEditor('#editor_4_3', 'bili_activate_4x3')) {
            await human.attachFiles({
              files: cover4x3,
              readOnlyInputSelectors: ['.cover-editor input[type="file"][accept*="image"]', 'input[type="file"][accept*="image"]'],
              step: 'bili_cover_4x3',
            });
            await human.pause(1800, 2600, '上传4:3封面');
          }
          if (await activateEditor('#editor_16_9', 'bili_activate_16x9')) {
            await human.attachFiles({
              files: cover16x9,
              readOnlyInputSelectors: ['.cover-editor input[type="file"][accept*="image"]', 'input[type="file"][accept*="image"]'],
              step: 'bili_cover_16x9',
            });
            await human.pause(1800, 2600, '上传16:9封面');
          }
        } else if (canvasInputCount === 1) {
          await page.setInputFiles('.cover-editor-panel-canvas input[type="file"]', effectiveCover);
          await human.pause(2200, 3200, '上传封面');
        } else {
          // Legacy Bilibili cover modal fallback: click 「上传封面」 tab then attach
          await human.clickWithScroll(
            () =>
              page.evaluate(() => {
                const modals = Array.from(
                  document.querySelectorAll('.bcc-dialog, [class*="dialog"], [class*="modal"], [role="dialog"]'),
                ).filter((el) => {
                  const r = el.getBoundingClientRect();
                  return r.width > 300 && r.height > 200 && /封面制作|上传封面/.test(el.innerText || '');
                });
                const modal = modals[modals.length - 1];
                if (!modal) return null;
                const tab = Array.from(modal.querySelectorAll('div, span, button, a')).find(
                  (el) =>
                    el.childElementCount <= 1 &&
                    /^上传封面$/.test((el.innerText || '').replace(/\s+/g, '').trim()) &&
                    el.getBoundingClientRect().width > 0,
                );
                if (!tab) return null;
                const r = tab.getBoundingClientRect();
                return { x: r.left, y: r.top, width: r.width, height: r.height };
              }),
            { kind: 'button', step: 'bili_cover_upload_tab' },
          );
          await human.pause(550, 950);
          await human.attachFiles({
            files: effectiveCover,
            readOnlyInputSelectors: [
              '.cover-editor input[type="file"][accept*="image"]',
              '.cover-editor input[type="file"]',
              '.bcc-dialog input[type="file"][accept*="image"]',
              '[role="dialog"] input[type="file"][accept*="image"]',
              'input[type="file"][accept*="image"]',
            ],
            step: 'bili_cover_file',
          });
          await human.pause(2400, 3600, '封面上传');
        }

        // Wait briefly for cover submit button to become enabled (skip disabled/loading state while blob uploads)
        for (let w = 0; w < 10; w++) {
          const btnState = await page.evaluate(findBilibiliCoverConfirmButtonInDom).catch(() => null);
          if (!btnState || !btnState.disabled) break;
          await human.pause(450, 650);
        }

        // Click bottom-right 「完成」 / 「确认」 button inside outer `.cover-editor.bcc-dialog__wrap`
        // (modal is 1220×904 inside a fixed overflow:auto wrap, so pass containerBox for X+Y wheel scrolling!)
        const confirmCover = await human.clickWithScroll(
          () =>
            page
              .evaluate(findBilibiliCoverConfirmButtonInDom)
              .then((st) => (st && !st.disabled ? st : null)),
          {
            kind: 'button',
            step: 'bili_cover_confirm',
            fallbackFn: () =>
              page.evaluate(() => {
                const wrap = Array.from(document.querySelectorAll('.cover-editor.bcc-dialog__wrap, .bcc-dialog__wrap')).find(
                  (el) => el.getBoundingClientRect().width > 350 && /封面制作|首页推荐封面/.test(el.innerText || ''),
                );
                if (!wrap) return false;
                const btn =
                  wrap.querySelector('.button.submit') ||
                  Array.from(wrap.querySelectorAll('button, .button, .bcc-button')).find((b) =>
                    /^(完成|确定|确认|保存)$/.test((b.innerText || '').replace(/\s+/g, '').trim()),
                  );
                if (!btn || btn.disabled || /disabled|loading/i.test(String(btn.className || ''))) return false;
                btn.click(); // @fingerprint-fallback: narrow viewport fixed cover-editor modal confirm
                return true;
              }),
          },
        );
        await human.pause(1500, 2400, '封面确认');

        // Bilibili 2026 secondary prompt: 「检测到个人空间封面 (16:9) 未修改 — 是否将 4:3 改动同步到 16:9」
        // When user provided TWO distinct covers (4:3 != 16:9), REFUSE sync (「不同步」) so 4:3 never overwrites 16:9!
        // Only click 「确认同步」 when a single shared cover is used for both slots.
        const syncClicked = await human.clickWithScroll(
          () =>
            page.evaluate((refuseSync) => {
              const btn = Array.from(document.querySelectorAll('button, [role="button"], .bcc-button, div, span')).find((el) => {
                const t = (el.innerText || '').replace(/\s+/g, '').trim();
                const r = el.getBoundingClientRect();
                if (el.childElementCount > 1 || r.width <= 40 || r.height <= 20 || r.height >= 64) return false;
                return refuseSync ? t.includes('不同步') : /^(确认同步|同步并完成|确定同步)$/.test(t);
              });
              if (!btn) return null;
              const r = btn.getBoundingClientRect();
              return { x: r.left, y: r.top, width: r.width, height: r.height };
            }, hasDistinctDualCovers),
          { kind: 'button', step: hasDistinctDualCovers ? 'bili_cover_refuse_sync' : 'bili_cover_sync_confirm' },
        );
        if (syncClicked.ok) {
          await human.pause(1800, 2600, '确认同步4:3与16:9双封面');
          // Wait up to ~5s for Bilibili to finish uploading synced cover blobs and close modal
          let stillAfterSync = true;
          for (let w = 0; w < 10; w++) {
            stillAfterSync = await page.evaluate(() =>
              Array.from(document.querySelectorAll('.cover-editor.bcc-dialog__wrap, .bcc-dialog__wrap')).some((el) => {
                const r = el.getBoundingClientRect();
                return r.width > 300 && r.height > 200 && /封面制作|首页推荐封面/.test(el.innerText || '');
              }),
            );
            if (!stillAfterSync) break;
            await human.pause(450, 650);
          }
          // If 确认同步 synced 16:9 inside the editor without auto-closing, click 完成 once more to commit
          if (stillAfterSync) {
            await human.clickWithScroll(
              () =>
                page
                  .evaluate(findBilibiliCoverConfirmButtonInDom)
                  .then((st) => (st && !st.disabled ? st : null)),
              { kind: 'button', step: 'bili_cover_confirm_after_sync' },
            );
            await human.pause(1800, 2600, '同步后确认提交封面');
          }
        }

        // Wait briefly for cover modal close animation; retry enabled submit once before cancelling
        let stuckOpen = false;
        for (let w = 0; w < 8; w++) {
          stuckOpen = await page.evaluate(() =>
            Array.from(document.querySelectorAll('.cover-editor.bcc-dialog__wrap, .bcc-dialog__wrap')).some((el) => {
              const r = el.getBoundingClientRect();
              return r.width > 300 && r.height > 200 && /封面制作|首页推荐封面/.test(el.innerText || '');
            }),
          );
          if (!stuckOpen) break;
          await human.pause(400, 600);
        }
        if (stuckOpen) {
          const retrySubmit = await human.clickWithScroll(
            () =>
              page
                .evaluate(findBilibiliCoverConfirmButtonInDom)
                .then((st) => (st && !st.disabled ? st : null)),
            { kind: 'button', step: 'bili_cover_confirm_retry' },
          );
          if (retrySubmit.ok) {
            await human.pause(1400, 2000, '二次确认提交封面');
            for (let w = 0; w < 6; w++) {
              stuckOpen = await page.evaluate(() =>
                Array.from(document.querySelectorAll('.cover-editor.bcc-dialog__wrap, .bcc-dialog__wrap')).some((el) => {
                  const r = el.getBoundingClientRect();
                  return r.width > 300 && r.height > 200 && /封面制作|首页推荐封面/.test(el.innerText || '');
                }),
              );
              if (!stuckOpen) break;
              await human.pause(400, 600);
            }
          }
        }
        if (stuckOpen) {
          console.warn('[bili] 封面制作弹窗确认后仍未关闭，尝试点击「取消」/关闭按钮防止遮挡后续表单');
          await human.clickWithScroll(
            () =>
              page.evaluate(() => {
                const wrap = Array.from(document.querySelectorAll('.cover-editor.bcc-dialog__wrap, .bcc-dialog__wrap')).find(
                  (el) => el.getBoundingClientRect().width > 300 && /封面制作|首页推荐封面/.test(el.innerText || ''),
                );
                if (!wrap) return null;
                const wr = wrap.getBoundingClientRect();
                const cancel =
                  Array.from(wrap.querySelectorAll('.button, button')).find(
                    (b) => (b.innerText || '').replace(/\s+/g, '').trim() === '取消' && b.getBoundingClientRect().width > 20,
                  ) || wrap.querySelector('.cover-editor-head-close');
                if (!cancel) return null;
                const r = cancel.getBoundingClientRect();
                return {
                  x: r.left,
                  y: r.top,
                  width: r.width,
                  height: r.height,
                  containerBox: {
                    x: wr.left + wr.width * 0.68,
                    y: wr.top + 28,
                    width: Math.max(80, wr.width * 0.28),
                    height: Math.min(220, Math.max(80, wr.height * 0.3)),
                  },
                };
              }),
            { kind: 'button', step: 'bili_cover_close_stuck' },
          );
          await human.pause(600, 900);
        }

        const coverState = await page.evaluate(inspectBilibiliCoverStateInDom).catch(() => ({ rendered: false }));
        const coverRendered = Boolean(coverState?.rendered);
        console.log(
          coverRendered
            ? `BILIBILI_COVER_SET (confirm=${confirmCover.ok})`
            : `BILIBILI_COVER_UNCONFIRMED (confirm=${confirmCover.ok}, state=${JSON.stringify(coverState)})`,
        );
        if (!coverRendered) {
          telemetry.recordFallback({
            code: 'COVER_UPLOAD_SLOT_FAILED',
            severity: 'medium',
            step: 'bili_cover_upload',
            message: `B站自定义封面未能确认生效（confirm=${confirmCover.ok}, stuckOpen=${stuckOpen}）`,
            recommendation: '请在保留打开的B站投稿页/草稿编辑页中手动检查并补传封面',
          });
        }
      }
    } catch (e) {
      console.warn('[bili] 封面上传异常:', String(e?.message || e));
      telemetry.recordFallback({
        code: 'COVER_UPLOAD_SLOT_FAILED',
        severity: 'medium',
        step: 'bili_cover_upload',
        message: `B站自定义封面上传异常：${String(e?.message || e).slice(0, 120)}`,
        recommendation: '请在保留打开的B站投稿页/草稿编辑页中手动检查并补传封面',
      });
    }
  }

  // 5.5) AI declaration (fills 「* 创作声明」= 含AI生成内容) & Self-made type check (「类型: 自制」or non-repost 创作声明)
  if (job.aiGenerated === true) {
    try {
      await declareBilibiliAiGenerated(page, { human });
    } catch (e) {
      console.warn('[bili] 创作声明 note:', String(e?.message || e).slice(0, 120));
    }
  }
  await ensureBilibiliSelfMadeType(page, human);

  if (autoHotspot) {
    try {
      await addBilibiliRecommendedTags(page, human);
    } catch (e) {
      console.warn('[bili] 推荐标签 note:', String(e?.message || e).slice(0, 120));
    }
  }

  const finalTags = await page.evaluate(() =>
    Array.from(document.querySelectorAll('.label-item-v2-container'))
      .map((el) => (el.innerText || '').replace(/[×x]/g, '').trim())
      .filter(Boolean),
  );
  console.log(`BILIBILI_FINAL_TAGS: ${finalTags.length}/10`, JSON.stringify(finalTags));

  if (schedule) {
    await applyBilibiliSchedule(page, human, schedule);
  }

  await safeShot(page, `${shotDir}/bili_before_draft.png`);
  await human.pause(1800, 3200, '点存草稿前');

  // Step A: Always save draft FIRST for durable backup
  const clickedDraft = await human.clickWithScroll(
    () =>
      page.evaluate(() => {
        const labels = new Set(['存草稿', '保存草稿', '保存为草稿']);
        const compact = (el) => (el.innerText || el.textContent || '').replace(/\s+/g, '').trim();
        const candidates = Array.from(document.querySelectorAll('button, [role="button"], a, span')).filter((el) =>
          labels.has(compact(el)),
        );
        candidates.sort((a, b) => compact(a).length - compact(b).length || a.childElementCount - b.childElementCount);
        const hit = candidates[0];
        if (!hit) return null;
        const clickable =
          labels.has(compact(hit)) && hit.matches('button, [role="button"], a')
            ? hit
            : hit.closest('button, [role="button"], a') || hit;
        const target = /立即投稿/.test(compact(clickable)) && !labels.has(compact(clickable)) ? hit : clickable;
        const r = target.getBoundingClientRect();
        return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
      }),
    { kind: 'button', step: 'bili_save_draft' },
  );
  console.log('存草稿点击:', JSON.stringify(clickedDraft));

  await human.pause(1800, 3000);
  await human.clickWithScroll(
    () =>
      page.evaluate(() => {
        const ok = Array.from(document.querySelectorAll('[role="dialog"] button, .bcc-dialog button, button')).find((b) => {
          const dlg = b.closest('[role="dialog"], .bcc-dialog, .bcc-dialog__wrap');
          // Never click 「确定」 on an accidental 「确定要离开吗？」 leave-confirmation dialog!
          if (dlg && /离开|不会保存/.test(dlg.innerText || '')) return false;
          const t = (b.innerText || '').replace(/\s+/g, ' ').trim();
          return (t === '确定' || t === '确认' || t === '知道了') && b.getBoundingClientRect().width > 0;
        });
        if (!ok) return null;
        const r = ok.getBoundingClientRect();
        return { x: r.left, y: r.top, width: r.width, height: r.height };
      }),
    { kind: 'button', step: 'bili_confirm_draft_modal' },
  );

  let saved = false;
  for (let w = 0; w < 25; w++) {
    await human.pause(750, 1250);
    const state = await page.evaluate((expectTitle) => {
      const nodes = Array.from(
        document.querySelectorAll('[class*="toast"], [class*="message"], .bcc-snackbar, .bcc-message, .bcc-notification, .success'),
      );
      const toast = nodes.map((t) => t.innerText?.trim()).filter(Boolean).join(' | ');
      const href = location.href || '';
      const body = (document.body?.innerText || '').slice(0, 4000);
      const onDraftManager =
        /稿件管理|\/platform\/upload-manager|\/platform\/article|草稿/.test(href + body) &&
        (/草稿\s*\d/.test(body) || body.includes('草稿箱'));
      const titleInList = expectTitle && body.includes(expectTitle);
      return { toast, href, onDraftManager, titleInList };
    }, title);
    if (/草稿.*成功|保存成功|已保存|成功保存/.test(state.toast || '')) {
      saved = true;
      console.log('BILIBILI_DRAFT_SAVED', state.toast.slice(0, 200));
      break;
    }
    if (state.onDraftManager && state.titleInList) {
      saved = true;
      console.log('BILIBILI_DRAFT_SAVED via draft list', state.href);
      break;
    }
  }
  await safeShot(page, `${shotDir}/bili_after_draft.png`);
  console.log(saved ? 'BILIBILI_DRAFT_DONE' : 'BILIBILI_DRAFT_UNCONFIRMED_CHECK_MANAGER');

  // Step B (mode=ready): Reopen the newly saved draft into the edit tab and keep open!
  if (mode === 'ready') {
    const reopenRes = await reopenBilibiliDraftForReady(task, page, human, title);
    const reopened = reopenRes.reopened;
    if (reopenRes.page && reopenRes.page !== page) {
      page = reopenRes.page;
      human = createHumanSession(page, { preset: job.humanPreset, telemetry, tag: 'bili' });
    }
    if (reopened) {
      await muteAndPauseMedia(page);
    }
    if (reopened && schedule) {
      await applyBilibiliSchedule(page, human, schedule);
    }
    await human.scrollToTop();
    await human.pause(450, 800, '回顶便于核对');
    await safeShot(page, `${shotDir}/bili_ready_open.png`);
    console.log(reopened ? 'BILIBILI_READY_REOPENED' : 'BILIBILI_READY_DRAFT_LIST_FALLBACK');
    console.log('spaceId', task.spaceId);
    telemetry.emitReport({
      status: reopened ? 'ready_reopened' : 'ready_draft_list_fallback',
      url: await page.url(),
      draftBackedUp: saved,
      resultFile: job.resultFile,
    });
  } else {
    console.log('spaceId', task.spaceId);
    telemetry.emitReport({
      status: saved ? 'draft_saved' : 'draft_unconfirmed',
      url: await page.url(),
      draftBackedUp: saved,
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
