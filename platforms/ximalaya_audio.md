# ximalaya_audio

```yaml
id: ximalaya_audio
capabilities: [audiobook_album]
via: ego
default_mode: submit
allowed_modes: [draft, submit]
```

## inputs

| field | required | notes |
|---|---|---|
| profileId | yes | ego profile |
| albumId | yes | album id |
| title | yes | string |
| mp3 | yes | absolute path |
| intro / intro-file | yes | string or file |
| cover | no | absolute path |
| lrc | no | absolute path |
| result-file | no | absolute path to output result JSON |

## run

```text
node runtime/run.mjs --platform ximalaya_audio \
  --profile-id <id> \
  --album-id 123 \
  --title "..." \
  --mp3 C:/abs/a.mp3 \
  --intro-file C:/abs/intro.txt \
  --cover C:/abs/cover.png
```

Add `--submit` (or `--mode submit`) to confirm publish; omit (or pass `--mode draft`) to stop before confirm (`ready_for_review`). In submit mode, the adapter polls for Ant Design error/rate-limit Toasts and verifies redirect away from `/webCenter/upload` or an explicit publish-success receipt, failing closed (`rate_limited` / `failed` / `submit_unconfirmed`, `submitted: false`, exit `1`) otherwise.
