# creator-publish

[中文文档](README.zh-CN.md)
[![skills.sh installs](https://skills.sh/b/wllzhang/creator-publish)](https://skills.sh/wllzhang/creator-publish)

Unified multi-platform creator **research** (strictly read-only via `reach/`) and **publishing** (draft-first via `runtime/`) skill for AI agents.

- **Part A (`node reach/cli.mjs`)**: Strictly read-only research across 13 channels (Web with optional self-hosted SearXNG + DuckDuckGo + Jina, GitHub, YouTube, Bilibili, V2EX, Reddit, WeChat, WeChat Channels, Xiaohongshu, X, Zhihu, Douyin, Xueqiu), plus an optional `captae` MCP video download/ASR/keyframe workflow ([`reach/docs/video-captae.md`](reach/docs/video-captae.md)) and a desktop WeChat + `cua-driver` read-only inspection guide ([`reach/docs/weixin-channels-desktop.md`](reach/docs/weixin-channels-desktop.md)) for WeChat Channels video playback and profile browsing.
- **Part B (`node runtime/run.mjs`)**: Draft-first multi-platform publishing. Pass `profileId` + `platform` + explicit field values or absolute file paths. No content directories, no account roster, no content authoring.

## Install

```bash
npx skills add wllzhang/creator-publish
```

Or with Skills Manager:

```bash
skills-manager-cli skills install wllzhang/creator-publish
skills-manager-cli skills deploy creator-publish --agent antigravity
```

## Part A: Read-Only Research (`reach/cli.mjs`)

```bash
node reach/cli.mjs channels
node reach/cli.mjs doctor
node reach/cli.mjs web search "tailscale magicdns" --limit 3
node reach/cli.mjs read "https://github.com/octocat/Hello-World"
node reach/cli.mjs xiaohongshu search "Agent workflow" --limit 10 --profile-id "Profile 2"
```

- **Optional SearXNG**: Configure `SEARXNG_URL` (e.g. `http://127.0.0.1:8080/search?format=json`) or run `node reach/cli.mjs config set searxng_url <url>` to prioritize a self-hosted SearXNG instance for `web search` (set `SEARXNG_URL=off` to disable); otherwise falls back to DuckDuckGo HTML and local Ego.
- **Headless Linux nodes**: Public channels work natively; Ego-only channels return structured error code `NEED_LOCAL_EGO` with a hint to delegate to a desktop node with local Ego Lite (optionally set `EGO_DELEGATE_NODE`).
- See [`reach/docs/channels.md`](reach/docs/channels.md) for the full channel matrix.

## Part B: Unified Publishing Entry (`runtime/run.mjs`)

```bash
node runtime/run.mjs --platform <id> ...
```

| Platform | Via | Default mode | Example |
|---|---|---|---|
| `douyin` | Ego browser | draft | `node runtime/run.mjs --platform douyin --profile-id "Profile 2" --video "C:\abs\video.mp4" --title "Title" --topics "a,b"` |
| `bilibili` | Ego browser | draft | `node runtime/run.mjs --platform bilibili --profile-id "Profile 2" --video "C:\abs\video.mp4" --title "Title" --topics "a,b"` |
| `weixin_channels` | Ego browser | draft | `node runtime/run.mjs --platform weixin_channels --profile-id "Profile 2" --video "C:\abs\video.mp4" --title "Short title" --body "Caption"` |
| `xiaohongshu` | Ego browser | draft | `node runtime/run.mjs --platform xiaohongshu --profile-id "Profile 2" --images "C:\a.jpg,C:\b.jpg" --title "Title" --body "Caption"` |
| `x` | Ego browser | draft | `node runtime/run.mjs --platform x --profile-id "Profile 2" --body "Post text" --images "C:\a.png" --topics "AI,Dev"` |
| `youtube` | Ego browser | draft | `node runtime/run.mjs --platform youtube --profile-id "Profile 2" --video "C:\abs\video.mp4" --title "Title" --body "Desc"` |
| `fanqie_short` | Ego browser | submit (omit `--submit` for draft) | `node runtime/run.mjs --platform fanqie_short --profile-id "Profile 2" --title "Book" --body-file "C:\abs\body.md" --cover "C:\abs\cover.png"` |
| `ximalaya_audio` | Ego browser | submit (omit `--submit` for draft) | `node runtime/run.mjs --platform ximalaya_audio --profile-id "Profile 2" --album-id "123" --title "Title" --mp3 "C:\abs\a.mp3" --intro-file "C:\abs\intro.txt"` |
| `kdp_ebook` | Ego browser | submit (omit `--submit` for draft) | `node runtime/run.mjs --platform kdp_ebook --profile-id "Profile 2" --epub "C:\abs\book.epub" --cover "C:\abs\cover.jpg" --title "Title"` |
| `gmail` | Ego browser | draft | `node runtime/run.mjs --platform gmail --profile-id "Profile 2" --to "a@example.com" --subject "Subject" --body-file "C:\abs\body.txt" --attachments "C:\abs\deck.pdf"` |
| `wechat_mp` | Official API (Node) + optional Ego | draft | `node runtime/run.mjs --platform wechat_mp --api-env "C:\abs\wechat_mp.env" --profile-id "Profile 2" --title "Title" --html-file "C:\abs\article.html" --cover "C:\abs\cover.jpg"` |

See [`platforms/`](platforms/) for required fields and [`runtime/README.md`](runtime/README.md) for examples.

## Requirements

- Node.js 20+ (zero external npm dependencies; WeChat remote egress also needs `node` on the whitelist host)
- Local `ego-browser` (Ego Lite) for browser-based publishing and authenticated research channels (on headless Linux nodes, run public research and `wechat_mp` locally, or delegate browser tasks to a desktop node with local Ego Lite)
- WeChat MP: `api-env` with `WECHAT_MP_APPID` / `WECHAT_MP_APPSECRET`; optional SSH egress when IP allowlist is used (`WECHAT_MP_EGRESS` / `WECHAT_MP_EGRESS_SSH` / `--ssh-key`)

## Tests

```bash
npm test
```

## Hard rules

- `reach/` is strictly read-only — never mutates remote state or bypasses login/CAPTCHA gates
- Do not click final publish unless explicitly authorized for this turn and the platform allows `submit`
- Browser `taskSpace` must use the given `profileId` with human-like random pacing
- Absolute paths only for media
- Never commit tokens or cookies into the skill tree

## License

MIT

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=wllzhang/creator-publish&type=Date)](https://www.star-history.com/#wllzhang/creator-publish&Date)
