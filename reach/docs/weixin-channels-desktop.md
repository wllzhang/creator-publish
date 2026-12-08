# 微信视频号（短视频）本机桌面微信只读查看指南

微信视频号分享短链（`https://weixin.qq.com/sph/<id>`）在普通浏览器或无头环境下会被重定向至 Web 预览页 `https://channels.weixin.qq.com/finder-preview/pages/sph?id=<id>`。该公开页**仅开放静态封面、完整文案、发布日期、属地、作者信息与四维互动数据**，点击播放会弹出二维码提示“可扫码前往微信观看此内容”（**严禁尝试破解或绕过扫码限制**）。

因此，查询微信视频号统一采用**两段式只读流程**：

---

## 阶段一：快速元数据提取（全平台/无头节点通用）

先运行标准 `reach` CLI 获取结构化元数据、作者名与四维互动指标：

```bash
node reach/cli.mjs read "https://weixin.qq.com/sph/<id>"
```

- 自动路由至 `weixin_channels.read`（优先 `sph_public_preview` 公开读取，失败时自动降级本地 Ego DOM 提取）。
- 返回结构化字段：
  - `title` / `text`：视频标题与完整描述文案
  - `author`：视频号作者昵称（用于阶段二搜索作者主页）
  - `published_at`：发布日期（`YYYY-MM-DD`）
  - `raw.location`：IP 属地/地点
  - `raw.stats`：`{ likes（推荐/赞）, shares（转发）, favorites（喜欢/收藏）, comments（评论） }`
  - `raw.cover_url` / `raw.avatar_url`：封面与头像链接

若仅需文案、数据、作者信息或静态封面，阶段一即可直接结束。

---

## 阶段二：本机已登录微信客户端只读看片与扒主页（Windows + `cua-driver`）

当需要**观看视频动态画面、读取烧录字幕/分镜结构、或浏览该视频号作者主页全部作品**时，且用户本机已安装登录桌面版微信（Weixin 4.1+）并具备 `cua-driver`（可通过 `node reach/cli.mjs doctor` 确认 `optional_tools.cua_driver: true`），按以下严格只读 SOP 操作。

> **无头节点规则**：若当前为无头 Linux 节点，不得绕过 Web 扫码；应通过跨节点委托（如 T3 Code `delegate_task`）派给具备桌面微信与 `cua-driver` 的 Windows/macOS 节点执行。

### 严格安全与隐私红线

1. **绝不产生社交互动**：严禁点赞、收藏、关注、转发、评论、发私信或修改任何账号设置。
2. **绝不向任何真实联系人或群发消息**：如需通过聊天窗口点击 `sph` 短链，**仅允许使用「文件传输助手」**，发送前必须截图核验聊天标题栏为 `文件传输助手`。
3. **保护聊天隐私**：截图仅写入系统临时目录（`TEMP` / scratch），严禁写入技能目录或提交 Git；绝不在回复或记录中泄露用户私人聊天内容。
4. **遇未登录立即停手**：若微信未登录或需手机确认/扫码，立即停止并请用户完成登录，绝不尝试绕过。
5. **用完复原桌面**：结束时关闭新开的独立视频号播放窗、还原微信主窗口尺寸与位置、调用 `cua-driver end_session`，**绝不退出用户微信进程**。

---

### 操作步骤（基于微信 4.1 + `cua-driver` 实测）

#### 1. 建立独立会话并定位微信窗口

```powershell
'{"session":"wx-sph-1"}' | cua-driver start_session
'{"session":"wx-sph-1"}' | cua-driver list_windows
```

- 过滤 `app_name` 为 `Weixin.exe` 或 `WeChatAppEx.exe` 的窗口。
- **若微信隐藏在系统托盘（`list_windows` 无微信窗口但进程在运行）**：
  1. 调用 `cua-driver launch_app` 传入微信可执行路径（如 `C:\Program Files\Tencent\Weixin\Weixin.exe`，勿用 `Start-Process`）。
  2. 若弹出 `auto_login_step_layout`「进入微信」确认小窗，对其「进入微信」按钮使用 `delivery_mode: "foreground"` 点击一次：已登录的微信 4.1 会检测到现有会话并**直接弹出原本已登录的主窗口**；随后用 `hotkey(["alt","f4"])` 关闭多余的重复登录提示小窗。
  3. 若弹出扫码/手机确认登录页，停止并告知用户登录后再继续。

#### 2. 记录原位并临时放大微信主窗口

记录微信主窗口原始 `bounds`（`x, y, width, height`），用 `set_window_frame` 临时放大到 `1200×880`（避免低尺寸下按钮/搜索框重叠）：

```json
{"session":"wx-sph-1","pid":<wx_pid>,"window_id":<wx_hwnd>,"x":120,"y":60,"width":1200,"height":880}
```

