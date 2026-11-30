# PotPlayer Jellyfin 侧栏

把完整 Jellyfin Web 嵌入 PotPlayer 的“直播/VOD”WebView2 面板，并在 Jellyfin 中点击播放时直接交给 PotPlayer。

![PotPlayer 右侧嵌入 Jellyfin Web](docs/screenshot.png)

截图中的媒体库为演示用公有领域影片；实际使用时显示你自己的 Jellyfin 内容。

## 要求

- Windows 10/11
- PotPlayer x64 **v260819 或更新版本**
- WebView2 Evergreen Runtime
- 已验证 Jellyfin **10.11.11**；其他版本未实机验证
- Jellyfin **JavaScript Injector** 插件（用于向 Jellyfin Web 注入播放桥脚本）

## 安装

在插件目录打开 PowerShell：

```powershell
pwsh -NoProfile -File .\install.ps1
```

默认安装到：

```text
C:\Program Files\DAUM\PotPlayer\Extension\Media\PlayParse
```

如果 PotPlayer 在其他位置：

```powershell
pwsh -NoProfile -File .\install.ps1 -PotPlayerPath "D:\PotPlayer"
```

安装到 `Program Files` 时可能需要一次管理员权限。安装器不会覆盖已有的 `Jellyfin.ini`。

### 安装 Jellyfin JavaScript Injector

1. 打开 Jellyfin 控制台 → 插件 → 管理仓库。
2. 添加仓库：
   - 名称：`n00bcodr Plugins`
   - URL（10.11）：`https://raw.githubusercontent.com/n00bcodr/jellyfin-plugins/main/10.11/manifest.json`
   - URL（12，未实测）：`https://raw.githubusercontent.com/n00bcodr/jellyfin-plugins/main/12/manifest.json`
3. 在插件目录找到 **JavaScript Injector**，安装并重启 Jellyfin。
4. 打开 JavaScript Injector 设置，新增脚本：
   - 名称：`PotPlayer Jellyfin Sidebar`
   - 代码：粘贴本插件 `src/Jellyfin_BroadcastListScript.js` 的全部内容
   - 启用：勾选
   - 需要认证：勾选
   - 模块：不勾选
5. 保存并强制刷新 Jellyfin Web（`Ctrl+Shift+R`）。

脚本会自动检测 `chrome.webview`，只在 PotPlayer 内置 WebView2 中启用，普通浏览器不会拦截播放。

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

## 第一版行为

- 保留 Jellyfin 的媒体库、海报墙、搜索和登录界面。
- 默认使用原始文件直连，不转码；HDR、音轨和内嵌字幕能否保留取决于媒体源与 PotPlayer 配置。
- 不支持外挂字幕自动下载、画质/多版本选择、进度回传、已看同步和自动下一集。
- Jellyfin 的“续播”按钮当前仍从头播放。
- 登录失效、Token 缺失或媒体源不支持直连时，脚本会阻止本次网页播放并显示无 Token 的错误提示；普通浏览不受影响。

## 安全

播放 URL 会短暂包含 Jellyfin `ApiKey`。不要分享完整播放地址；远程反代应屏蔽查询字符串日志中的 `ApiKey`。插件不会把 Token 写入配置文件或日志。

## 升级与故障恢复

- 更新本插件后，重新粘贴 `src/Jellyfin_BroadcastListScript.js` 到 JavaScript Injector，保存并强制刷新 Jellyfin Web。
- PotPlayer 或 Jellyfin 更新后，确认“直播列表地址”仍指向完整 `/web/` 路径，并确认“直播/VOD”面板仍停靠到右侧。
- 如果点击播放没有交给 PotPlayer：先确认 Jellyfin 已登录，再检查 JavaScript Injector 中的脚本已启用，最后清除 Jellyfin Web 缓存并强制刷新。
- 如果提示无法直连：确认媒体源支持 DirectPlay，并检查 Jellyfin 播放权限；不要改用服务端文件系统路径。

## 卸载

```powershell
pwsh -NoProfile -File .\uninstall.ps1
```

或指定 PotPlayer 路径：

```powershell
pwsh -NoProfile -File .\uninstall.ps1 -PotPlayerPath "D:\PotPlayer"
```

卸载只删除本插件的三个文件，然后重启 PotPlayer。JavaScript Injector 中的 `PotPlayer Jellyfin Sidebar` 脚本可在 Jellyfin 插件设置中单独删除。

## 开发验证

```powershell
npm test
```

测试覆盖 URL/BaseURL、媒体源选择、事件委托、缺失 Token fail-closed、异步等待、安装/卸载文件范围和 Token 脱敏错误。
