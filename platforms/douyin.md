# douyin

```yaml
id: douyin
capabilities: [video_mp4, image_carousel]
via: ego
default_mode: ready
allowed_modes: [ready, draft]
```

## inputs（video_mp4）

| field | required | notes |
|---|---|---|
| replace-stash | no | Explicitly allow discarding an existing suspended draft on the first upload attempt. Retries preserve the stash. |
| profileId | yes | ego profile |
| video | conditional | absolute path to mp4（视频模式必填；与 `images` 二选一） |
| images | conditional | comma-separated absolute image paths（原生图文模式 `upload?default-tab=3`，最多 18 张，禁 `.gif`） |
| title | yes | title（视频上限 30 字、图文上限 20 字，emoji 计 2 字，超出自动保护） |
| cover / cover-vertical / cover-horizontal | no | 自定义封面（支持「竖封面3:4」+「横封面4:3」双槽位，自动适配竖屏联合双 Tab 与横屏独立单槽弹窗及「直接编辑」提示） |
| allow-download | no | boolean flag（`true`/`false`，设置「发布设置 → 保存权限」允许或不允许下载） |
| music | no | 图文模式背景音乐搜索词（打开右侧配乐抽屉搜纯音乐并点击「使用」） |
| topics | no | topic/hashtag list（抖音单条最多支持 5 个 `#话题`，超出会自动截断前 5 个以避免编辑器粘连） |
| body | no | optional description placed before topics |
| hotspot / activity | no | optional explicit hotspot / official activity keyword(s); defaults to auto-derived keywords from `topics` + `title` |
| ai-generated | no | boolean flag（默认 `false`；传 `--ai-generated` 时在「自主声明」选择 `内容由AI生成` 并确认 → `DOUYIN_AI_DECLARED`） |
| no-auto-hotspot / shot-dir | no | disable automatic hotspot/topic/activity matching (`--no-auto-hotspot`) or set screenshot directory (`--shot-dir`) |

## notes

- Draft path clicks **「暂存离开」**（never「发布」）and confirms any leave/save prompt; merely stopping on `/content/publish` before closing `taskSpace` does NOT persist the draft.
- By default (`autoHotspot`), picks live `#添加话题` dropdown suggestions (handles both `#词条` and `# 词条` spacing), tops up `<5` topics from matching `推荐` chips, and probes **申请关联热点 / 关联热点** & **官方活动** using `deriveHotspotKeywords(job)`.
- Douyin stores the suspended draft in **「作品发布 → 发布视频」**（`https://creator.douyin.com/creator-micro/content/upload`）top banner：**`你还有上次未发布的视频，是否继续编辑？ → 继续编辑`**（not in `内容管理 → 作品`）.

## success_when

- draft: uploaded + title/topics(≤5) filled + clicked **暂存离开** → `/content/upload` shows resume banner (`DOUYIN_DRAFT_SAVED` / `DOUYIN_STAGED_STOP_BEFORE_PUBLISH`)

## run

1. `node runtime/write_job.mjs --platform douyin --profile-id <id> --video ... --title ... [--body ...] --topics a,b`
2. Ego: `runtime/social/douyin_draft.mjs`