#### 3. 打开独立 `WeChatAppEx.exe` 视频号窗口（两条路径）

- **路径 A · 精准打开指定 `sph` 短链（推荐第一步，同时拿到独立 `WeChatAppEx` 窗口）**：
  1. 点击微信左侧导航栏「聊天」图标 → `run_steps` 中连续执行 `Ctrl+F` → 粘贴 `文件传输助手`（`clipboard_write` + `Ctrl+V`）并确认进入。
  2. **硬核验**：`get_window_state` 截图确认右侧会话标题明确显示 **`文件传输助手`**。
  3. 点击输入框，粘贴 `https://weixin.qq.com/sph/<id>` 并发送，随后点击绿色链接气泡。
  4. 微信会弹出独立的 `WeChatAppEx.exe` 视频号播放器窗口（约 `1430×1055`），`list_windows` 即可拿到其专属 `pid` 与 `window_id`。

- **路径 B · 浏览作者主页全部作品 & 稳定播片（强烈推荐用于拆解博主）**：
  1. 在已打开的独立 `WeChatAppEx.exe` 窗口中，点击右上角放大镜搜索图标 → `clipboard_write` 写入阶段一拿到的 `author` 名 → `run_steps` 连续执行 `click(放大镜)`、`Ctrl+V`、`return`。
  2. 点击搜索结果中的视频号作者头像/名称进入**作者主页**。
  3. 使用 `scroll({ direction: "down", amount: 7, delivery_mode: "foreground" })` 分屏截图，即可盘点全部历史视频（标题、时长、喜欢数、置顶、橱窗等）。
  4. 直接从作者主页点击任意目标视频开始播放。

#### 4. 纯后台零打扰抓帧 + 4×4 接触表看片

目标视频进入独立 `WeChatAppEx.exe` 窗口播放后，**不再发送任何前景输入**，在循环中每隔 `2.4s ~ 3.5s`（按 `视频总秒数 / 16` 或 `/ 30` 动态计算）调用纯后台截图：

```json
{
  "session": "wx-sph-1",
  "pid": <appex_pid>,
  "window_id": <appex_hwnd>,
  "include_accessibility_tree": false,
  "screenshot_out_file": "<TEMP>/wx_frames/f_00.png"
}
```

- 该调用走后台 `PrintWindow`，**全程不抢焦点、不移动光标**。
- 将抓到的帧按中心 9:16 画面区（约 `x: 30%~70%, y: 8%~90%`）裁切、先 `.convert("RGB")` 再拼接成 `4×4` JPEG 接触表，交给多模态视图一次审阅全片节奏、动效与烧录字幕；需看小字/代码细节时直接读取对应单帧 PNG。

#### 5. 收尾复原桌面

1. 对独立 `WeChatAppEx.exe` 视频号窗口发 `hotkey(["alt", "f4"])` 关闭播放窗。
2. 对微信主窗口 `Weixin.exe` 调用 `set_window_frame` 还原步骤 2 记录的原始 `x, y, width, height`。
3. 调用 `cua-driver end_session` 结束本次会话。

---

## 微信 4.1 实测避坑清单

1. **Qt 渲染表面 UIA 退化**：微信 4.1 主窗口 `MMUIRenderSubWindow` 的 UIA 树为空或后台 `Invoke` 静默无反应；对明确授权的桌面查看操作，应先 `bring_to_front`，再凭新鲜截图坐标以 `delivery_mode: "foreground"` 点击。
2. **主窗口内嵌视频号焦点分裂**：从左侧「发现 → 视频号」打开的内嵌视频号页面是跨进程 WebView，点击搜索框后直接对主窗口 `Weixin.exe` 发 `Ctrl+V` 会触发 `SetForegroundWindow` 拉回焦点而丢字；**务必在独立 `WeChatAppEx.exe` 窗口内搜索或通过「文件传输助手」直开独立窗口**。
3. **搜索下拉浮窗容易失焦**：微信聊天搜索框粘贴关键词后，下拉浮窗在切焦点时会关闭；用 `cua-driver run_steps` 在单次批处理中连续完成 `Ctrl+F → Ctrl+V` 再截图定位，稳定性远高于拆成多个命令。
4. **单条外部短链容易自动切走**：直接点 `sph` 短链打开的播放器可能在播完一轮后自动跳到下一条“暂不可浏览此动态”；拿到作者名后切到作者主页再点播目标视频最稳。
5. **RGBA 转 JPEG 兼容**：`cua-driver` 导出的 PNG 截图可能带 Alpha 通道（`RGBA`），使用 Pillow 拼接 JPEG 接触表前务必先执行 `.convert("RGB")`。
