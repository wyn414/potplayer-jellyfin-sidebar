# PotPlayer Jellyfin 侧栏

把完整 Jellyfin Web 嵌入 PotPlayer 的“直播/VOD”WebView2 面板，在 Jellyfin 中点击播放时直接交给 PotPlayer。支持续播、向 Jellyfin 回报播放进度，以及剧集自然结束后自动播放下一集。

![PotPlayer 右侧嵌入 Jellyfin Web](docs/screenshot.png)

截图中的媒体库为演示用公有领域影片；实际使用时显示你自己的 Jellyfin 内容。

当前版本 **0.2.0**。

## 此次更新

- 修复 Jellyfin 12.4 关闭旧式认证时，PotPlayer 能播放但不能保存进度的问题。上报使用 `Authorization: MediaBrowser`，不需要启用旧式认证。
- 修复 WebView2 的会话确认：使用 `ApiKey` 连接 WebSocket，连接不可用时改用已认证的 `/Sessions` 请求。没有收到网页确认与服务端没有保存进度是两回事。
- 手动停止或提前关闭时回报实际位置，不补发片尾进度；只有确认自然播放结束才补报片尾。是否显示续播或标记已看，仍由 Jellyfin 的门槛决定。

## 要求

- Windows 10/11
- PotPlayer x64 **v260819 或更新版本**
- WebView2 Evergreen Runtime
- 此版已在 Windows 上验证 Jellyfin **12.4.0** 的播放进度回传（旧式认证关闭）。**10.11.11** 曾验证过上一版；本次更新未在该版本重验。
- Jellyfin **JavaScript Injector** 插件（用于向 Jellyfin Web 注入播放桥脚本）

## 安装

在插件目录打开 PowerShell：

```powershell
pwsh -NoProfile -File .\install.ps1
```

默认安装到：

```text
C:\Program Files\DAUM\PotPlayer
```

如果 PotPlayer 在其他位置：

```powershell
pwsh -NoProfile -File .\install.ps1 -PotPlayerPath "D:\PotPlayer"
```

安装到 `Program Files` 时可能需要一次管理员权限。可以先加 `-WhatIf` 预览将要复制的文件和将要写入的注册表位置。

### 四个安装文件

安装器复制四个文件到两个 PotPlayer 扩展目录：

| 文件 | 目标目录 | 作用 |
| --- | --- | --- |
| `MediaPlayParse - Jellyfin.as` | `Extension\Media\PlayParse` | 直播列表/播放解析宿主 |
| `Jellyfin_BroadcastListScript.js` | `Extension\Media\PlayParse` | 注入 Jellyfin Web 的播放桥脚本源 |
| `Jellyfin.ini` | `Extension\Media\PlayParse` | 服务器地址配置（已存在则不覆盖） |
| `PlaybackStatistics - Jellyfin.as` | `Extension\Playback\Statistics` | 播放进度/已看/停止回报 |

`src\PlaybackStatisticsRegistry.ps1` 不会被复制进 PotPlayer，只由安装/卸载脚本调用。

### 播放统计扩展自动启用

安装成功后，`install.ps1` 会通过注册表助手自动启用播放统计扩展，无需再进 PotPlayer 设置手动勾选：

- `HKCU\Software\DAUM\PotPlayerMini64\ExtensionInfoList` 追加一个本扩展条目；
- `HKCU\Software\DAUM\PotPlayerMini64\ExtensionSection\PlaybackStatistics` 以 `/` 分隔的启用列表中追加 `PlaybackStatistics - Jellyfin.as`。

写入是幂等的：重复安装不会重复登记，也不会改动其他扩展的条目。只修改当前用户 HKCU 下 PotPlayer 自己的键，不需要管理员权限。

### 安装 Jellyfin JavaScript Injector

1. 打开 Jellyfin 控制台 → 插件 → 管理仓库。
2. 添加仓库：
   - 名称：`n00bcodr Plugins`
   - URL（10.11）：`https://raw.githubusercontent.com/n00bcodr/jellyfin-plugins/main/10.11/manifest.json`
   - URL（12）：`https://raw.githubusercontent.com/n00bcodr/jellyfin-plugins/main/12/manifest.json`
3. 在插件目录找到 **JavaScript Injector**，安装并重启 Jellyfin。
4. 打开 JavaScript Injector 设置，新增脚本：
   - 名称：`PotPlayer Jellyfin Sidebar`
   - 代码：粘贴本插件 `src/Jellyfin_BroadcastListScript.js` 的全部内容
   - 启用：勾选
   - 需要认证：勾选
   - 模块：不勾选
