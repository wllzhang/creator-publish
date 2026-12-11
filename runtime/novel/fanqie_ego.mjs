// 用 Ego Lite 将一篇番茄短故事填入番茄作家后台。
// 默认在最终「确认发布」之前停下，页面留给用户检查；只有配置里 submit=true 才点确认。

import {
  normalizeFeedbackTexts,
  evaluateFanqieSubmitSnapshot,
  finalizeFanqieSubmitTimeout,
  pollPostSubmitVerification,
  resolveNovelSubmitExitCode,
} from "../lib/submit_verify.mjs";

const fs = await import("node:fs/promises");
const pathMod = await import("node:path");
const osMod = await import("node:os");
const CONFIG_PATH = process.env.CREATOR_PUBLISH_RUN || pathMod.join(osMod.tmpdir(), "creator-publish-fanqie-run.json");
const cfg = JSON.parse(await fs.readFile(CONFIG_PATH, "utf8"));
const RESULT_PATH = cfg.result_file || process.env.CREATOR_PUBLISH_RESULT || pathMod.join(osMod.tmpdir(), "creator-publish-fanqie-result.json");
const SUBMIT_REQUESTED = cfg.submit === true;
const SUBMIT_VERIFY_TIMEOUT_MS = Math.max(5000, Number(cfg.submit_verify_timeout_ms) || 20000);


const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const randInt = (min, max) => Math.floor(min + Math.random() * (max - min + 1));
const slow = (min = 1000, max = 2000) => sleep(min + Math.random() * (max - min));

// 拟人节奏：操作间随机停顿，偶尔“想一下/核对一下”，避免固定间隔像脚本
async function humanPause(kind = "short", label = "") {
  const ranges = {
    micro: [280, 900],
    short: [900, 2400],
    mid: [1800, 4800],
    long: [3500, 9000],
    think: [5000, 14000],
    review: [8000, 20000],
  };
  const [lo, hi] = ranges[kind] || ranges.short;
  let ms = randInt(lo, hi);
  // 约 18% 概率再额外多停一会（像人被打断/复读）
  if (Math.random() < 0.18) ms += randInt(1200, 4500);
  if (label) console.log(`[pause:${kind}] ${label} ~${ms}ms`);
  await sleep(ms);
  return ms;
}

async function beforeClick(label) {
  await humanPause(Math.random() < 0.25 ? "mid" : "short", label || "click");
}

const result = { status: "started", started_at: new Date().toISOString(), steps: [], warnings: [], submitted: false, humanize: true };

async function save() {
  await fs.writeFile(RESULT_PATH, JSON.stringify(result, null, 2), "utf8");
}
const step = (s) => { result.steps.push(s); console.log("[step]", s); };
const warn = (s) => { result.warnings.push(s); console.log("[warn]", s); };

const targetProfileId = cfg.profileId || cfg.profile_id || 'Profile 2';
console.log('[profile]', targetProfileId);
const task = await taskSpace(cfg.space_name || ("fanqie-pub-" + Date.now()), { profileId: targetProfileId });
console.log("spaceId:", task.spaceId);
const page = task.page("p1");
let finished = false;

async function done(status, keep) {
  result.status = status;
  result.finished_at = new Date().toISOString();
  await save();
  finished = true;
  await task.finish({ keep: keep || [] });
}

async function captureFailureScreenshot(label = "creator-publish-fanqie-submit-state.png") {
  try {
    const shotPath = pathMod.join(osMod.tmpdir(), label);
    await page.screenshot({ path: shotPath });
    result.screenshot = shotPath;
  } catch (e) {
    warn("状态截图保存失败（不影响判定）: " + String(e && e.message || e).slice(0, 100));
  }
}

