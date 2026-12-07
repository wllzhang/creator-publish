import assert from 'node:assert/strict';
import test from 'node:test';
import { declareDouyinAiGenerated } from '../runtime/lib/ai_declare.mjs';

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
