<div align="center">

# Everything Down

**Agent-First 短视频 + 电商无水印素材引擎**

**快手、小红书也能下** —— 这是大多数下载器做不到的

[![MIT](https://img.shields.io/badge/license-MIT-2ea44f?style=flat-square)](./LICENSE)
[![Windows](https://img.shields.io/badge/platform-Windows-0078d4?style=flat-square)]()
[![Node](https://img.shields.io/badge/node-%3E%3D18-339933?style=flat-square)]()
[![MCP](https://img.shields.io/badge/MCP-2.0-7c3aed?style=flat-square)]()
[![Version](https://img.shields.io/badge/version-1.3.0-f2560d?style=flat-square)]()

<img src="assets/hero.jpg" alt="Everything Down" width="100%" />

<sub>下载 → 归档 → 转文案 → 出知识 PDF，一条龙。全部在本机完成，视频不上传云端。</sub>

</div>

---

## 为什么选它

能下抖音的下载器很多，**能稳定下快手和小红书的几乎没有**。

这个项目专门啃这两个平台：

- **快手**：桌面页面不播目标视频（只播推荐流），得用移动端分享页 + 微信 UA 才拿得到真视频；
- **小红书**：直链要带 Referer 才生效，普通请求一律 403；
- **抖音**：音视频是分开的两条流，下完还得合并。

这些坑都趟过了，代码里每一处都有注释说明为什么这么写。

**不止是下载器。** v1.0 起它是**知识素材引擎**：刷到讲得好的知识博主 → 复制主页 → 筛高赞干货 → 「仅留文案」批量提文案（省 90% 硬盘）→ 一键出**出版级知识 PDF 手册**。

Claude Code、Cursor、Codex、Antigravity、OpenClaw 都能通过 MCP 全自动跑完这条链路：`ed_collect(mode=transcript_only)` → `ed_corpus` → `ed_render_pdf`。

## 三种用法，按需选

| 用法 | 适合谁 | 怎么起 |
| --- | --- | --- |
| **CLI** | 习惯命令行、想写脚本 | `everything-down serve` / `collect <url>` |
| **MCP** | 用 AI Agent 干活的人 | 接进 Claude Code / Cursor / Codex |
| **DSH 插件** | 想要图形界面 + 免费本地语音转写 | 装进 DSH，设置页多一个工作台 |

## 支持平台

| 平台 | 视频 | 图集 | 作者主页 | 备注 |
| --- | --- | --- | --- | --- |
| 快手 | ✅ | ✅ | — | 移动端分享页，无水印 |
| 小红书 | ✅ | ✅ | — | 桌面页抓流，无水印 |
| 抖音 | ✅ | ✅ | ✅ | 必须登录；音视频分轨自动合并 |
| B站 | ✅ | — | — | 未登录最高 480P |
| 西瓜 / 微博 | ✅ | — | — | 公开内容 |
| YouTube / TikTok / X / Instagram / Facebook | ✅ | — | — | 需要能连境外网络 |
| 淘宝 / 天猫 | — | — | — | 商品图 ✅，商品视频多半抓不到（平台风控） |
| 京东 | — | — | — | 商品图 + 商品视频，免登录 |
| 拼多多 | — | — | — | 商品图 ✅，视频看商品本身 |

> 抖音现在**必须登录**才给解析（未登录会被验证码页拦住）。面板首页有登录状态条，点「登录抖音」扫码即可，登录态存在本机。

## 18 个 MCP 工具

Agent 调这几个就够了：

| 工具 | 干什么 |
| --- | --- |
| **`ed_collect`** | **一站式**：自动识别链接类型（单视频/图集/作者主页/商品/批量），下载 + 可选提取文案，一次返回本地路径与元数据 |
| **`ed_setup`** | **一键补齐 ffmpeg / yt-dlp**：流式下载到私有工具箱，免管理员权限，装完立即可用 |
| **`ed_corpus`** | **把博主/分类/选定素材的文稿合并成单个 .md/.txt**，Agent 一次读完，省掉逐条读文稿 |
| **`ed_render_pdf`** | **本地 Chrome 渲染出版级 PDF**：markdown（Agent 自己提炼完直接出书，零 Key）/ raw（原文合集）/ ai（插件内模型提炼） |
| `ed_shop` | 电商商品图与商品视频（淘宝/京东/拼多多） |
| `ed_transcribe` | 给视频提取文案（队列任务或素材库历史素材都行） |
| `ed_transcript` | 读文稿：分镜表 / SRT 字幕 / 纯文本 / 结构化 JSON |
| `ed_library` | 搜本地素材库、打分类、导出 Markdown 清单 |
| `ed_health` | 体检：依赖、登录态、境外网络、缓存占用 |
| `ed_panel` | 拿工作台地址（登录、手动挑作品） |
| `ed_parse` | 只解析不下载 |
| `ed_download` / `ed_batch` | 单条 / 多条入队 |
| `ed_tasks` | 队列：查进度、重试、取消、移除、打开文件、重试全部失败、清空 |
| `ed_author` | 抖音作者主页列表与批量下载（支持关键词过滤） |
| `ed_gallery` / `ed_gallery_download` | 图集解析与保存 |
| `ed_settings` | 查看/修改保存目录、并发、打开方式 |

## 安装

### 方式 A：独立使用 / 接任意 AI Agent（不需要 DSH）

```bash
git clone https://github.com/hzwym8912-code/dsh-everything-down.git
cd dsh-everything-down
```

**先体检，缺什么按提示装：**

```bash
node bin/cli.js doctor
```

**起工作台（浏览器打开可视化界面）：**

```bash
node bin/cli.js serve --open
```

Windows 用户也可以直接双击 **`scripts\start-standalone.bat`**（自动检查 Node、启动并打开浏览器）。

**接进 AI Agent（MCP）：**

```bash
node bin/cli.js mcp-config --client cursor    # 也支持 claude / codex / antigravity
```

把输出的 JSON 合并进客户端配置即可（`mcp-config` 给的是本机 node 绝对路径，克隆到哪都能用）。也可以手写：

```json
{
  "mcpServers": {
    "everything-down": {
      "command": "node",
      "args": ["<克隆目录>/bin/mcp.js"]
    }
  }
}
```

> 不想手动 clone 也可以用 npx 直接从 GitHub 拉起：`"command": "npx", "args": ["-y", "github:hzwym8912-code/dsh-everything-down", "mcp"]`（发布到 npm 后可简写为 `["-y", "dsh-everything-down", "mcp"]`）。

**命令行直接采集：**

```bash
node bin/cli.js collect "https://v.douyin.com/xxxxx/" --transcribe
node bin/cli.js collect "https://item.taobao.com/item.htm?id=123" --json
```

### 方式 B：作为 DSH 插件安装（可选）

装了 [DSH](https://github.com/deepseek-ai) 的话，两条命令装进插件：

```powershell
git clone https://github.com/hzwym8912-code/dsh-everything-down.git
cd dsh-everything-down
powershell -ExecutionPolicy Bypass -File scripts\install.ps1
```

装完**重启 DSH 客户端**，设置左侧出现 **Everything down**，点进去就是完整工作台。

作为插件运行的额外好处：**自动复用宿主的本地语音识别模型**（SenseVoice），转文字免费、不联网、不用填 API key。

卸载（连同设置和任务记录一起删）：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\uninstall.ps1 -PurgeData
```

### 外部依赖（v1.2 起可一键补齐）

插件本身不打包这些，`doctor` 和面板「设置 → 环境依赖」都会提示。**缺 ffmpeg / yt-dlp 时不用自己开终端**：

```powershell
everything-down setup            # 只补缺的，下到私有工具箱，免管理员权限
everything-down setup ffmpeg     # 只补 ffmpeg（含 ffprobe）
everything-down setup --json     # 给脚本 / Agent 消费
```

- 产物落在 `~/.everything-down/bin`，不写系统目录；**装完立刻生效，不用重启面板**。
- 面板顶部有缺依赖横幅，点「一键自动补齐」同样效果；Agent 可以直接调 `ed_setup`。
- 也可以继续用系统包管理器（二选一，不冲突）：

| 依赖 | 用在哪 | 一键补齐 | 手动安装 |
| --- | --- | --- | --- |
| **Chrome / Edge** | 抖音、快手、小红书开网页抓流 | ✗（请自行安装） | 装 Chrome 或 Edge |
| **ffmpeg** | 合并音视频、转码、提取音频 | ✓（Windows） | `winget install Gyan.FFmpeg` |
| **yt-dlp** | B站、微博、YouTube、TikTok 等 | ✓ | `winget install yt-dlp` |

> macOS / Linux 的 ffmpeg 不做 sudo 安装，`setup` 会给出 `brew install ffmpeg` / `sudo apt install -y ffmpeg` 建议；yt-dlp 仍可自动下载。

### 独立运行（不装 DSH）怎么配语音转写

独立模式没有 DSH 宿主自带的本地语音模型，推荐用**硅基流动的免费 SenseVoice**：

1. 打开面板 → 设置 →「语音转文字」→ 选「硅基流动（推荐·免费）」
2. 到 [cloud.siliconflow.cn/account/ak](https://cloud.siliconflow.cn/account/ak) 注册并复制 API Key
3. 粘贴到 API Key 输入框 → 保存

接口地址和模型名会自动预填 `https://api.siliconflow.cn/v1` 与 `FunAudioLLM/SenseVoiceSmall`，不用手敲。

## 用法

### 图形界面

1. 打开面板 → 左侧「下载台」
2. 粘贴链接（一行一条，或整段分享文案）
3. 点「开始解析」或「识别并排队」
4. 下完的视频进「素材库」，可按平台或自建分类归档
5. 需要文字稿就点「提取文案」，能导出 TXT / 字幕 SRT / 分镜表

### 和 Agent 对话（MCP 接好之后）

> **你**：这条抖音帮我下下来，顺便把文案提出来 `https://v.douyin.com/xxxxx/`

Agent 会调 `ed_collect`（带 `transcribe: true`），拿回文件路径、时长、文案字数，再问你要不要完整分镜表。

> **你**：这个淘宝商品的图和视频我要

Agent 会调 `ed_shop`。如果商品视频拿不到（淘宝风控），它会如实告诉你这是平台限制，建议手机 App 保存。

> **你**：之前下过的那个讲「早起」的视频在哪？

Agent 会调 `ed_library` 搜关键词，直接给你本地路径。

## 知识 PDF 引擎（v1.0 新增）

把一个博主的多期视频变成一本能直接看的 PDF 手册，全程在本机：

1. **作者主页**筛干货：🔥高赞优先 / ⏱️时长优先 / 关键词 / 只看 ≥60 秒。
2. 选「⚡ 仅留文案」→ 下载完自动转文案，**转写成功才删原片**，20 条大约只占 1.8MB。
3. 素材库「按博主聚合」→「✨ 生成知识 PDF」，三选一：
   - **AI 提炼知识 PDF**：内置 3 套模板（深度手册 / 一页速览 / 商业拆解），长文稿自动分块提炼，不炸上下文。
   - **原文合集 PDF**：零 Key、离线直出，带封面目录页码。
   - **喂给 AI Agent(.md)**：落盘单文件 + 复制提示词，让 Codex / Claude 自己写。
4. 排版 3 套主题：暖橙商务风 / 极简学术白 / 墨绿笔记风。

> PDF 用本机 Chrome 静默渲染，**不装任何额外依赖**。AI 提炼是可选的——不配 Key 也能出原文 PDF，或让 Agent 用自己的大脑写。

### 仅留文案的安全保证

- 必须**语音转写完全成功**、文稿已落盘且正文非空，才允许删除原 `.mp4`；
- 转写失败、没配语音服务、空稿 —— **绝不删原片**，并提示「已为您保留原视频」；
- 删之前先抽永久封面，素材库显示绿色「⚡ 仅文案」徽标，不是红色报错。

## 功能

| 功能 | 说明 |
| --- | --- |
| **自动检查更新** | 面板打开后静默查新版本（6 小时缓存），顶栏亮起「新版本 vX.Y.Z」，点一下就能更新 |
| **批量粘贴** | 一行一条，一次贴几十条链接，自动识别、一起排队 |
| **作者主页**（抖音） | 列出博主全部作品，勾选批量下载，支持关键词过滤 |
| **素材库** | 下载过的自动归档：缩略图网格、搜索、按平台或自建分类筛选、导出清单 |
| **博主订阅**（抖音） | 关注博主，检查新作品，一键入队 |
| **文字稿** | 下载完转文字（默认用本机模型，免费不联网），导出 TXT / SRT / 分镜表 |
| **网购商品** | 淘宝/京东/拼多多商品原图与商品视频 |
| **转 MP3** | 已下载的视频一键提取音频 |
| **实时进度** | 速度、剩余时间、断点续传、失败自动重试 |
| **画质选择** | 最好 / 1080P / 720P / 480P（对 B站、YouTube 等生效） |
| **打开方式** | 系统播放器 / 剪映 / 自定义程序 |

## 更新

有新版本会自动提醒，也可以手动：

```bash
node bin/cli.js update --check    # 只看有没有新版
node bin/cli.js update            # 有新版就更新
```

- **Git 安装**：更新前会检查有没有本地未提交改动，有就拒绝更新（绝不覆盖你的改动）。
- **压缩包安装**：先备份到 `~/.everything-down/update-backup/`，再覆盖；失败自动回滚。
- 更新只动程序文件（`lib/`、`bin/`、`scripts/`、文档），**绝不碰你的下载、素材库和登录态**。
- 面板更新的：独立运行版会自动重启并刷新；DSH 插件版会提示你重启 DSH 客户端。

## 常见问题

**为什么解析不到抖音？**
抖音现在要求登录。点首页的「登录抖音」扫码，登录态会存在本机，下次直接用。登录态会过期，过期了重新扫一次。

**快手/小红书要不要登录？**
不用，公开内容直接能下。

**下载的视频在哪？**
默认 `D:\下载\短视频\{平台名}\`，可以在「设置 → 保存目录」里改。

**淘宝商品视频为什么抓不到？**
淘宝会把自动化浏览器判为「访问异常」并降级页面，视频区不加载、接口也不下发视频数据。无头、伪装指纹、有头窗口三种方式都试过，都被拦。商品图不受影响。要淘宝商品视频只能用手机 App 保存。

**能下私密/会员内容吗？**
不能。只下你自己登录后能看到的公开内容。

**B站为什么只有 480P？**
未登录的上限。在插件里登录 B站浏览器档案后可以更高。

**想加新平台？**
看 [docs/CONTRIBUTING_ADAPTER.md](./docs/CONTRIBUTING_ADAPTER.md)，加一个平台通常只改两个文件。

## 许可

[MIT](./LICENSE)

---

<div align="center">
<sub>English: <a href="./README.en.md">README.en.md</a> · 更新记录: <a href="./CHANGELOG.md">CHANGELOG.md</a></sub>
</div>