async function probeFanqiePageState({ baselineAlerts = [] } = {}) {
  try {
    return await page.evaluate((ignoredAlerts) => {
      const ignored = new Set(Array.isArray(ignoredAlerts) ? ignoredAlerts : []);
      const isVisible = (el) => {
        if (!el) return false;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
          const style = window.getComputedStyle(cur);
          if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) {
            return false;
          }
        }
        return true;
      };

      // 仅采集浮层 Toast / Notification（排除页内静态 .arco-alert / .byte-alert 横幅）
      const toastSelector = [
        ".arco-message",
        ".byte-message",
        ".arco-notification",
        ".byte-notification",
        '[class*="message-notice"]',
        '[class*="toast"]',
        '[role="alert"]',
      ].join(", ");
      const errorClassRe = /error|warning|warn|danger|fail/i;

      const isFloatingElement = (el) => {
        for (let cur = el; cur && cur !== document.body && cur.nodeType === 1; cur = cur.parentElement) {
          const pos = window.getComputedStyle(cur).position;
          if (pos === "fixed" || (cur === el && pos === "absolute")) return true;
        }
        return false;
      };

      const toasts = [];
      const errorToasts = [];
      const seenToasts = new Set();
      for (const el of document.querySelectorAll(toastSelector)) {
        if (!isVisible(el)) continue;
        if (el.closest(".arco-alert, .byte-alert")) continue;
        const isKnownFloatingContainer =
          el.matches('.arco-message, .byte-message, .arco-notification, .byte-notification, [class*="message-notice"], [class*="toast"]') ||
          Boolean(
            el.closest('.arco-message, .byte-message, .arco-notification, .byte-notification, [class*="message-notice"], [class*="toast"]'),
          );
        if (el.getAttribute("role") === "alert" && !isKnownFloatingContainer && !isFloatingElement(el)) {
          continue;
        }
        let txt = "";
        if (el.matches(".arco-notification, .byte-notification")) {
          const right = el.querySelector(".arco-notification-right, .byte-notification-right");
          if (right) {
            txt = (right.innerText || "").replace(/\s+/g, " ").trim();
          } else {
            const titleTxt = (el.querySelector(".arco-notification-title, .byte-notification-title")?.innerText || "").trim();
            const contentTxt = (el.querySelector(".arco-notification-content, .byte-notification-content")?.innerText || "").trim();
            txt = [titleTxt, contentTxt].filter(Boolean).join(" ").replace(/\s+/g, " ").trim() || (el.innerText || "").replace(/\s+/g, " ").trim();
          }
        } else {
          const inner = el.querySelector(".arco-message-content, .byte-message-content") || el;
          txt = (inner.innerText || "").replace(/\s+/g, " ").trim();
        }
        if (!txt || txt.length > 300 || seenToasts.has(txt) || ignored.has(txt)) continue;
        seenToasts.add(txt);
        toasts.push(txt);
        const cls = `${el.className || ""} ${el.parentElement?.className || ""}`;
        const hasErrIcon = Boolean(
          el.querySelector(
            '[class*="icon-error"], [class*="icon-exclamation"], [class*="icon-warning"], [class*="error"], [class*="warning"]',
          ),
        );
        if (errorClassRe.test(cls) || hasErrIcon) {
          errorToasts.push(txt);
        }
      }

      const modals = [];
      let confirmModalVisible = false;
      for (const m of document.querySelectorAll('.arco-modal, .byte-modal, [role="dialog"]')) {
        if (!isVisible(m)) continue;
        const txt = (m.innerText || "").replace(/\s+/g, " ").trim();
        if (!txt) continue;
        // 显式保留所有可见底部按钮文案（含倒计时禁用态「我已阅读并同意(Ns)」），避免截断丢失
        const btnLabels = [...m.querySelectorAll("button")]
          .filter((b) => isVisible(b))
          .map((b) => (b.innerText || "").replace(/\s+/g, " ").trim())
          .filter(Boolean);
        const summary = btnLabels.length
          ? `${txt.slice(0, 400)} [buttons: ${btnLabels.join(" | ")}]`
          : txt.slice(0, 400);
        modals.push(summary);
        if (txt.includes("提交确认")) confirmModalVisible = true;
      }

      // 采集非编辑区的可见页面文案，避免把小说正文/标题里的「发布成功」等词误判为平台回执
      const editorVisible = [...document.querySelectorAll('[contenteditable="true"], .ProseMirror')].some(isVisible);
      const bodyChunks = [];
      if (document.body) {
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let node;
        let totalLen = 0;
        while ((node = walker.nextNode()) && totalLen < 4000) {
          const parent = node.parentElement;
          if (!parent) continue;
          if (parent.closest('div[contenteditable="true"], .ProseMirror, textarea, input, script, style, noscript')) {
            continue;
          }
          const txt = (node.nodeValue || "").trim();
          if (!txt) continue;
          if (!isVisible(parent)) continue;
          bodyChunks.push(txt);
          totalLen += txt.length + 1;
        }
      }
      const bodyText = bodyChunks.join(" ").slice(0, 4000);

      return {
        url: location.href,
        toasts,
        errorToasts,
        modals,
        confirmModalVisible,
        editorVisible,
        bodyText,
        navigating: false,
      };
    }, baselineAlerts);
  } catch (err) {
    const msg = String(err && err.message || err);
    if (/Execution context was destroyed|Cannot find context|navigat|detached/i.test(msg)) {
      let fallbackUrl = "";
      try {
        fallbackUrl = await page.url();
      } catch {
        /* ignore */
      }
      return {
        url: fallbackUrl,
        toasts: [],
        errorToasts: [],
        modals: [],
        confirmModalVisible: false,
        editorVisible: null,
        bodyText: "",
        navigating: true,
      };
    }
    throw err;
  }
}

