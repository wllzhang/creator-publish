/**
 * WeChat MP Ego post-step (有真草稿箱平台 · 无感兼容):
 * - Opens newly API-created draft in mp.weixin.qq.com inside shared Ego Space
 * - Runs fingerprint self-audit, declares Original (声明原创), verifies Comments enabled (开启留言)
 * - Clicks 「保存为草稿」 (stays in place on the edit page; NEVER clicks 发表/群发)
 * - In `mode=ready` (default), keeps the draft edit tab open and hands it to the user for final publish.
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadJob } from '../lib/load_job.mjs';
import { createHumanSession } from '../lib/human_ego.mjs';
import { openPublishTab, finalizePublishTab } from '../lib/space_manager.mjs';
import { runRuntimeFingerprintProbe, createTelemetryReporter } from '../lib/fingerprint_guard.mjs';
import { parseScheduleTime } from '../lib/ego_dom.mjs';

const { job } = loadJob();
const mode = job.mode || 'ready';
const profileId = job.profileId || 'Profile 2';
const title = String(job.title || '').trim();
const author = String(job.author || '').trim();
const wantOriginal = job.original !== false;
const wantComment = job.comment !== false;
const wantAiDeclared = job.aiGenerated === true;
const schedule = parseScheduleTime(job.scheduleTime);
const wantNoMassNotify = Boolean(job.noMassNotify || schedule);
const onlyFansComment = !!job.onlyFansComment;
const shotDir = job.shotDir ? path.resolve(job.shotDir) : null;
if (shotDir) fs.mkdirSync(shotDir, { recursive: true });

async function safeShot(page, name) {
  if (!shotDir) return;
  try {
    await page.screenshot({ path: path.join(shotDir, name) });
  } catch {
    /* ignore */
  }
}

async function dismissTips(page, human) {
  for (let i = 0; i < 3; i++) {
    const res = await human.clickWithScroll(
      () =>
        page.evaluate(() => {
          const dialogs = Array.from(document.querySelectorAll('.weui-desktop-dialog'));
          for (const d of dialogs) {
            const r = d.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) continue;
            const txt = (d.innerText || '').replace(/\s+/g, ' ');
            if (/声明类型|文字原创|留言/.test(txt)) continue;
            const btn = Array.from(d.querySelectorAll('button')).find((b) =>
              /我知道了|知道了|关闭/.test((b.innerText || '').trim()),
            );
            if (btn) {
              const br = btn.getBoundingClientRect();
              return br.width > 0 ? { x: br.left, y: br.top, width: br.width, height: br.height } : null;
            }
          }
          return null;
        }),
      { kind: 'button', step: 'wxmp_dismiss_tips' },
    );
    if (!res.ok) break;
    await human.pause(400, 700);
  }
}

async function findDraftEditUrl(page, human, token, targetTitle) {
  const needleFull = targetTitle.trim();
  const needle16 = needleFull.slice(0, 16);
  const needle10 = needleFull.slice(0, 10);

  const fromApi = await page.evaluate(
    async ({ tk, nFull, n16, n10 }) => {
      const endpoints = [
        `/cgi-bin/appmsg?action=list_ex&begin=0&count=10&type=77&token=${tk}&lang=zh_CN&f=json`,
        `/cgi-bin/appmsg?begin=0&count=10&type=77&action=list_card&token=${tk}&lang=zh_CN&f=json`,
      ];
      for (const ep of endpoints) {
        try {
          const res = await fetch(ep, { credentials: 'include' });
          if (!res.ok) continue;
          const j = await res.json();
          const list = j.app_msg_list || j.item || j.draft_list || [];
          for (const it of list) {
            const multi = it.multi_item || it.content?.news_item || [it];
            for (const sub of multi) {
              const t = String(sub.title || it.title || '').trim();
              if (!t) continue;
              if (t === nFull || (n16 && t.includes(n16)) || (n10 && t.includes(n10))) {
                const appmsgid = it.appmsgid || it.app_id || sub.appmsgid || '';
                if (appmsgid) {
                  return {
                    source: ep,
                    appmsgid: String(appmsgid),
                    title: t,
                    url: `https://mp.weixin.qq.com/cgi-bin/appmsg?t=media/appmsg_edit_v2&action=edit&isNew=0&type=77&appmsgid=${appmsgid}&token=${tk}&lang=zh_CN`,
                  };
                }
              }
            }
          }
        } catch {
          /* try next */
        }
      }
      return null;
    },
    { tk: token, nFull: needleFull, n16: needle16, n10: needle10 },
  );
  if (fromApi?.url) return fromApi;

  await page
    .goto(
      `https://mp.weixin.qq.com/cgi-bin/appmsg?begin=0&count=10&type=77&action=list_card&token=${token}&lang=zh_CN`,
      { waitUntil: 'load' },
    )
    .catch(() => {});
  await human.pause(2400, 3600, '草稿箱列表加载');

  return page.evaluate(
    ({ tk, nFull, n16, n10 }) => {
      const matchText = (txt) => {
        const s = String(txt || '').replace(/\s+/g, ' ');
        return s.includes(nFull) || (n16 && s.includes(n16)) || (n10 && s.includes(n10));
      };
      try {
        const items = window.wx?.cgiData?.item || window.cgiData?.item || [];
        for (const it of items) {
          const multi = it.multi_item || [it];
          for (const sub of multi) {
            if (matchText(sub.title || it.title)) {
              const id = it.app_id || it.appmsgid;
              if (id) {
                return {
                  source: 'cgiData',
                  appmsgid: String(id),
                  title: sub.title || it.title,
                  url: `https://mp.weixin.qq.com/cgi-bin/appmsg?t=media/appmsg_edit_v2&action=edit&isNew=0&type=77&appmsgid=${id}&token=${tk}&lang=zh_CN`,
                };
              }
            }
          }
        }
      } catch {
        /* ignore */
      }
      const links = Array.from(document.querySelectorAll('a[href*="appmsg_edit"], a[href*="action=edit"]'));
      for (const a of links) {
        const card = a.closest('.weui-desktop-card, .appmsg, .weui-desktop-mass-appmsg, li, .js_draft_item') || a.parentElement;
        if (matchText(card?.innerText || a.innerText)) {
          const href = a.getAttribute('href') || '';
          const absUrl = href.startsWith('http') ? href : `https://mp.weixin.qq.com${href}`;
          return { source: 'dom-link', url: absUrl, title: (card?.innerText || '').slice(0, 60) };
        }
      }
      return null;
    },
    { tk: token, nFull: needleFull, n16: needle16, n10: needle10 },
  );
}

