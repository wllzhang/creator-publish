import assert from 'node:assert/strict';
import test from 'node:test';
import { declareDouyinAiGenerated, declareChannelsAiGenerated } from '../runtime/lib/ai_declare.mjs';

test('ai_declare: declareDouyinAiGenerated waits for closing cover modal, retries open once, clicks left radio region, and verifies echo', async () => {
  let coverModalTicks = 2;
  let openClicks = 0;
  let modalOpen = false;
  let radioSelected = false;
  let confirmed = false;
  const clickedBoxes = [];

  const mockPage = {
    async evaluate(fn) {
      const src = fn.toString();
      if (src.includes('设置竖封面|设置横封面')) {
        if (coverModalTicks > 0) {
          coverModalTicks--;
          return true;
        }
        return false;
      }
      if (src.includes('Array.from(document.querySelectorAll(\'div, span, label\')).some')) {
        return true;
      }
      if (src.includes('already: /内容由AI生成/.test(txt)')) {
        return {
          already: confirmed,
          text: confirmed ? '自主声明 内容由AI生成' : '自主声明 请选择自主声明',
          x: 444,
          y: 346,
          width: 556,
          height: 32,
        };
      }
      if (src.includes('对作品内容添加声明') && src.includes('.some((m)')) {
        return modalOpen;
      }
      if (src.includes('.semi-radio-addon')) {
        if (!modalOpen) return null;
        return { x: 366, y: 347, width: 84, height: 20, vw: 1440, vh: 900 };
      }
      if (src.includes("=== '确定'")) {
        if (!modalOpen || !radioSelected) return null;
        return { x: 1020, y: 580, width: 80, height: 32 };
      }
      if (src.includes('section?.innerText')) {
        return confirmed ? '自主声明 内容由AI生成' : '自主声明 请选择自主声明';
      }
      return null;
    },
  };

  const mockHuman = {
    async pause() {},
    async pressKey() {
      modalOpen = false;
    },
    async clickWithScroll(getBox, { step } = {}) {
      const box = await getBox();
      if (!box) return { ok: false };
      if (step === 'dy_open_ai_modal') {
        openClicks++;
        // Simulate attempt 1 blocked by transient tooltip, attempt 2 opens cleanly
        if (openClicks >= 2) modalOpen = true;
      }
      return { ok: true, box };
    },
    async clickBox(box) {
      clickedBoxes.push(box);
      if (box.x === 366) {
        radioSelected = true;
      } else if (box.x === 1020) {
        confirmed = true;
        modalOpen = false;
      }
    },
  };

  const res = await declareDouyinAiGenerated(mockPage, { human: mockHuman, maxAttempts: 2 });
  assert.equal(res.ok, true);
  assert.equal(res.attempts, 2);
  assert.equal(coverModalTicks, 0, 'should wait until prior cover modal closes');
  assert.equal(openClicks, 2, 'should retry opening declaration modal on failure');
  assert.equal(clickedBoxes[0].width, 84, 'should click visible left radio/addon hit box directly via clickBox');
  assert.match(res.text, /内容由AI生成/);
});

test('ai_declare: declareDouyinAiGenerated returns structured failure when modal never opens', async () => {
  const mockPage = {
    async evaluate(fn) {
      const src = fn.toString();
      if (src.includes('设置竖封面|设置横封面')) return false;
      if (src.includes('Array.from(document.querySelectorAll(\'div, span, label\')).some')) return true;
      if (src.includes('already: /内容由AI生成/.test(txt)')) {
        return { already: false, text: '自主声明 请选择自主声明', x: 444, y: 346, width: 556, height: 32 };
      }
      if (src.includes('对作品内容添加声明') && src.includes('.some((m)')) return false;
      return '';
    },
  };
  const mockHuman = {
    async pause() {},
    async pressKey() {},
    async clickWithScroll(getBox) {
      const box = await getBox();
      return { ok: Boolean(box), box };
    },
    async clickBox() {},
  };

  const res = await declareDouyinAiGenerated(mockPage, { human: mockHuman, maxAttempts: 2 });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'modal not opened');
});

