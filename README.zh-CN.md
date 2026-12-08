# creator-publish

[English](README.md)
[![skills.sh 安装次数](https://skills.sh/b/wllzhang/creator-publish)](https://skills.sh/wllzhang/creator-publish)

面向 AI Agent 的一体化多平台**只读资料检索（`reach/`）**与**草稿优先内容发布（`runtime/`）**技能。

- **Part A（`node reach/cli.mjs`）**：严格只读的多平台资料检索，覆盖 13 个渠道（Web 支持可选自建 SearXNG + DuckDuckGo + 直连/Jina、GitHub、YouTube、Bilibili、V2EX、Reddit、微信文章、微信视频号、小红书、X、知乎、抖音、雪球），并附可选的 `captae` MCP 视频下载/转写/关键帧拆解联动指南（[`reach/docs/video-captae.md`](reach/docs/video-captae.md)）与本机桌面微信 + `cua-driver` 视频号只读看片与作者主页查看指南（[`reach/docs/weixin-channels-desktop.md`](reach/docs/weixin-channels-desktop.md)）。
- **Part B（`node runtime/run.mjs`）**：草稿优先多平台创作者发布。传入 `profileId` + `platform` + 明确字段值或绝对文件路径即可；不管理内容目录、不维护账号表、不负责内容创作。

## 安装

```bash
npx skills add wllzhang/creator-publish
```

或使用 Skills Manager：

```bash
skills-manager-cli skills install wllzhang/creator-publish
skills-manager-cli skills deploy creator-publish --agent antigravity
```

## Part A：严格只读资料检索（`reach/cli.mjs`）

```bash
node reach/cli.mjs channels
node reach/cli.mjs doctor
node reach/cli.mjs web search "tailscale magicdns" --limit 3
node reach/cli.mjs read "https://github.com/octocat/Hello-World"
node reach/cli.mjs xiaohongshu search "Agent 工作流" --limit 10 --profile-id "Profile 2"
```

- **可选 SearXNG**：可通过 `SEARXNG_URL` 环境变量（例如 `http://127.0.0.1:8080/search?format=json`）或 `node reach/cli.mjs config set searxng_url <url>` 启用自建 SearXNG 零限流检索（设 `SEARXNG_URL=off` 可显式禁用），未配置或不可达时自动降级 DuckDuckGo / 本地 Ego。
- **无头 Linux 节点**：公开渠道直接本地运行；仅支持本地 Ego 登录态的渠道返回结构化错误码 `NEED_LOCAL_EGO`，提示派发至具备本地 Ego Lite 的桌面节点执行（可通过 `EGO_DELEGATE_NODE` 指定推荐节点名）。
- 详细渠道能力矩阵见 [`reach/docs/channels.md`](reach/docs/channels.md)。

## Part B：统一发布入口（`runtime/run.mjs`）

```bash
node runtime/run.mjs --platform <id> ...
```

| 平台 | 方式 | 默认模式 | 调用示例 |
|---|---|---|---|
| `douyin` | Ego 浏览器 | draft（草稿） | `node runtime/run.mjs --platform douyin --profile-id "Profile 2" --video "C:\abs\video.mp4" --title "标题" --topics "a,b"` |
| `bilibili` | Ego 浏览器 | draft（草稿） | `node runtime/run.mjs --platform bilibili --profile-id "Profile 2" --video "C:\abs\video.mp4" --title "标题" --topics "a,b"` |
| `weixin_channels` | Ego 浏览器 | draft（草稿） | `node runtime/run.mjs --platform weixin_channels --profile-id "Profile 2" --video "C:\abs\视频.mp4" --title "短标题" --body "描述"` |
| `xiaohongshu` | Ego 浏览器 | draft（草稿） | `node runtime/run.mjs --platform xiaohongshu --profile-id "Profile 2" --images "C:\a.jpg,C:\b.jpg" --title "标题" --body "文案"` |
| `x` | Ego 浏览器 | draft（草稿） | `node runtime/run.mjs --platform x --profile-id "Profile 2" --body "Post text" --images "C:\a.png" --topics "AI,Dev"` |
| `youtube` | Ego 浏览器 | draft（草稿） | `node runtime/run.mjs --platform youtube --profile-id "Profile 2" --video "C:\abs\video.mp4" --title "标题" --body "描述"` |
| `fanqie_short` | Ego 浏览器 | submit（省略 `--submit` 则为草稿） | `node runtime/run.mjs --platform fanqie_short --profile-id "Profile 2" --title "书名" --body-file "C:\abs\body.md" --cover "C:\abs\cover.png"` |
| `ximalaya_audio` | Ego 浏览器 | submit（省略 `--submit` 则为草稿） | `node runtime/run.mjs --platform ximalaya_audio --profile-id "Profile 2" --album-id "123" --title "标题" --mp3 "C:\abs\a.mp3" --intro-file "C:\abs\intro.txt"` |
| `kdp_ebook` | Ego 浏览器 | submit（省略 `--submit` 则为草稿） | `node runtime/run.mjs --platform kdp_ebook --profile-id "Profile 2" --epub "C:\abs\book.epub" --cover "C:\abs\cover.jpg" --title "Title"` |
| `gmail` | Ego 浏览器 | draft（草稿） | `node runtime/run.mjs --platform gmail --profile-id "Profile 2" --to "a@example.com" --subject "Subject" --body-file "C:\abs\body.txt" --attachments "C:\abs\deck.pdf"` |
| `wechat_mp` | 公众号官方 API（Node）+ 可选 Ego 原创声明 | draft（草稿，默认开启留言） | `node runtime/run.mjs --platform wechat_mp --api-env "C:\abs\wechat_mp.env" --profile-id "Profile 2" --title "标题" --html-file "C:\abs\article.html" --cover "C:\abs\cover.jpg"` |

字段说明见 [`platforms/`](platforms/)，运行示例见 [`runtime/README.md`](runtime/README.md)。

## 环境要求

- Node.js 20+（零外部 npm 依赖；微信公众号走白名单主机时，远端也需要 `node`）
- 本机 `ego-browser`（Ego Lite）用于浏览器类发布与登录态检索（无头 Linux 节点可直接运行公开检索与 `wechat_mp`，浏览器类任务可派发至具备本地 Ego Lite 的桌面节点）
- 微信公众号：`api-env` 中配置 `WECHAT_MP_APPID` / `WECHAT_MP_APPSECRET`；IP 白名单场景可选用 SSH egress（`WECHAT_MP_EGRESS` / `WECHAT_MP_EGRESS_SSH` / `--ssh-key`）

## 测试

```bash
npm test
```

## 硬性规则

- `reach/` 严格只读，绝不执行发帖/点赞/评论，绝不绕过登录或验证码
- 未经本轮明确授权、且平台未允许 `submit` 时，不得点击最终发布
- 浏览器 `taskSpace` 必须使用给定的 `profileId`，UI 操作之间使用拟人随机停顿
- 媒体文件只接受绝对路径
- 不要把 token / cookie 写进 skill 树

## License

MIT

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=wllzhang/creator-publish&type=Date)](https://www.star-history.com/#wllzhang/creator-publish&Date)
