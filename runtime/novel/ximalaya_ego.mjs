// 用 Ego Lite 把一集有声书上传到喜马拉雅创作者中心并填好表单。
// 默认在最终「确认发布」之前停下，页面留给用户检查；只有配置里 submit=true 才点发布。
// 不替用户登录：未登录就停下并写入结果文件。用户接管窗口时停止，不重试。
// 通常由 `node runtime/novel/ximalaya_publish.mjs` 写好配置后调用。

import {
  evaluateXimalayaSubmitSnapshot,
  finalizeXimalayaSubmitTimeout,
  pollPostSubmitVerification,
  resolveNovelSubmitExitCode,
} from "../lib/submit_verify.mjs";

const fs = await import("node:fs/promises");
const pathMod = await import("node:path");
const osMod = await import("node:os");
const CONFIG_PATH = process.env.CREATOR_PUBLISH_RUN || pathMod.join(osMod.tmpdir(), "creator-publish-ximalaya-run.json");
const cfg = JSON.parse(await fs.readFile(CONFIG_PATH, "utf8"));
const RESULT_PATH = cfg.result_file || process.env.CREATOR_PUBLISH_RESULT || pathMod.join(osMod.tmpdir(), "creator-publish-ximalaya-result.json");
const SUBMIT_REQUESTED = cfg.submit === true;
const SUBMIT_VERIFY_TIMEOUT_MS = Math.max(5000, Number(cfg.submit_verify_timeout_ms) || 20000);


const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const slow = (min = 1200, max = 2500) => sleep(min + Math.random() * (max - min));
const result = { status: "started", started_at: new Date().toISOString(), steps: [], warnings: [], submitted: false };
async function save() {
  await fs.writeFile(RESULT_PATH, JSON.stringify(result, null, 2), "utf8");
}
const step = (s) => { result.steps.push(s); console.log("[step]", s); };
const warn = (s) => { result.warnings.push(s); console.log("[warn]", s); };

// 创作者中心的 studio 页面把上传页嵌在跨域 iframe 里，所以直接进顶层上传页。
const UPLOAD = "https://www.ximalaya.com/reform-upload/page/webCenter/upload" +
  (cfg.album_id ? "?albumId=" + encodeURIComponent(cfg.album_id) : "");

const targetProfileId = cfg.profileId || cfg.profile_id || 'Profile 2';
console.log('[profile]', targetProfileId);
const task = await taskSpace(cfg.space_name, { profileId: targetProfileId });
console.log("spaceId", task.spaceId);
const page = task.page("p1");
let finished = false;

async function done(status, keep) {
  result.status = status;
  result.finished_at = new Date().toISOString();
  await save();
  finished = true;
  await task.finish({ keep: keep || [] });
}

async function captureAfterSubmitScreenshot() {
  try {
    const shot = pathMod.join(osMod.tmpdir(), "creator-publish-ximalaya-submit-state.png");
    await page.screenshot({ path: shot });
    result.after_submit_screenshot = shot;
  } catch (e) {
    warn("提交后状态截图失败（不影响判定）：" + String(e && e.message || e).slice(0, 80));
  }
}

async function probeXimalayaPageState({ baselineAlerts = [] } = {}) {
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

      const toastSelector = [
        ".ant-message-notice",
        ".ant-notification-notice",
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
        if (el.closest(".ant-alert")) continue;
        const isKnownFloatingContainer =
          el.matches('.ant-message-notice, .ant-notification-notice, [class*="toast"]') ||
          Boolean(el.closest('.ant-message-notice, .ant-notification-notice, [class*="toast"]'));
        if (el.getAttribute("role") === "alert" && !isKnownFloatingContainer && !isFloatingElement(el)) {
          continue;
        }
        const inner = el.querySelector(".ant-message-custom-content, .ant-notification-notice-content") || el;
        const txt = (inner.innerText || "").replace(/\s+/g, " ").trim();
        if (!txt || txt.length > 300 || seenToasts.has(txt) || ignored.has(txt)) continue;
        seenToasts.add(txt);
        toasts.push(txt);
        const cls = `${el.className || ""} ${inner.className || ""} ${el.parentElement?.className || ""}`;
        const hasErrIcon = Boolean(
          el.querySelector(
            '.ant-message-error, .ant-message-warning, [class*="icon-close-circle"], [class*="icon-exclamation"], [class*="error"], [class*="warning"]',
          ),
        );
        if (errorClassRe.test(cls) || hasErrIcon) {
          errorToasts.push(txt);
        }
      }

      const modals = [];
      for (const m of document.querySelectorAll('.ant-modal, [role="dialog"]')) {
        if (!isVisible(m)) continue;
        const txt = (m.innerText || "").replace(/\s+/g, " ").trim();
        if (!txt) continue;
        const btnLabels = [...m.querySelectorAll("button")]
          .filter((b) => isVisible(b))
          .map((b) => (b.innerText || "").replace(/\s+/g, " ").trim())
          .filter(Boolean);
        modals.push(btnLabels.length ? `${txt.slice(0, 400)} [buttons: ${btnLabels.join(" | ")}]` : txt.slice(0, 400));
      }

      const editorVisible = [
        ...document.querySelectorAll('input[placeholder*="声音标题"], .ke-container, button.confirm-publish'),
      ].some(isVisible);
      const bodyChunks = [];
      if (document.body) {
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let node;
        let totalLen = 0;
        while ((node = walker.nextNode()) && totalLen < 4000) {
          const parent = node.parentElement;
          if (!parent) continue;
          if (parent.closest('input, textarea, iframe, .ke-container, [contenteditable="true"], script, style, noscript')) {
            continue;
          }
          const txt = (node.nodeValue || "").trim();
          if (!txt) continue;
          if (!isVisible(parent)) continue;
          bodyChunks.push(txt);
          totalLen += txt.length + 1;
        }
      }

      return {
        url: location.href,
        toasts,
        errorToasts,
        modals,
        editorVisible,
        bodyText: bodyChunks.join(" ").slice(0, 4000),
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
        editorVisible: null,
        bodyText: "",
        navigating: true,
      };
    }
    throw err;
  }
}

