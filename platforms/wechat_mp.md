# wechat_mp

```yaml
id: wechat_mp
capabilities: [mp_article]
via: api
default_mode: ready
allowed_modes: [ready, draft]
```

## inputs

| field | required | notes |
|---|---|---|
| profile-id | no | Ego profile id (or `WECHAT_MP_PROFILE_ID`); when set, automatically opens `mp.weixin.qq.com` after `draft/add` to declare Original (声明原创), verify Comments (开启留言), optionally set Creation Source (创作来源), and re-save draft |
| api-env | yes | abs path; see env keys below |
| title | yes | string |
| html / html-file | yes | article HTML (value or file) |
| cover | yes | abs path; thumb via `material/add_material` |
| body-images | no | comma-separated local files → `media/uploadimg` |
| digest / author | no | author falls back to `WECHAT_MP_AUTHOR` in api-env |
| ai-generated | no | boolean flag（传 `--ai-generated` 且启用 Ego 后置步骤时，在 `#js_claim_source_area` 创作来源弹窗选择 `内容由AI生成` 并点「确认」→ `WECHAT_MP_AI_DECLARED`） |
| schedule-time | no | 定时发表时间（如 `"2026-12-02 11:00"`）；`mode=ready` 下先保草稿再点击底部首次「发表」打开「发表设置」弹窗，自动关闭「群发通知」（除非传 `--mass-notify`）、开启「定时发表」并设好日期时间，**停在弹窗最终「发表」按钮前**等待用户手动确认 |
| no-mass-notify / cancel-notify | no | `mode=ready` 打开「发表设置」弹窗并关闭「群发通知」（传 `--schedule-time` 时默认开启） |
| no-comment / only-fans-comment | no | `need_open_comment` defaults to `1` (comments ON for all readers); pass `--no-comment` to disable or `--only-fans-comment` to restrict to followers |
| no-original | no | skip Ego Original (声明原创) post-step even if `--profile-id` is set |
| shot-dir | no | optional directory for before/after screenshots of the Ego settings step |
| egress | no | override; see egress resolution |

## api-env keys

| key | purpose |
|---|---|
| `WECHAT_MP_APPID` / `WECHAT_MP_APPSECRET` | required |
| `WECHAT_MP_AUTHOR` | optional |
| `WECHAT_MP_EGRESS` | `local` or `user@host` — preferred explicit mode |
| `WECHAT_MP_EGRESS_SSH` | SSH target when using IP-based / SSH mode |
| `WECHAT_MP_EGRESS_IP` | expected whitelist public IP (if set and no Egress host key → SSH mode) |

## egress resolution (first hit)

1. `--egress`
2. process `WECHAT_MP_EGRESS`
3. api-env `WECHAT_MP_EGRESS`
4. api-env `WECHAT_MP_EGRESS_SSH`
5. api-env `WECHAT_MP_EGRESS_IP` present → SSH (requires `WECHAT_MP_EGRESS_SSH` or `WECHAT_MP_EGRESS`)
6. else `local`

**Do not** reach `api.weixin.qq.com` through VPN. Local = allowlisted IP + DIRECT. SSH = scp `api_draft.mjs` and run `node` on whitelist host (Node only; no Python).

## success_when

- `draft/add` returns `media_id` with `need_open_comment=1`; cover thumb bound; body images are mmbiz CDN when provided
- When `--profile-id` (or `WECHAT_MP_PROFILE_ID`) is set and `--no-original` is omitted: Ego post-step declares Original (文字原创), verifies Comments ON, and clicks「保存为草稿」(`WECHAT_MP_ORIGINAL_SAVED`, never clicks publish/群发)

## run

```text
node runtime/wechat/wechat_mp_draft.mjs \
  --api-env C:/abs/wechat_mp.env \
  --title "..." \
  --html-file C:/abs/article.html \
  --cover C:/abs/cover.jpg \
  --body-images C:/abs/1.jpg,C:/abs/2.jpg
```
