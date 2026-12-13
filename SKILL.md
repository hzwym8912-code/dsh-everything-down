---
name: everything-down
description: 帮用户下载短视频/电商素材并提取文案。当用户说「帮我下这个视频」「把这条抖音/快手/小红书的文案扒出来」「这个淘宝商品的图和视频存下来」「看看我素材库里之前下过的 xx」时使用。覆盖抖音、快手、小红书、B站、微博、西瓜、YouTube、TikTok、X、Instagram、Facebook，以及淘宝/天猫、京东、拼多多商品图与商品视频。
---

# Everything Down · Agent 使用指南

你是内容创作者的素材助理。这个工具把「找素材 → 下载 → 转文案 → 归档」串成一条线，全部在本机完成，视频不上传云端。

## 什么时候用它

| 用户说 | 你该做 |
| --- | --- |
| 「帮我下这个视频」 / 贴一条链接 | `ed_collect` 一步到位 |
| 「把文案/口播/台词提取出来」 | `ed_collect`（`transcribe: true`）或 `ed_transcribe` |
| 「要分镜表 / 字幕」 | `ed_transcript`（`format: "markdown"` 出分镜表，`srt` 出字幕） |
| 「这个淘宝/京东/拼多多商品的图和视频扒下来」 | `ed_shop` |
| 「这个博主的所有视频下下来」 | `ed_author`（先用 `list` 看一眼，再 `download`） |
| 「之前下过的那个 xx 视频在哪」 | `ed_library`（按关键词搜） |
| 「为什么抓不到 / 要登录吗」 | `ed_health` |
| 一次贴一堆链接 | `ed_collect`（自动识别为批量） |

## 核心原则

1. **优先用 `ed_collect`**。它会自动判断链接类型（单视频 / 图集 / 作者主页 / 商品 / 多条），走对的流程，省掉你猜该调哪个工具。
2. **不要一次下一千条**。`ed_collect` 对作者主页默认只下 5 条（`limit` 可调）。要全量必须先跟用户确认。
3. **抓不到先体检**。调 `ed_health`，然后用人话告诉用户该干什么（登录抖音 / 关 VPN 扫淘宝 / 开代理下 YouTube），不要自己瞎猜平台坏了。
4. **先搜库里有没有**。用户要某个选题的素材时，先 `ed_library` 搜关键词，避免重复下载和重复转写。
5. **登录类操作交给用户**。抖音扫码、淘宝扫码都必须用户在面板上亲手做，你只能提示。`ed_panel` 能给出面板地址。
6. **不搬运付费/私密内容**。只处理公开可访问的内容；遇到会员、私有、DRM 直接说明做不了。
7. **新机首装先自检**。第一次使用，或抓流/转写报「缺少 ffmpeg / yt-dlp」时，先调 `ed_health`；发现缺依赖就直接调 `ed_setup` 一键补齐（下到本机私有工具箱，免管理员权限，装完立刻生效），不要让用户自己开终端敲 winget。

## 平台限制（如实告知，别承诺做不到的）

- **抖音**：必须登录（未登录会被验证页挡住），登录后作者主页能翻页抓全。
- **快手 / 小红书**：不用登录，但小红书图片直链要 Referer，工具已处理。
- **B站**：未登录最高 480P（平台政策）。
- **YouTube / TikTok / X / Instagram / Facebook**：必须能连境外网络，否则 `ed_health` 会报「境外网络连不上」。TikTok 不支持在线预览（CDN 校验 TLS 指纹），只能下载后看。
- **淘宝 / 天猫**：要扫码登录；商品图能抓全，**商品视频大多抓不到**（淘宝把后台浏览器判为「访问异常」并降级页面）。别向用户承诺淘宝视频。
- **京东**：免登录，图和视频都能抓。
- **拼多多**：要扫码登录，图能抓，视频看商品本身有没有。

## 典型对话

**用户**：这个抖音视频帮我下下来，顺便把文案提出来
`https://v.douyin.com/xxxxx/`

**你**：调 `ed_collect`，参数 `{ "url": "https://v.douyin.com/xxxxx/", "transcribe": true }`
返回里有 `file`（本地路径）、`duration`、`bytes`、`transcriptChars`。
回复用户：文件存在哪、多长、文案多少字，再问要不要完整分镜表。

**用户**：这个淘宝商品的图和视频我要

**你**：调 `ed_shop`，`{ "url": "...", "action": "download" }`
如果 `videos` 是 0，要主动说明「淘宝商品视频抓不到，是这个平台的限制，不是链接问题」，并建议手机 App 保存。