test('ai_declare: declareChannelsAiGenerated nudges headroom before opening and direct-clicks visible lower-viewport option without DOM fallback', async () => {
  let scrollY = 0;
  let dropdownOpen = false;
  let declared = false;
  const wheelCalls = [];
  const clickedBoxes = [];
  const scrollClickSteps = [];
  let fallbackCalls = 0;

  const mockPage = {
    async evaluate(_fn, { src } = {}) {
      if (!src) return null;
      if (src.includes('findContainerBox')) {
        const y = 740 - scrollY;
        return {
          root: 'wujie-shadow',
          already: declared,
          text: declared ? '含AI生成内容' : '请选择视频标注',
          x: 420,
          y,
          width: 240,
          height: 36,
          vw: 1440,
          vh: 900,
          containerBox: { x: 200, y: 0, width: 1200, height: 900 },
        };
      }
      if (src.includes('menuScrollBox')) {
        if (!dropdownOpen) return null;
        // Option sits at y=685 when trigger is around y=640: visible inside 900px viewport,
        // yet below scroll_target_zone upper bound (0.68 * 900 = 612px).
        return {
          x: 420,
          y: 785 - scrollY,
          width: 240,
          height: 36,
          vw: 1440,
          vh: 900,
          menuScrollBox: null,
        };
      }
      if (src.includes('@fingerprint-fallback')) {
        fallbackCalls++;
        return true;
      }
      if (src.includes("root.querySelector('.post-with-mark-tag .select-display')")) {
        return declared ? '含AI生成内容' : '请选择视频标注';
      }
      return null;
    },
  };

  const mockHuman = {
    async pause() {},
    async scrollToBox(getBox) {
      return await getBox();
    },
    async smoothWheel(deltaY, opts) {
      wheelCalls.push({ deltaY, opts });
      if (dropdownOpen) {
        // Simulates real WeChat Channels popup dismissal on outer scroll
        dropdownOpen = false;
      }
      scrollY += deltaY;
    },
    async clickBox(box) {
      clickedBoxes.push(box);
      if (Math.abs(box.y - (740 - scrollY)) <= 5) {
        dropdownOpen = true;
      } else if (Math.abs(box.y - (785 - scrollY)) <= 5) {
        declared = true;
        dropdownOpen = false;
      }
    },
    async clickWithScroll(getBox, { step, fallbackFn } = {}) {
      scrollClickSteps.push(step);
      if (fallbackFn) await fallbackFn();
      return { ok: false };
    },
  };

  const res = await declareChannelsAiGenerated(mockPage, { human: mockHuman });
  assert.equal(res.ok, true);
  assert.equal(res.attempts, 1);
  assert.equal(res.text, '含AI生成内容');
  assert.equal(wheelCalls.length, 1, 'should nudge headroom exactly once BEFORE opening dropdown');
  assert.equal(wheelCalls[0].deltaY, 100);
  assert.deepEqual(scrollClickSteps, [], 'should not invoke clickWithScroll on visible option');
  assert.equal(fallbackCalls, 0, 'must not trigger FALLBACK_DOM_CLICK');
  assert.equal(clickedBoxes.length, 2, 'should natively click trigger then visible option');
  assert.ok(clickedBoxes[1].y > 612 && clickedBoxes[1].y < 896, 'option clicked directly inside lower viewport');
});

test('ai_declare: declareChannelsAiGenerated retries native open before DOM fallback when attempt 1 misses popup', async () => {
  let openClicks = 0;
  let dropdownOpen = false;
  let declared = false;
  let fallbackCalls = 0;
  const scrollClickSteps = [];

  const mockPage = {
    async evaluate(_fn, { src } = {}) {
      if (!src) return null;
      if (src.includes('findContainerBox')) {
        return {
          root: 'wujie-shadow',
          already: declared,
          text: declared ? '含AI生成内容' : '请选择视频标注',
          x: 420,
          y: 480,
          width: 240,
          height: 36,
          vw: 1440,
          vh: 900,
          containerBox: null,
        };
      }
      if (src.includes('menuScrollBox')) {
        if (!dropdownOpen) return null;
        return {
          x: 420,
          y: 525,
          width: 240,
          height: 36,
          vw: 1440,
          vh: 900,
          menuScrollBox: null,
        };
      }
      if (src.includes('@fingerprint-fallback')) {
        fallbackCalls++;
        return true;
      }
      if (src.includes("root.querySelector('.post-with-mark-tag .select-display')")) {
        return declared ? '含AI生成内容' : '请选择视频标注';
      }
      return null;
    },
  };

  const mockHuman = {
    async pause() {},
    async scrollToBox(getBox) {
      return await getBox();
    },
    async smoothWheel() {},
    async clickBox(box) {
      if (Math.abs(box.y - 480) <= 5) {
        openClicks++;
        if (openClicks >= 2) dropdownOpen = true;
      } else if (Math.abs(box.y - 525) <= 5) {
        declared = true;
        dropdownOpen = false;
      }
    },
    async clickWithScroll(getBox, { step, fallbackFn } = {}) {
      scrollClickSteps.push(step);
      if (fallbackFn) await fallbackFn();
      return { ok: false };
    },
  };

  const res = await declareChannelsAiGenerated(mockPage, { human: mockHuman, maxAttempts: 2 });
  assert.equal(res.ok, true);
  assert.equal(res.attempts, 2);
  assert.equal(openClicks, 2, 'should retry opening dropdown natively on attempt 2');
  assert.deepEqual(scrollClickSteps, [], 'should not trigger clickWithScroll or DOM fallback');
  assert.equal(fallbackCalls, 0, 'must not call fallbackFn when native retry succeeds');
});
