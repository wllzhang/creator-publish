# 支持渠道与能力边界 (`reach/`)

所有渠道均**严格只读**（绝不发帖、不评论、不点赞、不编辑草稿、不自动登录、不导出 Cookie、不绕过验证码）。

## 渠道清单

| 渠道 | 分级 | 动作 (`actions`) | 默认路由策略 | 无本地 Ego 节点行为 |
|---|---|---|---|---|
| `web` | hybrid | `read`, `search` | `search` 优先自建 SearXNG（需配置 `SEARXNG_URL` 或 `config set searxng_url`）→ DuckDuckGo → 本地 Ego；`read` 直连 HTML → Jina Reader → 本地 Ego | 公开路径独立可用（可选 SearXNG 零限流） |
| `github` | public | `search`, `read` | 优先 `gh api`，降级 GitHub REST API | 完全公开直连 |
| `youtube` | hybrid | `search`, `read`, `subtitle` | 纯 Node 解析 `ytInitialPlayerResponse` & `timedtext` → `yt-dlp` → 本地 Ego | 公开路径独立可用 |
| `v2ex` | public | `hot`, `node`, `read`, `user` | V2EX 公开 API v1 | 完全公开直连 |
| `bilibili` | hybrid | `hot`, `search`, `read`, `comments`, `subtitle` | `hot/read/search` 公开优先（412 转 Ego）；`subtitle/comments` 优先 Ego 同源会话 | `hot/read/search` 公开可用；`subtitle/comments` 返回 `NEED_LOCAL_EGO`（`comments` 可显式 `--via bilibili_public`） |
| `xiaohongshu` | ego | `search`, `read`, `comments` | 本地 Ego 指定 Profile 新建 TaskSpace 读取 | 返回 `NEED_LOCAL_EGO` 并提示派给具备本地 Ego Lite 的桌面节点（显式 `--allow-fallback` 可得公开降级摘要） |
| `x` | ego | `search`, `profile`, `tweets`, `read`, `thread` | 本地 Ego 指定 Profile 新建 TaskSpace 读取 | 返回 `NEED_LOCAL_EGO` 并提示派给具备本地 Ego Lite 的桌面节点（`read/thread` 可显式 `--via fxtwitter_fallback`） |
| `wechat` | hybrid | `read`, `search` | 公众号直连 `#js_content` → 校验页转 Ego | 公开直连可用，遇环境校验返回 `NEED_LOCAL_EGO` |
| `weixin_channels` | hybrid | `read` | 公开预览页提取视频号文案/作者/日期/属地/四维互动与封面 → 失败转 Ego；需观看动态视频画面或浏览作者主页时按 [`weixin-channels-desktop.md`](weixin-channels-desktop.md) 使用本机已登录微信客户端 + `cua-driver` 只读查看 | 公开预览元数据可用；看正片与主页需派发至具备桌面微信与 `cua-driver` 的桌面节点 |
| `zhihu` | ego | `search`, `read`, `answers` | 本地 Ego 同源会话（`#js-initialData` / `/api/v4` / DOM） | 返回 `NEED_LOCAL_EGO` 并提示派给具备本地 Ego Lite 的桌面节点 |
| `douyin` | ego | `search`, `read`, `comments` | 本地 Ego 指定 Profile 读取（滑块严格熔断） | 返回 `NEED_LOCAL_EGO` 并提示派给具备本地 Ego Lite 的桌面节点 |
| `reddit` | hybrid | `search`, `subreddit`, `read` | 公开 `.json` 优先，遇 403/限流转 Ego | 公开路径默认可用 |
| `xueqiu` | ego | `quote`, `search`, `hot_posts`, `hot_stocks` | 本地 Ego 同源 `page.fetch()` | 返回 `NEED_LOCAL_EGO` 并提示派给具备本地 Ego Lite 的桌面节点 |

## 元数据可信度字段 (`meta.access`)

- `completeness_verified: true`：直接来自完整 API、已配置的 SearXNG 或本地已登录浏览器完整页面。
- `completeness_verified: false` & `degraded: true`：仅在显式指定 `--allow-fallback` / `--via <fallback>` 时触发的公开摘要兜底，**严禁当作完整登录态数据引用**。
