# 视频正片拆解、转写与下载联动指南（`reach/` × `captae` MCP）

`reach/cli.mjs` 擅长**搜索、热榜、结构化互动指标、评论区与公开字幕**；当调研需要**看懂视频正片画面/转场、补齐无平台字幕视频的语音转写（ASR）、或将参考视频下载到本地媒体库**时，若当前 Agent 会话已接入本地 **`captae` MCP**，可直接按本指南联动使用，避免手工拼装 `yt-dlp`、`ffmpeg` 与 `faster-whisper`。

---

## 1. 职责分工矩阵（互补而非替代）

| 维度 | `node reach/cli.mjs` | `captae` MCP（本机桌面可选） | 本机桌面微信 + `cua-driver` |
|---|---|---|---|
| 搜索 / 热门榜单 | ✅ 主力（YouTube / B站 / 抖音 / 小红书 / X） | ❌ 不负责搜索发现 | 仅作者主页浏览 |
| 互动指标 / 评论区 | ✅ 主力（点赞/收藏/转发/热评） | ❌ 不抓评论区 | ✅ 视频号主页/详情 |
| 视频下载（1500+ 站点 / M3U8） | ❌ 严格只读不落盘媒体 | ✅ 主力（`captae.download`） | ❌ |
| 看片拆解（关键帧 + 带时间戳转写） | ❌ 仅文本/元数据 | ✅ 主力（`captae.share_video`） | ✅ 仅微信视频号正片 |
| 语音转写 / 字幕兜底 | 仅官方字幕轨道（YT 公开 / B站 Ego） | ✅ 主力（`captae.subtitle`：`auto` 优先原字幕，缺失本地 `faster-whisper`） | 靠截帧读烧录字幕 |
| 跨历史参考库按台词检索 | ❌ | ✅ 主力（`library_query` / `search_cues` / `get_cues`） | ❌ |

> **微信视频号（`weixin_channels`）边界**：`https://weixin.qq.com/sph/<id>` 的公开 Web 预览页播放受扫码限制，`captae` 无法直接从该短链拉取正片流；微信视频号仍严格遵循 [`weixin-channels-desktop.md`](weixin-channels-desktop.md) 两段式方案（`reach/cli.mjs read` 拿元数据 + 本机桌面微信 + `cua-driver` 只读看片）。仅当用户本地已有视频文件时，可传 `path` 给 `captae.share_video` 拆解。

---

## 2. 前置条件与降级策略

1. **检查会话内工具可见性**：`captae` 由宿主按用户设置动态暴露 MCP 工具（用户关闭的工具不会出现）。调用前直接确认当前会话是否存在 `captae` 的 `share_video` / `download` / `subtitle` / `library_query` / `search_cues` / `get_cues` 工具。
2. **无头 Linux / 未安装 Captae 的节点**：
   - 元数据、公开搜索与公开字幕继续直接跑 `node reach/cli.mjs ...`；
   - 若确实需要看片抽帧、无字幕 ASR 或下载原片，通过跨节点委托（如 T3 Code `delegate_task`）派给已启用 `captae` MCP 的桌面节点，不要硬写临时爬虫或绕过站点风控。

---

## 3. 四条标准只读联动工作流

### 工作流 A · 单条视频深度拆解（最常用）

适用于抖音（含 `v.douyin.com` 短链）、B 站、YouTube、小红书、X 等任意公开视频链接：

1. **先查本地媒体库去重**：
   调用 `captae.library_query({ q: "<关键词或标题>", type: "video" })`，若已存在直接复用返回的 `asset_id`，无需重复下载。
2. **双路采集（元数据/评论 + 正片画面/口播）**：
   - **互动数据与评论**：按需调用 `node reach/cli.mjs read "<url>"` 与 `node reach/cli.mjs <channel> comments "<url>"`（拿播放/赞评藏与受众反馈）。
   - **正片理解（一步到位）**：调用 `captae.share_video({ url: "<url>" })`（或已入库时传 `asset_id`，需要更密抽帧时传 `max_frames: 12..20`）。一次返回：
     - 规范链接、来源平台、作者、时长与简介；
     - 完整带时间戳文字稿（若无语音会明确标注）；
     - 6～20 张按时间顺序排列的关键帧 JPG，供多模态直接审阅钩子、转场、构图与屏幕文字。
3. **抖音短链/风控场景优势**：当 `douyin.read` 在无本地 Ego 或遭遇滑块风控时，`captae.share_video` / `captae.download` 仍可直接离线拉取视频本体、关键帧与口播转写（但评论区与搜索列表仍需本地 Ego）。

### 工作流 B · 平台无字幕或登录受限时的字幕兜底

当 `node reach/cli.mjs youtube subtitle` 返回 `NOT_FOUND`、`bilibili subtitle` 返回 `NEED_LOCAL_EGO` / 无 CC 字幕，或抖音/小红书/X 无官方字幕接口时：

1. 若未入库，先调 `captae.download({ url: "<url>" })` 获取 `asset_id`（仅需听写口播且无需画面时可传 `audio_only: true` 提速）。
2. 调用 `captae.subtitle({ asset_id, source: "auto", format: "srt" })`：优先拉取站点自有字幕，缺失时自动调用本机 `faster-whisper` 转写并写入 Captae 检索库。
3. 调用 `captae.get_cues({ asset_id })` 读取完整时间轴逐句台词（含 `start` / `end` 秒数）。

### 工作流 C · 跨历史调研库按台词反查素材

做同类选题或复用过往竞品拆解前，无需重新上网抓取：

1. 用 `captae.library_query({ q, source, days, type: "video" })` 按标题/描述/标签/来源检索已沉淀视频。
2. 用 `captae.search_cues({ q: "<台词关键词>", limit: 10, per: 3 })` 在所有已生成字幕的库内视频中精准反查提及该观点的时间点。
3. 命中后调 `captae.get_cues({ asset_id })` 拉完整上下文，或用 `captae.share_video({ asset_id })` 复看关键帧。

### 工作流 D · 合集挑选与长视频区间下载

- **合集 / 播放列表 / 多视频帖子**：首次调用 `captae.download({ url })` 不传 `items`，Captae 会返回 `status=choose` 及 `entries` 列表；确认目标条目后再传 `items: ["<entry_id>"]`（避免误下整张列表）。
- **长视频局部核验**：调用 `captae.download({ url, start: "1:30", end: "3:00" })` 仅拉取目标片段，节省带宽与本地存储。

---

## 4. 安全与只读卫生边界

1. **权属与零绕过**：仅下载、转写与分析用户有权使用的内容；严禁利用外部工具尝试破解付费墙、导出浏览器 Cookie 或绕过验证码/扫码限制。
2. **只读研究原则**：在 `reach/` 调研阶段仅使用查询与拉取能力（`library_query` / `search_cues` / `get_cues` / `share_video` / `download` / `subtitle`），不擅自调用 `convert` / `trim` / `concat` 或覆写用户已有文件（`overwrite` 默认保持 `false`）。
3. **禁止污染技能树**：`captae.download` 省略 `output_dir` 时会按类型写入 Captae 默认媒体库；如需显式指定 `output_dir`，只能指向用户工作区或系统临时目录，**严禁写入 `creator-publish` 技能目录**。
