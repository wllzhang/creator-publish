---
name: creator-publish
description: >-
  Unified multi-platform creator research and publishing skill. Part A (reach/cli.mjs):
  strictly read-only research across Web (optional SearXNG + DuckDuckGo + direct/Jina),
  GitHub, YouTube, Bilibili, V2EX, Reddit, WeChat, WeChat Channels (weixin.qq.com/sph/*
  metadata + local desktop WeChat read-only inspection playbook), Xiaohongshu, X, Zhihu,
  Douyin, and Xueqiu using public-first backends or local Ego Lite sessions, plus optional
  local Captae MCP linkage for video download, ASR/subtitles, and keyframe inspection. Part B (runtime/run.mjs):
  draft-first multi-platform publishing with explicit profileId + platform + field values
  or absolute file paths (no content directories, no account roster, no content authoring).
---

# creator-publish

One unified skill with two strictly separated pipelines:
- **Part A (`node reach/cli.mjs ...`)**: Strictly read-only research & retrieval. Never mutates state.
- **Part B (`node runtime/run.mjs ...`)**: Draft-first multi-platform publishing. No content directories; every input is a parameter value or an absolute file path.

No cross-machine bridge is used. Nodes run natively:
- **Desktop with local Ego Lite**: Supports both public-first and authenticated Ego channels for research and publishing.
- **Headless Linux nodes**: Run public research channels (including optional self-hosted SearXNG) and API-based `wechat_mp` directly. For Ego-only research or browser publishing, delegate to a desktop node with local Ego Lite (e.g., via T3 Code `delegate_task`).

---

## Part A: Strictly Read-Only Research (`reach/`)

**Read-only guarantee:** Never post, comment, like, follow, edit drafts, export cookies, or bypass login/CAPTCHA gates.

### Commands

```bash
# Auto-route by URL
node reach/cli.mjs read "<url>" [--profile-id "<id>"] [--compact]

# Explicit channel + action
node reach/cli.mjs <channel> <action> [args...] [--limit 10] [--profile-id "<id>"] [--via <backend>] [--timeout 60] [--compact]

# Discovery, configuration & diagnostics
node reach/cli.mjs channels
node reach/cli.mjs profiles
node reach/cli.mjs config show
node reach/cli.mjs config set default_profile "<profileId>"
node reach/cli.mjs config set-channel <channel> "<profileId>"
node reach/cli.mjs doctor
node reach/cli.mjs check [channel]
```

### Routing & Search Backends

1. **Optional SearXNG (`web search`)**: Set `SEARXNG_URL` env (e.g. `http://127.0.0.1:8080/search?format=json`) or run `node reach/cli.mjs config set searxng_url <url>` to prioritize a self-hosted SearXNG instance (`SEARXNG_URL=off` disables it), falling back to DuckDuckGo HTML and local Ego.
2. **Public-first channels**: `web`, `github`, `v2ex`, `youtube`, `bilibili` (`hot`/`read`/`search`), `wechat` (direct article), `weixin_channels` (`weixin.qq.com/sph/*` preview metadata & stats), and `reddit` try zero-browser public endpoints first and work directly on both desktop and headless Linux nodes.
3. **Local Ego authenticated channels**: `xiaohongshu`, `x`, `zhihu`, `douyin`, `xueqiu`, `bilibili` (`subtitle`/`comments`), and JS-rendered `web`/`wechat`/`weixin_channels` run inside an isolated, short-lived Agent `TaskSpace` under local `ego-browser` and close cleanly in `finally` without touching user tabs.
4. **WeChat Channels (`weixin_channels`) two-stage inspection**: `node reach/cli.mjs read "https://weixin.qq.com/sph/<id>"` extracts structured metadata (author, full caption, date, location, cover/avatar URLs, and 4-way stats: likes/shares/favorites/comments) via the public preview page (falling back to Ego). Because Web preview playback is gated behind a WeChat QR modal (never bypass it), whenever you need to watch the actual video frames/subtitles or inspect the author's full profile feed, follow [`reach/docs/weixin-channels-desktop.md`](reach/docs/weixin-channels-desktop.md) using the user's logged-in desktop WeChat client + `cua-driver` (check `optional_tools.cua_driver` in `doctor`, or delegate from headless nodes to a desktop node).
5. **Video deep inspection via optional `captae` MCP (`reach/docs/video-captae.md`)**: When the current Agent session exposes `captae` MCP tools (`download`, `share_video`, `subtitle`, `library_query`, `search_cues`, `get_cues`), pair `reach/cli.mjs` (search, stats, comments) with `captae` whenever you need actual video frames, local `faster-whisper` ASR/subtitles, or downloaded media across Douyin (including `v.douyin.com` short links), Bilibili, YouTube, Xiaohongshu, X, and 1500+ sites. Always check `captae.library_query` first to reuse existing library items, use `captae.share_video` for one-shot transcript + keyframes, and use `captae.subtitle` + `captae.get_cues` when platform captions are missing or login-gated. WeChat Channels (`weixin.qq.com/sph/*`) still uses desktop WeChat + `cua-driver` because Web preview playback is QR-gated.
6. **Headless node behavior (`NEED_LOCAL_EGO`)**: On a node without local `ego-browser`, calling an Ego-only channel returns structured error code `NEED_LOCAL_EGO` with a hint to delegate to a desktop node with local Ego Lite (optionally set `EGO_DELEGATE_NODE`). Pass `--allow-fallback` or `--via <fallback>` only when you intentionally accept degraded public snippets (`meta.access.degraded: true`, `completeness_verified: false`).
7. **Profile precedence**: `--profile-id` > `channel_profiles[channel]` > `default_profile` (in `~/.ego-reach/config.json`) > Ego default.

### Research Safety Rules

- **Circuit breakers on `FINAL_CODES`** (`NEED_LOGIN`, `NEED_LOCAL_EGO`, `PLATFORM_BLOCKED`, `RATE_LIMITED`, `BUSY`, `NOT_FOUND`, `BAD_INPUT`): Stop immediately and report the structured `error.hint`. Never loop-retry, never swap profiles automatically, and never attempt CAPTCHA/slider bypass.
- **Throttling**: Local Ego concurrency is bounded (`<= 2` per site, `<= 4` total, `>= 10s` between searches on the same site); `RATE_LIMITED` enforces a 1-hour channel cooldown.
- **Hygiene**: Runtime config/state/locks live in `~/.ego-reach/`; never write temp files inside the skill directory.

---

## Part B: Ready-First / Draft-Backed Multi-Platform Publishing (`runtime/`)

**No content directories.** Every input is a parameter value or an absolute file path.

### Call shape

```text
node runtime/run.mjs --platform <id> [profileId + platform fields] [--mode ready|draft|submit] [--space-name <name>] [--human-preset default|careful]
node runtime/run.mjs --preflight --platform <id> [--platforms a,b,c] [--title ...] [--video <abs> | --images <a,b>] [--schedule-time "YYYY-MM-DD HH:mm"]
node runtime/run.mjs --audit-fingerprint --profile-id "<id>" [--online] [--result-file <path>]
```

| Common | Meaning |
|---|---|
| `profileId` | Ego profile id (required for browser platforms; optional for `wechat_mp` original-declaration step) |
| `platform` | see [`platforms/`](platforms/) |
| `mode` | `ready` (default for social & `wechat_mp`): platforms with a real draft box save draft FIRST then reopen the draft edit tab and keep it open; platforms without a multi-draft box (`douyin`) stay directly on the filled publish tab without clicking stash-leave. `draft` = save draft / stash and close tab (unless `--keep-open`). `submit` = confirm (blocked on ready/draft-only platforms) |
| `space-name` / `space-id` | Share one Ego `TaskSpace` across multiple platforms or episodes (multi-tab batching; earlier kept tabs are adopted & preserved) |
| `human-preset` | Behavioral humanization speed preset (`default` \| `careful`) implementing Fitts' Law Bezier mouse strokes, whole-notch wheel scrolling, and CHI 2018 keystroke timing |
| `audit-fingerprint` / `allow-fingerprint-risk` | `--audit-fingerprint [--online]` runs static + live Ego fingerprint & `isTrusted` audit. Every publish run runs a pre-flight fingerprint probe, blocks on `CRITICAL` (unless `--allow-fingerprint-risk`), and emits `CREATOR_PUBLISH_REPORT=<json>` with all findings & behavioral fallbacks |
| `hotspot` / `activity` / `no-auto-hotspot` | Social platforms auto-associate platform hotspot/trending suggestions/activities from `topics` + `title`; pass `--hotspot`/`--activity` to override or `--no-auto-hotspot` to disable |
| `ai-generated` | Social platforms (`douyin` / `xiaohongshu` / `weixin_channels` / `bilibili` / `youtube`): pass `--ai-generated` to select AI-content disclosure (default `false`); `kdp_ebook` uses `yes` \| `no` |
| `preflight` / `dry-run` | Zero-browser pre-flight validation: checks platform weighted title limits, strict schedule windows/steps, rotation-aware `ffprobe` metadata, 5-point `cropdetect` black-bar mismatch (use `--allow-black-bars` to override), and codec compatibility warnings |
| `allow-download` / `music` / `x-studio` | Optional social extras: Douyin save permission (`--allow-download true\|false`), Douyin/WeChat Channels image-mode BGM (`--music <query\|none>`), X Media Studio video mode (`--x-studio`, auto-enabled when `--video` is paired with `--cover` or `--schedule-time`) |
| `shot-dir` / `result-file` | Optional directory for proof screenshots / JSON path for structured `CREATOR_PUBLISH_REPORT` |
| `keep-open` | Automatically `true` in `ready` mode; optional in `draft` mode to keep the tab open |

Fields per platform: [`platforms/`](platforms/). Summary:

| platform | fields |
|---|---|
| `douyin` | `video` OR `images` (≤18, native graphic mode), `title` (≤30 video / ≤20 image, emoji=2), optional `topics`, `cover`/`cover-vertical`/`cover-horizontal`, `body`, `music`, `allow-download`, `ai-generated` |
| `bilibili` | `video`, `title`, optional `topics`, `cover`/`cover-horizontal`, `body`, `partition`, `ai-generated` |
| `weixin_channels` | `video` OR `images` (≤18, `finderNewLifeCreate`), `title` (≤16 short / ≤22 image), optional `topics`, `cover`/`cover-vertical`/`cover-horizontal`, `body`, `music`, `ai-generated` |
| `xiaohongshu` | `images` (≤18) OR `video` (+ optional `cover` + `cover-crop`), `title` (weighted ≤20), optional `body`/`body-file`, `topics`, `ai-generated` |
| `x` | `body`/`body-file` or `title`, optional `images` (≤4) OR `video` (auto Media Studio with `--x-studio` / `--cover` / `--schedule-time`), `topics` (`ready`/`draft` only) |
| `youtube` | `video`, `title`, optional `body`/`body-file`, `topics`, `cover`, `ai-generated` (`draft` only) |
| `wechat_mp` | `api-env`, `title`, `html`/`html-file`, `cover`, optional `body-images`, `profile-id` (optional Ego original declaration & comment check), `no-original`, `no-comment`, `only-fans-comment`; default `need_open_comment=1`; egress resolves via `--egress` / env / `api-env` (`WECHAT_MP_EGRESS_IP`), bypassing VPN |
| `fanqie_short` | `title`, `body`/`body-file`, optional `cover`, `category`, `trial` (default `75`) |
| `ximalaya_audio` | `album-id`, `title`, `mp3`, `intro`/`intro-file`, optional `cover`, `lrc`, `result-file` |
| `kdp_ebook` | `epub`, `cover`, `title`, optional metadata flags, `ai-generated`, `result-file` |
| `gmail` | `to`, `subject`, `body`/`body-file`, optional `attachments`, `account-index`, `result-file` (default `draft`) |

### Publishing Flow

1. Collect `platform` + explicit fields/files (+ `profileId` when Ego)
2. Run `node runtime/run.mjs --platform <id> ...` (on headless nodes, only `wechat_mp` runs locally; delegate browser platforms to a desktop node with local Ego Lite)
3. Report structured result (platform / mode / status / paths)

---

## Layout

| Path | Role |
|---|---|
| [`reach/cli.mjs`](reach/cli.mjs) | **Strictly read-only research CLI** (`channels/`, `lib/`, `ego/`, `docs/`, `tests/`) |
| [`runtime/run.mjs`](runtime/run.mjs) | **Unified publishing entry** for all platforms |
| [`runtime/`](runtime/) | Ego / WeChat publishing adapters (invoked by `run.mjs`) |
| [`platforms/`](platforms/) | Publishing capability + required inputs per platform |

## Hard Safety Boundaries

- **Read vs Write isolation**: `reach/` is strictly read-only and never invokes publishing code; `runtime/` handles publishing only.
- **Ready/Draft-first gate**: Social platforms (`douyin`, `bilibili`, `weixin_channels`, `xiaohongshu`, `x`, `youtube`, `wechat_mp`) default to `ready` (stop before final publish and hand open edit/publish tabs to user). Never click final publish unless explicitly authorized in this turn and the platform allows `submit`.
- **Fingerprint proactive reporting**: Every publish run emits `CREATOR_PUBLISH_REPORT=<json>`. Callers/Agents MUST proactively surface all `fingerprintAudit.findings` and `behavioralFallbacks` to the user — never swallow fingerprint warnings silently.
- **Profile integrity**: Every Ego `taskSpace` must use the explicitly passed `profileId`, CloakBrowser-grade humanized interactions (`human_ego.mjs`), zero DOM upload-id mutation, and `handOff()` on login/CAPTCHA.
- **Absolute paths**: Media uploads and proof screenshots accept absolute paths only.
- **WeChat MP egress**: Pass `--ssh-key` (or set `WECHAT_MP_SSH_KEY` / configure `~/.ssh/config`) when using an allowlisted SSH egress host; set `SSH_HTTP_PROXY` if SSH must tunnel through an HTTP CONNECT proxy.
- **Zero secrets in tree**: Never commit tokens, cookies, or `.env` files into the skill tree.
