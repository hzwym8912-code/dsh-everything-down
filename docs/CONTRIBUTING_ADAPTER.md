# 贡献平台适配器

这份文档写给想给 Everything Down 加平台、修抓取的人。看完能自己跑通，不用先读完整仓库。

## 先搞清楚三层结构

```
lib/adapters/index.js   平台能力清单（单一事实源）：能不能下、要不要登录、走哪个引擎
lib/engine.js           真正的抓取实现：platformOf / sniff / listAuthor / galleryOne / shopOne
lib/server.js           HTTP API + 任务队列 + 转写调度
bin/mcp.js              MCP 工具（把 API 翻译成 Agent 能调的工具）
```

**加一个平台 = 改两处**：

1. `lib/adapters/index.js` 的 `ADAPTERS` 数组里加一条元数据
2. `lib/engine.js` 里补抓取逻辑（多数情况只要在 `platformOf` 加一行域名判定，然后走已有引擎）

`bin/mcp.js` 和界面**不需要改**——它们按引擎和分类自动工作。

## 三条引擎，先判断你该走哪条

| 引擎 | 适用 | 已接入 |
| --- | --- | --- |
| `cdp-sniff` | 页面里有真实播放地址、需要滚动/登录/JS 渲染 | 抖音、快手、小红书、B站、西瓜 |
| `yt-dlp` | yt-dlp 已支持该站点，只要传链接 | 微博、YouTube、TikTok、X、Instagram、Facebook |
| `cdp-shop` | 电商商品页，抓图床原图和商品视频直链 | 京东、淘宝、拼多多 |

**90% 的新平台应该直接走 `yt-dlp`**：先跑 `yt-dlp -j <链接>` 看它支不支持，支持就只需要在 `platformOf` 加域名 + 在 `ADAPTERS` 加一条。

## 第一步：加元数据

编辑 `lib/adapters/index.js`，在 `ADAPTERS` 数组里加：

```js
{
  id: 'mysite',                       // 小写、无空格，和 platformOf 返回值一致
  name: 'MySite',                     // 界面上显示的名字
  categories: ['video'],              // video / gallery / author / shop，可多选
  domains: ['mysite.com'],            // 用于文档和 detectPlatformByUrl
  needsLogin: false,
  needsProxy: false,                  // 要连境外就 true
  engine: 'yt-dlp',
  notes: '一句话说明限制和踩过的坑，Agent 会读它向用户解释。'
}
```

同时把域名加进 `detectPlatformByUrl()`。

## 第二步：接进 engine

### 走 yt-dlp（最简单）

`lib/engine.js` 顶部有 `PLAT` 或 `platformOf`，把域名判定加进去：

```js
if (/mysite\.com/.test(u)) return 'mysite'
```

然后在下载分支里确认它走 `ytdlpArgs`（现有 yt-dlp 平台共享同一条路，通常不用额外写代码）。

### 走浏览器嗅探

照 `sniff()` 里现有平台的样子写：

- 先在 `Target.createTarget` 后设置正确的 UA（桌面/移动/微信 UA 差别巨大，快手必须移动 UA）
- 等待页面真正出流：靠 `Network.responseReceived` 拦截，别只读 DOM
- 抓到的地址要做去重和「假视频」过滤（抖音有 2 秒的占位动画）
- 音视频分离的站点（如抖音 DASH）下载后要 ffmpeg 合并

### 走商品页

照 `shopOneDom()` 写：滚动逼出懒加载 → 用 `SHOP_GRAB_JS` 抓图/视频 → `bigImg()` 还原原图（去掉缩略图后缀）→ HEAD 验活，打不开的丢掉。

## 第三步：本地调试（必须隔离，别碰真实数据）

**红线：绝对不要用默认端口和默认数据文件调试。** 真实用户数据在 `%USERPROFILE%\.everything-down\`，撞了会覆盖用户的下载队列和素材库。

```bash
# Windows PowerShell
$env:ED_PORT = "7819"                 # 用独立端口（7788 常被 DSH 宿主占着）
$env:ED_TASKS_SUFFIX = "-dev"         # 任务/素材库落到 tasks-dev.json，不碰真实的
node bin/cli.js serve --port 7819
```

然后浏览器开 `http://127.0.0.1:7819`，拿真链接试。

命令行快速验一条：

```bash
node bin/cli.js collect "https://mysite.com/video/123" --json
```

调试完清理自己产生的临时文件：

```bash
# 只删你自己后缀的那几个，别删 tasks.json / library.json
del "%USERPROFILE%\.everything-down\tasks-dev.json"
del "%USERPROFILE%\.everything-down\library-dev.json"
```

## 第四步：自检

```bash
node --check lib/adapters/index.js
node --check lib/engine.js
node bin/cli.js doctor          # 依赖齐不齐
node _dev/test_v08_agent_first.mjs   # 现有回归测试（若存在）
```

再确认：
- `lib/adapters/index.js` 能被 `import` 且 `getAdapter('mysite')` 返回你加的对象
- 面板上该平台链接能被识别（不再落到「其他」）
- `ed_collect` 对该链接能走通（或至少给出像样的报错）

## 防污染红线（违反会被拒 PR）

1. **不许改 `~/.everything-down/` 下的真实数据**（settings / tasks / library / subs / chrome 档案）。
2. **不许按端口杀进程**。7788 是 DSH 宿主的，杀了会把客户端打崩。要重启自己拉起的服务就用 `bin/restart.ps1`。
3. **不许在 `lib/adapters/index.js` 里发网络请求**，它必须保持纯数据 + 纯函数（否则 CLI 和 doctor 会变慢变脆）。
4. **不许让 `lib/engine.js` 反向依赖 `adapters/`**，避免循环依赖。engine 是执行层，adapters 是描述层。
5. **不许加第三方 npm 运行时依赖**。整个项目纯 Node.js 标准库（>= 18）。
6. **不许把测试脚本和截图打进发布包**（`package.json` 的 `files` 已经排除了 `_dev/` 和 `docs/tasks/`，别自己加回去）。

## 提交 PR 时写清楚

- 平台名、链接示例（公开可访问的）
- 走的哪个引擎、为什么
- 要不要登录 / 要不要代理
- 实测：解析耗时、拿到的清晰度、有没有踩到反爬
- 截图或 `--json` 输出（脱敏）

## 已知的坑（别重复踩）

- **快手**：桌面 UA 只播推荐流，必须移动端分享页 + 微信 UA。
- **小红书**：图片直链不带 `Referer: https://www.xiaohongshu.com/` 一律 403。
- **小红书图集**：读 `__INITIAL_STATE__` 最准，DOM 抓会混进推荐流和头像。
- **快手图集**：`INIT_STATE` 的键值是整体 -1 位移混淆的，解出来也没 atlas；直接抓 DOM 的 `/atlas/` 并按 `_0 _1` 排序，**还要滚动**（后面几张懒加载）。
- **抖音**：未登录必被 `Please wait...` 验证页拦；作者主页接口必须截包，直接请求会被 `ArgusSecurityPlugin` 拦 403。
- **淘宝**：后台浏览器一律被判「访问异常」并降级页面，商品视频抓不到；商品图可以。扫码登录必须在手机上点「确认登录」，只扫不确认只写入半截 cookie。
- **B站**：别走 yt-dlp，它解析新版页面必失败，白等 7 秒。
- **TikTok**：`--impersonate chrome` + 代理 + 优先 h264，三件事少一件就废。

有问题先看 `HANDOFF.md` 里的关键决策清单。
