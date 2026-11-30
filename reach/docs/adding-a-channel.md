# 新增平台插件指南 (`reach/`)

`reach/` 采用基于文件自动发现的插件式架构。新增一个只读检索平台通常只需要 1~2 个文件，无需改动调度器或 CLI 代码。

## 1. 新建渠道声明文件

在 `reach/channels/<name>.mjs` 新建文件并默认导出渠道对象：

```js
import { makeItem } from '../lib/result.mjs';
import { hostMatches } from '../lib/security.mjs';

export default {
  name: 'example',
  description: '示例平台只读检索',
  tier: 'hybrid', // 'public' | 'hybrid' | 'ego'
  readOnly: true,
  loginUrl: 'https://example.com/login',
  matchUrl(url) {
    return hostMatches(url, 'example.com');
  },
  actions: {
    search: {
      description: '搜索内容',
      paramOrder: ['query'],
      isSearch: true,
      params: {
        query: { required: true, type: 'string' },
        limit: { required: false, type: 'int', default: 10, min: 1, max: 30 },
      },
      backends: [
        { name: 'ego', mode: 'ego', adapter: 'example' },
      ],
    },
  },
};
```

## 2. （若需要本地 Ego 浏览器）新建 Ego 适配器

在 `reach/ego/<name>.mjs` 中使用统一的 `runInEgoTaskSpace` 封装：

```js
import { makeItem } from '../lib/result.mjs';
import { humanPause, inspectPageGate, makeEgoError, runInEgoTaskSpace } from './_bootstrap.mjs';

await runInEgoTaskSpace(async ({ page, req }) => {
  await page.goto('https://example.com', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await humanPause(page, 600, 1200);
  await inspectPageGate(page); // 自动识别登录墙和验证码并立即熔断
  const rows = await page.evaluate(() => [/* ... */]);
  return { items: rows.map((r) => makeItem(r)) };
});
```

## 3. 编写约束与验证

1. **严禁非只读行为**：不得发帖、回复、点赞、关注或修改账户设置；不得导出或清空浏览器全量 Cookie。
2. **仅使用 Ego 真实 API**：不要调用 Playwright 专属接口（如 `locator()`、`context()`、`route()`、`waitForResponse()`）。
3. **运行契约测试**：新建文件会自动被 `reach/tests/channels_contract.test.mjs` 扫描验证，运行 `npm test` 确认全部通过。