const spaceCtx = await openPublishTab({
  spaceName: job.spaceName,
  spaceId: job.spaceId,
  profileId,
  platform: 'wechat_mp',
});
const { task, page, existingLabels } = spaceCtx;
const telemetry = createTelemetryReporter({
  platform: 'wechat_mp',
  mode,
  spaceId: spaceCtx.spaceId,
  spaceName: spaceCtx.spaceName,
  pageLabel: spaceCtx.pageLabel,
});
const human = createHumanSession(page, { preset: job.humanPreset, telemetry, tag: 'wxmp' });

let handoffForUser = false;

try {
  await page.goto('https://mp.weixin.qq.com/', { waitUntil: 'load' }).catch(() => {});
  await human.pause(2400, 3800, '公众号后台加载');

  const audit = await runRuntimeFingerprintProbe(page, { platform: 'wechat_mp', profileId });
  telemetry.setFingerprintAudit(audit);
  telemetry.assertSafeToProceed({ allowRisk: job.allowFingerprintRisk, resultFile: job.resultFile });

  const curUrl = await page.url();
  const tokMatch = curUrl.match(/[?&]token=(\d+)/);
  if (!tokMatch || /login/i.test(curUrl)) {
    console.log('NEED_LOGIN_WECHAT_MP', curUrl);
    handoffForUser = true;
    telemetry.emitReport({ status: 'need_login', url: curUrl, draftBackedUp: true, resultFile: job.resultFile });
    throw new Error('NEED_LOGIN_WECHAT_MP');
  }
  const token = tokMatch[1];
  console.log('[wxmp] logged in, token detected');

  const draft = await findDraftEditUrl(page, human, token, title);
  if (!draft?.url) {
    throw new Error(`WECHAT_MP_DRAFT_NOT_FOUND_IN_LIST: ${title}`);
  }
  console.log('[wxmp] located draft:', JSON.stringify({ source: draft.source, appmsgid: draft.appmsgid || '' }));

  await page.goto(draft.url, { waitUntil: 'load' }).catch(() => {});
  await human.pause(3000, 4400, '草稿编辑页加载');
  await dismissTips(page, human);
  await human.pause(450, 850, '关闭提示后');
  await safeShot(page, 'wechat_mp_before_settings.png');

  // 1) Declare Original (声明原创)
  let originalDeclared = false;
  if (wantOriginal) {
    const alreadyOn = await page.evaluate(() => {
      const openEl = document.querySelector('#js_original_open');
      if (openEl && openEl.getBoundingClientRect().height > 0) return true;
      const box = document.querySelector('#js_original');
      const txt = (box?.innerText || '').replace(/\s+/g, ' ');
      return !!(txt && !txt.includes('未声明') && /编辑声明|已声明|文字原创/.test(txt));
    });

    if (alreadyOn) {
      console.log('WECHAT_MP_ORIGINAL_ALREADY_ON');
      originalDeclared = true;
    } else {
      const openOrig = await human.clickWithScroll(
        () =>
          page.evaluate(() => {
            const el =
              document.querySelector('#js_original .setting-group__switch.js_original_apply') ||
              document.querySelector('#js_original .js_original_apply') ||
              document.querySelector('#js_original');
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
          }),
        { kind: 'button', step: 'wxmp_open_original_modal' },
      );
      if (!openOrig.ok) throw new Error('WECHAT_MP_ORIGINAL_TRIGGER_NOT_FOUND');
      await human.pause(1100, 1800, '等待原创弹窗');

      // Select 文字原创 radio if unchecked
      const needRadio = await page.evaluate(() => {
        const dlg = Array.from(document.querySelectorAll('.weui-desktop-dialog')).find(
          (d) => d.getBoundingClientRect().width > 80 && /声明类型|文字原创/.test(d.innerText || ''),
        );
        const r = dlg?.querySelector('input.js_original_type_radio[value="0"], input[type="radio"][value="0"]');
        return Boolean(r && !r.checked);
      });
      if (needRadio) {
        await human.clickWithScroll(
          () =>
            page.evaluate(() => {
              const dlg = Array.from(document.querySelectorAll('.weui-desktop-dialog')).find(
                (d) => d.getBoundingClientRect().width > 80 && /声明类型|文字原创/.test(d.innerText || ''),
              );
              const inp = dlg?.querySelector('input.js_original_type_radio[value="0"], input[type="radio"][value="0"]');
              const lbl = inp?.closest('label') || inp;
              if (!lbl) return null;
              const r = lbl.getBoundingClientRect();
              return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
            }),
          { kind: 'button', step: 'wxmp_select_text_original' },
        );
        await human.pause(350, 620);
      }

      // Fill author via humanized keyboard input (no prototype value setter)
      const shortAuthor = author.slice(0, 8);
      if (shortAuthor) {
        const needAuthor = await page.evaluate(() => {
          const dlg = Array.from(document.querySelectorAll('.weui-desktop-dialog')).find(
            (d) => d.getBoundingClientRect().width > 80 && /声明类型|文字原创/.test(d.innerText || ''),
          );
          const inp = dlg?.querySelector('input.js_counter.js_author, input[placeholder="请输入作者"]');
          return Boolean(inp && !inp.value.trim());
        });
        if (needAuthor) {
          await human.fillInput(
            () =>
              page.evaluate(() => {
                const dlg = Array.from(document.querySelectorAll('.weui-desktop-dialog')).find(
                  (d) => d.getBoundingClientRect().width > 80 && /声明类型|文字原创/.test(d.innerText || ''),
                );
                const inp = dlg?.querySelector('input.js_counter.js_author, input[placeholder="请输入作者"]');
                if (!inp) return null;
                const r = inp.getBoundingClientRect();
                return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
              }),
            shortAuthor,
            { clearFirst: false, step: 'wxmp_fill_author' },
          );
          await human.pause(350, 650);
        }
      }

      // Check agreement box via humanized click
      const needAgree = await page.evaluate(() => {
        const dlg = Array.from(document.querySelectorAll('.weui-desktop-dialog')).find(
          (d) => d.getBoundingClientRect().width > 80 && /声明类型|文字原创/.test(d.innerText || ''),
        );
        const cb = Array.from(dlg?.querySelectorAll('input[type="checkbox"].weui-desktop-form__checkbox') || []).find(
          (el) => /协议/.test(el.closest('label, div')?.innerText || ''),
        );
        return Boolean(cb && !cb.checked);
      });
      if (needAgree) {
        await human.clickWithScroll(
          () =>
            page.evaluate(() => {
              const dlg = Array.from(document.querySelectorAll('.weui-desktop-dialog')).find(
                (d) => d.getBoundingClientRect().width > 80 && /声明类型|文字原创/.test(d.innerText || ''),
              );
              const cb = Array.from(dlg?.querySelectorAll('input[type="checkbox"].weui-desktop-form__checkbox') || []).find(
                (el) => /协议/.test(el.closest('label, div')?.innerText || ''),
              );
              const target = cb?.closest('label') || cb;
              if (!target) return null;
              const r = target.getBoundingClientRect();
              return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
            }),
          { kind: 'button', step: 'wxmp_agree_original' },
        );
        await human.pause(450, 800);
      }

      const okClick = await human.clickWithScroll(
        () =>
          page.evaluate(() => {
            const dlg = Array.from(document.querySelectorAll('.weui-desktop-dialog')).find(
              (d) => d.getBoundingClientRect().width > 80 && /声明类型|文字原创/.test(d.innerText || ''),
            );
            const okBtn = Array.from(dlg?.querySelectorAll('button.weui-desktop-btn_primary, button') || []).find(
              (b) => (b.innerText || '').trim() === '确定' && !b.disabled,
            );
            if (!okBtn) return null;
            const r = okBtn.getBoundingClientRect();
            return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
          }),
        { kind: 'button', step: 'wxmp_confirm_original' },
      );
      if (!okClick.ok) throw new Error('WECHAT_MP_ORIGINAL_MODAL_CONFIRM_FAIL');
      await human.pause(1300, 2100, '原创确认后');

      originalDeclared = await page.evaluate(() => {
        const openEl = document.querySelector('#js_original_open');
        if (openEl && openEl.getBoundingClientRect().height > 0) return true;
        const box = document.querySelector('#js_original');
        const txt = (box?.innerText || '').replace(/\s+/g, ' ');
        return !!(txt && !txt.includes('未声明'));
      });
      if (!originalDeclared) throw new Error('WECHAT_MP_ORIGINAL_NOT_CONFIRMED_AFTER_OK');
      console.log('WECHAT_MP_ORIGINAL_DECLARED');
    }
  }

  // 2) Verify / Enable Comments (开启留言)
  let commentEnabled = false;
  if (wantComment) {
    const commentState = await page.evaluate(() => {
      const area = document.querySelector('#js_comment_and_fansmsg_area');
      if (!area) return { found: false, text: '' };
      const text = (area.innerText || '').replace(/\s+/g, ' ').trim();
      const disabled = /未开启|不开启|已关闭/.test(text);
      return { found: true, text, disabled };
    });
    console.log('[wxmp] comment area state:', JSON.stringify(commentState));

    if (commentState.found && !commentState.disabled) {
      commentEnabled = true;
      console.log('WECHAT_MP_COMMENT_VERIFIED_ON');
    } else if (commentState.found && commentState.disabled) {
      await human.clickWithScroll(
        () =>
          page.evaluate(() => {
            const area = document.querySelector('#js_comment_and_fansmsg_area');
            if (!area) return null;
            const r = area.getBoundingClientRect();
            return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
          }),
        { kind: 'button', step: 'wxmp_open_comment_modal' },
      );
      await human.pause(950, 1550, '等待留言设置弹窗');

      const swUnchecked = await page.evaluate(() => {
        const dlg = Array.from(document.querySelectorAll('.weui-desktop-dialog')).find(
          (d) => d.getBoundingClientRect().width > 80 && /留言/.test(d.innerText || ''),
        );
        const sw = dlg?.querySelector('input[type="checkbox"].weui-desktop-switch__input, input[type="checkbox"]');
        return Boolean(sw && !sw.checked);
      });
      if (swUnchecked) {
        await human.clickWithScroll(
          () =>
            page.evaluate(() => {
              const dlg = Array.from(document.querySelectorAll('.weui-desktop-dialog')).find(
                (d) => d.getBoundingClientRect().width > 80 && /留言/.test(d.innerText || ''),
              );
              const sw = dlg?.querySelector('.weui-desktop-switch, label:has(input[type="checkbox"]), input[type="checkbox"]');
              if (!sw) return null;
              const r = sw.getBoundingClientRect();
              return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
            }),
          { kind: 'button', step: 'wxmp_toggle_comment_switch' },
        );
        await human.pause(400, 700);
      }

      await human.clickWithScroll(
        () =>
          page.evaluate((onlyFans) => {
            const dlg = Array.from(document.querySelectorAll('.weui-desktop-dialog')).find(
              (d) => d.getBoundingClientRect().width > 80 && /留言/.test(d.innerText || ''),
            );
            if (!dlg) return null;
            const wantRe = onlyFans ? /关注后可留言|仅粉丝/ : /所有人可留言/;
            const hit = Array.from(dlg.querySelectorAll('label')).find((el) => wantRe.test(el.innerText || ''));
            if (!hit) return null;
            const r = hit.getBoundingClientRect();
            return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
          }, onlyFansComment),
        { kind: 'button', step: 'wxmp_select_comment_scope' },
      );
      await human.pause(350, 650);

      const cOk = await human.clickWithScroll(
        () =>
          page.evaluate(() => {
            const dlg = Array.from(document.querySelectorAll('.weui-desktop-dialog')).find(
              (d) => d.getBoundingClientRect().width > 80 && /留言/.test(d.innerText || ''),
            );
            const okBtn = Array.from(dlg?.querySelectorAll('button.weui-desktop-btn_primary, button') || []).find(
              (b) => (b.innerText || '').trim() === '确定' && !b.disabled,
            );
            if (!okBtn) return null;
            const r = okBtn.getBoundingClientRect();
            return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
          }),
        { kind: 'button', step: 'wxmp_confirm_comment' },
      );
      if (cOk.ok) {
        await human.pause(900, 1500, '留言确认后');
        commentEnabled = true;
        console.log('WECHAT_MP_COMMENT_ENABLED_VIA_UI');
      }
    }
  }

  // 2.5) Declare Creation Source -> 内容由AI生成 (#js_claim_source_area) when --ai-generated
  let aiDeclared = false;
  if (wantAiDeclared) {
    const claimState = await page.evaluate(() => {
      const area = document.querySelector('#js_claim_source_area');
      if (!area) return { found: false, text: '', already: false };
      const txt = (area.innerText || '').replace(/\s+/g, ' ').trim();
      return { found: true, text: txt, already: /内容由AI生成/.test(txt) };
    });
    console.log('[wxmp] 创作来源 state:', JSON.stringify(claimState));

    if (claimState.found && claimState.already) {
      aiDeclared = true;
      console.log('WECHAT_MP_AI_ALREADY_ON');
    } else if (claimState.found) {
      const openedClaim = await human.clickWithScroll(
        () =>
          page.evaluate(() => {
            const el =
              document.querySelector('#js_claim_source_area .js_claim_source_desc') ||
              document.querySelector('#js_claim_source_area');
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
          }),
        { kind: 'button', step: 'wxmp_open_claim_source_modal' },
      );
      if (openedClaim.ok) {
        await human.pause(900, 1500, '等待创作来源弹窗');

        const needAiRadio = await page.evaluate(() => {
          const dlg = Array.from(document.querySelectorAll('.weui-desktop-dialog')).find(
            (d) => d.getBoundingClientRect().width > 100 && /创作来源|声明类型/.test(d.innerText || '') && /内容由AI生成/.test(d.innerText || ''),
          );
          const radio =
            dlg?.querySelector('input.weui-desktop-form__radio[value="1"]') ||
            Array.from(dlg?.querySelectorAll('label.weui-desktop-form__check-label, label') || [])
              .find((l) => /内容由AI生成/.test(l.innerText || ''))
              ?.querySelector('input[type="radio"]');
          return { hasDialog: !!dlg, checked: !!radio?.checked };
        });

        if (needAiRadio.hasDialog && !needAiRadio.checked) {
          await human.clickWithScroll(
            () =>
              page.evaluate(() => {
                const dlg = Array.from(document.querySelectorAll('.weui-desktop-dialog')).find(
                  (d) => d.getBoundingClientRect().width > 100 && /创作来源|声明类型/.test(d.innerText || '') && /内容由AI生成/.test(d.innerText || ''),
                );
                const lbl = Array.from(dlg?.querySelectorAll('label.weui-desktop-form__check-label, label') || []).find(
                  (l) => /内容由AI生成/.test(l.innerText || ''),
                );
                if (!lbl) return null;
                const r = lbl.getBoundingClientRect();
                return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
              }),
            { kind: 'button', step: 'wxmp_select_ai_source' },
          );
          await human.pause(450, 800, '选择内容由AI生成');
        }

        const confirmClaim = await human.clickWithScroll(
          () =>
            page.evaluate(() => {
              const dlg = Array.from(document.querySelectorAll('.weui-desktop-dialog')).find(
                (d) => d.getBoundingClientRect().width > 100 && /创作来源|声明类型/.test(d.innerText || '') && /内容由AI生成/.test(d.innerText || ''),
              );
              const okBtn = Array.from(dlg?.querySelectorAll('button.weui-desktop-btn_primary, button') || []).find(
                (b) => /^(确认|确定)$/.test((b.innerText || '').trim()) && !b.disabled,
              );
              if (!okBtn) return null;
              const r = okBtn.getBoundingClientRect();
              return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
            }),
          { kind: 'button', step: 'wxmp_confirm_claim_source' },
        );
        if (confirmClaim.ok) {
          await human.pause(900, 1500, '创作来源确认后');
          aiDeclared = await page.evaluate(() => /内容由AI生成/.test(document.querySelector('#js_claim_source_area')?.innerText || ''));
          if (aiDeclared) console.log('WECHAT_MP_AI_DECLARED');
          else console.warn('[wxmp] 创作来源确认后未回显「内容由AI生成」');
        } else {
          console.warn('[wxmp] 未找到创作来源弹窗「确认」按钮');
          await human.pressKey('Escape');
        }
      }
    } else {
      console.warn('[wxmp] 页面未找到 #js_claim_source_area（创作来源控件）');
    }
  }

  // 3) Save as Draft (保存为草稿) — stays in-place on edit tab; NEVER clicks 发表/群发
  const savedClick = await human.clickWithScroll(
    () =>
      page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('button, a'));
        const target = btns.find((b) => {
          const t = (b.innerText || '').trim();
          return t === '保存为草稿' && !/发表|群发/.test(t) && b.getBoundingClientRect().width > 0;
        });
        if (!target) return null;
        const r = target.getBoundingClientRect();
        return { x: r.left, y: r.top, width: r.width, height: r.height };
      }),
    { kind: 'button', step: 'wxmp_save_draft' },
  );
  if (!savedClick.ok) throw new Error('WECHAT_MP_SAVE_DRAFT_BTN_NOT_FOUND');
  await human.pause(2200, 3500, '等待草稿保存确认');

  const afterCheck = await page.evaluate(() => {
    const toast = (document.querySelector('.weui-desktop-tips, .js_tips, .weui-desktop-toast, [class*="toast"]')?.innerText || '').trim();
    const origOpen = !!(document.querySelector('#js_original_open')?.getBoundingClientRect().height > 0);
    const origTxt = (document.querySelector('#js_original_open, #js_original')?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 100);
    const commentTxt = (document.querySelector('#js_comment_and_fansmsg_area')?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 100);
    const claimTxt = (document.querySelector('#js_claim_source_area')?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 100);
    return { toast, origOpen, origTxt, commentTxt, claimTxt };
  });
  await safeShot(page, 'wechat_mp_after_settings.png');
  console.log('[wxmp] after save:', JSON.stringify(afterCheck));
  console.log('WECHAT_MP_ORIGINAL_SAVED', JSON.stringify({ originalDeclared, commentEnabled, aiDeclared }));

  // 4) In mode=ready, if --schedule-time or --no-mass-notify is requested:
  //    Click FIRST 「发表」 button to open the publish-settings dialog (`.weui-desktop-dialog`),
  //    disable 「群发通知」 (取消群通知), enable 「定时发表」 and set target date/time,
  //    then STOP BEFORE clicking the final 「发表」 button inside the dialog!
  let massNotifyOff = false;
  let scheduleSet = false;
  if (mode === 'ready' && (schedule || wantNoMassNotify)) {
    try {
      await human.scrollToTop();
      await human.pause(400, 700);
      const openSendModal = await human.clickWithScroll(
        () =>
          page.evaluate(() => {
            const b =
              document.querySelector('#js_send button') ||
              document.querySelector('#js_send') ||
              Array.from(document.querySelectorAll('button')).find(
                (el) => (el.innerText || '').trim() === '发表' && el.getBoundingClientRect().width > 30,
              );
            if (!b) return null;
            const r = b.getBoundingClientRect();
            return r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
          }),
        { kind: 'button', step: 'wxmp_open_publish_settings_modal' },
      );
      if (openSendModal.ok) {
        // Poll up to 8s for `.weui-desktop-dialog` + visible `label.weui-desktop-switch` to mount
        let dialogMounted = false;
        for (let waitIdx = 0; waitIdx < 16; waitIdx++) {
          await human.pause(420, 560, waitIdx === 0 ? '等待发表设置弹窗' : '');
          dialogMounted = await page.evaluate(() => {
            const dlg = Array.from(document.querySelectorAll('.weui-desktop-dialog')).find(
              (d) => d.getBoundingClientRect().width > 250 && /群发通知|定时发表/.test(d.innerText || ''),
            );
            if (!dlg) return false;
            return Array.from(dlg.querySelectorAll('label.weui-desktop-switch')).some((sw) => {
              const r = sw.getBoundingClientRect();
              const st = window.getComputedStyle(sw);
              return r.width > 10 && r.height > 10 && st.display !== 'none' && st.visibility !== 'hidden';
            });
          });
          if (dialogMounted) break;
        }
        if (!dialogMounted) {
          console.warn('[wxmp] 等待发表设置弹窗(.weui-desktop-dialog)超时(8s)');
        }

        const toggleDialogSwitch = async (labelText, wantChecked, stepName) => {
          const readSwitch = () =>
            page.evaluate((wantLbl) => {
              const dlg = Array.from(document.querySelectorAll('.weui-desktop-dialog')).find(
                (d) => d.getBoundingClientRect().width > 250 && /群发通知|定时发表/.test(d.innerText || ''),
              );
              if (!dlg) return { found: false };
              const lbl = Array.from(dlg.querySelectorAll('.weui-desktop-form__label, label')).find(
                (el) => (el.innerText || '').trim() === wantLbl && el.getBoundingClientRect().height > 0,
              );
              let parent = lbl?.parentElement;
              let sw = null;
              for (let i = 0; i < 4 && parent && !sw; i++) {
                sw = Array.from(parent.querySelectorAll('label.weui-desktop-switch')).find((el) => {
                  const r = el.getBoundingClientRect();
                  const st = window.getComputedStyle(el);
                  return r.width > 10 && r.height > 10 && st.display !== 'none' && st.visibility !== 'hidden';
                });
                parent = parent.parentElement;
              }
              if (!sw) return { found: false };
              const inp = sw.querySelector('input[type="checkbox"]');
              const box = sw.querySelector('.weui-desktop-switch__box') || sw;
              const r = box.getBoundingClientRect();
              return {
                found: true,
                checked: Boolean(inp?.checked),
                x: r.left,
                y: r.top,
                width: r.width,
                height: r.height,
              };
            }, labelText);

          let st = { found: false };
          for (let retry = 0; retry < 6; retry++) {
            st = await readSwitch();
            if (st.found) break;
            await human.pause(400, 560);
          }
          if (!st.found) return false;
          if (st.checked !== wantChecked) {
            await human.clickWithScroll(
              () => readSwitch().then((s) => (s.found ? { x: s.x, y: s.y, width: s.width, height: s.height } : null)),
              { kind: 'button', step: stepName },
            );
            await human.pause(600, 950, `${labelText} -> ${wantChecked ? 'ON' : 'OFF'}`);
          }
          const after = await readSwitch();
          return after.found && after.checked === wantChecked;
        };

        if (wantNoMassNotify) {
          massNotifyOff = await toggleDialogSwitch('群发通知', false, 'wxmp_disable_mass_notify');
          if (massNotifyOff) console.log('WECHAT_MP_MASS_NOTIFY_OFF');
        }

        if (schedule) {
          const schedOn = await toggleDialogSwitch('定时发表', true, 'wxmp_enable_schedule');
          if (schedOn) {
            await human.pause(550, 900);
            // Select target date in dropdown if different from currently selected label (今天/明天/M月D日)
            const now = new Date();
            const isToday =
              now.getFullYear() === schedule.year &&
              now.getMonth() + 1 === schedule.month &&
              now.getDate() === schedule.day;
            const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
            const isTomorrow =
              tomorrow.getFullYear() === schedule.year &&
              tomorrow.getMonth() + 1 === schedule.month &&
              tomorrow.getDate() === schedule.day;
            const dateLabels = [
              isToday ? '今天' : null,
              isTomorrow ? '明天' : null,
              `${schedule.month}月${schedule.day}日`,
              `${String(schedule.month).padStart(2, '0')}月${String(schedule.day).padStart(2, '0')}日`,
              schedule.dateStr,
            ].filter(Boolean);

            const DATE_DD_TIMER_SELECTORS = [
              '.mass-send__timer .weui-desktop-form__dropdown-label',
              '[class*="timer"] .weui-desktop-form__dropdown-label',
              '.mass-send__timer .weui-desktop-dropdown__btn',
              '[class*="timer"] .weui-desktop-dropdown__btn',
            ].join(', ');
            const DATE_DD_BROAD_SELECTORS = [
              '.weui-desktop-form__dropdown .weui-desktop-form__dropdown-label',
              '.weui-desktop-form__dropdown-label',
              '.weui-desktop-form__dropdown .weui-desktop-dropdown__btn',
              '.weui-desktop-dropdown__btn',
            ].join(', ');

            const matchesDateLabel = (rawTxt, labels) => {
              const txt = String(rawTxt || '').replace(/\s+/g, ' ').trim();
              if (!txt) return false;
              return labels.some((lbl) => {
                if (txt === lbl) return true;
                const esc = lbl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                return new RegExp(`(?:^|[^0-9])${esc}(?:$|[^0-9])`).test(txt);
              });
            };

            const readVisibleDateDropdown = () =>
              page.evaluate(
                ({ timerSel, broadSel }) => {
                  const isVis = (el) => {
                    if (!el) return false;
                    const r = el.getBoundingClientRect();
                    if (r.width <= 10 || r.height <= 10) return false;
                    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
                      const st = window.getComputedStyle(cur);
                      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
                    }
                    return true;
                  };
                  const looksLikeDate = (el) =>
                    /今天|明天|后天|\d{1,2}月\d{1,2}日|\d{4}-\d{2}-\d{2}/.test((el.innerText || '').trim());
                  const dlg = Array.from(document.querySelectorAll('.weui-desktop-dialog')).find(
                    (d) => d.getBoundingClientRect().width > 250 && /定时发表/.test(d.innerText || ''),
                  );
                  if (!dlg) return null;
                  const timerCandidates = Array.from(dlg.querySelectorAll(timerSel)).filter(isVis);
                  let dd = timerCandidates.find(looksLikeDate) || timerCandidates[0] || null;
                  if (!dd) {
                    const broadCandidates = Array.from(dlg.querySelectorAll(broadSel)).filter(isVis);
                    // Outside timer containers, ONLY match dropdowns whose label actually looks like a date
                    dd = broadCandidates.find(looksLikeDate) || null;
                  }
                  if (!dd) return null;
                  const r = dd.getBoundingClientRect();
                  return {
                    text: (dd.innerText || '').replace(/\s+/g, ' ').trim(),
                    x: r.left,
                    y: r.top,
                    width: r.width,
                    height: r.height,
                  };
                },
                { timerSel: DATE_DD_TIMER_SELECTORS, broadSel: DATE_DD_BROAD_SELECTORS },
              );

            // Poll briefly (~3s) for date dropdown to render after toggling 定时发表 ON
            let curDateInfo = null;
            for (let dTry = 0; dTry < 6; dTry++) {
              curDateInfo = await readVisibleDateDropdown();
              if (curDateInfo) break;
              await human.pause(400, 560);
            }
            const curDateTxt = curDateInfo?.text || '';
            if (curDateInfo && !matchesDateLabel(curDateTxt, dateLabels)) {
              await human.clickWithScroll(
                () =>
                  readVisibleDateDropdown().then((d) =>
                    d ? { x: d.x, y: d.y, width: d.width, height: d.height } : null,
                  ),
                { kind: 'button', step: 'wxmp_open_schedule_date' },
              );
              await human.pause(450, 750);
              await human.clickWithScroll(
                () =>
                  page.evaluate((labels) => {
                    const isVis = (el) => {
                      if (!el) return false;
                      const r = el.getBoundingClientRect();
                      if (r.width <= 10 || r.height <= 10) return false;
                      for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
                        const st = window.getComputedStyle(cur);
                        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
                      }
                      return true;
                    };
                    const matches = (rawTxt) => {
                      const txt = String(rawTxt || '').replace(/\s+/g, ' ').trim();
                      if (!txt) return false;
                      return labels.some((lbl) => {
                        if (txt === lbl) return true;
                        const esc = lbl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                        return new RegExp(`(?:^|[^0-9])${esc}(?:$|[^0-9])`).test(txt);
                      });
                    };
                    const dlg = Array.from(document.querySelectorAll('.weui-desktop-dialog')).find(
                      (d) => d.getBoundingClientRect().width > 250 && /定时发表/.test(d.innerText || ''),
                    );
                    const listSel = '.weui-desktop-dropdown__list-ele, .weui-desktop-dropdown__list li';
                    let opts = dlg ? Array.from(dlg.querySelectorAll(listSel)).filter(isVis) : [];
                    if (opts.length === 0) {
                      // Handle WeChat portaled dropdown lists rendered directly under document.body
                      opts = Array.from(document.querySelectorAll(listSel)).filter(isVis);
                    }
                    const hit = opts.find((el) => matches(el.innerText));
                    if (!hit) return null;
                    const r = hit.getBoundingClientRect();
                    return { x: r.left, y: r.top, width: r.width, height: r.height };
                  }, dateLabels),
                { kind: 'button', step: 'wxmp_pick_schedule_date' },
              );
              await human.pause(450, 750);
            }

            // Pick target time HH:MM via visible WeChat MP time input (skip hidden 0x0 "今天" input!)
            const readVisibleTimeInput = () =>
              page.evaluate(() => {
                const isVis = (el) => {
                  if (!el) return false;
                  const r = el.getBoundingClientRect();
                  if (r.width <= 20 || r.height <= 10) return false;
                  for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
                    const st = window.getComputedStyle(cur);
                    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
                  }
                  return true;
                };
                const dlg = Array.from(document.querySelectorAll('.weui-desktop-dialog')).find(
                  (d) => d.getBoundingClientRect().width > 250 && /定时发表/.test(d.innerText || ''),
                );
                if (!dlg) return null;
                const inputs = Array.from(
                  dlg.querySelectorAll('input[placeholder="请选择时间"], .weui-desktop-picker__time input'),
                ).filter(isVis);
                const inp = inputs[0];
                if (!inp) return null;
                const r = inp.getBoundingClientRect();
                return {
                  value: (inp.value || '').trim(),
                  x: r.left,
                  y: r.top,
                  width: r.width,
                  height: r.height,
                };
              });

            await human.clickWithScroll(
              () =>
                readVisibleTimeInput().then((t) =>
                  t ? { x: t.x, y: t.y, width: t.width, height: t.height } : null,
                ),
              { kind: 'input', step: 'wxmp_open_schedule_time' },
            );
            await human.pause(550, 900, '打开公众号定时时间面板');

            const hh = String(schedule.hour).padStart(2, '0');
            const mm = String(schedule.minute).padStart(2, '0');
            const pickTimeCol = async (colSel, targetStr, stepName) => {
              await human.clickWithScroll(
                () =>
                  page.evaluate(
                    ({ sel, val }) => {
                      const isVisCol = (el) => {
                        if (!el) return false;
                        const r = el.getBoundingClientRect();
                        if (r.width <= 15 || r.height <= 30) return false;
                        for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
                          const st = window.getComputedStyle(cur);
                          if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
                        }
                        return true;
                      };
                      const dlg = Array.from(document.querySelectorAll('.weui-desktop-dialog')).find(
                        (d) => d.getBoundingClientRect().width > 250 && /定时发表/.test(d.innerText || ''),
                      );
                      let cols = dlg ? Array.from(dlg.querySelectorAll(sel)).filter(isVisCol) : [];
                      if (cols.length === 0) {
                        cols = Array.from(document.querySelectorAll(sel)).filter(isVisCol);
                      }
                      const col = cols[0];
                      if (!col) return null;
                      const cr = col.getBoundingClientRect();
                      const hit = Array.from(col.querySelectorAll('li:not(.weui-desktop-picker__disabled)')).find(
                        (li) => (li.innerText || '').trim() === val,
                      );
                      if (!hit) return null;
                      const r = hit.getBoundingClientRect();
                      return r.width > 5
                        ? {
                            x: r.left,
                            y: r.top,
                            width: r.width,
                            height: r.height,
                            containerBox: { x: cr.left, y: cr.top, width: cr.width, height: cr.height },
                          }
                        : null;
                    },
                    { sel: colSel, val: targetStr },
                  ),
                { kind: 'button', step: stepName },
              );
              await human.pause(350, 620);
            };
            await pickTimeCol('ol.weui-desktop-picker__time__hour', hh, 'wxmp_pick_hour');
            await pickTimeCol('ol.weui-desktop-picker__time__minute', mm, 'wxmp_pick_minute');

            // Click neutral title inside modal to close time dropdown without touching final 发表 button
            await human.clickWithScroll(
              () =>
                page.evaluate(() => {
                  const dlg = Array.from(document.querySelectorAll('.weui-desktop-dialog')).find(
                    (d) => d.getBoundingClientRect().width > 250 && /定时发表/.test(d.innerText || ''),
                  );
                  const hd = dlg?.querySelector('.weui-desktop-dialog__title');
                  if (!hd) return null;
                  const r = hd.getBoundingClientRect();
                  return r.width > 10 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
                }),
              { kind: 'button', step: 'wxmp_close_time_dropdown' },
            );
            await human.pause(450, 750);

            const afterDateInfo = await readVisibleDateDropdown();
            const afterTimeInfo = await readVisibleTimeInput();
            const timeVal = afterTimeInfo?.value || '';
            const actualDateTxt = afterDateInfo?.text || '';
            const dateMatched = Boolean(afterDateInfo) && matchesDateLabel(actualDateTxt, dateLabels);
            scheduleSet = timeVal === schedule.timeStr && dateMatched;
            console.log(
              scheduleSet
                ? `WECHAT_MP_SCHEDULE_SET: ${actualDateTxt || schedule.dateStr} ${timeVal}`
                : `[wxmp] 定时时间回显校验: expected=${schedule.dateStr} ${schedule.timeStr}, actual=${actualDateTxt} ${timeVal}`,
            );
          }
        }
        // Re-capture screenshot with publish-settings modal open (STOPPED before final 发表!)
        await safeShot(page, 'wechat_mp_after_settings.png');
      }
    } catch (e) {
      console.warn('[wxmp] 发表设置弹窗(取消群通知/定时发表)异常:', String(e?.message || e).slice(0, 140));
    }
  } else if (mode === 'ready') {
    await human.scrollToTop();
  }

  if (mode === 'ready') {
    console.log('WECHAT_MP_READY_OPEN');
  }
  telemetry.emitReport({
    status: mode === 'ready' ? 'ready_open' : 'draft_saved',
    url: await page.url(),
    draftBackedUp: true,
    resultFile: job.resultFile,
    extra: { originalDeclared, commentEnabled, aiDeclared, massNotifyOff, scheduleSet },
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