try {
  // 尽量把 Ego 窗口从最小化恢复（最小化时无法截图）；失败不影响流程
  try {
    const w = await task.cdp("Browser.getWindowForTarget", { targetId: page.targetId });
    await task.cdp("Browser.setWindowBounds", { windowId: w.windowId, bounds: { windowState: "normal" } });
  } catch (e) { /* ignore */ }
  await page.goto(UPLOAD);
  await page.waitForLoadState();
  await sleep(3500);
  const state = await page.evaluate(() => ({ url: location.href, text: document.body.innerText.slice(0, 300) }));
  if (/passport\.ximalaya\.com|\/login/.test(state.url)) {
    result.detail = state;
    step("未登录：已跳转到登录页");
    await done("not_logged_in", []);
    console.log("NOT_LOGGED_IN: 请先在 Ego 里登录喜马拉雅创作者中心，再重新运行。");
    process.exitCode = 4;
  } else {
    step("已登录，进入上传页 " + state.url);

    // 1. 上传音频：WebUploader 的隐藏 input[name=file]；先直接设文件，失败再走文件选择器。
    await page.waitForSelector('input[type="file"]', { state: "attached", timeout: 30000 });
    try {
      await page.setInputFiles('input[type="file"][name="file"]', [cfg.mp3]);
    } catch (e) {
      warn("直接 setInputFiles 失败，改走文件选择器：" + String(e.message || e).slice(0, 120));
      const chooserPromise = page.waitForFileChooser({ timeout: 10000 });
      await page.click("css=.webuploader-pick");
      const chooser = await chooserPromise;
      await chooser.setFiles(cfg.mp3);
    }
    step("已选择音频 " + cfg.mp3);
    await slow();

    // 2. 等上传完成（大文件，默认最多等 25 分钟）
    await page.waitForFunction(() => /上传成功/.test(document.body.innerText), undefined, {
      timeout: (cfg.upload_timeout_s || 1500) * 1000,
    });
    step("音频上传成功");

    // 3. 标题：上传后会按文件名自动填，这里统一覆盖
    try {
      await page.evaluate(() => {
        const input = document.querySelector('input[placeholder*="声音标题"]');
        if (input) input.scrollIntoView({ block: "center" });
      });
      await slow(500, 1000);
      await page.fill('input[placeholder*="声音标题"]', cfg.title);
    } catch (e) {
      const ok = await page.evaluate((title) => {
        const input = document.querySelector('input[placeholder*="声音标题"]');
        if (input) {
          input.value = title;
          input.dispatchEvent(new Event("input", { bubbles: true }));
          input.dispatchEvent(new Event("change", { bubbles: true }));
          return true;
        }
        return false;
      }, cfg.title);
      if (!ok) throw e;
    }
    step("已填标题 " + cfg.title);
    await slow();

    // 4. 是否 AI 合成：如实选「是」
    if (cfg.ai !== false) {
      const aiOk = await page.evaluate(() => {
        const el = document.querySelector('#isAiTrack input[value="true"]');
        if (!el) return false;
        (el.closest("label") || el).click();
        return true;
      });
      if (aiOk) step("已选 AI 合成=是"); else warn("没找到 #isAiTrack 单选，需人工确认 AI 合成选项");
    }

    // 5. 简介：KindEditor 会按自己的内部状态回写隐藏 textarea，直接改 iframe/textarea 会被冲掉；
    //    必须走 KindEditor 实例 API（html + sync）。没有 API 时才退回直接写 DOM。
    const introOk = await page.evaluate((intro) => {
      const esc = (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]);
      const html = intro.split(/\n+/).map((s) => "<p>" + s.replace(/[&<>]/g, esc) + "</p>").join("");
      const K = window.KindEditor || window.K;
      const inst = K && K.instances && K.instances[0];
      if (inst) { inst.html(html); inst.sync(); return "api"; }
      const ta = document.querySelector('textarea[name="soundRichIntro"]') || document.querySelector('textarea[name="richIntro"]');
      const ifr = document.querySelector("iframe.ke-edit-iframe");
      let ok = false;
      if (ifr && ifr.contentDocument && ifr.contentDocument.body) { ifr.contentDocument.body.innerHTML = html; ok = true; }
      if (ta) { ta.value = html; ta.dispatchEvent(new Event("input", { bubbles: true })); ta.dispatchEvent(new Event("change", { bubbles: true })); ok = true; }
      return ok ? "dom" : "";
    }, cfg.intro);
    if (introOk) step("已填简介（" + introOk + "）"); else warn("没找到简介编辑器，需人工填写");
    await slow();

    // 6. 标签（选择器未在 Ego 里验证过，失败只告警）
    if (cfg.tags && cfg.tags.length) {
      try {
        const sel = 'input[placeholder*="标签"]';
        await page.waitForSelector(sel, { state: "visible", timeout: 5000 });
        for (const tag of cfg.tags) {
          await page.fill(sel, tag);
          await page.press(sel, "Enter");
          await slow(600, 1200);
        }
        step("已填标签 " + cfg.tags.join(","));
      } catch (e) {
        warn("标签输入框没找到或填写失败，需人工补标签：" + cfg.tags.join(","));
      }
    }

    // 7. 单集封面（可选；专辑共用封面时不传）
    if (cfg.cover) {
      try {
        // 编辑页实测：封面 input 的 accept=".png, .jpg, .jpeg, .bmp"（不含 "image"），两种都试
        let coverSet = false;
        for (const sel of ['input[type="file"][accept*=".jpg"]', 'input[type="file"][accept*="image"]']) {
          try { await page.setInputFiles(sel, [cfg.cover]); coverSet = true; break; } catch (e) { /* 试下一个 */ }
        }
        if (!coverSet) throw new Error("no cover input");
        step("已选封面 " + cfg.cover);
        await slow();
      } catch (e) {
        warn("没找到封面上传控件，需人工上传封面：" + cfg.cover);
      }
    }

    // 8. 字幕 .lrc：隐藏的 input[accept=".lrc"] 载入后，字幕文本会进 .gen-lrc-box 的 textarea，
    //    必须再点「确认提交」（aria-label=确认提交字幕）才生效，页面提示「字幕格式合格」。
    //    该按钮在页面很靠下，page.click 会被页面顶部的辅助 textarea 挡住而超时，
    //    所以先 scrollIntoView，再用原生 click；page.click 只作首选尝试。
    if (cfg.lrc) {
      try {
        let loaded = false;
        try { await page.setInputFiles('input[accept=".lrc"]', [cfg.lrc]); loaded = true; } catch (e) { /* 走 textarea */ }
        if (!loaded) {
          const lrcText = await fs.readFile(cfg.lrc, "utf8");
          await page.fill("css=.gen-lrc-box textarea", lrcText);
        }
        await page.waitForSelector('css=button[aria-label="确认提交字幕"]', { state: "attached", timeout: 15000 });
        await slow();
        let clicked = "";
        try {
          const ok = await page.evaluate(() => {
            const b = document.querySelector('button[aria-label="确认提交字幕"]');
            if (b) { b.scrollIntoView({ block: "center" }); b.click(); return true; }
            return false;
          });
          if (ok) clicked = "native";
        } catch (e) { /* ignore */ }
        if (!clicked) {
          try {
            await page.click('css=button[aria-label="确认提交字幕"]', { force: true, timeout: 3000 });
            clicked = "click";
          } catch (e) { /* ignore */ }
        }
        let okTip = false;
        try {
          await page.waitForFunction(() => /字幕格式合格|字幕.{0,6}成功/.test(document.body.innerText), undefined, { timeout: 8000 });
          okTip = true;
        } catch (e) { /* 提示可能一闪而过，以下面的文本长度为准 */ }
        const lrcLen = await page.evaluate(() => (document.querySelector(".gen-lrc-box textarea")?.value || "").length);
        result.lrc_len = lrcLen;
        if (lrcLen > 0) step("已上传字幕并确认（" + clicked + (okTip ? "，页面提示字幕格式合格" : "") + "，" + lrcLen + " 字符）");
        else warn("字幕确认后文本框为空，需人工检查字幕");
        await slow();
      } catch (e) {
        warn("字幕上传/确认失败，需人工处理：" + String(e.message || e).slice(0, 120));
      }
    }

    // 9. 知识产权承诺：只读检查，不替用户勾选
    const ip = await page.evaluate(() => {
      const boxes = [...document.querySelectorAll('input[type="checkbox"]')];
      return { total: boxes.length, checked: boxes.filter((b) => b.checked).length };
    });
    result.ip_checkboxes = ip;
    if (ip.total && ip.checked < ip.total) warn("知识产权承诺未勾选（" + ip.checked + "/" + ip.total + "），脚本不替用户勾选，如平台拦截提交请人工处理");

    // 10. 回读 + 截图（截图失败不影响流程，例如窗口被最小化）
    result.readback = await page.evaluate(() => {
      const K = window.KindEditor || window.K;
      const inst = K && K.instances && K.instances[0];
      const ta = document.querySelector('textarea[name="soundRichIntro"]') || document.querySelector('textarea[name="richIntro"]');
      return {
        title: document.querySelector('input[placeholder*="声音标题"]')?.value || "",
        intro_len: Math.max(inst ? inst.text().length : 0, ta ? ta.value.length : 0),
        ai_true_checked: !!document.querySelector('#isAiTrack input[value="true"]:checked'),
        lrc_len: (document.querySelector(".gen-lrc-box textarea")?.value || "").length,
      };
    });
    try {
      const shot = pathMod.join(osMod.tmpdir(), "creator-publish-ximalaya-form.png");
      await page.screenshot({ path: shot });
      result.screenshot = shot;
    } catch (e) {
      warn("截图失败（不影响发布）：" + String(e.message || e).slice(0, 80));
    }

    if (SUBMIT_REQUESTED) {
      if (!(result.readback.intro_len > 0)) throw new Error("简介回读为空，拒绝提交");
      const baselineSnap = await probeXimalayaPageState();
      const baselineAlerts = baselineSnap.toasts || [];
      let clicked = false;
      try {
        clicked = await page.evaluate(() => {
          const b = [...document.querySelectorAll("button")].find(
            (x) => !x.disabled && /确认发布/.test(x.innerText) && x.className.includes("confirm-publish"),
          );
          if (b) { b.scrollIntoView({ block: "center" }); b.click(); return true; }
          return false;
        });
      } catch (e) { /* ignore */ }
      if (!clicked) {
        try {
          await page.click(
            'css=button.ant-btn-primary:not([disabled]):not(.ant-btn-disabled):has-text("确认发布")',
            { force: true, timeout: 5000 },
          );
          clicked = true;
        } catch (e) {
          warn("点击确认发布异常：" + String(e.message || e).slice(0, 80));
        }
      }
      if (!clicked) {
        const msg = "未能找到或点击喜马拉雅「确认发布」按钮";
        result.submitted = false;
        result.error = msg;
        warn(msg);
        await captureAfterSubmitScreenshot();
        await done("failed", []);
      } else {
        step("已点击确认发布，开始校验跳转与平台提示");
        const outcome = await pollPostSubmitVerification({
          probe: () => probeXimalayaPageState({ baselineAlerts }),
          evaluate: (snap) => evaluateXimalayaSubmitSnapshot({ ...snap, submitClicked: true }),
          finalize: (ctx) => finalizeXimalayaSubmitTimeout({ ...ctx, submitClicked: true }),
          timeoutMs: SUBMIT_VERIFY_TIMEOUT_MS,
          intervalMs: 350,
          initialDelayMs: 150,
          navigatingDelayMs: 450,
          seed: {
            lastSnapshot: {
              url: baselineSnap.url || state.url || "",
              toasts: [],
              errorToasts: [],
              modals: [],
              editorVisible: true,
              bodyText: "",
            },
          },
        });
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
          step(`喜马拉雅提交成功（已校验跳转/回执: ${outcome.reason}）: ${outcome.message || outcome.url}`);
          await done("submitted", []);
        } else {
          result.submitted = false;
          result.error = outcome.error || "喜马拉雅提交未确认";
          warn(`提交未通过核验（${outcome.status}）: ${result.error}`);
          await captureAfterSubmitScreenshot();
          await done(outcome.status, []);
        }
      }
    } else {
      step("已停在「确认发布」之前；页面留给用户检查后手动点击（或用 --submit 重跑）");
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
      // 用户接管了窗口：停止，不重试，不再操作页面。
      result.status = "stopped_user_control";
      await save();
      console.log("STOP: 用户已接管窗口或空间失效，脚本停止，不重试。");
      process.exitCode = 5;
    } else {
      try { await done("failed", ["p1"]); } catch (e2) { result.status = "failed"; await save(); }
      process.exitCode = 1;
    }
  }
}
await save();
process.exit(
  resolveNovelSubmitExitCode({
    status: result.status,
    submitted: result.submitted,
    submitRequested: SUBMIT_REQUESTED,
  }),
);
