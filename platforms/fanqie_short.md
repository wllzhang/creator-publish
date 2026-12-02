# fanqie_short

```yaml
id: fanqie_short
capabilities: [novel_short]
via: ego
default_mode: submit
allowed_modes: [draft, submit]
```

## inputs

| field | required | notes |
|---|---|---|
| profileId | yes | ego profile |
| title | yes | string |
| body / body-file | yes | text value, or absolute path to text/markdown file |
| cover | no | absolute path to cover image (optional; omitted when downgraded) |
| category | no | platform category string |
| trial | no | trial reading percentage (15–85, default 75) |
| result-file | no | absolute path to output result JSON |

## run

```text
node runtime/run.mjs --platform fanqie_short \
  --profile-id <id> \
  --title "..." \
  --body-file C:/abs/body.md \
  --cover C:/abs/cover.png \
  --category 都市日常
```

Add `--submit` (or `--mode submit`) to confirm publish; omit (or pass `--mode draft`) to stop before confirm (`ready_for_review`).

## Post-submit verification

In submit mode, after clicking final confirmation, the adapter polls for Arco/Byte error or daily-limit Toasts and verifies that the page either leaves `/publish-short/` (e.g., to `short-manage`) or shows an explicit publish-success receipt:

- `submitted` (`submitted: true`, exit `0`): confirmed redirect or explicit publish-success receipt with zero error/rate-limit feedback.
- `rate_limited` (`submitted: false`, exit `1`): platform daily-limit / frequency-limit Toast or modal detected (exact text written to `error` & `warnings`).
- `failed` (`submitted: false`, exit `1`): confirm click failed, login expired, or platform error/rejection Toast detected.
- `submit_unconfirmed` (`submitted: false`, exit `1`): verification window elapsed with page still on `/publish-short/` (or `/short-draft`) and no explicit publish-success receipt.
