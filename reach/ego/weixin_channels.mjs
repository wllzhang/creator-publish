import { buildWeixinChannelsItem } from '../channels/weixin_channels.mjs';
import { humanPause, makeEgoError, runInEgoTaskSpace } from './_bootstrap.mjs';

await runInEgoTaskSpace(async ({ page, req }) => {
  const { action, params } = req;

  if (action !== 'read') {
    throw makeEgoError('BAD_INPUT', `weixin_channels Ego adapter 不支持动作 ${action}`);
  }

  await page.goto(params.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForSelector('.author-name, .feed-desc-wrap, img.video-player', { timeout: 12000 }).catch(() => {});
  await humanPause(page, 600, 1200);

  const data = await page.evaluate(() => {
    const author = document.querySelector('.author-name')?.textContent?.trim() || null;
    const description = document.querySelector('.feed-desc-wrap')?.textContent?.trim() || '';
    const locationText = document.querySelector('.feed-location-text')?.textContent?.trim() || null;
    const publishedAt = document.querySelector('.feed-create-time-wrap')?.textContent?.trim() || null;
    const metrics = [...document.querySelectorAll('.operate-item-text')].map((el) => el.textContent?.trim() || '');
    const coverImg = document.querySelector('img.video-player');
    const coverUrl = coverImg?.src || null;
    const imgs = [...document.querySelectorAll('img')].map((i) => i.src || '');
    const avatarUrl = imgs.find((s) => s.includes('finderhead') || s.includes('wx.qlogo.cn')) || null;
    return {
      finalUrl: window.location.href,
      author,
      description,
      location: locationText,
      publishedAt,
      metrics,
      coverUrl,
      avatarUrl,
    };
  });

  if (!data.author && !data.description && !data.coverUrl) {
    throw makeEgoError('UPSTREAM_BROKEN', 'Ego 未能从微信视频号预览页提取有效字段');
  }

  const item = buildWeixinChannelsItem({
    sourceUrl: params.url,
    finalUrl: data.finalUrl,
    author: data.author,
    location: data.location,
    publishedAt: data.publishedAt,
    description: data.description,
    coverUrl: data.coverUrl,
    avatarUrl: data.avatarUrl,
    metrics: data.metrics,
    via: 'ego_sph_preview',
  });

  return {
    items: [item],
    meta: {
      access: {
        mode: 'ego_public_preview',
        completeness_verified: false,
        degraded: false,
        playback_requires_wechat_client: true,
      },
    },
  };
});