async function verifyFinalSubmission({ confirmClicked, baselineAlerts = [], preConfirmToasts = [] }) {
  if (!confirmClicked) {
    const msg = "未能找到或点击「提交确认」弹窗中的可用「确定」按钮";
    result.submitted = false;
    result.error = msg;
    result.toasts = normalizeFeedbackTexts(preConfirmToasts);
    warn(msg);
    await captureFailureScreenshot();
    await done("failed", []);
    return;
  }

  // 立即高频轮询（使用独立 post_confirm 收集器，不混入已关闭的 pre_confirm 协议弹窗）
  const outcome = await pollPostSubmitVerification({
    probe: () => probeFanqiePageState({ baselineAlerts }),
    evaluate: (snap) =>
      evaluateFanqieSubmitSnapshot({
        ...snap,
        confirmClicked: true,
        submitRequested: true,
        phase: "post_confirm",
      }),
    finalize: (ctx) =>
      finalizeFanqieSubmitTimeout({
        ...ctx,
        confirmClicked: true,
        phase: "post_confirm",
      }),
    timeoutMs: SUBMIT_VERIFY_TIMEOUT_MS,
    intervalMs: 350,
    initialDelayMs: 150,
    navigatingDelayMs: 450,
    seed: {
      lastSnapshot: {
        url: result.draft_url || "",
        toasts: [],
        errorToasts: [],
        modals: [],
        confirmModalVisible: false,
        editorVisible: true,
        bodyText: "",
      },
    },
  });

  if (preConfirmToasts.length) {
    result.pre_confirm_toasts = normalizeFeedbackTexts(preConfirmToasts);
  }
  result.toasts = outcome.toasts;
  result.after_submit = {
    url: outcome.url,
    reason: outcome.reason,
    message: outcome.message || outcome.error || "",
    toasts: outcome.toasts,
    errorToasts: outcome.errorToasts,
    modals: outcome.modals,
  };

  if (outcome.submitted) {
    result.submitted = true;
    step(`番茄短篇提交成功（已校验跳转/回执: ${outcome.reason}）: ${outcome.message || outcome.url}`);
    await done("submitted", []);
    return;
  }

  result.submitted = false;
  result.error = outcome.error || "番茄短篇提交未确认";
  warn(`提交未通过核验（${outcome.status}）: ${result.error}`);
  await captureFailureScreenshot();
  await done(outcome.status, []);
}

