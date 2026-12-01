# runtime/（纯 Node.js）

输入只有：**参数值**或**文件绝对路径**。没有 `bookDir` / `cardsDir`。

## 统一入口（推荐）

```powershell
node runtime/run.mjs --platform <id> ...
```

| platform | 说明 |
|---|---|
| `douyin` | write_job + Ego |
| `bilibili` | write_job + Ego |
| `weixin_channels` | write_job + Ego |
| `xiaohongshu` | write_job + Ego |
| `x` | write_job + Ego (`draft` only) |
| `youtube` | write_job + Ego (`draft` only) |
| `fanqie_short` | novel 适配器 |
| `ximalaya_audio` | novel 适配器 |
| `kdp_ebook` | novel 适配器 |
| `gmail` | email 适配器（默认 draft，附件先校验存在与芯片上传） |
| `wechat_mp` | 官方 API（SSH 出口 / local） |

### 社媒示例（默认 `ready` 无感兼容停留 + 共享 Space 多 Tab 批量 + 指纹自检）

```powershell
# 1. 运行本地机器指纹自检（含静态代码扫描 + Ego 实时探针 + isTrusted 校验；加 --online 可抽测第三方反爬站）
node runtime/run.mjs --audit-fingerprint --profile-id "Profile 2"

# 2. 同内容多平台共用 1 个 Space（有草稿箱先存草稿再重开编辑页停留；抖音直接留在发布页）
node runtime/run.mjs --platform douyin --profile-id "Profile 2" --space-name "publish-demo" --video "C:\abs\video.mp4" --title "Title" --topics "a,b" --ai-generated
node runtime/run.mjs --platform bilibili --profile-id "Profile 2" --space-name "publish-demo" --video "C:\abs\video.mp4" --title "Title" --topics "a,b" --ai-generated
node runtime/run.mjs --platform weixin_channels --profile-id "Profile 2" --space-name "publish-demo" --video "C:\abs\视频.mp4" --title "短标题" --body "描述" --schedule-time "2026-12-03 18:00"
node runtime/run.mjs --platform xiaohongshu --profile-id "Profile 2" --space-name "publish-demo" --images "C:\a.jpg,C:\b.jpg" --title "Title" --body "caption"
node runtime/run.mjs --platform x --profile-id "Profile 2" --space-name "publish-demo" --body "Post text" --images "C:\a.png" --topics "AI,Dev"
node runtime/run.mjs --platform youtube --profile-id "Profile 2" --space-name "publish-demo" --video "C:\abs\video.mp4" --title "Video Title" --body "Description" --topics "tag1,tag2" --cover "C:\abs\cover.jpg"

# 3. 静默囤稿（不留页面）：显式传 --mode draft
node runtime/run.mjs --platform bilibili --profile-id "Profile 2" --mode draft --video "C:\abs\video.mp4" --title "Title"
```

视频号须用**可用成片**（过短残片可能无法保存草稿）。

### 小说示例

```powershell
node runtime/run.mjs --platform fanqie_short --profile-id "Profile 2" --title "书名" --body-file "C:\abs\body.md" --cover "C:\abs\cover.png"
node runtime/run.mjs --platform ximalaya_audio --profile-id "Profile 2" --album-id "123" --title "标题" --mp3 "C:\abs\a.mp3" --intro-file "C:\abs\intro.txt"
node runtime/run.mjs --platform kdp_ebook --profile-id "Profile 2" --epub "C:\abs\book.epub" --cover "C:\abs\cover.jpg" --title "Title"
```

真发加 `--submit`。

### 微信公众号

```powershell
node runtime/run.mjs --platform wechat_mp `
  --api-env "C:\abs\wechat_mp.env" `
  --title "标题" `
  --html-file "C:\abs\article.html" `
  --cover "C:\abs\cover.jpg" `
  --body-images "C:\abs\1.jpg,C:\abs\2.jpg"
```

**不走本地 VPN。** 出口解析：`--egress` → env `WECHAT_MP_EGRESS` → api-env `WECHAT_MP_EGRESS` / `EGRESS_SSH` → 有 `WECHAT_MP_EGRESS_IP` 则 SSH（须同时配置 SSH 主机）→ 否则 `local`。