5. 保存并强制刷新 Jellyfin Web（`Ctrl+Shift+R`）。

升级本插件后，Jellyfin 端的脚本不会自动更新，必须**手动替换**：重新复制 0.2.0 版本的 `src/Jellyfin_BroadcastListScript.js` 全部内容，覆盖 JavaScript Injector 中 `PotPlayer Jellyfin Sidebar` 的代码，保存并强制刷新。替换后可在该页面控制台执行 `JellyfinPotPlayerBridge.version` 确认输出为 `0.2.0`。脚本会自动检测 `chrome.webview`，只在 PotPlayer 内置 WebView2 中启用；普通浏览器不会拦截播放。

## 配置

编辑安装目录中的 `Jellyfin.ini`：

```ini
[Jellyfin]
ServerUrl=http://192.0.2.10:8096/web/
```

- 本地 Jellyfin 可使用 `http`。
- 远程访问必须使用 HTTPS 或 VPN。
- 反向代理 BaseURL 要写完整，例如 `https://example.com/jellyfin/web/`。
- 不要在配置中填写密码或 Token；登录由嵌入的 Jellyfin Web 完成。

## 启用

1. 完全退出并重新启动 PotPlayer。
2. 按 `F5`，进入 `扩展功能 → 工具栏 → 直播列表`。
3. 在“直播列表中显示的地址”填写 `Jellyfin.ini` 中的完整 `/web/` 地址，应用设置并重启 PotPlayer。
4. “直播/VOD”面板会随配置创建；点击停靠/吸附按钮把它放回右侧栏。
5. 在面板内手动登录 Jellyfin。
6. 打开电影或剧集单集，点击 Jellyfin 的播放按钮；PotPlayer 应开始播放，不会打开外部浏览器。

## v2 播放行为

- 保留 Jellyfin 的媒体库、海报墙、搜索和登录界面。
- 默认使用原始文件直连，不转码；HDR、音轨和内嵌字幕能否保留取决于媒体源与 PotPlayer 配置。
- **续播**：点击 Jellyfin 的“继续观看/Resume”时，按 Jellyfin 记录的 `PlaybackPositionTicks` 计算起点，PotPlayer 从该位置开始，首次 `Playing` 回报也使用同一位置。
- **进度与已看同步**：播放统计扩展向 Jellyfin 回报 `Playing`、`Progress` 和 `Stopped`，服务端据此更新进度和“已看”。进度最多每 10 秒回报一次；暂停、恢复或超过 5 秒的跳转立即回报。临时网络失败会在下次回调重试，401/403 会停止本次回报，避免反复失败。
- **严格自动下一集**：仅当剧集单集真正播放到结尾（位置达到 `RunTimeTicks`，容差为零，少 1 tick 都不算）时才触发；99%、99.9% 或拖动后提前关闭都不会触发。自动下一集只对 `Episode` 生效，并使用 Jellyfin 的 Next Up 选择下一集。
- **缓存边界**：当前只提供原文件直连，不包含动态 HLS、缓存上限或预读控制；PotPlayer 仍可能提前读取整部视频。
- **fail-closed**：登录失效、Token 缺失、无 DirectPlay 媒体源或 WebView 桥不可用时，脚本阻止本次网页播放并显示无 Token 的错误提示；普通浏览不受影响。

## 故障检查