try {
  // 1. 访问短故事新建入口
  const startUrl = cfg.draft_url || "https://fanqienovel.com/main/writer/publish-short/?enter_from=NEWCHAPTER_1";
  await page.goto(startUrl);
  await page.waitForLoadState();
  // 进页后先“看一眼”再动手
  await humanPause("long", "页面加载后浏览");

  const state = await page.evaluate(() => ({
    url: location.href,
    title: document.title,
    body: document.body.innerText.slice(0, 300),
  }));

  if (/passport\.fanqienovel\.com|\/login/.test(state.url) || state.body.includes("登录/注册")) {
    result.detail = state;
    step("未登录：跳转到登录页");
    await done("not_logged_in", []);
    console.log("NOT_LOGGED_IN: 请先在 Ego 浏览器中登录番茄作家助手，再重新运行。");
    process.exitCode = 4;
    process.exit(4);
  }

  // 2. 处理草稿弹窗
  const dialogDismissed = await page.evaluate((targetTitle) => {
    const modals = [...document.querySelectorAll('.arco-modal, .byte-modal')];
    const m = modals.find(mod => mod.innerText && mod.innerText.includes("有刚刚更新的草稿"));
    if (m) {
      const curTitle = document.querySelector('input[placeholder*="短故事"]')?.value || "";
      const cont = [...m.querySelectorAll("button")].find(b => b.innerText && b.innerText.includes("继续编辑"));
      const disc = [...m.querySelectorAll("button")].find(b => b.innerText && b.innerText.includes("放弃"));
      if (curTitle === targetTitle && cont) {
        cont.click();
        return "continued_matching_draft";
      } else if (disc) {
        disc.click();
        return "discarded_different_draft";
      } else if (cont) {
        cont.click();
        return "continued";
      }
    }
    return "none";
  }, cfg.title);
  if (dialogDismissed !== "none") {
    step("已处理草稿恢复弹窗：" + dialogDismissed);
    await humanPause("mid", "草稿弹窗处理后");
  }

  result.draft_url = await page.url();
  step("当前编辑页 URL: " + result.draft_url);

  // 3. 填写标题：逐字输入，间隔抖动，避免瞬间整段塞入
  await beforeClick("准备填标题");
  await page.evaluate(() => {
    const input = document.querySelector('input[placeholder*="短故事"], textarea[placeholder*="短故事"]');
    if (input) {
      input.focus();
      const proto = input instanceof HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(input, "");
      else input.value = "";
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
  for (const ch of String(cfg.title || "")) {
    await page.evaluate((c) => {
      const input = document.querySelector('input[placeholder*="短故事"], textarea[placeholder*="短故事"]');
      if (!input) return;
      const proto = input instanceof HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      const next = (input.value || "") + c;
      if (setter) setter.call(input, next);
      else input.value = next;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }, ch);
    await sleep(randInt(45, 160));
    if (Math.random() < 0.08) await sleep(randInt(220, 520)); // 偶发停顿改字
  }
  step("已填入标题: " + cfg.title);
  await humanPause("mid", "标题核对");

  // 4. 填写正文 (分段 <p> 标签，激活 ProseMirror 段落统计)
  await beforeClick("准备填正文");
  const paras = await page.evaluate((text) => {
    const el = document.querySelector('div[contenteditable="true"]');
    if (!el) return 0;
    el.focus();
    const ps = text.split(/\n+/).map(p => p.trim()).filter(Boolean);
    const html = ps.map(p => {
      const escaped = p.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      return `<p>${escaped}</p>`;
    }).join('');
    el.innerHTML = html;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return ps.length;
  }, cfg.body);
  step("已填入正文，段落数: " + paras + "，汉字数约: " + (cfg.body || "").replace(/\s/g, "").length);
  // 粘贴后装作通读一会儿
  await humanPause("think", "正文粘贴后通读");

  // 5. 是否 AI 辅助写作：如实勾选
  await beforeClick("选择 AI 辅助选项");
  const aiRadioSet = await page.evaluate((isAi) => {
    const targetText = isAi ? "是" : "否";
    const labels = [...document.querySelectorAll("label")];
    const match = labels.find(l => l.innerText.trim() === targetText);
    if (match) {
      const radio = match.querySelector('input[type="radio"]') || match;
      radio.click();
      return true;
    }
    return false;
  }, cfg.ai !== false);
  if (aiRadioSet) step("已设置 AI 辅助属性: " + (cfg.ai !== false ? "是" : "否"));
  else warn("未找到 AI 单选控件，需人工核对");
  await humanPause("short", "AI 选项后");

  // 6. 分类设置
  if (cfg.category) {
    try {
      await beforeClick("打开分类下拉");
      await page.evaluate((targetCat) => {
        const curCat = document.querySelector(".publish-short-category-select")?.innerText || "";
        if (!curCat.includes(targetCat)) {
          document.querySelector(".publish-short-category-select")?.click();
        }
      }, cfg.category);
      await humanPause("short", "分类列表展开");
      const catSetResult = await page.evaluate((targetCat) => {
        const MAIN_CATS = new Set([
          "婚姻家庭", "女生生活", "男生生活", "现言甜宠", "虐心婚恋", "青春虐恋",
          "男生情感", "女性成长", "悬疑惊悚", "玄幻仙侠", "宫斗宅斗", "男频衍生",
          "女频衍生", "年代", "纯爱", "其他", "古言甜宠", "古风世情",
          "都市日常", "男频脑洞", "女频脑洞", "民国旧影", "古言虐恋", "历史古代"
        ]);
        const allItems = [...document.querySelectorAll(".publish-short-category-select-item")];
        // 过滤出真正的主分类，排除次级题材标签（避免选错次级标签导致主分类为空）
        const mainItems = allItems.filter(e => e.innerText && MAIN_CATS.has(e.innerText.trim()));
        const items = mainItems.length > 0 ? mainItems : allItems;

        // 1. 精确匹配主分类
        let match = items.find(e => e.innerText && e.innerText.trim() === targetCat);
        // 2. 包含匹配主分类
        if (!match) match = items.find(e => e.innerText && (e.innerText.includes(targetCat) || targetCat.includes(e.innerText.trim())));
        // 3. 兜底回退匹配“都市日常”
        let fallback = false;
        if (!match) {
          match = items.find(e => e.innerText && e.innerText.trim() === "都市日常");
          fallback = true;
        }
        if (match) {
          match.click();
          return { name: match.innerText.trim(), fallback };
        }
        return null;
      }, cfg.category);
      if (catSetResult) {
        if (catSetResult.fallback) {
          warn(`目标分类【${cfg.category}】未完全匹配，已自动回退选定通用分类【${catSetResult.name}】`);
        } else {
          step("已选定作品分类: " + catSetResult.name);
        }
      } else {
        warn("分类列表选取失败，可能导致下一步拦截: " + cfg.category);
      }
      await page.evaluate(() => { document.body.click(); });
    } catch (e) {
      warn("作品分类选择提示: " + String(e.message || e));
    }
    await humanPause("mid", "分类选定后");
  }

  // 7. 上传封面（若提供）
  if (cfg.cover) {
    try {
      const hasCoverPreview = () =>
        page.evaluate(() => {
          const img = document.querySelector(".publish-short-config-cover-container img");
          return Boolean(img && img.getAttribute("src"));
        });

      const coverNeeded = !(await hasCoverPreview());

      if (coverNeeded) {
        await beforeClick("打开封面上传");
        await page.evaluate(() => {
          const target =
            document.querySelector(".publish-short-config-book-cover-content-desc") ||
            document.querySelector(".publish-short-config-cover-container");
          if (target) target.click();
        });
        await humanPause("mid", "封面抽屉打开");

        // 点击本地上传 tab
        await beforeClick("切到本地上传");
        await page.evaluate(() => {
          const tabs = [
            ...document.querySelectorAll(".byte-drawer-wrapper *, .arco-drawer-wrapper *, [role='dialog'] *"),
          ].filter((el) => el.innerText && el.innerText.trim() === "本地上传");
          if (tabs.length) tabs[0].click();
        });
        await humanPause("short", "本地上传 tab");

        // 等待并选择本地封面文件
        let inputReady = false;
        for (let i = 0; i < 8; i++) {
          inputReady = await page.evaluate(() =>
            Boolean(
              document.querySelector(
                '.byte-drawer-wrapper input[type="file"], .arco-drawer-wrapper input[type="file"], [role="dialog"] input[type="file"]',
              ),
            ),
          );
          if (inputReady) break;
          await sleep(500);
        }
        if (!inputReady) {
          throw new Error("未检测到封面本地上传文件输入框");
        }

        await humanPause("short", "选文件前犹豫");
        const fileSel = await page.evaluate(() => {
          if (document.querySelector('.byte-drawer-wrapper input[type="file"]')) return '.byte-drawer-wrapper input[type="file"]';
          if (document.querySelector('.arco-drawer-wrapper input[type="file"]')) return '.arco-drawer-wrapper input[type="file"]';
          return '[role="dialog"] input[type="file"]';
        });
        await page.setInputFiles(fileSel, [cfg.cover]);
        step("已选择封面文件: " + cfg.cover);
        await humanPause("short", "等待裁剪/确认上传按钮出现");

        // 轮询等待「确认上传」按钮出现并点击（兼容按钮晚渲染）
        let confirmUploadClicked = false;
        for (let i = 0; i < 16; i++) {
          confirmUploadClicked = await page.evaluate(() => {
            const btns = [
              ...document.querySelectorAll(
                ".byte-drawer-wrapper button, .arco-drawer-wrapper button, .arco-modal button, .byte-modal button, [role='dialog'] button",
              ),
            ];
            const b = btns.find(
              (btn) =>
                btn.innerText &&
                btn.innerText.trim() === "确认上传" &&
                !btn.disabled &&
                !String(btn.className || "").includes("disabled"),
            );
            if (b) {
              b.click();
              return true;
            }
            return false;
          });
          if (confirmUploadClicked) break;
          await sleep(500);
        }
        if (confirmUploadClicked) {
          step("已点击封面「确认上传」，等待上传完成");
        }

        // 等待「确定」按钮变为可点击态（或预览图直接挂载），最多 20s
        let confirmDoneClicked = false;
        for (let i = 0; i < 40; i++) {
          if (await hasCoverPreview()) break;
          confirmDoneClicked = await page.evaluate(() => {
            const btns = [
              ...document.querySelectorAll(
                ".byte-drawer-wrapper button, .arco-drawer-wrapper button, .arco-modal button, .byte-modal button, [role='dialog'] button",
              ),
            ];
            const b = btns.find(
              (btn) =>
                btn.innerText &&
                btn.innerText.trim() === "确定" &&
                !btn.disabled &&
                btn.getAttribute("aria-disabled") !== "true" &&
                !String(btn.className || "").includes("disabled"),
            );
            if (b) {
              b.click();
              return true;
            }
            const fin = document.querySelector(".make-cover-deal-btns-finish");
            if (fin && !fin.disabled) {
              fin.click();
              return true;
            }
            return false;
          });
          if (confirmDoneClicked) break;
          await sleep(500);
        }
        if (confirmDoneClicked) {
          await humanPause("mid", "等待封面预览图挂载");
        }

        // 轮询等待封面预览真正落入编辑页容器（最多 8s）
        let coverMounted = false;
        for (let i = 0; i < 16; i++) {
          coverMounted = await hasCoverPreview();
          if (coverMounted) break;
          await sleep(500);
        }

        if (coverMounted) {
          result.cover_attached = true;
          step("封面上传已确认生效");
        } else {
          result.cover_attached = false;
          warn("封面上传流程结束但未检测到封面预览图挂载，平台将回退默认封面");
        }

        // 仅当抽屉/弹窗仍未关闭时收起，避免误关已生效上传
        await page.evaluate(() => {
          const close = document.querySelector(".byte-drawer-close-icon, .arco-drawer-close-btn");
          if (close) {
            const r = close.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) close.click();
          }
        });
        await humanPause("short", "封面环节结束");
      } else {
        result.cover_attached = true;
        step("封面已存在，无需重复上传");
      }
    } catch (e) {
      result.cover_attached = false;
      warn("封面上传步骤提示：" + String(e.message || e).slice(0, 120));
    }
  }

  // 8. 试读比例（点击激活段落辅助线，再精确点击最接近目标百分比的段落分割线）
  try {
    const targetTrial = Math.max(15, Math.min(85, Number(cfg.trial || 75)));
    let payReady = false;
    for (let i = 0; i < 6; i++) {
      payReady = await page.evaluate(() => {
        const btn = document.querySelector(".publish-short-config-pay-location-wrapper")?.closest("button");
        return btn && !btn.disabled;
      });
      if (payReady) break;
      await humanPause("short", "等待试读按钮可用");
    }

    if (payReady) {
      await beforeClick("激活试读卡点设置");
      await page.evaluate(() => {
        const w = document.querySelector(".publish-short-config-pay-location-wrapper");
        (w?.closest("button") || w)?.click();
      });
      await sleep(1500);

      await page.evaluate((targetPct) => {
        const paras = [...document.querySelectorAll(".ProseMirror > p")].filter(
          (p) => (p.innerText || "").trim().length > 0
        );
        const selections = [...document.querySelectorAll(".payNode-helper-wrap-line-selection")];
        if (!paras.length || !selections.length) return;
        const lengths = paras.map((p) => (p.innerText || "").replace(/\s/g, "").length);
        const total = lengths.reduce((a, b) => a + b, 0) || 1;
        let cum = 0;
        let bestIdx = 0;
        let bestDiff = 999;
        for (let i = 0; i < lengths.length; i++) {
          cum += lengths[i];
          const pct = (cum / total) * 100;
          const diff = Math.abs(pct - targetPct);
          if (diff < bestDiff && i < selections.length) {
            bestDiff = diff;
            bestIdx = i;
          }
        }
        const sel = selections[bestIdx];
        if (sel) {
          sel.scrollIntoView({ block: "center" });
          const opts = { bubbles: true, cancelable: true, view: window };
          sel.dispatchEvent(new MouseEvent("mouseover", opts));
          sel.dispatchEvent(new MouseEvent("mousedown", opts));
          sel.dispatchEvent(new MouseEvent("mouseup", opts));
          sel.dispatchEvent(new MouseEvent("click", opts));
          sel.click();
        }
      }, targetTrial);
      await sleep(1000);

      const actualPay = await page.evaluate(() => ({
        text: document.querySelector(".publish-short-config-pay-location-text")?.innerText?.trim() || "",
        badge: document.querySelector(".serial-pay-node-badge")?.innerText?.trim() || "",
      }));
      const actualText = actualPay.text || actualPay.badge || "已设置";
      step(`已设置试读比例: ${actualText} (目标 ${targetTrial}%)`);
      await humanPause("short", "试读保存后");
    } else {
      warn("试读比例按钮处于禁用状态，跳过");
    }
  } catch (e) {
    warn("试读比例设置提示：" + String(e.message || e).slice(0, 100));
  }
  await humanPause("mid", "表单填完后总览");

  // 9. 勾选原创/发布协议
  await beforeClick("勾选发布协议");
  await page.evaluate(() => {
    const cb = document.querySelector('input[type="checkbox"]');
    if (cb && !cb.checked) {
      const label = cb.closest("label") || cb;
      label.click();
    }
  });
  step("已勾选发布协议复选框");
  await humanPause("short", "协议勾选后");

  // 10. 点击「存草稿」
  await beforeClick("存草稿");
  await page.evaluate(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.innerText && e.innerText.trim() === "存草稿");
    if (b) b.click();
  });
  step("已点击「存草稿」");
  await humanPause("long", "存草稿等待");
  try {
    result.draft_url = await page.url();
  } catch {
    /* keep initial draft_url */
  }

  // 11. 点击「下一步」——提交前多停一会儿，像人最后核对
  await humanPause("review", "点下一步前最后核对");
  // 快照点击「下一步」前的常驻浮层提示，避免把编辑页固有提示误当成提交报错
  const baselineBeforeNext = await probeFanqiePageState();
  const baselineAlerts = baselineBeforeNext.toasts || [];
  await beforeClick("下一步");
  await page.evaluate(() => {
    const b = document.querySelector('button[data-apm-action="core_chain_short_story_next_confirm"]') ||
              [...document.querySelectorAll("button")].find(e => e.innerText && e.innerText.trim() === "下一步");
    if (b && !b.disabled) {
      const opts = { bubbles: true, cancelable: true, view: window };
      b.dispatchEvent(new MouseEvent('mousedown', opts));
      b.dispatchEvent(new MouseEvent('mouseup', opts));
      b.dispatchEvent(new MouseEvent('click', opts));
    }
  });
  step("已点击「下一步」");
  // 短暂等待后立即进入 Step 12 轮询，避免错过 2~3 秒即消失的报错/限流 Toast
  await sleep(500);

  // 12. 处理内容检测及提示弹窗
  const deadline = Date.now() + 60000;
  let waitingCount = 0;
  const collectedToasts = [];
  const collectedErrorToasts = [];
  const collectedModals = [];
  let lastPreSnap = null;

  while (Date.now() < deadline) {
    const preSnap = await probeFanqiePageState({ baselineAlerts });
    lastPreSnap = preSnap;
    if (preSnap.toasts.length) collectedToasts.push(...preSnap.toasts);
    if (preSnap.errorToasts.length) collectedErrorToasts.push(...preSnap.errorToasts);
    if (preSnap.modals.length) collectedModals.push(...preSnap.modals);

    if (preSnap.navigating) {
      await sleep(500);
      continue;
    }

    const preVerdict = evaluateFanqieSubmitSnapshot({
      ...preSnap,
      submitRequested: SUBMIT_REQUESTED,
      phase: "pre_confirm",
    });

    if (preVerdict.state === "rate_limited" || preVerdict.state === "failed") {
      result.submitted = false;
      result.error = preVerdict.message;
      result.toasts = normalizeFeedbackTexts(collectedToasts);
      result.after_submit = {
        url: preSnap.url,
        reason: preVerdict.reason,
        message: preVerdict.message,
        toasts: result.toasts,
        errorToasts: normalizeFeedbackTexts(collectedErrorToasts),
        modals: normalizeFeedbackTexts(collectedModals),
      };
      warn(`提交流程被平台拦截（${preVerdict.state}）: ${preVerdict.message}`);
      await captureFailureScreenshot();
      await done(preVerdict.state, []);
      break;
    }

    if (SUBMIT_REQUESTED && preVerdict.state === "submitted") {
      result.submitted = true;
      result.toasts = normalizeFeedbackTexts(collectedToasts);
      result.after_submit = {
        url: preSnap.url,
        reason: preVerdict.reason,
        message: preVerdict.message,
        toasts: result.toasts,
      };
      step(`番茄短篇提交成功（已校验跳转/回执: ${preVerdict.reason}）: ${preVerdict.message}`);
      await done("submitted", []);
      break;
    }

    const loopStatus = await page.evaluate((shouldSubmit) => {
      const isVisible = (el) => {
        if (!el) return false;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
          const style = window.getComputedStyle(cur);
          if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
        }
        return true;
      };
      const clickOnce = (el) => {
        const opts = { bubbles: true, cancelable: true, view: window };
        el.dispatchEvent(new MouseEvent("mousedown", opts));
        el.dispatchEvent(new MouseEvent("mouseup", opts));
        el.dispatchEvent(new MouseEvent("click", opts));
      };

      const modals = [...document.querySelectorAll('.arco-modal, .byte-modal, [role="dialog"]')].filter(isVisible);
      for (const m of modals) {
        if (m.innerText && m.innerText.includes("提交确认")) {
          // 先回报“确认弹窗已出现”，由外层做人味停顿后再点确定
          return shouldSubmit ? "confirm_ready_submit" : "confirm_ready_stop";
        }
        const agree = [...m.querySelectorAll("button")].find(
          (b) => !b.disabled && b.innerText && b.innerText.includes("我已阅读并同意"),
        );
        if (agree) {
          clickOnce(agree);
          return "clicked_我已阅读并同意";
        }
        const genericBtns = [...m.querySelectorAll("button")].filter((b) => !b.disabled);
        for (const name of ["仅基础检测", "继续发布", "提交", "确定"]) {
          const t = genericBtns.find((b) => b.innerText && b.innerText.trim() === name);
          if (t) {
            clickOnce(t);
            return "clicked_" + name;
          }
        }
      }

      return "waiting";
    }, SUBMIT_REQUESTED);

    step("弹窗推进状态: " + loopStatus);
    if (loopStatus === "confirm_ready_stop") {
      step("已到达提交确认弹窗，停在最终确认前");
      await done("ready_for_review", ["p1"]);
      break;
    }
    if (loopStatus === "confirm_ready_submit") {
      step("已到达提交确认弹窗，拟人核对后再点确定");
      await humanPause("review", "提交确认前最后核对");
      await beforeClick("提交确认·确定");
      const confirmClick = await page.evaluate(() => {
        const isVisible = (el) => {
          if (!el) return false;
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return false;
          for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
            const style = window.getComputedStyle(cur);
            if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
          }
          return true;
        };
        const modals = [...document.querySelectorAll('.arco-modal, .byte-modal, [role="dialog"]')].filter(isVisible);
        for (const m of modals) {
          if (!(m.innerText && m.innerText.includes("提交确认"))) continue;
          const ok = [...m.querySelectorAll("button")].find(
            (b) => !b.disabled && b.innerText && b.innerText.includes("确定"),
          );
          if (ok) {
            const opts = { bubbles: true, cancelable: true, view: window };
            ok.dispatchEvent(new MouseEvent("mousedown", opts));
            ok.dispatchEvent(new MouseEvent("mouseup", opts));
            ok.dispatchEvent(new MouseEvent("click", opts));
            return { clicked: true, label: ok.innerText.trim() };
          }
        }
        return { clicked: false, label: "" };
      });
      if (confirmClick.clicked) {
        step(`已点击「提交确认」·「${confirmClick.label || "确定"}」，开始校验跳转与平台提示`);
      }
      await verifyFinalSubmission({
        confirmClicked: confirmClick.clicked,
        baselineAlerts,
        preConfirmToasts: collectedToasts,
      });
      break;
    }
    if (loopStatus === "clicked_我已阅读并同意") {
      await humanPause("mid", "阅读协议后");
      await beforeClick("协议后再次下一步");
      await page.evaluate(() => {
        const b = document.querySelector('button[data-apm-action="core_chain_short_story_next_confirm"]') ||
                  [...document.querySelectorAll("button")].find(e => e.innerText && e.innerText.trim() === "下一步");
        if (b && !b.disabled) {
          const opts = { bubbles: true, cancelable: true, view: window };
          b.dispatchEvent(new MouseEvent('mousedown', opts));
          b.dispatchEvent(new MouseEvent('mouseup', opts));
          b.dispatchEvent(new MouseEvent('click', opts));
        }
      });
      await sleep(500);
    } else if (loopStatus === "waiting") {
      waitingCount++;
      if (waitingCount % 3 === 0) {
        // 若长时间等待，重试点击「下一步」推动流程
        await beforeClick("等待超时重试下一步");
        await page.evaluate(() => {
          const isVisible = (el) => {
            if (!el) return false;
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return false;
            for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
              const style = window.getComputedStyle(cur);
              if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
            }
            return true;
          };
          const modals = [...document.querySelectorAll('.arco-modal, .byte-modal, [role="dialog"]')];
          const hasModal = modals.some(isVisible);
          if (!hasModal) {
            const b = document.querySelector('button[data-apm-action="core_chain_short_story_next_confirm"]') ||
                      [...document.querySelectorAll("button")].find(e => e.innerText && e.innerText.trim() === "下一步");
            if (b && !b.disabled) {
              const opts = { bubbles: true, cancelable: true, view: window };
              b.dispatchEvent(new MouseEvent('mousedown', opts));
              b.dispatchEvent(new MouseEvent('mouseup', opts));
              b.dispatchEvent(new MouseEvent('click', opts));
            }
          }
        });
      }
      // 等待期间分段探针，保持拟人点击间隔的同时不错过 2~3 秒即消失的报错/限流 Toast
      const waitMs = randInt(900, 2400);
      const waitUntil = Math.min(deadline, Date.now() + waitMs);
      while (Date.now() < waitUntil) {
        await sleep(Math.min(450, Math.max(50, waitUntil - Date.now())));
        const midSnap = await probeFanqiePageState({ baselineAlerts });
        lastPreSnap = midSnap;
        if (midSnap.toasts.length) collectedToasts.push(...midSnap.toasts);
        if (midSnap.errorToasts.length) collectedErrorToasts.push(...midSnap.errorToasts);
        if (midSnap.modals.length) collectedModals.push(...midSnap.modals);
        if (!midSnap.navigating && (midSnap.toasts.length || midSnap.errorToasts.length || midSnap.modals.length)) {
          break;
        }
      }
    } else {
      // 点了某个中间按钮后，分段探针等待，避免错过短暂弹窗/Toast
      const waitMs = Math.random() < 0.35 ? randInt(1800, 3600) : randInt(900, 2000);
      const waitUntil = Math.min(deadline, Date.now() + waitMs);
      while (Date.now() < waitUntil) {
        await sleep(Math.min(450, Math.max(50, waitUntil - Date.now())));
        const midSnap = await probeFanqiePageState({ baselineAlerts });
        lastPreSnap = midSnap;
        if (midSnap.toasts.length) collectedToasts.push(...midSnap.toasts);
        if (midSnap.errorToasts.length) collectedErrorToasts.push(...midSnap.errorToasts);
        if (midSnap.modals.length) collectedModals.push(...midSnap.modals);
        if (!midSnap.navigating && (midSnap.toasts.length || midSnap.errorToasts.length)) {
          break;
        }
      }
    }
  }

  // 13. 回读与截图保存（仅当未结束时执行）
  if (!finished) {
    let endSnap = lastPreSnap;
    try {
      endSnap = await probeFanqiePageState({ baselineAlerts });
      result.readback = await page.evaluate(() => ({
        title: document.querySelector('input[placeholder*="短故事"], textarea[placeholder*="短故事"]')?.value || "",
        body_len: (document.querySelector('div[contenteditable="true"]')?.innerText || "").length,
        url: location.href,
      }));
      result.screenshot = pathMod.join(osMod.tmpdir(), "creator-publish-fanqie-form.png");
      await page.screenshot({ path: result.screenshot });
    } catch (e) {
      warn("回读/截图保存提示: " + String(e.message || e));
    }

    if (result.submitted) {
      await done("submitted", []);
    } else if (SUBMIT_REQUESTED) {
      const timeoutVerdict = finalizeFanqieSubmitTimeout({
        lastSnapshot: endSnap || { url: result.readback?.url || result.draft_url || "" },
        collectedToasts,
        collectedErrorToasts,
        collectedModals,
        confirmClicked: false,
        phase: "pre_confirm",
        timeoutMs: 60000,
      });
      result.submitted = timeoutVerdict.submitted;
      result.toasts = timeoutVerdict.toasts;
      result.after_submit = {
        url: endSnap?.url || result.readback?.url || result.draft_url || "",
        reason: timeoutVerdict.reason,
        toasts: timeoutVerdict.toasts,
        errorToasts: timeoutVerdict.errorToasts,
        modals: normalizeFeedbackTexts(collectedModals),
      };
      if (timeoutVerdict.submitted) {
        step(`番茄短篇提交成功（超时边界核验通过: ${timeoutVerdict.reason}）`);
        await done("submitted", []);
      } else {
        result.error = timeoutVerdict.error;
        warn(timeoutVerdict.error);
        await done(timeoutVerdict.status, []);
      }
    } else {
      await done("ready_for_review", ["p1"]);
    }
  }

} catch (e) {
  const errMsg = String(e && e.message || e);
  if (finished) {
    console.log("[warn] post-finish cleanup error:", errMsg);
  } else {
    result.error = errMsg;
    console.log("[error]", result.error);
    if (/control|inactive|unassigned|taken over/i.test(result.error)) {
      result.status = "stopped_user_control";
      await save();
      console.log("STOP: 用户接管窗口或空间失效，脚本停止。");
      process.exitCode = 5;
    } else {
      try { await done("failed", ["p1"]); } catch (e2) { result.status = "failed"; await save(); }
      process.exitCode = 1;
    }
  }
}
await save();
const exitCode = resolveNovelSubmitExitCode({
  status: result.status,
  submitted: result.submitted,
  submitRequested: SUBMIT_REQUESTED,
});
process.exit(exitCode);