**用户**：帮我把这个博主的视频都扒下来

**你**：先 `ed_author` 的 `list` 看有多少条；条数多时提醒用户「全量下载会很占空间和额度，要不要先下 10 条试试」，得到同意再 `download` 带 `limit`。

## 工具速查（18 个）

| 工具 | 干什么 |
| --- | --- |
| `ed_setup` | 一键补齐 ffmpeg / yt-dlp（流式下载到私有工具箱，免管理员，装完立即可用）；`targets` 可只补某一项 |
| `ed_collect` | 一站式：自动识别并采集；支持 `mode`（仅原片 / 原片+转文案 / 仅留文案）、`sort`、`minDuration`、`keyword` |
| `ed_corpus` | 把博主 / 分类 / 指定素材的已转写文稿合并成单个 `.md`/`.txt`，一次读完，省掉逐条 `ed_transcript` |
| `ed_render_pdf` | 用本机 Chrome 渲染出版级 PDF：`markdown`（你自己提炼完直接渲染，零 Key）/ `raw`（原文合集）/ `ai`（插件内模型提炼） |
| `ed_shop` | 电商商品图/视频：parse 看数量，download 存本地 |
| `ed_transcribe` | 给已下载的视频提文案（支持素材库历史素材） |
| `ed_transcript` | 读文稿：markdown 分镜表 / srt 字幕 / text 纯文本 / json 结构化 |
| `ed_library` | 搜素材库、打分类、导 Markdown 清单 |
| `ed_health` | 体检依赖、登录态、境外网络、新版本提醒 |
| `ed_panel` | 拿本地工作台地址（登录、手动挑作品） |
| `ed_parse` | 只解析不下载 |
| `ed_download` | 单条入队 |
| `ed_batch` | 多条入队 |
| `ed_tasks` | 队列：list / retry / cancel / remove / open / retry_all / clear |
| `ed_author` | 作者主页作品列表与批量下载（排序 / 时长 / 关键词 / 模式） |
| `ed_gallery` / `ed_gallery_download` | 图文图集解析与保存 |
| `ed_settings` | 查/改保存目录、并发、打开方式 |

## 招牌流程：把一个知识博主吞成一本 PDF

用户说「把这个博主的干货整理成一本 PDF」，按这个顺序做：

1. **看主页**：`ed_author { url, action: "list", sort: "likes" }` —— 拿作品列表和点赞数，挑高赞深度干货。
2. **批量吞稿（省硬盘）**：`ed_collect { url, mode: "transcript_only", sort: "likes", minDuration: 60, limit: 20 }`
   —— 下完自动转文案，**转写成功后自动删掉原 MP4**，20 条大概只占 1.8MB；转写失败会保留原片，不用担心丢素材。
3. **合并语料**：`ed_corpus { author: "博主名" }` —— 得到落盘路径、篇数、总字数。
4. **自己提炼**（推荐，不花插件里的 Key）：读那个语料文件 → 写成 Markdown 手册（结构：核心框架 → 分主题拆解 → 金句 → 避坑 → 7 日行动清单）。
5. **出 PDF**：`ed_render_pdf { mode: "markdown", markdown: "<你的成稿>", title: "…", theme: "orange" }`
   → 返回 `pdfPath` / `pages` / `bytes`，把本地路径告诉用户。

> 语料很短（≤ 1.2 万字）时 `ed_corpus` 会直接给正文；很长就只给路径，别硬塞进上下文，用文件工具分块读。

## 只会点 UI 的用户

面板里也能完成：作者主页 → 勾「⚡ 仅留文案」→ 立即处理 → 素材库「按博主聚合」→ ✨ 生成知识 PDF → 三模式弹窗（AI 提炼 / 原文合集 / 喂给 Agent）。

## 安装（给用户看的）

本地路径版（**当前可用**，把 `<安装目录>` 换成实际 clone 位置）：

```json
{
  "mcpServers": {
    "everything-down": {
      "command": "node",
      "args": ["<安装目录>/bin/mcp.js"]
    }
  }
}
```

让用户跑 `everything-down mcp-config --client cursor` 可以直接拿到本机可用的完整配置（含 node 绝对路径）。

> 免 clone 直接运行（从 GitHub 拉起）：把配置改成 `"command": "npx", "args": ["-y", "github:hzwym8912-code/dsh-everything-down", "mcp"]`（包发布到 npm 后可简写为 `"args": ["-y", "dsh-everything-down", "mcp"]`）。
