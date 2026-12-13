# bilibili

```yaml
id: bilibili
capabilities: [video_mp4]
via: ego
default_mode: ready
allowed_modes: [ready, draft, submit]
```

## inputs（video_mp4）

| field | required | notes |
|---|---|---|
| profileId | yes | ego profile |
| video | yes | absolute path to mp4 |
| title | yes | title |
| topics | no | tags（最多 10 个；开启自动关联热点且传入超过 8 个时保留 2 槽位给实时「推荐标签」） |
| cover / cover-horizontal | no | cover image（对应新版「封面制作」4:3 首页推荐封面 + 16:9 个人空间封面双槽位；B站无内置 0 帧自动检测，未传时用 ffmpeg 提取视频第 0 帧上传并核验渲染） |
| partition / category | no | B站分区（未显式传参时按标题与标签智能推断，支持 `动物`/`动画`/`汽车`/`人工智能`/`科技数码`/`知识`） |
| ai-generated | no | boolean flag（默认 `false`；传 `--ai-generated` 时在「创作声明」选择 `含AI生成内容` → `BILIBILI_AI_DECLARED`） |
| hotspot / activity | no | optional explicit topic/activity search keyword(s); defaults to auto-derived keywords from `topics` + `title` |
| upload-timeout-ms | no | optional base upload timeout in ms (default `600000`, auto-renewed up to `1800000` while upload progress advances; also captures `BILIBILI_UPLOAD_TIMEOUT_MS` into `job.json`) |
| no-auto-hotspot / shot-dir | no | disable auto `推荐标签` / `参与话题` association or set screenshot directory |

## behavior

- Verifies real login session via `api.bilibili.com/x/web-interface/nav` (`credentials: "include"`) before uploading to prevent wasted uploads on expired "fake logged-in" sessions.
- When two distinct covers (`--cover` 4:3 and `--cover-horizontal` 16:9) are supplied, verifies `#editor_4_3`/`#editor_16_9` parent `active` class tokens and clicks **「不同步」** on the sync prompt so 4:3 never overwrites 16:9.
- Explicitly verifies/selects **类型「自制」** (classic radio or 2026 `更多设置 → 内容为自制：未经作者允许，禁止转载`).
- Clears stale `.label-item-v2-container` tags before inserting `topics`, and verifies each tag chip after `Enter` (with humanized retry).
- By default (`autoHotspot`), adds up to 3 relevant `推荐标签` pills into remaining slots and associates `参与话题` (`活动`) via matching pills or `搜索更多话题`.
- In `mode=ready` (default), saves draft first, navigates to `?group=draft`, hovers the draft row to reveal `<a class="bcc-cmadc-btn edit">`, and reopens the draft edit tab in-place (handing it to the user before「立即投稿」).

## success_when

- draft: clicked save-draft and draft confirmed (`BILIBILI_DRAFT_SAVED` / `BILIBILI_DRAFT_DONE`)

## run

1. `node runtime/write_job.mjs --platform bilibili --profile-id <id> --video ... --title ...`
2. Ego: `runtime/social/bilibili_draft.mjs`

