# weixin_channels

```yaml
id: weixin_channels
capabilities: [video_mp4, image_carousel]
via: ego
default_mode: ready
allowed_modes: [ready, draft, submit]
```

## inputs（video_mp4）

| field | required | notes |
|---|---|---|
| profileId | yes | ego profile |
| video | conditional | absolute path to **usable** mp4（视频模式必填；与 `images` 二选一） |
| images | conditional | comma-separated absolute image paths（原生图文模式 `finderNewLifeCreate`，1–18 张，走 `waitForFileChooser` + `.ant-upload-drag-container`） |
| title | yes | short title（视频模式 ≤16 字；图文模式独立标题 ≤22 字） |
| music | no | 图文模式背景音乐（`none` 选「不添加音乐」避免系统随机乱配，或传纯音乐搜索词并点击行右侧「选择」） |
| cover / cover-vertical / cover-horizontal | no | 自定义封面（支持「个人主页卡片 3:4」+「分享卡片 4:3」双槽位；单传 `--cover` 按图片宽高自动匹配） |
| body | no | description（未传则回退为 `title`） |
| topics | no | topic/hashtag list（优先点选 `#话题` 下拉热词；无下拉时敲空格 `Space` 生成真实可点击蓝色 `<span class="hl topic">` 标签） |
| hotspot / activity | no | optional explicit topic/activity match keyword(s); defaults to auto-derived keywords from `topics` + `title` |
| ai-generated | no | boolean flag（默认 `false`；传 `--ai-generated` 时在 `wujie-shadow`「视频标注」选择 `含AI生成内容` → `WXCH_AI_DECLARED`，并在 `mode=ready` 重开草稿后自动补填） |
| no-original | no | boolean flag（默认声明原创：勾选「声明原创」并在「原创权益」弹窗点击「声明原创」→ `WXCH_ORIGINAL_DECLARED`；传 `--no-original` 跳过） |
| schedule-time | no | 定时发表时间（如 `"2026-12-02 11:00"`）；`mode=ready` 下先保草稿再从草稿箱重开编辑页并补填「定时发表 → 定时」日期时间 |
| no-auto-hotspot / shot-dir | no | disable auto recommended-topic / activity matching or set screenshot directory |

## notes

- Page mounts inside **`wujie-app` shadowRoot** and/or **iframe**; adapter traverses `document`, iframes, and `wujie-app.shadowRoot` uniformly, falling back to `waitForFileChooser` + mouse click when `input[type="file"]` lives inside shadowRoot.
- When typing `#话题` + keyword, adapter selects a matching topic suggestion popover item if present, or falls back to **`Space`** to convert `#word` into `<span class="hl topic" data-type="topic">`. When `autoHotspot` is enabled (`<5` topics), it also tops up matching recommended topic chips and associates matching `活动` items if visible.
- Draft path clicks the enabled `<button>`「保存草稿」(not the popover wrapper). Success: page shows **已保存** / `WEIXIN_CHANNELS_DRAFT_DONE`.
- Check **草稿箱** at `https://channels.weixin.qq.com/platform/post/draftListManager`.

## success_when

- draft: video uploaded + short title/body/topics filled + **保存草稿** → `已保存`
- submit: only with explicit `--mode submit` / authorization (clicks 发表)

## run

```text
node runtime/run.mjs --platform weixin_channels --profile-id <id> --video C:/abs/视频.mp4 --title "短标题" --body "..." --topics "话题1,话题2"
```
