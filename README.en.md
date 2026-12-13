<div align="center">

# Everything Down

**Agent-first watermark-free video & e-commerce asset engine**

**Kuaishou and Xiaohongshu work too** — most downloaders cannot do these two

[![MIT](https://img.shields.io/badge/license-MIT-2ea44f?style=flat-square)](./LICENSE)
[![Windows](https://img.shields.io/badge/platform-Windows-0078d4?style=flat-square)]()
[![Node](https://img.shields.io/badge/node-%3E%3D18-339933?style=flat-square)]()
[![MCP](https://img.shields.io/badge/MCP-2.0-7c3aed?style=flat-square)]()
[![Version](https://img.shields.io/badge/version-1.2.3-f2560d?style=flat-square)]()

<img src="assets/hero.jpg" alt="Everything Down" width="100%" />

<sub>Download → archive → transcript, in one pipeline. Everything runs locally; videos never leave your machine.</sub>

</div>

---

## Why this one

Downloaders for Douyin are common. **Ones that reliably handle Kuaishou and Xiaohongshu are rare.**

This project is built around those two platforms:

- **Kuaishou**: the desktop page only plays the recommendation feed, never the target video — you need the mobile share page plus a WeChat UA.
- **Xiaohongshu**: media URLs require a Referer header, otherwise a plain request gets 403.
- **Douyin**: audio and video are two separate streams and must be merged after download.

All of these are solved, and the code comments explain why each workaround exists.

**It is more than a downloader.** It is an asset engine for AI agents: Claude Code, Cursor, Codex, Antigravity and OpenClaw can drive it over MCP, turning "download this clip, extract the script, file it in my library" into one request.

## Three ways to use it

| Mode | For whom | How |
| --- | --- | --- |
| **CLI** | Terminal users, scripting | `everything-down serve` / `collect <url>` |
| **MCP** | People working with AI agents | Hook into Claude Code / Cursor / Codex |
| **DSH plugin** | Want a GUI plus free local speech-to-text | Install into DSH |

## Supported platforms

| Platform | Video | Gallery | Creator page | Notes |
| --- | --- | --- | --- | --- |
| Kuaishou | ✅ | ✅ | — | Mobile share page, watermark-free |
| Xiaohongshu | ✅ | ✅ | — | Desktop page sniffing, watermark-free |
| Douyin | ✅ | ✅ | ✅ | Login required; split streams merged automatically |
| Bilibili | ✅ | — | — | 480P cap when logged out |
| Xigua / Weibo | ✅ | — | — | Public content |
| YouTube / TikTok / X / Instagram / Facebook | ✅ | — | — | Requires access to overseas networks |
| Taobao / Tmall | — | — | — | Product images ✅, product video usually blocked by anti-bot |
| JD | — | — | — | Images and video, no login |
| Pinduoduo | — | — | — | Images ✅, video depends on the listing |

> Douyin **requires a login** to parse (logged-out requests hit a captcha wall). Use the login banner on the home screen; the session is stored locally.

## 18 MCP tools

| Tool | Purpose |
| --- | --- |
| **`ed_collect`** | **One-stop**: detects link type (video / gallery / creator / product / batch), downloads, optionally transcribes, returns local paths and metadata |
| **`ed_setup`** | **One-click ffmpeg / yt-dlp bootstrap**: streams into the private toolbox, no admin rights, usable immediately |
| `ed_shop` | E-commerce images and video (Taobao / JD / Pinduoduo) |
| `ed_transcribe` | Extract a transcript from a video (queued task or library item) |
| `ed_transcript` | Read a transcript: storyboard / SRT / plain text / structured JSON |
| **`ed_corpus`** | **Merge transcripts of a creator / category / selected items into one .md/.txt** so an agent can read it in a single pass |
| **`ed_render_pdf`** | **Render a publication-grade PDF with local Chrome**: markdown (agent writes it, zero key) / raw (original collection) / ai (in-app model) |
| `ed_library` | Search the local library, assign categories, export Markdown |
| `ed_health` | Diagnostics: dependencies, logins, overseas network, cache usage |
| `ed_panel` | Get the local workbench URL (login, manual picking) |
| `ed_parse` | Parse only, no download |
| `ed_download` / `ed_batch` | Queue one / many links |
| `ed_tasks` | Queue: status, retry, cancel, remove, open file, retry all, clear |
| `ed_author` | Douyin creator page listing and bulk download (with keyword filter) |
| `ed_gallery` / `ed_gallery_download` | Gallery parsing and saving |
| `ed_settings` | View or change save directory, concurrency, open-with |

## Install

### Option A: standalone / any AI agent (no DSH needed)

```bash
git clone https://github.com/hzwym8912-code/dsh-everything-down.git
cd dsh-everything-down
```

**Check the environment first:**

```bash
node bin/cli.js doctor
```

**Start the workbench:**

```bash
node bin/cli.js serve --open
```

On Windows you can also double-click **`scripts\start-standalone.bat`** (checks Node, starts, opens the browser).

**Connect an AI agent (MCP):**

```bash
node bin/cli.js mcp-config --client cursor    # also claude / codex / antigravity
```

Merge the JSON into your client config (`mcp-config` emits local absolute paths, so it works from any clone location). Or write it by hand:

```json
{
  "mcpServers": {
    "everything-down": {
      "command": "node",
      "args": ["<clone-dir>/bin/mcp.js"]
    }
  }
}
```

> You can also launch directly from GitHub without cloning: `"command": "npx", "args": ["-y", "github:hzwym8912-code/dsh-everything-down", "mcp"]` (or `["-y", "dsh-everything-down", "mcp"]` once published to npm).

**Collect from the command line:**

```bash
node bin/cli.js collect "https://v.douyin.com/xxxxx/" --transcribe
node bin/cli.js collect "https://item.taobao.com/item.htm?id=123" --json
```

### Option B: as a DSH plugin (optional)

If you use [DSH](https://github.com/deepseek-ai):

```powershell
git clone https://github.com/hzwym8912-code/dsh-everything-down.git
cd dsh-everything-down
powershell -ExecutionPolicy Bypass -File scripts\install.ps1
```

Restart the DSH client, then open **http://127.0.0.1:7788**.

Running as a plugin also lets it reuse the host's **local speech recognition model** (SenseVoice) — free, offline, no API key.

Uninstall (including settings and task history):

```powershell
powershell -ExecutionPolicy Bypass -File scripts\uninstall.ps1 -PurgeData
```

### External dependencies (one-click install since v1.2)

Not bundled; `doctor` and the in-app dependency panel will tell you what is missing. **No terminal archaeology needed for ffmpeg / yt-dlp**:

```powershell
everything-down setup            # fill only what is missing, into the private toolbox, no admin rights
everything-down setup ffmpeg     # ffmpeg only (ffprobe included)
everything-down setup --json     # machine-readable output for scripts / agents
```

- Everything lands in `~/.everything-down/bin`; **it takes effect immediately, no restart**.
- The panel shows a banner when something is missing — click "auto-install" for the same result. Agents can call `ed_setup`.
- System package managers still work (either way, they coexist):

| Dependency | Used for | One-click | Manual |
| --- | --- | --- | --- |
| **Chrome / Edge** | Douyin, Kuaishou, Xiaohongshu need a real browser | ✗ | install Chrome or Edge |
| **ffmpeg** | merging, transcoding, audio extraction | ✓ (Windows) | `winget install Gyan.FFmpeg` |
| **yt-dlp** | Bilibili, Weibo, YouTube, TikTok | ✓ | `winget install yt-dlp` |

> On macOS / Linux, ffmpeg is never installed with sudo: `setup` prints `brew install ffmpeg` / `sudo apt install -y ffmpeg` instead. yt-dlp is still downloadable automatically.

### Standalone mode: free speech-to-text in 3 steps

Standalone (no DSH host) has no bundled local ASR. Use the free SiliconFlow SenseVoice model:

1. Panel → Settings → **Transcribe** → choose **SiliconFlow (recommended · free)**
2. Create a key at [cloud.siliconflow.cn/account/ak](https://cloud.siliconflow.cn/account/ak)
3. Paste it into the API Key field and save

The base URL and model (`FunAudioLLM/SenseVoiceSmall`) are pre-filled for you.

## Usage

### GUI

1. Open the workbench, go to **Download**
2. Paste links (one per line, or a whole share message)
3. Click **Parse** or **Detect and queue**
4. Finished videos land in **Library**, filterable by platform or your own categories
5. Click **Extract transcript** for text, then export TXT / SRT / storyboard

### Talking to your agent (with MCP connected)

> **You**: Download this Douyin clip and extract the script: `https://v.douyin.com/xxxxx/`

The agent calls `ed_collect` with `transcribe: true`, then reports the file path, duration and character count, and asks whether you want the full storyboard.

> **You**: I want the images and video from this Taobao listing

The agent calls `ed_shop`. If the product video is unavailable (Taobao anti-bot), it says so plainly and suggests saving it from the mobile app.

> **You**: Where is that video about "early rising" I downloaded before?

The agent searches `ed_library` and gives you the local path.

## Knowledge PDF engine (new in v1.0)

Turn a creator's back catalogue into a readable PDF handbook, entirely local:

1. **Creator page** filters: most-liked / longest / keyword / only ≥60s.
2. Choose "⚡ transcript only" — after download it transcribes and then **deletes the MP4 only if transcription fully succeeded**; 20 clips take ~1.8MB.
3. Library → "Group by creator" → "Generate knowledge PDF", three options:
   - **AI-distilled PDF**: 3 built-in templates (handbook / one-page brief / business breakdown), long corpora are map-reduced automatically.
   - **Raw collection PDF**: zero key, offline, with cover / TOC / page numbers.
   - **Feed an AI agent (.md)**: writes one file plus a ready-to-paste prompt.
4. 3 print themes: warm orange / minimal academic / forest green.

> PDFs are rendered by your local Chrome — **no extra dependency**. AI distillation is optional: without a key you still get a raw PDF, or let your agent write it.

### Transcript-only safety

- The original `.mp4` is deleted **only** after transcription fully succeeds, the transcript is on disk and non-empty.
- On failure, missing speech service, or an empty transcript, the original is **never** deleted.
- A permanent cover is extracted first, and the library shows a green "⚡ transcript only" badge rather than a red error.

## Features

| Feature | Description |
| --- | --- |
| **Auto update check** | Silently checks for a new version on launch (6h cache); a badge appears in the top bar and one click updates |
| **Batch paste** | One link per line, dozens at once, auto-detected and queued |
| **Creator pages** (Douyin) | List every work, pick and download in bulk, keyword filter |
| **Library** | Automatic archive with thumbnails, search, platform/category filters, export |
| **Subscriptions** (Douyin) | Follow creators, check for new works, queue in one click |
| **Transcripts** | Local speech-to-text (free, offline), export TXT / SRT / storyboard |
| **Product assets** | Taobao / JD / Pinduoduo product images and video |
| **Extract MP3** | One click on any finished video |
| **Live progress** | Speed, ETA, resume, automatic retries |
| **Quality presets** | Best / 1080P / 720P / 480P (Bilibili, YouTube, other yt-dlp platforms) |
| **Open with** | System player / Jianying / custom program |

## Updating

New versions show up automatically. You can also update by hand:

```bash
node bin/cli.js update --check    # just check
node bin/cli.js update            # update if there is a new version
```

- **Git install**: refuses to update when the working tree has uncommitted changes — your edits are never overwritten.
- **Zip install**: backs up program files to `~/.everything-down/update-backup/` first, then overwrites; rolls back automatically on failure.
- Only program files (`lib/`, `bin/`, `scripts/`, docs) are touched. **Your downloads, library and login sessions are never modified.**
- Standalone builds restart themselves and refresh the page; the DSH plugin build asks you to restart the DSH client.

## FAQ

**Why does Douyin fail to parse?** It now requires a login. Use the login button on the home screen; the session is stored locally and expires occasionally — scan again when it does.

**Do Kuaishou and Xiaohongshu need a login?** No, public content works directly.

**Where are the files?** Default `D:\下载\短视频\{platform}\`, configurable in Settings.

**Why is Taobao product video unavailable?** Taobao treats automated browsers as anomalous, downgrades the page, and stops serving video data. Headless, fingerprint-spoofed and headful offscreen browsers were all blocked. Product images are unaffected. Save Taobao product video from the mobile app instead.

**Can it download private or paid content?** No. Only what your own session can already open.

**Why is Bilibili capped at 480P?** That is the logged-out limit. Log into a Bilibili profile for higher quality.

**How do I add a platform?** See [docs/CONTRIBUTING_ADAPTER.md](./docs/CONTRIBUTING_ADAPTER.md); adding one usually touches two files.

## License

[MIT](./LICENSE)

---

<div align="center">
<sub>Chinese: <a href="./README.md">README.md</a> · Changelog: <a href="./CHANGELOG.md">CHANGELOG.md</a></sub>
</div>