- **点击播放没有交给 PotPlayer**：确认 Jellyfin 已登录；确认 JavaScript Injector 中的脚本已启用且是最新版本。在该页面控制台执行 `JellyfinPotPlayerBridge.version`，应输出 `0.2.0`；如果是旧版本或 `undefined`，检查脚本是否注入，并用仓库中最新版的 `src/Jellyfin_BroadcastListScript.js` 全部内容覆盖，保存后按 `Ctrl+Shift+R` 强制刷新。旧构建也可能显示 `0.2.0`，升级时不要只比较版本号。确认页面在 PotPlayer 的“直播/VOD”面板中打开。
- **提示“正在交给 PotPlayer…”后没有反应**：检查 PotPlayer 是否以非管理员身份运行（WebView2 与外部浏览器权限不同）；确认 `Jellyfin_BroadcastListScript.js` 已随插件安装且 PotPlayer 已重启。
- **无法直连**：确认媒体源支持 DirectPlay，并检查 Jellyfin 播放权限；不要改用服务端文件系统路径。
- **提示“暂未收到 Jellyfin 播放进度确认”**：先看 Jellyfin「继续观看」的位置是否更新。若已更新，则优先检查 Injector 里的桥接脚本，以及反向代理是否允许 WebSocket；这条提示本身不表示统计扩展未加载。
- **「继续观看」位置也没更新**：按 `F5 → 扩展功能 → 播放统计` 验证已勾选 `PlaybackStatistics - Jellyfin.as`。重新运行 `install.ps1`，替换 Injector 脚本并重启 PotPlayer。选择时长足够的视频，播过 Jellyfin 配置的最低续播百分比再手动停止；刚起播几秒不适合验证。
- **续播仍从头开始**：确认点击的是“继续观看/Resume”而不是“播放”；确认 Jellyfin 中该条目已有进度记录；已有进度过短时 Jellyfin 可能不显示续播按钮。
- **自动下一集不触发**：确认当前是剧集单集而非电影；确认是自然播放到结尾（拖动到末尾前关闭不算）；确认 Jellyfin 的 Next Up 中有下一集。
- **面板空白**：确认“直播列表中显示的地址”与 `Jellyfin.ini` 中的完整 `/web/` 地址一致，并包含反向代理前缀。

## 安全

- 播放 URL 会短暂包含 Jellyfin `ApiKey`。不要分享完整播放地址；远程反代应屏蔽查询字符串日志中的 `ApiKey`。
- 插件不会把 Token 写入配置文件或日志。播放统计扩展的日志只包含事件名和 HTTP 状态码，不包含 URL、ItemId、会话 ID 或设备 ID。
- 前端状态提示只显示固定文案，不会拼接异常内容或服务器返回文本。
- 播放桥脚本仅在 `chrome.webview` 存在时安装；缺少 WebView 时直接报错，不会退回外部浏览器。
- 统计扩展只在内存中保存本次播放上下文，不写文件，不上传媒体标题或本地路径。
- 安装/卸载脚本只操作 `HKCU` 下 PotPlayer 自己的扩展键和本插件的四个文件，不修改其他扩展的值。

## 升级

- 重新运行 `install.ps1`（可加 `-WhatIf` 预览）：旧文件被覆盖，`Jellyfin.ini` 保留。
- 手动替换 JavaScript Injector 中的 `Jellyfin_BroadcastListScript.js` 内容（0.2.0 版本；可用 `JellyfinPotPlayerBridge.version` 核对）。
- 完全退出并重启 PotPlayer，再强制刷新侧栏 Jellyfin Web。若 Injector 仍提供旧脚本，先重启 Jellyfin 后再刷新。
- PotPlayer 或 Jellyfin 更新后，确认“直播列表地址”仍指向完整 `/web/` 路径，并确认“直播/VOD”面板仍停靠到右侧。

## 卸载

```powershell
pwsh -NoProfile -File .\uninstall.ps1
```

或指定 PotPlayer 路径：

```powershell
pwsh -NoProfile -File .\uninstall.ps1 -PotPlayerPath "D:\PotPlayer"
```

卸载会删除本插件的四个文件，并**恢复注册表**：只删除本扩展在 `ExtensionInfoList` 中的条目，以及 `ExtensionSection\PlaybackStatistics` 列表中的 `PlaybackStatistics - Jellyfin.as`；同一列表中其他扩展的条目原样保留。如果列表因此为空，则删除 `PlaybackStatistics` 值本身。卸载不需要管理员权限（删除 `Program Files` 下的文件时除外）。

卸载后重启 PotPlayer。JavaScript Injector 中的 `PotPlayer Jellyfin Sidebar` 脚本可在 Jellyfin 插件设置中单独删除。

## 开发验证

```powershell
npm test
```

`npm test` 运行 `tests/*.test.js`，包括版本/日志/路径/WebView 门禁的安全契约测试（`tests/security.test.js`）。回环模拟服务及手动验收脚本的契约测试可单独运行：

```powershell
node --test tests/integration/*.test.js
```

测试覆盖 URL/BaseURL、媒体源选择、事件委托、缺失 Token fail-closed、异步等待、Resume 起点、进度节流、严格完成判定、MediaBrowser 认证、会话 WebSocket 与轮询回退、安装/卸载文件与注册表范围、Token 脱敏错误和安全扫描。真实 PotPlayer 的手动验收脚本见 `tests/integration/README.md`，需要显式 `-Confirm` 才会运行。
