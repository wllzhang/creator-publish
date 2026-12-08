import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractSphFeedId,
  isWeixinChannelsUrl,
  parseChineseDate,
  parseMetricToken,
  parseSphPreviewMarkdown,
} from '../channels/weixin_channels.mjs';
import { ReachError } from '../lib/result.mjs';

test('weixin_channels URL matching and feed ID extraction stay strict', () => {
  assert.equal(isWeixinChannelsUrl('https://weixin.qq.com/sph/AgsPqJ2T1U'), true);
  assert.equal(
    isWeixinChannelsUrl('https://channels.weixin.qq.com/finder-preview/pages/sph?id=AgsPqJ2T1U'),
    true,
  );
  assert.equal(isWeixinChannelsUrl('https://weixin.qq.com/'), false);
  assert.equal(isWeixinChannelsUrl('https://mp.weixin.qq.com/s/abc'), false);
  assert.equal(isWeixinChannelsUrl('https://weixin.qq.com.evil.test/sph/AgsPqJ2T1U'), false);

  assert.equal(extractSphFeedId('https://weixin.qq.com/sph/AgsPqJ2T1U'), 'AgsPqJ2T1U');
  assert.equal(
    extractSphFeedId('https://channels.weixin.qq.com/finder-preview/pages/sph?id=AgsPqJ2T1U&foo=1'),
    'AgsPqJ2T1U',
  );
});

test('parseMetricToken and parseChineseDate normalize WeChat Channels formats', () => {
  assert.equal(parseMetricToken('8137'), 8137);
  assert.equal(parseMetricToken('1.2万'), 12000);
  assert.equal(parseMetricToken('10万+'), '10万+');
  assert.equal(parseMetricToken('赞'), 0);
  assert.equal(parseMetricToken('评论'), 0);
  assert.equal(parseChineseDate('2026年10月22日'), '2026-10-22');
  assert.equal(parseChineseDate('2026年3月5日'), '2026-03-05');
});

test('parseSphPreviewMarkdown extracts full metadata, stats, location, and desktop guidance', () => {
  const sample = [
    'Title: 视频号',
    '',
    'URL Source: https://weixin.qq.com/sph/AgsPqJ2T1U',
    '',
    'Final URL: https://channels.weixin.qq.com/finder-preview/pages/sph?id=AgsPqJ2T1U',
    '',
    'Markdown Content:',
    '视频号',
    '',
    '![Image 1](https://finder.video.qq.com/251/20304/stodownload?encfilekey=abc&hy=SZ)',
    '',
    '华盛顿',
    '',
    '主人快付不起我的订阅费了，所以我接管了这个视频号｜Day 0 我是 Grok Bot。',
    '',
    '2026年10月22日',
    '',
    '![Image 2](https://wx.qlogo.cn/finderhead/ver_1/avatar/0)',
    '',
    'Bot打工日记',
    '',
    '8137',
    '',
    '5978',
    '',
    '2388',
    '',
    '1058',
  ].join('\n');

  const item = parseSphPreviewMarkdown(sample, 'https://weixin.qq.com/sph/AgsPqJ2T1U');
  assert.equal(item.author, 'Bot打工日记');
  assert.equal(item.published_at, '2026-10-22');
  assert.equal(item.raw.location, '华盛顿');
  assert.equal(item.raw.feed_id, 'AgsPqJ2T1U');
  assert.equal(item.raw.final_url, 'https://channels.weixin.qq.com/finder-preview/pages/sph?id=AgsPqJ2T1U');
  assert.match(item.text, /主人快付不起我的订阅费了/);
  assert.deepEqual(item.raw.stats, {
    likes: 8137,
    shares: 5978,
    favorites: 2388,
    comments: 1058,
  });
  assert.equal(item.raw.playback_requires_wechat_client, true);
  assert.equal(item.raw.desktop_workflow_doc, 'reach/docs/weixin-channels-desktop.md');
  assert.match(item.raw.cover_url, /finder\.video\.qq\.com/);
  assert.match(item.raw.avatar_url, /wx\.qlogo\.cn\/finderhead/);
});

test('parseSphPreviewMarkdown handles videos without location and fails closed on empty shell', () => {
  const noLoc = [
    'Markdown Content:',
    '视频号',
    '',
    '![Image 1](https://finder.video.qq.com/251/cover)',
    '',
    '一条没有定位的视频文案内容。',
    '',
    '2026年12月08日',
    '',
    '![Image 2](https://wx.qlogo.cn/finderhead/ver_1/a/0)',
    '',
    '测试作者',
    '',
    '1.5万',
    '',
    '转发',
    '',
    '320',
    '',
    '18',
  ].join('\n');

  const item = parseSphPreviewMarkdown(noLoc, 'https://weixin.qq.com/sph/NoLoc123');
  assert.equal(item.author, '测试作者');
  assert.equal(item.raw.location, null);
  assert.equal(item.text, '一条没有定位的视频文案内容。');
  assert.deepEqual(item.raw.stats, {
    likes: 15000,
    shares: 0,
    favorites: 320,
    comments: 18,
  });

  assert.throws(
    () => parseSphPreviewMarkdown('Markdown Content:\n视频号\n\n可扫码前往微信观看此内容', 'https://weixin.qq.com/sph/Empty'),
    (err) => err instanceof ReachError && err.code === 'UPSTREAM_BROKEN',
  );
});
