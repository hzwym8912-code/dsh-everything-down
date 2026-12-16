/**
 * Everything down — 本地面板服务
 * 提供 HTML 面板 + JSON API（解析 / 下载 / 任务 / 设置）。
 */
import { createServer as createHttpServer } from 'node:http'
import { connect as netConnect } from 'node:net'
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync, unlinkSync, rmSync, copyFileSync, readdirSync, renameSync, openSync, writeSync, fsyncSync, closeSync } from 'node:fs'
import { join, dirname, basename, extname, resolve, sep } from 'node:path'
import { homedir, freemem } from 'node:os'
import { fileURLToPath } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { sniff, sniffOne, downloadFile, merge, extractAudio, extractThumb, extractUrl, platformOf, safeName, run, pick, FFMPEG, YTDLP, UA, WX_UA, shutdownBrowser, listAuthor, openAuthorLogin, authorLoginState, ytdlpArgs, tiktokArgs, galleryOne, browserFound, AUTHOR_PROFILE, shopOne, openShopLogin, shopLoginState, findChrome, findFfmpeg, findYtdlp, clearToolCache, isBilibiliAuthorUrl, extractBilibiliUid, listBilibiliAuthor, clipVideoSegment, sliceSrtForRange, isBilibiliShortUrl, resolveBilibiliShortUrl } from './engine.js'
import { transcribeVideo, transcribeLocal, toSrt } from './transcribe.js'
import { checkUpdate, applyUpdate, clearUpdateCache } from './updater.js'
import { buildBookHtml, renderHtmlToPdf, synthesizeKnowledgeMarkdown, testLlmConnection, themeInfo, listTemplates, templateMeta, TEMPLATE_KEYS, askWithLlm } from './pdf.js'
import { getSetupState, setupTools, getBinDir } from './setup.js'

const APP_VERSION = (function () {
  try {
    const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'))
    return String(pkg.version || '0.7.0')
  } catch (e) { return '0.7.0' }
})()

// 宿主自带的本地语音服务（SenseVoice），没有就是 null
let hostStt = null
export function setHostSpeech(stt) { hostStt = stt || null }
export function hasHostSpeech() { return !!hostStt }

const DATA_DIR = process.env.ED_DATA_DIR || join(homedir(), '.everything-down')
const SETTINGS_FILE = join(DATA_DIR, 'settings.json')
// MCP 那边会带 ED_TASKS_SUFFIX，让它用自己的任务文件，避免和 DSH 面板互相覆盖
const TASKS_FILE = join(DATA_DIR, 'tasks' + (process.env.ED_TASKS_SUFFIX || '') + '.json')
const LIBRARY_FILE = join(DATA_DIR, 'library' + (process.env.ED_TASKS_SUFFIX || '') + '.json')
const SUBSCRIPTIONS_FILE = join(DATA_DIR, 'subs' + (process.env.ED_TASKS_SUFFIX || '') + '.json')
const TRANSCRIPT_DIR = join(DATA_DIR, 'transcripts')
const THUMBS_DIR = join(DATA_DIR, 'thumbs')

const DEFAULT_SETTINGS = {
  saveDir: existsSync('D:\\') ? 'D:\\下载\\短视频' : join(homedir(), 'Downloads', '短视频'),
  byPlatform: true,
  byDate: false,
  naming: 'platform_title',
  conflict: 'rename',    // rename=自动编号 | overwrite=覆盖 | skip=跳过
  defaultAction: 'download', // download=单条直接下载 | preview=先解析预览
  theme: 'light',        // light | dark | auto
  quality: 'best',
  concurrency: 3,
  panelPort: 0,          // 0 = 用默认 7788（被占用会自动往后找，设置页会自己跟上）
  openWith: 'default',   // default=系统播放器 | jianying=剪映 | custom=自定义程序
  openWithPath: '',      // 自定义程序的 exe 路径
  retry: true,
  openAfter: false,
  proxy: '',
  cookieFrom: '',
  stats: { count: 0, bytes: 0 },
  libCats: ['待剪辑', '已发过', '灵感参考'],
  ignoredVersion: '',    // 用户选择「忽略此版本」时记下的版本号，不再提示
  transcribe: {
    enabled: false,   // 默认不自动转写：批量下载几十条时自动转写太吵，需要就手动开
    provider: 'local',
    baseUrl: '',
    apiKey: '',
    model: '',
    language: 'zh'
  },
  // v1.0：可选的内置 AI 提炼模型（不填也能用 Agent MCP 模式出 PDF）
  llm: {
    preset: 'deepseek',
    baseUrl: '',
    apiKey: '',
    model: ''
  },
  // v1.0：本地 PDF 排版偏好（v1.3.1：自定义模板）
  pdf: {
    theme: 'orange',
    dir: '',            // 空 = <saveDir>/知识手册
    customTemplates: [] // [{ id, name, prompt, createdAt }]，上限 30
  },
  // v1.0：作者主页默认下载模式
  batch: {
    defaultMode: 'video_transcribe'   // video | video_transcribe | transcript_only
  }
}

function ensureDir(p) { try { mkdirSync(p, { recursive: true }) } catch (e) {} }

const TRANSCRIBE_PROVIDERS = { local: '本地', siliconflow: '硅基流动', glm: 'GLM', openai: 'OpenAI', custom: '自定义' }

/** 工具从哪儿来的：私有工具箱 / WinGet / 系统 PATH（给设置页写 tooltip 用） */
function toolSourceOf(p) {
  if (!p) return ''
  const low = String(p).toLowerCase()
  try {
    if (low.indexOf(getBinDir().toLowerCase()) === 0) return '私有工具箱'
    const la = String(process.env.LOCALAPPDATA || '').toLowerCase()
    if (la && low.indexOf(la) === 0) return 'WinGet'
  } catch (e) {}
  return '系统 PATH'
}

/**
 * 外部依赖体检。这三样不是插件自带的：
 *   Chrome  —— 抖音/快手/小红书要靠它跑页面
 *   ffmpeg  —— 合并音视频、转码、HLS 下载
 *   yt-dlp  —— B站/微博/YouTube 这类站点的解析（Python 写的独立 CLI）
 * 每次调用都重新动态探测，一键补齐完立刻能认出新装好的工具。
 */
function envReport() {
  const probe = function (cmd, args) {
    try {
      const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 8000, windowsHide: true })
      if (r.error) return { ok: false, detail: String(r.error.message || r.error).slice(0, 120) }
      const out = (String(r.stdout || '') + String(r.stderr || '')).trim().split('\n')[0]
      return { ok: r.status === 0, version: out.slice(0, 80) }
    } catch (e) {
      return { ok: false, detail: String(e.message || e).slice(0, 120) }
    }
  }

  const chromePath = findChrome()
  const ff = findFfmpeg()
  const yt = findYtdlp()

  const ffCheck = ff ? probe(ff, ['-version']) : { ok: false, version: '' }
  const ytCheck = yt ? probe(yt, ['--version']) : { ok: false, version: '' }

  // 语音转写项：DSH 宿主里有本地引擎；独立运行必须让用户看到「去配硅基流动」而不是「去 DSH 设置」
  let stt
  if (hostStt) {
    stt = {
      key: 'localstt', name: '本地语音识别（宿主自带）',
      ok: true, version: 'SenseVoice · 就绪', source: 'DSH 宿主', canAutoInstall: false,
      purpose: '提取文案用，免费、不联网',
      install: ''
    }
  } else {
    const t = (loadSettings().transcribe || {})
    const configured = !!(t.apiKey && t.provider && t.provider !== 'local')
    stt = {
      key: 'localstt', name: '语音转写引擎',
      ok: configured,
      version: configured ? ((TRANSCRIBE_PROVIDERS[t.provider] || t.provider) + ' · ' + (t.model || '默认模型') + ' · 已配置') : '',
      source: configured ? '云端 API' : '',
      canAutoInstall: false,
      purpose: '提取文案用（独立运行需要云端引擎，本地引擎只随 DSH 宿主提供）',
      install: configured ? '' : '独立运行推荐选用「硅基流动」免费 SenseVoice 模型，在下方语音转文字中填入 API Key 即可'
    }
  }

  return [
    stt,
    {
      key: 'chrome', name: 'Chrome / Edge',
      ok: !!chromePath, version: chromePath || '', source: toolSourceOf(chromePath), canAutoInstall: false,
      purpose: '抖音、快手、小红书需要它打开页面抓视频地址',
      install: '安装 Chrome 或 Edge 即可（这个不自动装）'
    },
    {
      key: 'ffmpeg', name: 'ffmpeg',
      ok: !!ff && !!ffCheck.ok, version: String(ffCheck.version || ff || '').slice(0, 90),
      source: toolSourceOf(ff), canAutoInstall: process.platform === 'win32',
      purpose: '合并音视频、转 GIF、压缩、HLS 下载',
      install: process.platform === 'win32'
        ? '在工作台点「一键自动补齐」，或运行 everything-down setup ffmpeg（免管理员权限）'
        : (process.platform === 'darwin' ? 'brew install ffmpeg' : 'sudo apt install -y ffmpeg（需要你本人确认）')
    },
    {
      key: 'yt-dlp', name: 'yt-dlp',
      ok: !!yt && !!ytCheck.ok, version: String(ytCheck.version || yt || '').slice(0, 60),
      source: toolSourceOf(yt), canAutoInstall: true,
      purpose: 'B 站、微博等站点的解析（独立命令行工具，不是插件）',
      install: '在工作台点「一键自动补齐」，或运行 everything-down setup yt-dlp（免管理员权限）'
    }
  ]
}

// ---------------------------------------------------------------- 可靠 JSON 持久化（原子写 + .bak 备份 + 损坏隔离恢复）

const _sleepBuf = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null
const quarantinedKeys = new Set()
const FINISHED_TASK_STATUSES = { done: 1, error: 1, cancelled: 1 }

function syncSleepMs(ms) {
  const n = Math.max(1, Math.min(200, Number(ms) || 10))
  if (_sleepBuf) {
    try { Atomics.wait(_sleepBuf, 0, 0, n); return } catch (e) {}
  }
  const end = Date.now() + n
  while (Date.now() < end) {}
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function renameWithRetry(src, dest) {
  const RETRYABLE = { EPERM: 1, EBUSY: 1, EACCES: 1 }
  let lastErr = null
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      renameSync(src, dest)
      return
    } catch (e) {
      lastErr = e
      if (!e || !RETRYABLE[e.code] || attempt === 5) break
      syncSleepMs(12 * (attempt + 1))
    }
  }
  // Windows 杀软/索引器短时占锁兜底：所有原子 rename 重试耗尽后再降级覆写
  if (lastErr && RETRYABLE[lastErr.code] && existsSync(dest)) {
    copyFileSync(src, dest)
    try { unlinkSync(src) } catch (e) {}
    return
  }
  throw lastErr
}

function writeTextAtomically(file, text, doFsync) {
  ensureDir(dirname(file))
  const tmp = file + '.tmp.' + process.pid + '.' + Date.now().toString(36) + '.' + Math.random().toString(16).slice(2, 8)
  let fd = -1
  try {
    fd = openSync(tmp, 'w')
    const buf = Buffer.from(String(text), 'utf8')
    let offset = 0
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset)
    }
    if (doFsync !== false) {
      try { fsyncSync(fd) } catch (e) {}
    }
    closeSync(fd)
    fd = -1
    renameWithRetry(tmp, file)
  } finally {
    if (fd >= 0) { try { closeSync(fd) } catch (e) {} }
    if (existsSync(tmp)) { try { unlinkSync(tmp) } catch (e) {} }
  }
}

function pruneCorruptCopies(file, maxKeep) {
  try {
    const dir = dirname(file)
    const prefix = basename(file) + '.corrupt.'
    const names = readdirSync(dir)
      .filter(function (n) { return n.indexOf(prefix) === 0 })
      .sort()
    const limit = maxKeep || 5
    while (names.length > limit) {
      const old = names.shift()
      try { unlinkSync(join(dir, old)) } catch (e) {}
    }
  } catch (e) {}
}

function quarantineCorruptFile(file) {
  if (!existsSync(file)) return ''
  let key = ''
  try {
    const st = statSync(file)
    key = file + '|' + st.mtimeMs + '|' + st.size
    if (quarantinedKeys.has(key)) return ''
  } catch (e) {}
  const dest = file + '.corrupt.' + Date.now()
  try {
    renameWithRetry(file, dest)
    if (key) quarantinedKeys.add(key)
    pruneCorruptCopies(file, 5)
    return dest
  } catch (e) {
    try {
      copyFileSync(file, dest)
      if (key) quarantinedKeys.add(key)
      pruneCorruptCopies(file, 5)
      return dest
    } catch (e2) {
      return ''
    }
  }
}

function tryParseJsonFile(p, validator) {
  if (!existsSync(p)) return { ok: false, missing: true, value: undefined }
  try {
    const raw = readFileSync(p, 'utf8')
    if (!raw || !raw.trim()) return { ok: false, missing: false, error: 'empty file', value: undefined }
    const val = JSON.parse(raw)
    if (typeof validator === 'function' && !validator(val)) {
      return { ok: false, missing: false, error: 'schema mismatch', value: undefined }
    }
    return { ok: true, missing: false, value: val, raw: raw }
  } catch (e) {
    return { ok: false, missing: false, error: String((e && e.message) || e).slice(0, 120), value: undefined }
  }
}

/**
 * 原子写 JSON：先写同目录临时文件并 fsync，再原子替换目标文件，并同步更新 .bak 快照。
 * 写盘中途崩溃、断电或强杀进程，绝不会留下半截损坏的 JSON。
 */
export function atomicWriteJson(file, data, indent, opts) {
  const o = opts || {}
  const space = indent === undefined ? 1 : indent
  const json = JSON.stringify(data, null, space)
  if (typeof json !== 'string') throw new Error('JSON 序列化结果为空')
  writeTextAtomically(file, json, o.fsync !== false)
  if (o.backup !== false) {
    try {
      writeTextAtomically(file + '.bak', json, false)
    } catch (e) {
      logOpen('json .bak write failed ' + basename(file) + ': ' + String((e && e.message) || e).slice(0, 120))
    }
  }
}

/**
 * 安全读 JSON：主文件损坏/截断/类型异常时，先隔离为 .corrupt.<ts>（防止被下次写入毁证），
 * 再自动尝试从 .bak 恢复并修复主文件；主文件缺失且 .bak 有效时同样自动恢复。
 */
export function readJsonSafe(file, fallback, validator, opts) {
  const o = opts || {}
  const primary = tryParseJsonFile(file, validator)
  if (primary.ok) return primary.value

  const bakFile = file + '.bak'
  const bak = o.useBackup !== false ? tryParseJsonFile(bakFile, validator) : { ok: false, missing: true }

  if (!primary.missing) {
    const qPath = o.quarantine !== false ? quarantineCorruptFile(file) : ''
    if (bak.ok) {
      try { writeTextAtomically(file, bak.raw, false) } catch (e) {}
      logOpen('json corrupted (' + primary.error + '), recovered from .bak: ' + basename(file) + (qPath ? (' | quarantined=' + basename(qPath)) : ''))
      return bak.value
    }
    logOpen('json corrupted (' + primary.error + '), no valid .bak: ' + basename(file) + (qPath ? (' | quarantined=' + basename(qPath)) : ''))
    return fallback
  }

  if (bak.ok) {
    try { writeTextAtomically(file, bak.raw, false) } catch (e) {}
    logOpen('json missing, recovered from .bak: ' + basename(file))
    return bak.value
  }

  return fallback
}

/**
 * 落盘前裁剪任务列表：
 * 铁律：所有未结束的下载任务（pending / running / parsing 等）与正在排队/执行转写的任务全量保留，
 * 绝不因单批超过 200 条而静默截断丢任务；仅对已完全结束的历史记录做上限裁剪（默认保留最新 500 条）。
 */
export function pruneTasksForDisk(list, maxFinished) {
  if (!Array.isArray(list)) return []
  const cap = (maxFinished !== undefined && Number.isFinite(Number(maxFinished)) && Number(maxFinished) >= 0)
    ? Math.floor(Number(maxFinished))
    : 500
  const out = []
  let finishedKept = 0
  for (let i = 0; i < list.length; i++) {
    const t = list[i]
    if (!t || typeof t !== 'object') continue
    const trStatus = t.transcript && t.transcript.status
    const isActive = !FINISHED_TASK_STATUSES[t.status] || trStatus === 'running' || trStatus === 'queued'
    if (isActive) {
      out.push(t)
    } else if (finishedKept < cap) {
      out.push(t)
      finishedKept++
    }
  }
  return out
}

export function loadSettings() {
  ensureDir(DATA_DIR)
  const saved = readJsonSafe(SETTINGS_FILE, {}, isPlainObject)
  const merged = Object.assign({}, DEFAULT_SETTINGS, saved)
  const t = merged.transcribe || {}
  if (hostStt) {
    // DSH 宿主里有本地引擎：旧版本的默认值（硅基流动且没填 key）升级成本地优先
    if (!t.provider || (t.provider === 'siliconflow' && !t.apiKey)) {
      merged.transcribe = Object.assign({}, DEFAULT_SETTINGS.transcribe)
    }
  } else {
    // 独立运行没有宿主本地引擎：不要把用户卡在不可用的「本地」上，直接给出免费推荐配置
    const needPreset = !t.provider || t.provider === 'local' || (t.provider === 'siliconflow' && !t.baseUrl && !t.model)
    if (needPreset) {
      merged.transcribe = Object.assign({}, DEFAULT_SETTINGS.transcribe, {
        provider: 'siliconflow',
        baseUrl: 'https://api.siliconflow.cn/v1',
        model: 'FunAudioLLM/SenseVoiceSmall',
        apiKey: t.apiKey || ''
      })
    } else if (t.provider === 'siliconflow') {
      if (!t.baseUrl) merged.transcribe.baseUrl = 'https://api.siliconflow.cn/v1'
      if (!t.model) merged.transcribe.model = 'FunAudioLLM/SenseVoiceSmall'
    }
  }
  // 迁移：老用户已有下载记录但没有累计统计，用现有任务补一次初始值
  if (!saved.stats || (!saved.stats.count && !saved.stats.bytes)) {
    let c = 0, b = 0
    try {
      const list = loadTasks()
      for (const it of list) { if (it.status === 'done') { c++; b += Number(it.got) || 0 } }
    } catch (e) {}
    if (c > 0) {
      merged.stats = { count: c, bytes: b }
      try { atomicWriteJson(SETTINGS_FILE, merged, 2) } catch (e) {}
    }
  }
  return merged
}

function cleanUserPath(raw) {
  let s = String(raw || '').trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim()
  }
  return s
}

export function saveSettings(next) {
  ensureDir(DATA_DIR)
  const prev = loadSettings()
  const patch = Object.assign({}, next || {})
  if (typeof patch.saveDir === 'string') patch.saveDir = cleanUserPath(patch.saveDir) || prev.saveDir
  if (patch.pdf && typeof patch.pdf === 'object') {
    const nextPdf = Object.assign({}, prev.pdf || {}, patch.pdf)
    if (typeof nextPdf.dir === 'string') nextPdf.dir = cleanUserPath(nextPdf.dir)
    patch.pdf = nextPdf
  }
  const merged = Object.assign(prev, patch)
  atomicWriteJson(SETTINGS_FILE, merged, 2)
  return merged
}

function loadTasks() {
  ensureDir(DATA_DIR)
  return readJsonSafe(TASKS_FILE, [], Array.isArray)
}

/** 瘦身任务对象：去掉已完成任务里庞大的 CDN 候选流数组，避免 tasks.json 膨胀和轮询卡顿 */
function slimTaskForDisk(t) {
  const out = {}
  for (const k of Object.keys(t)) {
    if (k.charAt(0) === '_') continue
    out[k] = t[k]
  }
  if (out.parsed && (out.status === 'done' || out.status === 'cancelled')) {
    out.parsed = {
      ok: !!out.parsed.ok,
      url: out.parsed.url || '',
      platform: out.parsed.platform || '',
      title: out.parsed.title || '',
      duration: out.parsed.duration || 0,
      thumbnail: out.parsed.thumbnail || '',
      via: out.parsed.via || ''
    }
  }
  return out
}

function slimTaskForClient(t) {
  return {
    id: t.id,
    url: t.url,
    platform: t.platform || (t.parsed && t.parsed.platform) || '',
    title: t.title || (t.parsed && t.parsed.title) || '',
    filename: t.filename || '',
    file: t.file || '',
    status: t.status,
    error: t.error || '',
    got: Number(t.got) || 0,
    total: Number(t.total) || 0,
    speed: Number(t.speed) || 0,
    eta: Number(t.eta) || 0,
    attempt: Number(t.attempt) || 0,
    via: t.via || (t.parsed && t.parsed.via) || '',
    authorName: t.authorName || '',
    batchId: t.batchId || '',
    batchLabel: t.batchLabel || '',
    mode: t.downloadMode || '',
    mediaDeleted: !!t.mediaDeleted,
    savedBytes: Number(t.savedBytes) || 0,
    duration: Number(t.duration) || Number(t.parsed && t.parsed.duration) || 0,
    thumbnail: (t.parsed && t.parsed.thumbnail) || '',
    hasThumb: existsSync(thumbPath(t.id)),
    createdAt: t.createdAt || 0,
    startedAt: t.startedAt || 0,
    finishedAt: t.finishedAt || 0,
    transcript: t.transcript || null
  }
}

function saveTasks(list) {
  ensureDir(DATA_DIR)
  try {
    const slim = pruneTasksForDisk(list, 500).map(slimTaskForDisk)
    atomicWriteJson(TASKS_FILE, slim, 1)
  } catch (e) {
    logOpen('saveTasks failed: ' + String((e && e.message) || e).slice(0, 120))
  }
}

function thumbPath(id) {
  return join(THUMBS_DIR, String(id || '').replace(/[^a-zA-Z0-9_-]/g, '') + '.jpg')
}

function generateThumbAsync(id, videoFile) {
  if (!id || !videoFile || !existsSync(videoFile)) return
  const out = thumbPath(id)
  if (existsSync(out)) return
  ensureDir(THUMBS_DIR)
  extractThumb(videoFile, out).catch(function () {})
}

function saveLibrary(list) {
  ensureDir(DATA_DIR)
  try {
    atomicWriteJson(LIBRARY_FILE, Array.isArray(list) ? list : [], 1)
  } catch (e) {
    logOpen('saveLibrary failed: ' + String((e && e.message) || e).slice(0, 120))
  }
}

/** 素材库：下载完成的记录单独存，清空队列也不会丢 */
function loadLibrary() {
  ensureDir(DATA_DIR)
  const raw = readJsonSafe(LIBRARY_FILE, null, Array.isArray)
  let list = Array.isArray(raw) ? raw : []
  if (raw === null) {
    // 首次：把现有任务里已完成的迁进素材库（仅当 library.json 及其 .bak 均不存在时）
    try {
      const tasks = loadTasks()
      for (const t of tasks) {
        if (t.status === 'done' && t.file) {
          list.push({ id: t.id, url: t.url || '', title: t.title || '', platform: t.platform || '', file: t.file,
            bytes: Number(t.got) || 0, finishedAt: t.finishedAt || t.createdAt || Date.now(),
            thumbnail: (t.parsed && t.parsed.thumbnail) || '',
            duration: t.duration || (t.parsed && t.parsed.duration) || 0 })
        }
      }
    } catch (e) {}
    if (list.length) saveLibrary(list)
  }
  for (const it of list) { if (typeof it.category !== 'string') it.category = '' }
  return list
}

function enrichLibraryItem(it) {
  const d = readTranscript(it.id)
  let hasTr = false
  let trChars = 0
  let noSpeech = false
  if (d) {
    // hasTranscript 严格 = 有非空正文（语料导出 / PDF 都依赖这个口径）
    hasTr = !!(d && String(d.text || '').trim())
    trChars = Number(d.chars) || String(d.text || '').length
    noSpeech = !!(d && d.noSpeech && !String(d.text || '').trim())
  }
  return Object.assign({}, it, {
    exists: !!(it.file && existsSync(it.file)),
    hasThumb: existsSync(thumbPath(it.id)),
    hasTranscript: hasTr,
    transcriptChars: trChars,
    noSpeech: noSpeech,
    lastTranscribeError: String(it.lastTranscribeError || ''),
    // v1.0：仅文案模式删了原片，不算「文件缺失」，前端据此显示 ⚡ 徽标而不是红色报错
    transcriptOnly: !!it.transcriptOnly,
    mediaDeleted: !!it.mediaDeleted,
    savedBytes: Number(it.savedBytes) || 0
  })
}

/** 三态下载模式：video=仅原片 / video_transcribe=原片+转文案 / transcript_only=仅留文案 */
const DOWNLOAD_MODES = ['video', 'video_transcribe', 'transcript_only']

function normalizeMode(m) {
  const s = String(m || '').trim()
  return DOWNLOAD_MODES.indexOf(s) >= 0 ? s : ''
}

/** 把模式翻译成任务字段（向后兼容：没传 mode 就返回空，走旧逻辑） */
function modeFlags(mode) {
  const m = normalizeMode(mode)
  if (!m) return {}
  return {
    downloadMode: m,
    autoTranscribe: m === 'video_transcribe' || m === 'transcript_only',
    deleteMediaAfterTranscribe: m === 'transcript_only'
  }
}

/** 改素材库里的一条记录（不存在就忽略） */
function patchLibraryItem(id, patch) {
  try {
    const lib = loadLibrary()
    const it = lib.find(function (x) { return String(x.id) === String(id) })
    if (!it) return null
    Object.assign(it, patch || {})
    saveLibrary(lib)
    return it
  } catch (e) { return null }
}

/** 知识手册输出目录：settings.pdf.dir || <saveDir>/知识手册 */
function pdfDirOf(cfg) {
  const c = cfg || loadSettings()
  const custom = String((c.pdf && c.pdf.dir) || '').trim()
  if (custom) return custom
  return join(c.saveDir || join(homedir(), 'Downloads', '短视频'), '知识手册')
}

function addToLibrary(task) {
  try {
    const lib = loadLibrary()
    if (lib.some(function (x) { return x.id === task.id })) return
    lib.unshift({
      id: task.id,
      url: task.url || '',
      title: task.title || '',
      platform: task.platform || '',
      file: task.file || '',
      authorName: task.authorName || '',
      bytes: Number(task.got) || 0,
      finishedAt: task.finishedAt || Date.now(),
      thumbnail: (task.parsed && task.parsed.thumbnail) || '',
      duration: task.duration || (task.parsed && task.parsed.duration) || 0,
      category: '',
      downloadMode: task.downloadMode || '',
      transcriptOnly: false,
      mediaDeleted: false,
      savedBytes: 0
    })
    saveLibrary(lib)
    generateThumbAsync(task.id, task.file)
  } catch (e) {}
}

/** 智能预检用户粘贴的文本：识别类型（单视频 / 批量 / 作者主页 / 图文 / 网购）和去重数 */
async function inspectInput(text, queueList) {
  const raw = String(text || '').trim()
  let links = extractAllUrls(raw)
  if (!links.length) return { ok: true, count: 0, kind: 'empty', platform: '', links: [], dupCount: 0, hint: '' }
  const seenUrls = new Set()
  for (const t of (queueList || [])) { if (t.url) seenUrls.add(t.url) }
  const lib = loadLibrary()
  for (const it of lib) { if (it.url) seenUrls.add(it.url) }
  let dupCount = 0
  for (const u of links) { if (seenUrls.has(u)) dupCount++ }
  if (links.length > 1) {
    return {
      ok: true, count: links.length, kind: 'batch', platform: 'auto', links: links, dupCount: dupCount,
      hint: '识别到 ' + links.length + ' 条链接' + (dupCount ? ('（其中 ' + dupCount + ' 条曾下载过，将自动跳过）') : '')
    }
  }
  const u = links[0]
  if (/item\.jd\.com|3\.cn\/|item\.taobao\.com|detail\.tmall\.com|e\.tb\.cn|m\.tb\.cn|yangkeduo\.com|pinduoduo\.com/i.test(u)) {
    const sp = /jd\.com|3\.cn/i.test(u) ? 'jd' : (/yangkeduo|pinduoduo/i.test(u) ? 'pdd' : 'taobao')
    const spName = sp === 'jd' ? '京东' : (sp === 'pdd' ? '拼多多' : '淘宝/天猫')
    return { ok: true, count: 1, kind: 'shop', platform: sp, links: links, dupCount: dupCount, hint: '检测到 ' + spName + ' 商品链接，可一键转到「网购」抓原图和视频' }
  }
  if (/douyin\.com\/user\/|iesdouyin\.com\/share\/user\//i.test(u) || (/v\.douyin\.com/i.test(u) && /主页|个人主页|关注.*抖音/i.test(raw))) {
    return { ok: true, count: 1, kind: 'author', platform: 'douyin', links: links, dupCount: dupCount, hint: '检测到抖音作者主页，可一键转到「作者主页」批量抓取全部作品' }
  }
  // v1.4.1：b23.tv / bili2233.cn 短链展开后再判定（离线映射或 302；超时兜底用分享文案判断）
  if (isBilibiliShortUrl(u)) {
    const resolved = await resolveBilibiliShortUrl(u, { timeoutMs: 4000 })
    if (isBilibiliAuthorUrl(resolved) || /个人空间.*哔哩哔哩/.test(raw)) {
      return { ok: true, count: 1, kind: 'author', platform: 'bilibili', links: [resolved || u], dupCount: dupCount, hint: '检测到 B 站 UP 主主页，可一键转到「作者主页」批量抓取全部投稿' }
    }
  }
  if (isBilibiliAuthorUrl(u)) {
    return { ok: true, count: 1, kind: 'author', platform: 'bilibili', links: links, dupCount: dupCount, hint: '检测到 B 站 UP 主主页，可一键转到「作者主页」批量抓取全部投稿' }
  }
  const p = platformOf(u)
  if (/douyin\.com\/note\/|xiaohongshu\.com\/(explore|discovery\/item)\/|kuaishou\.com\/.*atlas/i.test(u) || /图文|图集/.test(raw)) {
    return { ok: true, count: 1, kind: 'gallery', platform: p, links: links, dupCount: dupCount, hint: '看起来像 ' + platformLabel(p) + ' 图文/图集，也可以一键转到「图文」原图保存' }
  }
  // 单条视频命中重复时，告诉前端它现在在哪儿：队列里（可定位）还是只在素材库
  const dupTask = dupCount ? (queueList || []).find(function (t) { return t.url === u && !t.batchId }) : null
  const dupInLibrary = dupCount ? lib.some(function (it) { return it.url === u }) : false
  return {
    ok: true, count: 1, kind: 'video', platform: p, links: links, dupCount: dupCount,
    dupTaskId: dupTask ? String(dupTask.id) : '',
    dupInLibrary: !!dupInLibrary,
    hint: '识别为 ' + platformLabel(p) + (dupCount ? ' · 之前已下载过' : '')
  }
}

/** 下载速度/剩余时间：给任务卡显示用 */
function trackSpeed(task, got, total) {
  if (total) task.total = total
  task.got = got
  const now = Date.now()
  if (!task._st) { task._st = now; task._sg = got; task._sp = 0 }
  else {
    const dt = (now - task._st) / 1000
    if (dt >= 0.8) {
      const inst = Math.max(0, (got - task._sg) / dt)
      task._sp = task._sp ? (task._sp * 0.6 + inst * 0.4) : inst
      task._st = now
      task._sg = got
    }
  }
  task.speed = Math.round(task._sp || 0)
  task.eta = (task.speed && task.total && task.total > got) ? Math.round((task.total - got) / task.speed) : 0
}

/** 博主订阅：关注列表单独存 */
function loadSubs() {
  ensureDir(DATA_DIR)
  return readJsonSafe(SUBSCRIPTIONS_FILE, [], Array.isArray)
}
function saveSubs(list) {
  ensureDir(DATA_DIR)
  try {
    atomicWriteJson(SUBSCRIPTIONS_FILE, Array.isArray(list) ? list : [], 1)
  } catch (e) {
    logOpen('saveSubs failed: ' + String((e && e.message) || e).slice(0, 120))
  }
}

/** 检查一个订阅，返回新作品（不自动下载，交给用户确认）；新作品持久化到 pendingFresh */
async function checkSubscription(sub) {
  const r = await listAuthor(sub.url, { limit: 60, timeoutMs: 120000, settings: loadSettings() })
  if (!r || !r.ok) return { ok: false, error: (r && (r.message || r.error)) || '抓取失败' }
  const videos = r.videos || []
  const seen = new Set(sub.seen || [])
  const fresh = videos.filter(function (v) { return v.id && !seen.has(v.id) })
  sub.seen = Array.from(new Set(videos.map(function (v) { return v.id }).concat(sub.seen || []))).slice(0, 5000)
  sub.name = sub.name || (r.author && r.author.nickname) || sub.url
  sub.avatar = sub.avatar || (r.author && r.author.avatar) || ''
  sub.platform = r.platform || sub.platform || 'douyin'
  sub.lastCheck = Date.now()
  sub.total = videos.length
  sub.loggedIn = !!r.loggedIn
  // v1.3：新作品不再只活在内存里——存进 pendingFresh，刷新/重启都不丢
  const prev = Array.isArray(sub.pendingFresh) ? sub.pendingFresh : []
  const known = new Set(prev.map(function (x) { return String(x.id) }))
  const add = fresh.filter(function (v) { return v.id && !known.has(String(v.id)) }).map(function (v) {
    return {
      id: String(v.id),
      title: String(v.title || ''),
      duration: Number(v.duration) || 0,
      cover: String(v.cover || ''),
      play: String(v.play || ''),
      url: String(v.url || ''),
      platform: String(v.platform || sub.platform || 'douyin'),
      foundAt: Date.now()
    }
  })
  sub.pendingFresh = prev.concat(add).slice(-100)
  return { ok: true, fresh: fresh, added: add, total: videos.length, loggedIn: !!r.loggedIn }
}

/** 追更摘要（给 /api/state 用，轻量，不做网络请求） */
function subsSummary() {
  const subs = loadSubs()
  let freshCount = 0
  let lastCheckAt = 0
  const authorsWithFresh = []
  for (const s of subs) {
    const n = Array.isArray(s.pendingFresh) ? s.pendingFresh.length : 0
    freshCount += n
    if (n) authorsWithFresh.push({ id: s.id, name: s.name || s.url || '未命名博主', count: n })
    lastCheckAt = Math.max(lastCheckAt, Number(s.lastCheck) || 0)
  }
  return { totalSubs: subs.length, freshCount: freshCount, authorsWithFresh: authorsWithFresh, lastCheckAt: lastCheckAt }
}

/** 从一大段文字里抽出所有链接并去重 */
function extractAllUrls(text) {
  const m = String(text || '').match(/https?:\/\/[^\s"'<>()\u4e00-\u9fa5]+/g) || []
  const out = []
  const seen = new Set()
  for (let u of m) {
    u = u.replace(/[，。、；：）】,!;]+$/, '')
    if (!seen.has(u)) { seen.add(u); out.push(u) }
  }
  return out
}

function outDirFor(settings, platform) {
  let dir = settings.saveDir
  if (settings.byPlatform && platform) dir = join(dir, platformLabel(platform))
  if (settings.byDate) dir = join(dir, new Date().toISOString().slice(0, 10))
  ensureDir(dir)
  return dir
}

function platformLabel(p) {
  return ({ douyin: '抖音', kuaishou: '快手', xhs: '小红书', bilibili: 'B站', weibo: '微博',
    x: 'X', instagram: 'Instagram', facebook: 'Facebook', youtube: 'YouTube', tiktok: 'TikTok',
    xigua: '西瓜视频', other: '其它' })[p] || '其它'
}

// ---------------------------------------------------------------- 依赖安装
// 只认这两个 key，命令参数写死，不接受用户输入，免得变成任意命令执行。
const DEP_INSTALL = {
  ffmpeg: { id: 'Gyan.FFmpeg.Essentials', name: 'ffmpeg' },
  'yt-dlp': { id: 'yt-dlp.yt-dlp', name: 'yt-dlp' }
}
let depJob = { key: '', running: false, ok: null, log: '', startedAt: 0, finishedAt: 0 }

async function installDep(key) {
  const target = DEP_INSTALL[key]
  if (!target) return { ok: false, message: '不认识的依赖：' + key }
  const env = envReport()
  const hit = env.find(function (e) { return e.key === key })
  if (hit && hit.ok) return { ok: true, already: true, message: target.name + ' 已经装好了' }
  if (depJob.running) return { ok: false, message: '正在装 ' + depJob.key + '，等它装完再点' }

  depJob = { key: key, running: true, ok: null, log: '', startedAt: Date.now(), finishedAt: 0 }
  const args = ['install', '--id', target.id, '-e', '--silent',
    '--accept-source-agreements', '--accept-package-agreements']
  logOpen('dep install start ' + key + ' ' + target.id)

  let child = null
  try {
    child = spawn('winget', args, { windowsHide: true })
  } catch (e) {
    depJob.running = false
    depJob.ok = false
    depJob.log = String(e.message || e).slice(0, 500)
    return { ok: false, message: '启动 winget 失败，可以手动装：winget install ' + target.id }
  }

  const push = function (d) {
    depJob.log = (depJob.log + d.toString('utf8')).slice(-6000)
  }
  child.stdout.on('data', push)
  child.stderr.on('data', push)
  child.on('error', function (e) {
    depJob.running = false
    depJob.ok = false
    depJob.log = (depJob.log + '\n' + (e.message || e)).slice(-6000)
    logOpen('dep install spawn error ' + key + ' ' + String(e.message || e))
  })
  child.on('close', function (code) {
    depJob.running = false
    depJob.finishedAt = Date.now()
    depJob.ok = code === 0
    envCache = { at: 0, list: null }
    logOpen('dep install done ' + key + ' code=' + code)
  })
  return { ok: true, started: true, message: '开始安装 ' + target.name + '，大概一两分钟' }
}

// 境外平台（TikTok/YouTube 这类）要先确认能连出去，否则解析只会白等两分钟。
// 两级探测：先探平台自己的域名（通了才可能解析），再探通用地址（用来区分「没开代理」还是「节点被限」）。
const OVERSEAS = ['tiktok', 'youtube', 'x', 'instagram', 'facebook']
const OVERSEAS_PROBE = {
  tiktok: 'https://www.tiktok.com/favicon.ico',
  youtube: 'https://www.youtube.com/favicon.ico',
  x: 'https://x.com/favicon.ico',
  instagram: 'https://www.instagram.com/favicon.ico',
  facebook: 'https://www.facebook.com/favicon.ico'
}
let netCache = { at: 0, result: null }
const platformNetCache = new Map()

async function probeUrl(u, ms) {
  try {
    const r = await fetch(u, { signal: AbortSignal.timeout(ms || 3000), redirect: 'manual' })
    try { if (r.body) await r.body.cancel() } catch (e) {}
    return true
  } catch (e) {
    return false
  }
}

/** 通用境外连通性（Google / Cloudflare），30 秒缓存 */
async function probeGeneric(force) {
  if (!force && netCache.result && Date.now() - netCache.at < 30000) return netCache.result
  const custom = String(process.env.ED_NET_PROBE || '').split(',').map(function (s) { return s.trim() }).filter(Boolean)
  const targets = custom.length ? custom : ['https://www.gstatic.com/generate_204', 'https://www.cloudflare.com/cdn-cgi/trace']
  const t0 = Date.now()
  for (const u of targets) {
    if (await probeUrl(u, 3000)) {
      const res = { ok: true, ms: Date.now() - t0, via: u }
      netCache = { at: Date.now(), result: res }
      return res
    }
  }
  const res = { ok: false, ms: Date.now() - t0, via: '' }
  netCache = { at: Date.now(), result: res }
  return res
}

/**
 * 给某个境外平台做连通性判断。
 * 返回 { ok, ms, generic }：generic=true/false 表示通用网络是否也通，
 * 用它区分「代理没开」和「代理开着但这个站连不上」。
 */
async function probeInternet(platform) {
  const generic = await probeGeneric()
  if (!platform || !OVERSEAS_PROBE[platform]) return generic
  const hit = platformNetCache.get(platform)
  if (hit && Date.now() - hit.at < 30000) return hit.result
  const t0 = Date.now()
  const ok = await probeUrl(OVERSEAS_PROBE[platform], 3500)
  const res = { ok: ok, ms: Date.now() - t0, generic: generic.ok, via: OVERSEAS_PROBE[platform] }
  platformNetCache.set(platform, { at: Date.now(), result: res })
  return res
}

const NET_HINT = '连不上境外网络。TikTok / YouTube 这类要先打开代理或 VPN（全局模式），国内平台不受影响。'
function netHintFor(platform, net) {
  if (net && net.generic === false) return NET_HINT
  const label = platform === 'tiktok' ? 'TikTok' : (platform === 'youtube' ? 'YouTube' : '这个站点')
  return '代理是通的，但连不上' + label + '：多半是当前节点被平台限了，换一个节点再试。'
}

let envCache = { at: 0, list: null }
let setupWasRunning = false

/** 测试/内网镜像用：ED_SETUP_SOURCES 指向一份 JSON，覆盖下载源（生产环境不设就是官方源） */
function setupTestSources() {
  const p = process.env.ED_SETUP_SOURCES
  if (!p) return undefined
  try { return JSON.parse(readFileSync(p, 'utf8')) } catch (e) { return undefined }
}
function envCached() {
  if (envCache.list && Date.now() - envCache.at < 5000) return envCache.list
  const list = envReport()
  envCache = { at: Date.now(), list: list }
  return list
}

/** 这个平台缺了关键依赖吗？缺就返回一句能照做的话 */
export function checkDeps(platform, envList) {
  const env = envList || envCached()
  const has = function (k) { const e = env.find(function (x) { return x.key === k }); return e && e.ok ? e : null }
  const needYtdlp = ['weibo', 'bilibili', 'other', 'x', 'instagram', 'facebook', 'youtube', 'tiktok'].indexOf(platform) >= 0
  const needChrome = ['douyin', 'kuaishou', 'xhs', 'xigua'].indexOf(platform) >= 0

  if (needYtdlp) {
    const y = has('yt-dlp')
    if (!y) {
      const e = env.find(function (x) { return x.key === 'yt-dlp' })
      return '这个平台要靠 yt-dlp 解析，但本机没装。运行 everything-down setup 或在工作台点「一键自动补齐」即可。' + ((e && e.install) || 'winget install yt-dlp')
    }
  }
  if (needChrome) {
    const c = has('chrome')
    if (!c) {
      return '这个平台要打开网页才能抓到视频，但本机没有 Chrome/Edge。装一个 Chrome 即可。'
    }
  }
  const ff = has('ffmpeg')
  if (!ff) {
    const e = env.find(function (x) { return x.key === 'ffmpeg' })
    return '缺少 ffmpeg，下载后无法合并音视频。运行 everything-down setup 或在工作台点「一键自动补齐」即可。' + ((e && e.install) || 'winget install Gyan.FFmpeg')
  }
  return ''
}

/** 解析一个链接：返回平台、标题、可选流 */
export async function parseUrl(rawUrl, settings, forcedPlatform) {
  const url = extractUrl(rawUrl) || String(rawUrl || '').trim()
  if (!/^https?:\/\//.test(url)) throw new Error('没有识别到链接')
  const forced = String(forcedPlatform || '').trim()
  let platform = (forced && forced !== 'auto') ? forced : platformOf(url)

  // 境外平台先花 3 秒确认能不能连出去：不通就直接说清楚，
  // 别让用户等 yt-dlp 超时 + 页面嗅探超时（那要两分钟）
  if (OVERSEAS.indexOf(platform) >= 0) {
    const net = await probeInternet(platform)
    if (!net.ok) {
      logOpen('net check fail ' + platform + ' generic=' + net.generic + ' ' + net.ms + 'ms')
      return {
        ok: false, url: url, platform: platform, title: '', streams: null, preview: '',
        via: 'net', note: netHintFor(platform, net)
      }
    }
  }

  // B 站单独走嗅探：yt-dlp 解析它的新版页面会失败，先跑一遍纯属浪费 7 秒
  if (platform !== 'bilibili' && ['other', 'weibo', 'x', 'instagram', 'facebook', 'youtube', 'tiktok'].indexOf(platform) >= 0) {
    const jArgs = platform === 'tiktok'
      ? tiktokArgs(settings, ['-J', url])
      : ytdlpArgs(settings, ['-J', url])
    const r = await run(findYtdlp() || 'yt-dlp', jArgs, platform === 'tiktok' ? 90000 : 120000)
    if (r.code !== 0) {
      const err = String(r.stderr || '')
      logOpen('yt-dlp fail code=' + r.code + ' err=' + err.trim().slice(0, 220))
      if (platform === 'tiktok' && /curl_cffi|impersonat/i.test(err)) {
        return {
          ok: false, url: url, platform: platform, title: '', streams: null, via: 'yt-dlp', preview: '',
          note: 'TikTok 需要伪装浏览器指纹，本机缺 curl_cffi。装一下：pip install curl_cffi（用装 yt-dlp 的同一个 Python）'
        }
      }
      if (platform === 'tiktok' && /IP address is blocked|blocked/i.test(err)) {
        return {
          ok: false, url: url, platform: platform, title: '', streams: null, via: 'yt-dlp', preview: '',
          note: 'TikTok 把这个出口 IP 拦了（机房 IP 常见）。换一个节点再试，最好用住宅/原生 IP'
        }
      }
    }
    if (r.code === 0) {
      const info = JSON.parse(r.stdout)
      // 微博常见的标题只有个话题标签，太短就把作者名带上
      if (String(info.title || '').replace(/[#\s]/g, '').length < 6 && info.uploader) {
        info.title = String(info.uploader) + '_' + String(info.title || '').replace(/^#/, '')
      }
      const formats = (info.formats || []).filter(function (f) { return f.url })
      if (!formats.length) {
        // yt-dlp 只拿到元数据、没拿到可用流（B 站这种情况很常见）——继续往下走嗅探
        logOpen('yt-dlp no formats, fallback to sniff: ' + url)
      } else {
      // TikTok 的 1080P 常常只有 h265(bytevc1)，不少播放器不认；优先挑 h264，再按高度排
      const isH264 = function (f) { return /^h264|^avc/i.test(String(f.vcodec || '')) }
      const tall = formats.filter(function (f) { return f.height }).sort(function (a, b) {
        if (platform === 'tiktok' && isH264(a) !== isH264(b)) return isH264(a) ? -1 : 1
        return (b.height || 0) - (a.height || 0)
      })
      const best = tall[0] || formats[formats.length - 1]
      return {
        ok: true, url: url, platform: platform,
        title: String(info.title || ''), duration: Math.round(info.duration || 0),
        thumbnail: String(info.thumbnail || ''),
        streams: best ? { video: best.url, audio: '', hls: '', mime: best.ext || 'mp4' } : null,
        pageUrl: url,
        via: 'yt-dlp',
        // TikTok 的 CDN 会校验 TLS 指纹，Node 转发过去一律 403，所以不给它做预览
        preview: (best && platform !== 'tiktok') ? previewUrl({ video: best.url }, platform) : '',
        note: '共 ' + formats.length + ' 个格式'
      }
      }
    }
    // yt-dlp 失败则退回嗅探
  }

  // 快手：桌面版详情页不播目标视频，只播推荐流；
  // 换成移动端分享页 + 微信 UA 才会直接渲染目标作品
  const missing = checkDeps(platform)
  if (missing) {
    return { ok: false, url: url, platform: platform, title: '', streams: null, via: 'check', note: missing, preview: '' }
  }

  const isKS = platform === 'kuaishou'
  const sniffOpts = isKS
    ? { waitMs: 11000, userAgent: WX_UA, mobile: true, earlyStop: true }
    : { waitMs: 14000, earlyStop: true }
  // B 站页面资源重、播放器起播慢；给 9 秒足够，之前 14 秒纯属浪费
  if (platform === 'bilibili') sniffOpts.waitMs = 9000
  // 加个整体超时：页面卡死时不能让任务一直挂在「解析中」
  const sniffWithTimeout = function (u, o) {
    return Promise.race([
      sniffOne(u, o),
      new Promise(function (_, rej) {
        setTimeout(function () {
          // 页面卡死多半是常驻浏览器僵了：关掉它，下一次解析会重新拉起
          try { shutdownBrowser() } catch (e) {}
          rej(new Error('解析超时（页面没响应）'))
        }, 100000)
      })
    ])
  }
  let s = await sniffWithTimeout(url, sniffOpts)
  // 抖音短链有时指向西瓜视频的内容（跳转后地址带 /xg/），页面标题会带「西瓜视频」字样
  if (platform === 'douyin' && /西瓜视频/.test(String(s.title || ''))) {
    platform = 'xigua'
    logOpen('reclassified as xigua: ' + url)
  }
  const hasAny = function (x) {
    if (!x) return false
    if (x.currentSrc) return true
    if (Array.isArray(x.photos) && x.photos.length) return true
    return (x.media || []).some(function (m) { return m.kind === 'video' || m.kind === 'hls' })
  }
  // 只记录失败，不自动重试：抖音偶尔会限流，自动重试会让等待时间翻倍，
  // 交给界面上现成的「重新解析」按钮更可控
  if (!hasAny(s)) logOpen('no-media ' + platform + ' ' + url)

  // 抖音详情页偶尔会滑到推荐流，抓回来的是别的视频。
  // 用户粘的整段文案里通常带标题，拿它当指纹核对一下，对不上就重抓一次。
  if (hasAny(s) && (platform === 'douyin' || platform === 'kuaishou')) {
    // 分享文案长这样：9.92 复制打开抖音，看看【港澳的作品】苹果公司承认… https://…
    // 真正的标题在【】后面，直接取整段开头会把"抖音/作品"这类噪音当指纹
    let hint = titleFromText(rawUrl)
    const m = String(rawUrl || '').match(/】\s*([^【】\n]{4,60})/)
    if (m) hint = m[1]
    const got = cleanTitle(s.title || '', platform)
    const key = String(hint || '').replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '')
    const gotKey = String(got || '').replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '')
    if (key.length >= 6 && gotKey && !shareWindow(key, gotKey)) {
      logOpen('title mismatch, retry once | want=' + key + ' got=' + gotKey.slice(0, 12))
      await new Promise(function (r) { setTimeout(r, 700) })
      const s2 = await sniffWithTimeout(url, sniffOpts)
      if (hasAny(s2)) {
        const got2 = cleanTitle(s2.title || '', platform)
        const got2Key = String(got2 || '').replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '')
        const ok2 = shareWindow(key, got2Key)
        if (ok2) s = s2
        logOpen('retry result: ' + (ok2 ? 'matched' : 'still mismatch') + ' | ' + String(got2 || '').slice(0, 16))
      }
    }
  }
  // 接口数据里若有作品直链，优先用它（能避开详情页轮播到推荐视频的问题）
  const ph = Array.isArray(s.photos) ? s.photos : []
  if (ph.length) {
    const scored = ph.map(function (p) {
      const cap = String(p.caption || '')
      let score = 0
      if (s.title && cap && (s.title.indexOf(cap.slice(0, 8)) >= 0 || cap.indexOf(String(s.title).slice(0, 8)) >= 0)) score += 5
      const mp4 = (p.urls || []).find(function (u) { return /\.mp4/i.test(u) })
      if (mp4) score += 2
      return { p: p, score: score, mp4: mp4 }
    }).sort(function (a, b) { return b.score - a.score })
    const best = scored[0]
    const u = best.mp4 || (best.p.urls || [])[0]
    if (u) {
      const isHls = /\.m3u8/i.test(u)
      return {
        ok: true, url: url, platform: platform,
        title: finalTitle(cleanTitle(best.p.caption || s.title, platform), platform, rawUrl),
        duration: Math.round(s.duration || 0), thumbnail: s.poster || '',
        streams: { video: isHls ? '' : u, audio: '', hls: isHls ? u : '', mime: isHls ? 'm3u8' : 'mp4' },
        via: 'api', note: '接口直链',
        preview: previewUrl({ video: isHls ? '' : u, hls: isHls ? u : '' }, platform)
      }
    }
  }
  const cur = String(s.currentSrc || '')
  if (cur) {
    const isHls = /\.m3u8/i.test(cur)
    return {
      ok: true, url: url, platform: platform, title: finalTitle(cleanTitle(s.title, platform), platform, rawUrl),
      duration: Math.round(s.duration || 0), thumbnail: s.poster || '',
      streams: { video: isHls ? '' : cur, audio: '', hls: isHls ? cur : '', mime: isHls ? 'm3u8' : 'mp4' },
      via: 'sniff', note: '使用当前播放源',
      preview: previewUrl({ video: isHls ? '' : cur, hls: isHls ? cur : '' }, platform)
    }
  }
  const videos = s.media.filter(function (m) { return m.kind === 'video' })
  const audios = s.media.filter(function (m) { return m.kind === 'audio' })
  const hls = s.media.filter(function (m) { return m.kind === 'hls' })
  let streams = null
  if (platform === 'kuaishou' && hls.length) {
    streams = { video: '', audio: '', hls: hls[0].url, mime: 'm3u8' }
  } else if (videos.length) {
    streams = {
      video: videos[0].url,
      audio: audios.length ? audios[0].url : '',
      hls: '', mime: 'mp4',
      candidates: {
        video: rankStreams(videos.map(function (m) { return m.url }), 6),
        audio: rankStreams(audios.map(function (m) { return m.url }), 4)
      }
    }
  } else if (hls.length) {
    streams = { video: '', audio: '', hls: hls[0].url, mime: 'm3u8' }
  }

  let title = cleanTitle(s.title, platform)
  if (!title || title === '短视频' || title.length < 2) {
    title = platformLabel(platform) + '_' + Date.now()
  }
  return {
    ok: !!streams, url: url, platform: platform,
    title: finalTitle(title, platform, rawUrl),
    duration: Math.round(s.duration || 0), thumbnail: s.poster || '', streams: streams, via: 'sniff',
    note: streams
      ? ('抓到 ' + s.media.length + ' 个地址')
      : (browserFound()
        ? (s.usingTempProfile && platform === 'douyin'
          ? '登录档案正被占用（登录窗口或作者主页未关闭），后台临时降级为未登录模式，关闭窗口后再试'
          : ('页面里没有找到视频流' + (OVERSEAS.indexOf(platform) >= 0 ? '（境外平台，确认代理还开着）' : '')))
        : '没找到 Chrome 或 Edge，装一个再试（设置里的环境检查能看到缺什么）'),
    preview: previewUrl(streams, platform)
  }
}

/** 图文用的标题兜底：挑一句干净的正文，别把「该作品在快手被播放过」这类平台水词当标题 */
function galleryTitleFromText(raw) {
  const s = String(raw || '').replace(/https?:\/\/\S+/g, ' ')
  const parts = s.split(/[\n\r。！？!?]+/)
  const bad = /复制|打开|该作品|点击链接|直接观看|抖音|快手|小红书|点赞|关注|分享|播放过/
  let best = ''
  for (let p of parts) {
    p = p.replace(/[0-9]+[.、]?/g, ' ').replace(/[“”"'【】]/g, ' ').replace(/\s+/g, ' ').trim()
    const cn = (p.match(/[\u4e00-\u9fa5]/g) || []).length
    if (cn >= 6 && !bad.test(p) && p.length > best.length) best = p
  }
  return best.slice(0, 40)
}

/** 从整段分享文案里提取一句像标题的中文 */
/** 两段中文有没有 4 字以上的公共片段（用于判断抓到的视频是不是用户要的） */
function shareWindow(a, b) {
  const A = String(a || '').replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '')
  const B = String(b || '').replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '')
  if (A.length < 4 || B.length < 4) return true
  for (let i = 0; i + 4 <= A.length; i++) {
    if (B.indexOf(A.slice(i, i + 4)) >= 0) return true
  }
  return false
}

function titleFromText(raw) {
  const s = String(raw || '').replace(/https?:\/\/\S+/g, ' ')
  const parts = s.split(/[\n\r]+|(?<=[。！？!?])/)
  let best = ''
  for (let p of parts) {
    p = p.replace(/复制|打开|看看|点击链接|直接观看|https?/g, ' ').replace(/[0-9]+[.、]?/g, ' ').trim()
    const cn = (p.match(/[\u4e00-\u9fa5]/g) || []).length
    if (cn >= 8 && p.length > best.length) best = p
  }
  return best.slice(0, 48).trim()
}

/** 标题兜底：页面标题无效时，从用户粘贴的文案里取 */
/**
 * 候选流去重排序。B 站 URL 里的 qn 就是清晰度档位
 * （100023 = 480P，100022 = 360P，30216 = 音频），数字大的优先。
 * 页面里同一条流会被反复请求，先去重，否则会在无效地址上白等。
 */
function rankStreams(urls, limit) {
  const qn = function (u) {
    const m = String(u).match(/-1-(\d+)\.m4s/)
    return m ? Number(m[1]) : 0
  }
  const uniq = [...new Set(urls.filter(Boolean))]
  uniq.sort(function (a, b) { return qn(b) - qn(a) })
  return uniq.slice(0, limit || 6)
}

function previewUrl(streams, platform) {
  if (!streams) return ''
  const u = streams.video || streams.hls || ''
  if (!u) return ''
  return '/api/media?p=' + encodeURIComponent(platform || '') + '&u=' + encodeURIComponent(u)
}

function finalTitle(t, platform, rawUrl) {
  const p = platformLabel(platform)
  const bad = !t || String(t).length < 3 || t === p || String(t).indexOf(p + '_') === 0
  if (!bad) return t
  const fromText = titleFromText(rawUrl)
  return fromText || t || (p + '_' + Date.now())
}

function cleanTitle(t, platform) {
  let s = String(t || '')
    .replace(/\s*-\s*(抖音|快手|小红书|哔哩哔哩|微博).*$/, '')
    .replace(/\s*[|｜]\s*(Facebook|Instagram|X|Twitter|YouTube|西瓜视频|抖音|快手).*$/i, '')
    .replace(/#[^\s#]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (s.length > 48) s = s.slice(0, 48).trim()
  if (!s) s = platformLabel(platform) + '_' + Date.now()
  return s
}

function fileNameFor(settings, platform, title) {
  const p = platformLabel(platform)
  let t = safeName(title)
  // 标题本身已带平台名时不再重复加前缀
  if (t.indexOf(p + '_') === 0) t = t.slice(p.length + 1)
  if (settings.naming === 'title') return t + '.mp4'
  if (settings.naming === 'time') return p + '_' + Date.now() + '.mp4'
  return p + '_' + t + '.mp4'
}

/** 处理同名冲突：rename 自动编号 _2/_3（默认），skip 返回 skipped=true，overwrite 原路径覆盖 */
function resolveOutPath(dir, fileName, conflictMode) {
  const mode = String(conflictMode || 'rename')
  const first = join(dir, fileName)
  if (!existsSync(first)) return { path: first, skipped: false }
  if (mode === 'overwrite') return { path: first, skipped: false }
  if (mode === 'skip') {
    try {
      if (statSync(first).size > 0) return { path: first, skipped: true }
    } catch (e) {}
    return { path: first, skipped: false }
  }
  const ext = extname(fileName) || '.mp4'
  const stem = fileName.slice(0, fileName.length - ext.length)
  for (let i = 2; i < 1000; i++) {
    const cand = join(dir, stem + '_' + i + ext)
    if (!existsSync(cand)) return { path: cand, skipped: false }
  }
  return { path: join(dir, stem + '_' + Date.now() + ext), skipped: false }
}

/**
 * 打开文件或定位到资源管理器。
 * mode='file'   -> 用系统默认播放器直接打开视频
 * mode='folder' -> 在资源管理器里选中该文件
 * 路径必须自己带引号：explorer 的 /select, 后面遇到空格或逗号就截断，
 * 之前不带引号正是「打开到错误位置」的原因。
 */
function psQuote(s) {
  return "'" + String(s || '').replace(/'/g, "''") + "'"
}

function logOpen(msg) {
  try {
    ensureDir(DATA_DIR)
    writeFileSync(join(DATA_DIR, 'open.log'), '[' + new Date().toISOString() + '] ' + msg + '\n', { flag: 'a' })
  } catch (e) {}
}

function powershellBin() {
  const sys = process.env.SystemRoot || 'C:\\Windows'
  const p = join(sys, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return existsSync(p) ? p : 'powershell'
}

function runPowerShell(script, timeoutMs, opts) {
  return new Promise(function (resolvePromise) {
    const ps = powershellBin()
    let out = ''
    let err = ''
    let done = false
    // 直接把脚本拼进命令行会被 Windows 的引号转义搞坏（PowerShell 收到半截命令），
    // 用 Base64(UTF-16LE) 的 -EncodedCommand 传参最稳，且 windowsHide: true 不闪黑框
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass']
    if (opts && opts.sta) args.push('-STA')
    args.push('-EncodedCommand', encoded)
    const child = spawn(ps, args, { windowsHide: true })
    const timer = setTimeout(function () {
      if (done) return
      done = true
      try { child.kill() } catch (e) {}
      resolvePromise({ code: -1, out: out, err: err + ' [timeout]' })
    }, timeoutMs || 15000)
    child.stdout.on('data', function (d) { out += d.toString('utf8') })
    child.stderr.on('data', function (d) { err += d.toString('utf8') })
    child.on('error', function (e) {
      if (done) return
      done = true; clearTimeout(timer)
      resolvePromise({ code: -1, out: out, err: err + ' ' + e.message })
    })
    child.on('close', function (c) {
      if (done) return
      done = true; clearTimeout(timer)
      resolvePromise({ code: c, out: out, err: err })
    })
  })
}

/** 向上回溯找到一个真实存在的目录，供文件选择框 InitialDirectory 使用 */
function nearestExistingDir(raw) {
  let cur = cleanUserPath(raw)
  for (let i = 0; i < 8 && cur; i++) {
    try {
      if (existsSync(cur) && statSync(cur).isDirectory()) return cur
    } catch (e) {}
    const up = dirname(cur)
    if (!up || up === cur) break
    cur = up
  }
  return homedir()
}

async function openPath(p, mode, opts) {
  const clean = cleanUserPath(p)
  if (!clean) return { ok: false, message: '没有路径' }
  try {
    if (mode === 'folder') {
      let target = clean
      let isDir = false
      try { isDir = statSync(target).isDirectory() } catch (e) {}
      if (!existsSync(target)) {
        if (opts && opts.createIfMissing) {
          ensureDir(target)
          try { isDir = statSync(target).isDirectory() } catch (e) {}
        }
        if (!existsSync(target)) {
          const parent = nearestExistingDir(dirname(target))
          if (!parent || !existsSync(parent)) return { ok: false, message: '目录不存在：' + clean }
          target = parent
          isDir = true
        }
      }
      const folder = isDir ? target : dirname(target)
      if (process.platform === 'win32') {
        // 毫秒级直调 explorer.exe，不再冷启动 PowerShell（省掉 1~2 秒等待）
        if (isDir) {
          spawn('explorer.exe', [folder], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
          logOpen('folder fast ' + folder)
          return { ok: true, message: '已打开文件夹' }
        }
        // windowsVerbatimArguments 避免 Node 二次转义 /select,"..." 的引号，空格/逗号/中文路径都稳
        spawn('explorer.exe', ['/select,"' + target + '"'], {
          detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true
        }).unref()
        logOpen('folder select fast ' + target)
        return { ok: true, message: '已在资源管理器中定位并选中' }
      }
      if (process.platform === 'darwin') {
        spawn('open', isDir ? [folder] : ['-R', target], { detached: true, stdio: 'ignore' }).unref()
        return { ok: true, message: isDir ? '已在访达中打开文件夹' : '已在访达中定位文件' }
      }
      spawn('xdg-open', [folder], { detached: true, stdio: 'ignore' }).unref()
      return { ok: true, message: '已打开文件夹' }
    }
    if (mode === 'url') {
      // 只用系统默认浏览器打开 http(s) 链接（更新弹窗的「GitHub 查看」用）
      if (!/^https?:\/\//i.test(clean)) return { ok: false, message: '只支持 http(s) 链接' }
      try {
        if (process.platform === 'win32') {
          spawn('cmd', ['/c', 'start', '', clean], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
        } else if (process.platform === 'darwin') {
          spawn('open', [clean], { detached: true, stdio: 'ignore' }).unref()
        } else {
          spawn('xdg-open', [clean], { detached: true, stdio: 'ignore' }).unref()
        }
        logOpen('open url ' + clean)
        return { ok: true, message: '已在浏览器中打开' }
      } catch (e) {
        return { ok: false, message: String(e.message || e) }
      }
    }
    if (!existsSync(clean)) return { ok: false, message: '文件不存在：' + clean }
    if (process.platform === 'win32') {
      spawn('explorer.exe', [clean], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
    } else if (process.platform === 'darwin') {
      spawn('open', [clean], { detached: true, stdio: 'ignore' }).unref()
    } else {
      spawn('xdg-open', [clean], { detached: true, stdio: 'ignore' }).unref()
    }
    logOpen('play ' + clean)
    return { ok: true, message: '已用默认程序打开' }
  } catch (e) {
    logOpen('error ' + String(e.message || e))
    return { ok: false, message: String(e.message || e) }
  }
}

function openInExplorer(p) { openPath(p, 'folder') }

// ---------------------------------------------------------------- 打开方式
// 剪映专业版常见装法：随包在 LocalAppData，也可能装在 D 盘；最后用开始菜单快捷方式兜底。
let jianyingCache = null
function findJianying(force) {
  if (!force && jianyingCache !== null) return jianyingCache
  const la = process.env.LOCALAPPDATA || ''
  const cands = []
  if (la) {
    cands.push(join(la, 'JianyingPro', 'Apps', 'JianyingPro.exe'))
    cands.push(join(la, 'JianyingPro', 'JianyingPro.exe'))
  }
  for (const d of ['C:', 'D:', 'E:', 'F:']) {
    cands.push(d + '\\JianyingPro\\JianyingPro.exe')
    cands.push(d + '\\Program Files\\JianyingPro\\JianyingPro.exe')
    cands.push(d + '\\Program Files (x86)\\JianyingPro\\JianyingPro.exe')
  }
  for (const c of cands) {
    if (existsSync(c)) { jianyingCache = c; return c }
  }
  try {
    const ps = '$s = New-Object -ComObject WScript.Shell; '
      + 'Get-ChildItem "$env:APPDATA\\Microsoft\\Windows\\Start Menu","C:\\ProgramData\\Microsoft\\Windows\\Start Menu" '
      + '-Recurse -Filter *.lnk -ErrorAction SilentlyContinue | '
      + 'Where-Object { $_.Name -match "剪映|Jianying|CapCut" } | '
      + 'ForEach-Object { $s.CreateShortcut($_.FullName).TargetPath }'
    const r = spawnSync(powershellBin(), ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 10000, windowsHide: true })
    const hit = String(r.stdout || '').split(/\r?\n/).map(function (s) { return s.trim() })
      .find(function (p) { return /JianyingPro\.exe$/i.test(p) && existsSync(p) })
    if (hit) { jianyingCache = hit; return hit }
  } catch (e) {}
  jianyingCache = ''
  return ''
}

/** 用选定的程序打开一个文件；找不到程序就退回系统默认 */
async function openWithApp(file) {
  if (!file || !existsSync(file)) return { ok: false, message: '文件不在了' }
  const cfg = loadSettings()
  const mode = String(cfg.openWith || 'default')
  if (mode === 'default') return openPath(file, 'file')

  let exe = ''
  if (mode === 'jianying') exe = findJianying()
  else if (mode === 'custom') exe = String(cfg.openWithPath || '').trim()
  if (exe && !existsSync(exe)) exe = ''

  if (!exe) {
    const r = await openPath(file, 'file')
    return {
      ok: true,
      message: (mode === 'jianying' ? '没找到剪映' : '没设置程序') + '，先用系统默认播放器打开了',
      fallback: true,
    }
  }

  // 剪映很吃内存，先看一眼可用内存，太低就别硬开
  if (mode === 'jianying') {
    const freeGB = freemem() / 1024 / 1024 / 1024
    if (freeGB < 1.2) {
      return { ok: false, message: '可用内存只剩 ' + freeGB.toFixed(1) + 'GB，剪映多半起不来；先关掉些程序再点' }
    }
  }

  try {
    const child = spawn(exe, [file], { detached: true, stdio: 'ignore', windowsHide: false })
    child.on('error', function () {})
    child.unref()
    logOpen('open with ' + basename(exe) + ' ' + file)
    return { ok: true, message: mode === 'jianying' ? '已用剪映打开' : ('已用 ' + basename(exe) + ' 打开') }
  } catch (e) {
    return { ok: false, message: '打不开：' + String(e.message || e).slice(0, 80) }
  }
}

// ---------------------------------------------------------------- 文字提取
// 统一转写队列：FIFO 串行、去重、优雅暂停、可取消未开始项。
// 下载后自动转写 / 单条手动转写 / 素材库批量补转，全部走这一个队列。
const TRANSCRIBE = createTranscribeQueue()

// 进度写盘节流：按 30 秒切片时每段都存一次太频繁，800ms 内合并成一次
let saveSoonTimer = null
function saveSoon(save) {
  if (saveSoonTimer) return
  saveSoonTimer = setTimeout(function () {
    saveSoonTimer = null
    try { save() } catch (e) {}
  }, 800)
}

export function getTranscribeQueue() { return TRANSCRIBE }

/**
 * 转写队列（单进程内唯一）。
 * - items: FIFO 待执行
 * - active: 正在转的那条（优雅暂停不会打断它）
 * - paused: true 时不再取下一条
 * - seenIds: active + items 的 id 集合，防止重复入队
 * - history: 最近完成样本，用来算平均耗时与 ETA
 */
export function createTranscribeQueue() {
  const MAX_ITEMS = 5000
  const items = []
  const seen = new Set()
  const history = []
  let active = null
  let paused = false
  let skipRequested = false
  // 测试注入点：允许自动化测试替换真正的 STT 执行体（不产生网络请求）
  let runner = null
  let hooks = { getTask: null, save: null, bump: null, cfg: null }

  function bmp() { try { if (hooks.bump) hooks.bump() } catch (e) {} }
  function saveTasks() { try { if (hooks.save) hooks.save() } catch (e) {} }
  function cfgNow() { try { return (hooks.cfg && hooks.cfg()) || loadSettings() } catch (e) { return loadSettings() } }

  function setHooks(h) {
    hooks = Object.assign({}, hooks, h || {})
  }

  function isQueued(id) { return seen.has(String(id)) }

  function avgSec() {
    if (!history.length) return 0
    const recent = history.slice(-20)
    const sum = recent.reduce(function (a, b) { return a + (Number(b.ms) || 0) }, 0)
    return Math.round((sum / recent.length / 1000) * 10) / 10
  }

  function etaSeconds() {
    const avg = avgSec()
    if (!avg) return 0
    const remaining = items.length + (active ? 1 : 0)
    return Math.round(avg * remaining)
  }

  function queueItemOf(task, extra) {
    const e = extra || {}
    return {
      id: String(task.id),
      taskId: String(task.id),
      title: task.title || '',
      authorName: task.authorName || e.authorName || '',
      batchId: task.batchId || e.batchId || '',
      file: task.file || e.file || '',
      mode: task.downloadMode || e.mode || '',
      deleteMediaAfterTranscribe: !!task.deleteMediaAfterTranscribe,
      enqueuedAt: Date.now(),
      progress: 0
    }
  }

  /**
   * 入队。task 可以是真实任务对象，也可以是素材库记录（需带 id/file/deleteMediaAfterTranscribe）。
   * 返回 { ok, reason }；重复 id 直接拒绝（spec：同一 id 禁止重复入队）。
   */
  function enqueue(task, extra) {
    if (!task || !task.id) return { ok: false, reason: 'no-id' }
    const id = String(task.id)
    if (seen.has(id)) return { ok: false, reason: 'dup', id: id }
    if (items.length >= MAX_ITEMS) return { ok: false, reason: 'full', id: id }
    const it = queueItemOf(task, extra)
    if (!it.file) return { ok: false, reason: 'no-file', id: id }
    items.push(it)
    seen.add(id)
    const t = hooks.getTask && hooks.getTask(id)
    if (t) {
      t.transcript = { status: 'queued', progress: 0 }
      saveTasks()
    }
    bmp()
    drain()
    return { ok: true, id: id }
  }

  function dequeueById(id) {
    for (let i = 0; i < items.length; i++) {
      if (String(items[i].id) === String(id)) {
        const it = items.splice(i, 1)[0]
        seen.delete(String(it.id))
        return it
      }
    }
    return null
  }

  function pause() { paused = true; bmp(); return { paused: paused } }
  function resume() { paused = false; bmp(); drain(); return { paused: paused } }

  /** 只取消尚未开始的项；正在跑的 active 不受影响 */
  function cancelPending(filter) {
    const f = filter || {}
    let removed = 0
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i]
      if (f.batchId && String(it.batchId) !== String(f.batchId)) continue
      if (f.authorName && String(it.authorName) !== String(f.authorName)) continue
      items.splice(i, 1)
      seen.delete(String(it.id))
      const t = hooks.getTask && hooks.getTask(it.id)
      if (t && t.transcript && t.transcript.status === 'queued') {
        t.transcript = { status: 'cancelled', error: '已取消（未开始）' }
      }
      removed++
    }
    if (removed) saveTasks()
    bmp()
    return removed
  }

  function removePending(id) {
    const it = dequeueById(id)
    bmp()
    return !!it
  }

  /** 请求跳过当前正在跑的（跑完这条不再做删片清理） */
  function skipActive() {
    if (!active) return false
    skipRequested = true
    bmp()
    return true
  }

  function summary() {
    const queuedByAuthor = {}
    for (const it of items) {
      const k = it.authorName || '未归类博主'
      queuedByAuthor[k] = (queuedByAuthor[k] || 0) + 1
    }
    const activeByAuthor = active && active.authorName ? (function () { const o = {}; o[active.authorName] = 1; return o })() : {}
    return {
      paused: paused,
      active: active ? {
        id: active.id, title: active.title, authorName: active.authorName,
        batchId: active.batchId, progress: Number(active.progress) || 0
      } : null,
      queuedCount: items.length,
      avgSec: avgSec(),
      etaSeconds: etaSeconds(),
      queuedByAuthor: queuedByAuthor,
      activeByAuthor: activeByAuthor
    }
  }

  async function drain() {
    if (paused || active) return
    const it = items.shift()
    if (!it) return
    active = it
    skipRequested = false
    it.startedAt = Date.now()
    it.progress = 0
    const task = hooks.getTask && hooks.getTask(it.id)
    if (task) { task.transcript = { status: 'running', progress: 0 }; saveTasks() }
    bmp()

    const t0 = Date.now()
    let lastBump = 0
    let lastPct = -1
    const onProgress = function (pct) {
      const v = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)))
      it.progress = v
      if (task) {
        task.transcript = Object.assign({}, task.transcript || {}, { status: 'running', progress: v })
      }
      const now = Date.now()
      if (now - lastBump >= 400 || Math.abs(v - lastPct) >= 5) {
        lastBump = now
        lastPct = v
        saveSoon(saveTasks)
        bmp()
      }
    }

    try {
      if (!existsSync(it.file)) throw new Error('视频文件不在了')
      const r = runner
        ? await runner(it, onProgress)
        : await doTranscribeCore(it, cfgNow(), onProgress)
      if (skipRequested) throw new Error('已跳过')
      // 写盘 + 二次确认在 doTranscribeCore 里做完了，这里同步状态
      const noSpeech = !!r.noSpeech
      if (task) {
        task.transcript = noSpeech
          ? { status: 'done', chars: 0, seconds: r.seconds || 0, progress: 100, noSpeech: true, note: '无口播/纯音乐，已保留原视频' }
          : { status: 'done', chars: r.chars, seconds: r.seconds, progress: 100 }
        saveTasks()
        if (!skipRequested) applyTranscriptOnlyCleanup(task, saveTasks)
      } else {
        // 素材库补转（原任务可能已被清空）：仍然要走同一道删片闸门
        const pseudo = {
          id: it.id, file: it.file, title: it.title,
          deleteMediaAfterTranscribe: it.deleteMediaAfterTranscribe,
          transcript: noSpeech
            ? { status: 'done', chars: 0, seconds: r.seconds || 0, progress: 100, noSpeech: true }
            : { status: 'done', chars: r.chars, seconds: r.seconds, progress: 100 }
        }
        if (!skipRequested) applyTranscriptOnlyCleanup(pseudo, saveTasks)
      }
      history.push({ id: it.id, ms: Date.now() - t0, ok: true, chars: r.chars })
    } catch (e) {
      const msg = String((e && e.message) || e).slice(0, 160)
      if (task) {
        task.transcript = { status: 'error', error: msg }
        if (task.deleteMediaAfterTranscribe) task.transcript.note = '转写未完成，已为您保留原视频'
        saveTasks()
      }
      // 素材库条目也记录失败原因，前端能看到而不是一直"未转写"
      try {
        patchLibraryItem(it.id, { lastTranscribeError: msg, lastTranscribeAt: Date.now() })
      } catch (err) {}
      history.push({ id: it.id, ms: Date.now() - t0, ok: false })
      logOpen('transcript fail ' + it.id + ' ' + msg)
    } finally {
      if (history.length > 200) history.splice(0, history.length - 200)
      seen.delete(String(it.id))
      active = null
      skipRequested = false
      bmp()
      // 让出一次事件循环再取下一条，避免长任务把栈堆死
      setTimeout(function () { drain() }, 30)
    }
  }

  return {
    items: items,
    get active() { return active },
    get paused() { return paused },
    history: history,
    seenIds: seen,
    setHooks: setHooks,
    setRunner: function (fn) { runner = fn },
    enqueue: enqueue,
    isQueued: isQueued,
    pause: pause,
    resume: resume,
    cancelPending: cancelPending,
    removePending: removePending,
    skipActive: skipActive,
    summary: summary,
    avgSec: avgSec,
    etaSeconds: etaSeconds,
    drain: drain
  }
}

function transcriptPath(id) { return join(TRANSCRIPT_DIR, id + '.json') }

function readTranscript(id) {
  return readJsonSafe(transcriptPath(id), null, isPlainObject, { useBackup: false, quarantine: false })
}


/**
 * 「仅留文案」的唯一删片闸门。
 * 铁律：只有文稿已落盘且正文非空，才允许删原片；否则一律保留。
 * 导出是为了让自动化测试能正反两面直接验证这个安全边界。
 */
export function applyTranscriptOnlyCleanup(task, save) {
  if (!task || !task.deleteMediaAfterTranscribe) return { deleted: false, reason: 'mode-off' }
  const doc = readTranscript(task.id)
  // 无口播（noSpeech）与空正文一律保留原片：这条铁律不能被任何新逻辑放松
  if (!doc || doc.noSpeech || !String(doc.text || '').trim()) {
    const reason = doc && doc.noSpeech ? 'no-speech' : 'no-transcript'
    task.transcript = Object.assign({}, task.transcript || {}, {
      note: reason === 'no-speech' ? '无口播/纯音乐，已保留原视频' : '转写未完成，已为您保留原视频'
    })
    try { if (save) save() } catch (e) {}
    return { deleted: false, reason: reason }
  }
  if (!task.file || !existsSync(task.file)) return { deleted: false, reason: 'no-file' }

  let origBytes = 0
  try { origBytes = statSync(task.file).size } catch (e) {}
  // 删之前先把永久封面抽出来，素材库卡片才不会变空
  try {
    ensureDir(THUMBS_DIR)
    if (!existsSync(thumbPath(task.id))) {
      const r = extractThumb(task.file, thumbPath(task.id))
      if (r && typeof r.then === 'function') r.catch(function () {})
    }
  } catch (e) {}
  try {
    unlinkSync(task.file)
    task.mediaDeleted = true
    task.savedBytes = origBytes
    patchLibraryItem(task.id, { transcriptOnly: true, mediaDeleted: true, savedBytes: origBytes })
    logOpen('transcript-only freed ' + task.id + ' bytes=' + origBytes)
    try { if (save) save() } catch (e) {}
    return { deleted: true, savedBytes: origBytes }
  } catch (e) {
    task.mediaDeleted = false
    logOpen('transcript-only unlink fail ' + task.id + ' ' + String((e && e.message) || e).slice(0, 80))
    return { deleted: false, reason: 'unlink-failed' }
  }
}

/**
 * 真正的转写执行体：跑 STT → 校验非空 → 写盘 → 二次确认。
 * 返回 { chars, seconds }，失败抛错。删片不在这里做（由队列统一走闸门）。
 */
async function doTranscribeCore(it, cfg, onProgress) {
  ensureDir(TRANSCRIPT_DIR)
  const workDir = join(DATA_DIR, 'tmp', 'tr_' + it.id)
  const tick = function (v) { try { onProgress && onProgress(v) } catch (e) {} }
  tick(1)
  try {
    const c = cfg || loadSettings()
    const useLocal = (c.transcribe.provider === 'local' || !c.transcribe.provider) && hostStt
    const r = useLocal
      ? await transcribeLocal(it.file, hostStt, workDir, function (stage, v) {
        if (stage === 'transcribing') tick(v)
      })
      : await transcribeVideo(it.file, c.transcribe, workDir, function (stage, v) {
        if (stage === 'transcribing') tick(v)
      })

    // 无口播/纯音乐：识别正常跑完但没文字。落盘记 noSpeech，不能当成失败死循环
    const text = String((r && r.text) || '').trim()
    if (!text) {
      if (r && r.noSpeech) {
        atomicWriteJson(transcriptPath(it.id), {
          taskId: it.id,
          title: it.title || '',
          file: it.file,
          text: '',
          segments: [],
          chars: 0,
          seconds: r.seconds || 0,
          noSpeech: true,
          at: Date.now()
        }, 1, { backup: false })
        const savedNoSpeech = readTranscript(it.id)
        if (!savedNoSpeech || savedNoSpeech.noSpeech !== true) throw new Error('无口播记录写入失败，已保留原视频')
        patchLibraryItem(it.id, { lastTranscribeError: '', noSpeech: true })
        logOpen('transcript no-speech ' + it.id)
        return { chars: 0, seconds: r.seconds || 0, noSpeech: true }
      }
      // 铁律：空稿不算成功，绝不允许删原片
      throw new Error('转写结果为空，已保留原视频')
    }

    atomicWriteJson(transcriptPath(it.id), {
      taskId: it.id,
      title: it.title || '',
      file: it.file,
      text: text,
      segments: r.segments,
      chars: r.chars,
      seconds: r.seconds,
      at: Date.now()
    }, 1, { backup: false })
    // 再确认一遍确实落盘了才认成功
    const savedDoc = readTranscript(it.id)
    if (!savedDoc || !String(savedDoc.text || '').trim()) throw new Error('文稿写入失败，已保留原视频')
    // 成功产出正文：清掉历史失败标记（重试成功后不再显示旧报错）
    patchLibraryItem(it.id, { lastTranscribeError: '', noSpeech: false })
    logOpen('transcript done ' + it.id + ' chars=' + r.chars)
    return { chars: r.chars, seconds: r.seconds }
  } finally {
    // 中间音频（wav/mp3/切片）用完就删，别把 tmp 越堆越大
    try { rmSync(workDir, { recursive: true, force: true }) } catch (e) {}
  }
}

/** 把一个任务送进统一转写队列（自动/手动共用）；重复入队会被拒绝 */
function enqueueTranscribe(task, cfg, save) {
  const r = TRANSCRIBE.enqueue(task)
  return r
}


/** 任务队列 */
export function createQueue() {
  const tasks = loadTasks()
  let running = 0
  let rev = 1
  let dlPaused = false
  const controllers = new Map() // taskId -> AbortController
  const settings = loadSettings.bind(null)

  function bump() { rev++ }
  function save() { bump(); saveTasks(tasks) }
  function getRev() { return rev }
  function findTask(id) { return tasks.find(function (x) { return String(x.id) === String(id) }) || null }
  function activeIds() {
    const s = new Set()
    for (const t of tasks) {
      if (t.status === 'running' || t.status === 'parsing' || t.status === 'pending') s.add(t.id)
    }
    return s
  }

  /** 删掉某个任务在 tmp 里的中间文件（含断点续传的 .part） */
  function cleanupTmp(id) {
    const dir = join(DATA_DIR, 'tmp')
    const names = [id + '_v.mp4', id + '_a.mp4', id + '_v.mp4.part', id + '_a.mp4.part']
    for (const n of names) { try { unlinkSync(join(dir, n)) } catch (e) {} }
  }

  function tick() {
    // 优雅暂停：不再启动新的 pending；已经在跑的继续跑完
    if (dlPaused) return
    const limit = Math.max(1, Number(settings().concurrency) || 3)
    while (running < limit) {
      const next = tasks.find(function (t) { return t.status === 'pending' })
      if (!next) break
      runTask(next)
    }
  }

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms) }) }

  /** 一次下载尝试：需要就先解析，然后抓到输出文件；成功返回文件路径 */
  async function runAttempt(task, parsed, cfg) {
    if (!parsed || !parsed.streams) {
      task.status = 'parsing'
      save()
      parsed = await parseUrl(task.url, cfg, task.platform)
      task.parsed = parsed
      task.status = 'running'
      save()
    }
    if (!parsed.streams) throw new Error(parsed.note || '解析失败')
    // 重新解析有时只拿到「抖音_时间戳」这种兜底标题，别把原来的好标题冲掉
    const fallbackTitle = /^[^_]+_\d{10,}$/.test(String(parsed.title || ''))
    if (fallbackTitle && task.titleKeep) parsed.title = task.titleKeep
    if (task.title && /^[^_]+_\d{10,}$/.test(String(task.title)) === false && !task.titleKeep) task.titleKeep = task.title
    task.title = parsed.title
    task.platform = parsed.platform
    const outDir = outDirFor(cfg, parsed.platform)
    let outName = task.filename || fileNameFor(cfg, parsed.platform, parsed.title)
    if (!/\.[a-z0-9]{2,4}$/i.test(outName)) outName += '.mp4'
    const resolved = resolveOutPath(outDir, outName, cfg.conflict || 'rename')
    if (resolved.skipped) {
      task.file = resolved.path
      task.filename = basename(resolved.path)
      task.got = statSync(resolved.path).size
      task.total = task.got
      return resolved.path
    }
    const out = resolved.path
    task.file = out
    task.filename = basename(out)
    const tmpDir = join(DATA_DIR, 'tmp')
    ensureDir(tmpDir)
    const ctrl = controllers.get(task.id)
    const signal = ctrl ? ctrl.signal : undefined
    if (signal && signal.aborted) {
      const ce = new Error('任务已取消'); ce.cancelled = true; throw ce
    }

    // v1.4：B 站「仅留文案」极速通道——只拉音频流（省 90% 流量与时间），
    // 转写成功后由 applyTranscriptOnlyCleanup 统一清理临时音频；没配转写就老实下视频。
    if (parsed.platform === 'bilibili' &&
        (task.downloadMode === 'transcript_only' || task.deleteMediaAfterTranscribe === true)) {
      const tr = cfg.transcribe || {}
      const canStt = ((tr.provider === 'local' || !tr.provider) && hostStt) || !!tr.apiKey
      const pageUrl = String(parsed.pageUrl || task.url || '')
      if (canStt && /bilibili\.com/i.test(pageUrl || task.url || '')) {
        const audioOut = out.replace(/\.[a-z0-9]{2,4}$/i, '') + '.m4a'
        try {
          const args = ytdlpArgs(cfg, ['-f', 'bestaudio[ext=m4a]/bestaudio/best', '-o', audioOut,
            '--print', 'after_move:filepath', pageUrl || task.url])
          const r = await run(findYtdlp() || 'yt-dlp', args, 1800000)
          let made = audioOut
          if (r.code === 0) {
            const printed = String(r.stdout || '').trim().split('\n').filter(Boolean).pop()
            if (printed && existsSync(printed)) made = printed
          }
          if (r.code === 0 && existsSync(made) && statSync(made).size > 1024) {
            task.file = made
            task.filename = basename(made)
            task.audioOnly = true
            task.got = statSync(made).size
            task.total = task.got
            logOpen('bili audio-only ok ' + task.id + ' ' + task.got)
            return made
          }
          logOpen('bili audio-only empty, fallback to video ' + task.id)
        } catch (e) {
          logOpen('bili audio-only fail, fallback to video: ' + String((e && e.message) || e).slice(0, 120))
        }
      }
    }

    // YouTube / X / Instagram / Facebook：交给 yt-dlp，它自己处理分片、签名、Referer
    if (parsed.via === 'yt-dlp' && parsed.pageUrl) {
      const isTT = parsed.platform === 'tiktok'
      // 画质：只对真正有多个清晰度的平台（B站/YouTube 等）生效；
      // 抖音/快手/小红书是抓流，平台给什么就是什么。
      const q = String(cfg.quality || 'best')
      const cap = q === '1080' ? 1080 : (q === '720' ? 720 : (q === '480' ? 480 : 0))
      let fmt
      if (isTT) {
        fmt = cap
          ? 'bv*[height<=' + cap + '][vcodec^=h264]+ba/bv*[height<=' + cap + ']+ba/bv*+ba/b'
          : 'bv*[vcodec^=h264]+ba/bv*+ba/b'
      } else {
        fmt = cap ? ('bv*[height<=' + cap + ']+ba/b[height<=' + cap + ']/b') : 'bv*+ba/b'
      }
      const baseArgs = isTT ? tiktokArgs(cfg) : ytdlpArgs(cfg)
      const args = baseArgs.concat(['-f', fmt, '--merge-output-format', 'mp4',
        '-o', out, '--print', 'after_move:filepath', parsed.pageUrl])
      const r = await run(findYtdlp() || 'yt-dlp', args, 1800000)
      if (r.code !== 0) throw new Error('yt-dlp 下载失败：' + String(r.stderr).trim().split('\n').slice(-2).join(' ').slice(0, 200))
      if (!existsSync(out) && r.stdout.trim()) {
        const printed = r.stdout.trim().split('\n').pop()
        if (printed && existsSync(printed)) task.file = printed
      }
      task.got = existsSync(task.file) ? statSync(task.file).size : 0
      task.total = task.got
      return task.file
    }

    const vTmp = join(tmpDir, task.id + '_v.mp4')
    const aTmp = join(tmpDir, task.id + '_a.mp4')
    // 换下一个候选地址前，半截文件属于旧地址，续传会拼错，直接清掉
    const dropPart = function (p) { try { unlinkSync(p + '.part') } catch (e) {} }

    if (parsed.streams.hls) {
      const ref = parsed.platform === 'kuaishou' ? 'https://www.kuaishou.com/'
        : (parsed.platform === 'xhs' ? 'https://www.xiaohongshu.com/' : 'https://www.douyin.com/')
      const hdr = 'Referer: ' + ref + '\r\nUser-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36\r\n'
      const r = await run(findFfmpeg() || 'ffmpeg', ['-y', '-loglevel', 'error', '-headers', hdr, '-i', parsed.streams.hls, '-c', 'copy', '-bsf:a', 'aac_adtstoasc', out], 1800000)
      if (r.code !== 0) throw new Error('HLS 下载失败')
      task.got = existsSync(out) ? statSync(out).size : 0
      task.total = task.got
      return out
    }

    const isKs = parsed.platform === 'kuaishou'
    const isXhs = parsed.platform === 'xhs'
    const ksUA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.49(0x18003128) NetType/WIFI Language/zh_CN'
    const ref = isKs ? 'https://v.m.chenzhongtech.com/'
      : (isXhs ? 'https://www.xiaohongshu.com/'
        : (parsed.platform === 'weibo' ? 'https://weibo.com/'
          : (parsed.platform === 'bilibili' ? 'https://www.bilibili.com/'
            : (parsed.platform === 'tiktok' ? 'https://www.tiktok.com/' : 'https://www.douyin.com/'))))

    const vList = (parsed.streams.candidates && parsed.streams.candidates.video) || [parsed.streams.video]
    let lastErr = null
    let ok = false
    // 上一次已经下好的临时文件直接复用（免得上一次是合并失败、这次又把视频重下一遍）
    if (existsSync(vTmp) && statSync(vTmp).size > 0) {
      ok = true
      task.got = statSync(vTmp).size
      logOpen('reuse temp video ' + task.id + ' ' + task.got)
    }
    for (const u of ok ? [] : vList) {
      if (!u) continue
      try {
        const res = await downloadFile(u, vTmp, {
          referer: ref,
          userAgent: isKs ? ksUA : '',
          retries: cfg.retry === false ? 1 : 3,
          signal: signal,
          onProgress: function (got, total) { trackSpeed(task, got, total); bump() }
        })
        if (!res || !res.size) throw new Error('空文件')
        ok = true
        break
      } catch (e) {
        lastErr = e
        dropPart(vTmp)
        logOpen('video candidate failed: ' + String(e.message || e).slice(0, 80))
      }
    }
    if (!ok) throw lastErr || new Error('所有视频地址都不可用')

    if (parsed.streams.audio) {
      const aList = (parsed.streams.candidates && parsed.streams.candidates.audio) || [parsed.streams.audio]
      let aOk = existsSync(aTmp) && statSync(aTmp).size > 0
      let aErr = null
      for (const u of aOk ? [] : aList) {
        if (!u) continue
        try {
          await downloadFile(u, aTmp, {
            referer: ref,
            userAgent: isKs ? ksUA : '',
            retries: cfg.retry === false ? 1 : 3,
            signal: signal,
            onProgress: function (got) { try { trackSpeed(task, statSync(vTmp).size + got); bump() } catch (e) {} }
          })
          aOk = true
          break
        } catch (e) {
          aErr = e
          dropPart(aTmp)
          logOpen('audio candidate failed: ' + String(e.message || e).slice(0, 80))
        }
      }
      if (!aOk) throw aErr || new Error('音轨地址都不可用')
      await merge(vTmp, aTmp, out)
      try { unlinkSync(aTmp) } catch (e) {}
    } else {
      copyFileSync(vTmp, out)
    }
    try { unlinkSync(vTmp) } catch (e) {}
    dropPart(vTmp)
    dropPart(aTmp)
    task.got = existsSync(out) ? statSync(out).size : 0
    task.total = task.got
    return out
  }

  /**
   * 跑一个任务：失败自动重试，最多 3 次。
   * 直链 403/404/410 视为过期 → 清缓存重新解析；其他错误退避后重试（.part 还在，能续传）。
   */
  async function runTask(task) {
    running++
    const ctrl = new AbortController()
    controllers.set(task.id, ctrl)
    task.startedAt = Date.now()
    task.attempt = 0
    const cfg = settings()
    let parsed = task.parsed
    const MAX_ATTEMPTS = cfg.retry === false ? 1 : 3
    try {
      while (true) {
        if (ctrl.signal.aborted || task.status === 'cancelled') {
          const ce = new Error('任务已取消'); ce.cancelled = true; throw ce
        }
        task.attempt++
        task.error = ''
        task.status = parsed && parsed.streams ? 'running' : 'parsing'
        save()
        try {
          const out = await runAttempt(task, parsed, cfg)
          task.status = 'done'
          task.finishedAt = Date.now()
          task.error = ''
          task.speed = 0
          task.eta = 0
          if (!task.counted) {
            task.counted = true
            const st = loadSettings()
            const prev = st.stats || { count: 0, bytes: 0 }
            saveSettings({ stats: { count: (prev.count || 0) + 1, bytes: (prev.bytes || 0) + (Number(task.got) || 0) } })
            addToLibrary(task)
          } else {
            generateThumbAsync(task.id, out)
          }
          save()
          if (cfg.openAfter) openInExplorer(out)
          // 自动转写：任务自带的模式优先（video_transcribe / transcript_only），
          // 否则看全局开关（默认关）。本地模式不需要 key。
          if (task.autoTranscribe || (cfg.transcribe && cfg.transcribe.enabled)) {
            const localOk = (cfg.transcribe.provider === 'local' || !cfg.transcribe.provider) && hostStt
            if (localOk || cfg.transcribe.apiKey) enqueueTranscribe(task, cfg, save)
            else {
              task.transcript = { status: 'need_key' }
              if (task.deleteMediaAfterTranscribe) task.transcript.note = '转写未完成，已为您保留原视频'
            }
          }
          break
        } catch (e) {
          if (ctrl.signal.aborted || e.cancelled || e.name === 'AbortError' || task.status === 'cancelled') {
            throw e
          }
          parsed = task.parsed
          const msg = String(e.message || e)
          const st = Number(e.httpStatus || 0)
          const expired = st === 403 || st === 404 || st === 410
          logOpen('task ' + task.id + ' attempt ' + task.attempt + '/' + MAX_ATTEMPTS + ' fail: ' + msg.slice(0, 140))
          if (task.attempt >= MAX_ATTEMPTS) throw e
          task.error = '第 ' + task.attempt + ' 次失败，自动重试中：' + msg.slice(0, 50)
          if (expired) {
            task.parsed = null
            parsed = null
            task.status = 'parsing'
            save()
            await sleep(700)
          } else {
            task.status = 'running'
            save()
            // 解析失败多半是平台限流，等一下再抓；纯下载失败按普通节奏退避
            const parseish = /解析|没抓到|没有找到视频流|页面里没有/.test(msg)
            await sleep(parseish ? 2500 * task.attempt : 1000 + 1200 * (task.attempt - 1))
          }
        }
      }
    } catch (e) {
      if (ctrl.signal.aborted || (e && (e.cancelled || e.name === 'AbortError')) || task.status === 'cancelled') {
        task.status = 'cancelled'
        task.error = '已取消'
        task.speed = 0
        task.eta = 0
        task.finishedAt = Date.now()
        cleanupTmp(task.id)
      } else {
        task.status = 'error'
        task.speed = 0
        task.eta = 0
        let msg = String(e.message || e)
        if (/EXDEV|cross-device/i.test(msg)) msg = '文件搬运失败，请重试'
        else if (/ENOSPC/i.test(msg)) msg = '磁盘空间不足'
        else if (/fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|socket hang up/i.test(msg)) msg = '网络断了或连不上，检查网络后再点重试'
        else if (/下载不完整/.test(msg)) msg = 'CDN 中途断流了，点重试能从断点接着下'
        else if (/HTTP 4\d\d/i.test(msg)) msg = '视频地址已失效，点重试重新解析'
        else if (/合并失败/.test(msg)) msg = '音视频合并失败，请重试'
        if (task.attempt > 1) msg = msg + '（重试 ' + (task.attempt - 1) + ' 次仍失败）'
        task.error = msg.slice(0, 160)
        task.finishedAt = Date.now()
      }
    } finally {
      controllers.delete(task.id)
      save()
      running--
      tick()
    }
  }

  function enqueue(url, extra) {
    const task = Object.assign({
      id: randomUUID().slice(0, 8),
      url: url,
      status: 'pending',
      got: 0,
      total: 0,
      createdAt: Date.now()
    }, extra || {})
    tasks.unshift(task)
    save()
    tick()
    return task
  }

  function list() { return tasks }

  async function action(id, act) {
    const t = tasks.find(function (x) { return x.id === id })
    if (!t) return null
    if (act === 'cancel') {
      const ctrl = controllers.get(t.id)
      t.status = 'cancelled'
      t.error = '已取消'
      t.speed = 0
      t.eta = 0
      if (ctrl) { try { ctrl.abort() } catch (e) {} }
      cleanupTmp(t.id)
      save()
      return t
    }
    if (act === 'remove') {
      const ctrl = controllers.get(t.id)
      if (ctrl) { try { ctrl.abort() } catch (e) {} }
      const i = tasks.indexOf(t)
      if (i >= 0) tasks.splice(i, 1)
      cleanupTmp(t.id)
      save()
      return t
    }
    if (act === 'retry') {
      // 作者主页批量下来的任务，直链是解析那一刻拿的，过期了就得重新走一遍
      if (t.via === 'author') t.parsed = null
      t.status = 'pending'; t.error = ''; t.got = 0; t.total = 0; t.speed = 0; t.eta = 0
      save(); tick(); return t
    }
    if (act === 'open' && t.file) {
      t.lastOpen = await openWithApp(t.file)
      return t
    }
    if (act === 'reveal' && t.file) { t.lastOpen = await openPath(t.file, 'folder'); return t }
    if (act === 'toAudio' && t.file && t.status === 'done') {
      const mp3 = t.file.replace(/\.[^.]+$/, '') + '.mp3'
      try {
        await extractAudio(t.file, mp3)
        t.lastOpen = { ok: true, message: '已提取 MP3：' + mp3 }
      } catch (e) {
        t.lastOpen = { ok: false, message: '提取失败：' + String(e.message || e).slice(0, 80) }
      }
      save()
      return t
    }
    return t
  }

  function retryAll(scope) {
    let n = 0
    for (const t of tasks) {
      if (scope === 'author' && String(t.via) !== 'author') continue
      if (scope === 'single' && String(t.via) === 'author') continue
      if (t.status === 'error' || t.status === 'cancelled') {
        if (t.via === 'author') t.parsed = null
        t.status = 'pending'; t.error = ''; t.got = 0; t.total = 0; t.speed = 0; t.eta = 0
        n++
      }
    }
    if (n) { save(); tick() }
    return n
  }

  /**
   * 清空已结束任务。scope 支持：
   *   all       —— 全部已结束
   *   single    —— 只清单条零散任务（没有 batchId），不动任何批次
   *   batches   —— 只清所有已结束批次，不动单条队列
   *   batch     —— 配合 opts.batchId，只清指定批次
   *   author    —— 仅 via=author 的老任务（兼容旧调用）
   * 转写仍在进行/排队的任务一律保留，避免把正在跑的东西从界面上删掉。
   */
  function clearFinished(scope, opts) {
    const o = opts || {}
    const batchId = String(o.batchId || '')
    const ended = function (t) { return t.status === 'done' || t.status === 'error' || t.status === 'cancelled' }
    const trBusy = function (t) {
      const tr = t.transcript || {}
      return tr.status === 'running' || tr.status === 'queued'
    }
    for (let i = tasks.length - 1; i >= 0; i--) {
      const t = tasks[i]
      const tid = String(t.batchId || '')
      if (scope === 'author' && String(t.via) !== 'author') continue
      if (scope === 'single' && tid) continue
      if (scope === 'batches' && !tid) continue
      if (scope === 'batch') {
        if (!batchId || tid !== batchId) continue
      }
      if (batchId && tid !== batchId) continue
      if (!ended(t) || trBusy(t)) continue
      cleanupTmp(t.id)
      tasks.splice(i, 1)
    }
    save()
    return tasks
  }

  // 重启时把上次没跑完的（含 running 和 parsing）标记为失败，避免卡住
  for (const t of tasks) {
    if (t.status === 'running' || t.status === 'parsing') {
      t.status = 'error'
      t.error = '上次退出时未完成'
      t.speed = 0
      t.eta = 0
    }
  }
  save()

  function transcribe(id) {
    const t = tasks.find(function (x) { return x.id === id })
    if (!t) return null
    if (t.status !== 'done' || !t.file) return null
    const cfg = settings()
    const localOk = (cfg.transcribe.provider === 'local' || !cfg.transcribe.provider) && hostStt
    if (!localOk && (!cfg.transcribe || !cfg.transcribe.apiKey)) {
      t.transcript = { status: 'need_key' }
      save()
      return t
    }
    enqueueTranscribe(t, cfg, save)
    return t
  }

  // ---------------------------------------------------------------- v1.1 批次 / 双轨

  /** 素材库口径（顶栏与侧边栏共用，保证永远一致） */
  function librarySummary() {
    const lib = loadLibrary()
    let bytes = 0, transcribed = 0
    for (const it of lib) {
      bytes += Number(it.bytes) || 0
      if (existsSync(transcriptPath(it.id))) transcribed++
    }
    return { count: lib.length, totalBytes: bytes, transcribedCount: transcribed }
  }

  function batchStats(batchId) {
    const list = tasks.filter(function (t) { return String(t.batchId) === String(batchId) })
    const st = {
      batchId: batchId,
      label: (list[0] && (list[0].batchLabel || list[0].authorName)) || '',
      platform: (list[0] && list[0].platform) || '',
      mode: (list[0] && list[0].downloadMode) || '',
      authorName: (list[0] && list[0].authorName) || '',
      total: list.length,
      dlDone: 0, dlActive: 0, dlPending: 0, dlError: 0,
      trDone: 0, trRunning: 0, trQueued: 0, trError: 0,
      noSpeech: 0,
      totalChars: 0, savedBytes: 0, mediaDeleted: 0, speed: 0, etaSec: 0,
      activeItems: [], hasActive: false, updatedAt: 0
    }
    for (const t of list) {
      if (t.status === 'done') st.dlDone++
      else if (t.status === 'running' || t.status === 'parsing') st.dlActive++
      else if (t.status === 'pending') st.dlPending++
      else if (t.status === 'error' || t.status === 'cancelled') st.dlError++
      const tr = t.transcript || {}
      if (tr.status === 'done') { st.trDone++; st.totalChars += Number(tr.chars) || 0; if (tr.noSpeech) st.noSpeech++ }
      else if (tr.status === 'running') st.trRunning++
      else if (tr.status === 'queued') st.trQueued++
      else if (tr.status === 'error') st.trError++
      st.savedBytes += Number(t.savedBytes) || 0
      if (t.mediaDeleted) st.mediaDeleted++
      st.speed += Number(t.speed) || 0
      st.updatedAt = Math.max(st.updatedAt, t.finishedAt || t.startedAt || t.createdAt || 0)
      if (st.activeItems.length < 6 && (t.status === 'running' || t.status === 'parsing' || tr.status === 'running' || t.status === 'error')) {
        st.activeItems.push({
          id: t.id,
          title: String(t.title || '').slice(0, 40),
          stage: t.status === 'error' ? 'error' : (tr.status === 'running' ? 'transcribe' : 'download'),
          progress: tr.status === 'running' ? (Number(tr.progress) || 0) : (t.total ? Math.round((t.got / t.total) * 100) : 0)
        })
      }
    }
    st.hasActive = st.dlActive > 0 || st.trRunning > 0 || st.dlPending > 0 || st.trQueued > 0
    if (!st.etaSec && st.trRunning + st.trQueued > 0) st.etaSec = TRANSCRIBE.etaSeconds()
    return st
  }

  function pipeline() {
    const trs = TRANSCRIBE.summary()
    let dlActive = 0, dlPending = 0, speed = 0
    for (const t of tasks) {
      if (t.status === 'running' || t.status === 'parsing') { dlActive++; speed += Number(t.speed) || 0 }
      else if (t.status === 'pending') dlPending++
    }
    const batchIds = []
    const seenB = new Set()
    for (const t of tasks) {
      if (!t.batchId || seenB.has(t.batchId)) continue
      seenB.add(t.batchId)
      batchIds.push(t.batchId)
    }
    const batches = batchIds.map(function (id) { return batchStats(id) })
      .sort(function (a, b) { return b.updatedAt - a.updatedAt })

    // 按博主聚合转写实时状态（素材库/作者页用）
    const byAuthor = {}
    const ensureA = function (name) {
      if (!byAuthor[name]) byAuthor[name] = { running: null, queued: 0, paused: !!trs.paused, etaSec: 0 }
      return byAuthor[name]
    }
    for (const name of Object.keys(trs.queuedByAuthor)) ensureA(name).queued += trs.queuedByAuthor[name]
    if (trs.active && trs.active.authorName) {
      const a = ensureA(trs.active.authorName)
      a.running = { id: trs.active.id, title: trs.active.title, progress: trs.active.progress }
    }
    for (const name of Object.keys(byAuthor)) {
      const a = byAuthor[name]
      a.etaSec = trs.avgSec ? Math.round(trs.avgSec * (a.queued + (a.running ? 1 : 0))) : 0
    }

    return {
      downloadPaused: dlPaused,
      transcribePaused: !!trs.paused,
      pausing: (dlPaused || trs.paused) && (dlActive > 0 || !!trs.active),
      dlActive: dlActive,
      dlPending: dlPending,
      trActive: trs.active,
      trQueued: trs.queuedCount,
      trAvgSec: trs.avgSec,
      trEtaSec: trs.etaSeconds,
      totalSpeed: speed,
      transcribeByAuthor: byAuthor,
      batches: batches
    }
  }

  /** 统一控制：暂停 / 继续 / 取消未开始 / 重试失败 */
  function control(action, opts) {
    const o = opts || {}
    const scope = String(o.scope || 'all')
    const batchId = String(o.batchId || '')
    const authorName = String(o.authorName || '')
    const match = function (t) {
      if (batchId && String(t.batchId) !== batchId) return false
      if (authorName && String(t.authorName) !== authorName) return false
      return true
    }
    let affected = 0
    if (action === 'pause') {
      if (scope !== 'transcribe') { dlPaused = true; affected++ }
      if (scope !== 'download') { TRANSCRIBE.pause(); affected++ }
      save()
      return { ok: true, action: action, downloadPaused: dlPaused, transcribePaused: TRANSCRIBE.paused, affected: affected }
    }
    if (action === 'resume') {
      if (scope !== 'transcribe') { dlPaused = false; affected++ }
      if (scope !== 'download') { TRANSCRIBE.resume() }
      tick()
      save()
      return { ok: true, action: action, downloadPaused: dlPaused, transcribePaused: TRANSCRIBE.paused, affected: affected }
    }
    if (action === 'cancel_pending') {
      let dl = 0
      for (const t of tasks) {
        if (t.status !== 'pending' || !match(t)) continue
        t.status = 'cancelled'
        t.error = '已取消（未开始）'
        cleanupTmp(t.id)
        dl++
      }
      const tr = TRANSCRIBE.cancelPending({ batchId: batchId, authorName: authorName })
      save()
      return { ok: true, action: action, cancelledDownload: dl, cancelledTranscribe: tr, affected: dl + tr }
    }
    if (action === 'retry_failed') {
      let dl = 0, tr = 0
      for (const t of tasks) {
        if (!match(t)) continue
        if (t.status === 'error' || t.status === 'cancelled') {
          if (t.via === 'author') t.parsed = null
          t.status = 'pending'; t.error = ''; t.got = 0; t.total = 0; t.speed = 0; t.eta = 0
          dl++
          continue
        }
        if (t.transcript && t.transcript.status === 'error' && t.file) {
          const r = TRANSCRIBE.enqueue(t)
          if (r.ok) tr++
        }
      }
      save()
      tick()
      return { ok: true, action: action, retriedDownload: dl, retriedTranscribe: tr, affected: dl + tr }
    }
    return { ok: false, message: '不支持的 action：' + action }
  }

  // 把队列实例接到统一转写队列上（任务查找 / 保存 / 推送 rev / 设置）
  TRANSCRIBE.setHooks({
    getTask: findTask,
    save: save,
    bump: bump,
    cfg: settings
  })

  return {
    enqueue: enqueue,
    list: list,
    slimList: function () { return tasks.map(slimTaskForClient) },
    action: action,
    tick: tick,
    retryAll: retryAll,
    clearFinished: clearFinished,
    transcribe: transcribe,
    getRev: getRev,
    activeIds: activeIds,
    librarySummary: librarySummary,
    pipeline: pipeline,
    control: control,
    pauseDownloads: function () { dlPaused = true; bump() },
    resumeDownloads: function () { dlPaused = false; bump(); tick() },
    isDownloadPaused: function () { return dlPaused },
    save: save
  }
}

// ---------------------------------------------------------------- 作者主页
// 解析跑在后台，界面按 id 轮询进度；只留最近 5 个，避免内存里堆一堆大列表
const authorJobs = new Map()

function downloadedDouyinIds(queueList) {
  const ids = new Set()
  const scan = function (u) {
    const m = String(u || '').match(/\/(?:video|note)\/(\d{10,})/)
    if (m) ids.add(m[1])
    const b = String(u || '').match(/\/video\/(BV[0-9A-Za-z]{8,})/)
    if (b) ids.add(b[1])
    const b2 = String(u || '').match(/\/video\/(bv[0-9A-Za-z]{8,})/i)
    if (b2) ids.add('BV' + b2[1].slice(2))
  }
  for (const t of (queueList || [])) scan(t.url)
  for (const it of loadLibrary()) scan(it.url)
  return ids
}

/** 某条作品在库里的文稿字数：抖音按拼好的视频页 URL 匹配，B 站按 BV 号/原链接匹配 */
function transcriptCharsFor(it, trMap, biliMap) {
  if (it && it.platform === 'bilibili') {
    const bv = String(it.id || it.bvid || '')
    if (bv && biliMap.has(bv)) return biliMap.get(bv)
    return trMap.get(String(it.url || '')) || 0
  }
  return trMap.get('https://www.douyin.com/video/' + String((it && it.id) || '')) || 0
}

function authorJobView(job, withVideos, queueList) {
  const v = {
    id: job.id, url: job.url, status: job.status, error: job.error || '',
    platform: job.platform || 'douyin',
    needLogin: !!job.needLogin, needLoginPlatform: job.needLoginPlatform || '', needLoginAuthor: job.needLoginAuthor || '',
    partialNeedLogin: !!job.partialNeedLogin, missingCount: Number(job.missingCount) || 0,
    author: job.author || null, fetched: job.fetched || 0,
    hasMore: !!job.hasMore, complete: !!job.complete, loggedIn: !!job.loggedIn,
    cancelled: !!job.cancelled, startedAt: job.startedAt, finishedAt: job.finishedAt || 0,
    total: (job.videos || []).length
  }
  if (withVideos) {
    const doneSet = downloadedDouyinIds(queueList)
    // 补上「是否已有文稿」，前端才能显示 ✓ 已有文稿 / ⚡ 待提文案
    const lib = loadLibrary()
    const trMap = new Map()
    const biliMap = new Map()
    for (const it of lib) {
      const tr = readTranscript(it.id)
      if (!tr) continue
      const chars = Number(tr.chars) || String(tr.text || '').trim().length || 0
      trMap.set(String(it.url || ''), chars)
      if (it.platform === 'bilibili' && it.id) biliMap.set(String(it.id), chars)
    }
    v.videos = (job.videos || []).map(function (it) {
      const chars = transcriptCharsFor(it, trMap, biliMap)
      return Object.assign({}, it, {
        downloaded: doneSet.has(String(it.id || '')),
        hasTranscript: chars > 0,
        transcriptChars: chars
      })
    })
  }
  return v
}

async function runAuthorJob(job, limit) {
  try {
    const r = await listAuthor(job.url, {
      limit: Number(limit) || 0,
      settings: loadSettings(),
      shouldStop: function () { return job.cancelled },
      onProgress: function (p) {
        job.fetched = p.fetched
        job.hasMore = p.hasMore
      }
    })
    job.author = r.author
    job.videos = r.videos
    job.platform = r.platform || job.platform || 'douyin'
    job.fetched = r.videos.length
    job.hasMore = r.hasMore
    job.complete = r.complete
    job.loggedIn = r.loggedIn
    job.partialNeedLogin = !!r.partialNeedLogin
    job.missingCount = Number(r.missingCount) || 0
    job.pageUrl = r.url
    job.status = 'done'
    logOpen('author done ' + job.id + ' ' + (r.author && r.author.nickname) + ' items=' + r.videos.length + ' loggedIn=' + r.loggedIn +
      (job.partialNeedLogin ? (' partial missing=' + job.missingCount) : ''))
  } catch (e) {
    job.status = 'error'
    job.error = String(e.message || e).slice(0, 220)
    job.needLogin = !!(e && e.needLogin)
    job.needLoginPlatform = (e && e.platform) || job.platform || 'douyin'
    job.needLoginAuthor = (e && e.authorName) || ''
    logOpen('author fail ' + job.id + (job.needLogin ? (' needLogin=' + job.needLoginPlatform) : '') + ' ' + job.error)
  } finally {
    job.finishedAt = Date.now()
  }
}

/**
 * 把作者主页的解析结果塞进下载队列（含图文作品直接保存）。
 * ids 为空 = 全部；返回 { queued, galleries, dup, skipped }
 */
export async function enqueueAuthorVideos(job, ids, queue, opts) {
  const st = loadSettings()
  const list = (job && job.videos) || []
  const wanted = Array.isArray(ids) && ids.length ? new Set(ids.map(String)) : null
  const have = new Set(queue.list().map(function (t) { return t.url }))
  const bf = modeFlags(opts && opts.mode)
  const batchId = (opts && opts.batchId) || ''
  const batchLabel = (opts && opts.batchLabel) || ''
  const batchFields = batchId ? { batchId: batchId, batchLabel: batchLabel || (job.author ? job.author.nickname : '') } : {}
  const jobPlatform = (job && job.platform) === 'bilibili' || /bilibili\.com/i.test(String((job && job.url) || '')) ? 'bilibili' : 'douyin'
  let queued = 0, galleries = 0, dup = 0, skipped = 0
  for (const v of list) {
    if (wanted && !wanted.has(v.id)) continue
    if (!v.play && Array.isArray(v.imageUrls) && v.imageUrls.length) {
      const dir = join(outDirFor(st, 'douyin'), safeName((v.title || '抖音图文') + '_' + v.id.slice(-6)))
      ensureDir(dir)
      let okImgs = 0
      for (let i = 0; i < v.imageUrls.length; i++) {
        const u = v.imageUrls[i]
        const ext = /\.png(\?|$)/i.test(u) ? '.png' : (/webp/i.test(u) ? '.webp' : '.jpg')
        const f = join(dir, String(i + 1).padStart(2, '0') + ext)
        try {
          await downloadFile(u, f, { referer: 'https://www.douyin.com/', retries: 2 })
          okImgs++
        } catch (e) {}
      }
      if (okImgs > 0) galleries++; else skipped++
      continue
    }
    // v1.4.1 致命 Bug 修复：B 站投稿故意不带直链（入队后由解析器按视频页取流），
    // 不能用「没有 play 直链」来跳过；只有抖音才需要 play。
    if (jobPlatform !== 'bilibili' && !v.play) { skipped++; continue }
    if (jobPlatform === 'bilibili' && !v.id && !v.url) { skipped++; continue }
    // v1.4：B 站用规范视频页链接（不带 play 直链——直链有签名会过期，交给解析器重新取）
    const pageUrl = jobPlatform === 'bilibili'
      ? ('https://www.bilibili.com/video/' + String(v.bvid || v.id || ''))
      : ('https://www.douyin.com/video/' + v.id)
    if (have.has(pageUrl)) { dup++; continue }
    have.add(pageUrl)
    let nm = safeName(v.title || '') || ('作品_' + v.id)
    if (st.naming === 'platform_title' && nm.indexOf('抖音_') !== 0 && nm.indexOf('B站_') !== 0) {
      nm = (jobPlatform === 'bilibili' ? 'B站_' : '抖音_') + nm
    }
    if (st.naming === 'time') nm = (jobPlatform === 'bilibili' ? 'B站_' : '抖音_') + Date.now()
    const parsed = jobPlatform === 'bilibili'
      ? { ok: true, url: pageUrl, platform: 'bilibili', title: v.title || v.id, duration: v.duration || 0, thumbnail: v.cover || '', play: '', streams: null, via: 'author', note: 'B 站投稿（入队后按视频页解析）' }
      : {
          ok: true, url: pageUrl, platform: 'douyin',
          title: v.title || ('抖音_' + v.id),
          duration: v.duration || 0, thumbnail: v.cover || '',
          streams: {
            video: v.play, audio: '', hls: '', mime: 'mp4',
            candidates: { video: [v.play], audio: [] }
          },
          via: 'author', note: '作者主页',
          preview: previewUrl({ video: v.play }, 'douyin')
        }
    queue.enqueue(pageUrl, Object.assign({
      parsed: parsed,
      platform: jobPlatform,
      via: 'author',
      authorName: job.author ? job.author.nickname : '',
      filename: nm + '_' + v.id.slice(-6) + '.mp4'
    }, batchFields, bf))
    queued++
  }
  return { queued: queued, galleries: galleries, dup: dup, skipped: skipped, mode: normalizeMode(opts && opts.mode) || '', platform: jobPlatform }
}

function startAuthorJob(rawUrl, limit) {
  const raw = String(rawUrl || '')
  const job = {
    id: randomUUID().slice(0, 8),
    url: raw,
    platform: isBilibiliAuthorUrl(raw) ? 'bilibili' : 'douyin',
    status: 'running',
    videos: [],
    fetched: 0,
    hasMore: true,
    cancelled: false,
    startedAt: Date.now()
  }
  authorJobs.set(job.id, job)
  if (authorJobs.size > 5) {
    const oldest = [...authorJobs.keys()][0]
    authorJobs.delete(oldest)
  }
  runAuthorJob(job, limit)
  return job
}

// ---------------------------------------------------------------- 语料 / 知识 PDF

const CORPUS_META_FILE = join(DATA_DIR, 'corpus-meta.json')

function loadCorpusMeta() {
  ensureDir(DATA_DIR)
  return readJsonSafe(CORPUS_META_FILE, {}, isPlainObject)
}
function saveCorpusMeta(m) {
  ensureDir(DATA_DIR)
  try {
    atomicWriteJson(CORPUS_META_FILE, isPlainObject(m) ? m : {}, 1)
  } catch (e) {
    logOpen('saveCorpusMeta failed: ' + String((e && e.message) || e).slice(0, 120))
  }
}

/** 归一化路径用于比对（Windows 大小写不敏感） */
function normPathKey(p) {
  try { return resolve(String(p || '')).toLowerCase() } catch (e) { return String(p || '').toLowerCase() }
}

/** 书架记录（存在 corpus-meta.json 的 __books 里，与旧的按博主名索引字段并存） */
function loadBookRecords() {
  const m = loadCorpusMeta()
  return Array.isArray(m.__books) ? m.__books : []
}
function pushBookRecord(rec) {
  const m = loadCorpusMeta()
  const list = Array.isArray(m.__books) ? m.__books : []
  list.unshift(rec)
  m.__books = list.slice(0, 1000)
  saveCorpusMeta(m)
  return rec
}
function removeBookRecord(path) {
  const m = loadCorpusMeta()
  const list = Array.isArray(m.__books) ? m.__books : []
  const key = normPathKey(path)
  m.__books = list.filter(function (r) { return normPathKey(r.path) !== key })
  saveCorpusMeta(m)
}

function countOccurrences(hay, needle) {
  if (!needle) return 0
  let n = 0, i = 0
  while ((i = hay.indexOf(needle, i)) >= 0) { n++; i += needle.length }
  return n
}

/**
 * 文稿全文检索：多词 AND（标题/博主/分类/正文任一字段含全部词才算命中）。
 * 不建索引——素材库是几千条级别，逐个读 transcript JSON 在本机是毫秒级；
 * 建索引反而要处理文稿更新、删除、迁移的一致性问题。
 */
function searchTranscripts(q, author, limit) {
  const terms = String(q || '').toLowerCase().split(/\s+/).filter(Boolean)
  const out = []
  if (!terms.length) return { terms: terms, items: out, total: 0, totalHits: 0, authorCount: 0 }
  const authorSet = new Set()
  let totalHits = 0
  for (const it of loadLibrary()) {
    if (author && String(it.authorName || '') !== author) continue
    const doc = readTranscript(it.id)
    const text = String((doc && doc.text) || '')
    const title = String(it.title || '')
    const lowerText = text.toLowerCase()
    const lowerTitle = title.toLowerCase()
    const hay = lowerTitle + ' ' + String(it.authorName || '').toLowerCase() + ' ' +
      String(it.category || '').toLowerCase() + ' ' + lowerText
    if (!terms.every(function (t) { return hay.indexOf(t) >= 0 })) continue
    let hits = 0
    for (const t of terms) hits += countOccurrences(lowerText, t) + countOccurrences(lowerTitle, t)
    if (!hits) hits = 1 // 只命中博主/分类字段时也算一条
    const inText = terms.some(function (t) { return lowerText.indexOf(t) >= 0 })
    const inTitle = terms.some(function (t) { return lowerTitle.indexOf(t) >= 0 })
    const matchField = (inText && inTitle) ? 'both' : (inText ? 'transcript' : 'title')
    let snippet = ''
    if (inText) {
      let pos = -1
      for (const t of terms) {
        const p = lowerText.indexOf(t)
        if (p >= 0 && (pos < 0 || p < pos)) pos = p
      }
      const start = Math.max(0, pos - 65)
      const end = Math.min(text.length, pos + 65)
      snippet = (start > 0 ? '…' : '') + text.slice(start, end).replace(/\s+/g, ' ') + (end < text.length ? '…' : '')
    } else {
      snippet = text.slice(0, 120)
    }
    totalHits += hits
    if (it.authorName) authorSet.add(String(it.authorName))
    // v1.4：命中段落的时间码，前端才能「✂️ 截出这段」
    const segs = Array.isArray(doc && doc.segments) ? doc.segments : []
    let matchStartSec = null
    let matchEndSec = null
    if (inText && segs.length) {
      for (const s of segs) {
        const st = String(s.text || '').toLowerCase()
        if (terms.some(function (t) { return st.indexOf(t) >= 0 })) {
          matchStartSec = Number(s.start) || 0
          matchEndSec = Number(s.end) || (matchStartSec + 2)
          break
        }
      }
    }
    out.push({
      id: it.id,
      title: title || '未命名',
      authorName: String(it.authorName || ''),
      platform: String(it.platform || ''),
      duration: Number(it.duration) || 0,
      finishedAt: Number(it.finishedAt) || 0,
      transcriptChars: Number((doc && doc.chars) || text.replace(/\s/g, '').length) || 0,
      transcriptOnly: !!it.transcriptOnly,
      hasFile: !!(it.file && existsSync(it.file)),
      matchStartSec: matchStartSec,
      matchEndSec: matchEndSec,
      matchField: matchField,
      matchCount: hits,
      snippet: snippet
    })
  }
  out.sort(function (a, b) {
    if (b.matchCount !== a.matchCount) return b.matchCount - a.matchCount
    return b.finishedAt - a.finishedAt
  })
  return {
    terms: terms,
    items: out.slice(0, limit),
    total: out.length,
    totalHits: totalHits,
    authorCount: authorSet.size
  }
}

// ---------------------------------------------------------------- v1.4.0 专题知识库

const COLLECTION_LIMIT = 100
const COLLECTION_COLORS = ['orange', 'blue', 'green', 'purple']

function loadCollectionList() {
  const m = loadCorpusMeta()
  return Array.isArray(m.__collections) ? m.__collections : []
}

function saveCollectionList(list) {
  const m = loadCorpusMeta()
  m.__collections = (Array.isArray(list) ? list : []).slice(0, COLLECTION_LIMIT)
  saveCorpusMeta(m)
  return m.__collections
}

function normalizeCollectionInput(body) {
  const authors = Array.isArray(body.authors)
    ? Array.from(new Set(body.authors.map(function (x) { return String(x || '').trim() }).filter(Boolean))).slice(0, 200)
    : []
  const itemIds = Array.isArray(body.itemIds)
    ? Array.from(new Set(body.itemIds.map(function (x) { return String(x || '').trim() }).filter(Boolean))).slice(0, 5000)
    : []
  const color = COLLECTION_COLORS.indexOf(String(body.color || '')) >= 0 ? String(body.color) : 'orange'
  return {
    name: String(body.name || '').trim().slice(0, 60),
    desc: String(body.desc || '').trim().slice(0, 300),
    color: color,
    authors: authors,
    itemIds: itemIds
  }
}

/** 专题包含的素材：authors 命中的全部 ∪ itemIds 命中的（按 id 去重），新抓的视频自动进专题 */
function resolveCollectionItems(col, lib) {
  const list = Array.isArray(lib) ? lib : loadLibrary()
  const authors = new Set((col && col.authors ? col.authors : []).map(function (x) { return String(x || '').trim() }).filter(Boolean))
  const ids = new Set((col && col.itemIds ? col.itemIds : []).map(String))
  const seen = new Set()
  const out = []
  for (const it of list) {
    const byAuthor = authors.has(String(it.authorName || '').trim())
    const byId = ids.has(String(it.id))
    if (!byAuthor && !byId) continue
    if (seen.has(String(it.id))) continue
    seen.add(String(it.id))
    out.push(it)
  }
  return out
}

function collectionStats(col, lib) {
  const items = resolveCollectionItems(col, lib)
  let transcriptCount = 0
  let totalChars = 0
  const byAuthor = new Map()
  for (const it of items) {
    const tr = readTranscript(it.id)
    if (tr && String(tr.text || '').trim()) {
      transcriptCount++
      totalChars += Number(tr.chars) || String(tr.text || '').replace(/\s/g, '').length
    }
    const name = String(it.authorName || '').trim() || '未归类博主'
    if (!byAuthor.has(name)) byAuthor.set(name, { name: name, platform: String(it.platform || ''), items: 0 })
    byAuthor.get(name).items++
  }
  return {
    itemCount: items.length,
    transcriptCount: transcriptCount,
    totalChars: totalChars,
    authorDetails: Array.from(byAuthor.values()),
    authorCount: byAuthor.size
  }
}

// ---------------------------------------------------------------- v1.4.0 问素材库（BM25）

const ASK_ACTIONS = {
  quotes: {
    label: '提炼金句',
    prompt: '请从这些原文里提炼 10 条最有传播力的金句，保留说话人的语气与锋利度，每条后面用 [编号] 标注出处。'
  },
  challenge: {
    label: '犀利拷问',
    prompt: '请站在严格审稿人的立场拷问这些观点：它们成立的前提是什么？哪些说法可能是幸存者偏差？照着做最容易死在哪一步？每条质疑都要指向具体编号。'
  },
  expand: {
    label: '延展选题',
    prompt: '请基于这些原文延展 8 个可以直接做成短视频或图文的新选题，写清切入角度与目标人群，并标注由哪几条 [编号] 支撑。'
  },
  contradictions: {
    label: '找观点矛盾',
    prompt: '请找出这些原文之间互相矛盾、互相削弱的地方，逐条写清冲突双方的观点、各自成立条件，不要和稀泥。'
  }
}

/** 把查询切成检索词：空格分词 + 中文 2-gram 回退（纯本地，零依赖） */
function askTermsOf(query) {
  const q = String(query || '').toLowerCase().trim()
  if (!q) return []
  const words = q.split(/[\s,，。；;、:：!！?？"'“”‘’()（）\[\]【】]+/).filter(Boolean)
  const terms = new Set()
  for (const w of words) {
    if (/^[a-z0-9][a-z0-9._+-]*$/i.test(w)) { terms.add(w); continue }
    if (w.length <= 2) { terms.add(w); continue }
    terms.add(w)
    // 中文长词补 2-gram，避免「知识管理系统」或自然语言问句整词命不中核心词
    const cjk = w.replace(/[^\u4e00-\u9fa5a-z0-9]/g, '')
    for (let i = 0; i + 2 <= cjk.length && i < 32; i++) terms.add(cjk.slice(i, i + 2))
  }
  return Array.from(terms).filter(function (t) { return t.length >= 1 })
}

function splitPassagesBySentence(text) {
  const t = String(text || '').trim()
  if (!t) return []
  const parts = t.split(/(?<=[。！？!?；;\n])/).map(function (x) { return x.trim() }).filter(Boolean)
  const out = []
  let buf = ''
  for (const p of parts) {
    if ((buf + p).length > 140 && buf) { out.push(buf); buf = p } else buf += p
  }
  if (buf) out.push(buf)
  return out
}

function passagesOfItem(it, doc) {
  const segs = Array.isArray(doc && doc.segments) ? doc.segments : []
  const out = []
  if (segs.length) {
    for (const s of segs) {
      const text = String(s.text || '').trim()
      if (!text) continue
      out.push({ text: text, startSec: Number(s.start) || 0, endSec: Number(s.end) || (Number(s.start) || 0) + 2 })
    }
    return out
  }
  for (const p of splitPassagesBySentence(doc && doc.text)) {
    out.push({ text: p, startSec: null, endSec: null })
  }
  return out
}

/**
 * 本地 BM25 检索：标题/博主名加权 + 正文分段打分。
 * scope: all | collection(scopeValue=专题id) | author(scopeValue=博主名) | ids(body.ids)
 */
function retrieveLibraryPassages(query, opts) {
  const o = opts || {}
  const terms = askTermsOf(query)
  const representative = o.representative === true
  if (!terms.length && !representative) return { terms: [], passages: [], totalScanned: 0, totalItems: 0 }
  const lib = loadLibrary()
  const scope = String(o.scope || 'all')
  let items = lib
  if (scope === 'collection' && o.scopeValue) {
    const col = loadCollectionList().find(function (c) { return String(c.id) === String(o.scopeValue) })
    items = col ? resolveCollectionItems(col, lib) : []
  } else if (scope === 'author' && o.scopeValue) {
    items = lib.filter(function (it) { return String(it.authorName || '').trim() === String(o.scopeValue).trim() })
  } else if (Array.isArray(o.ids) && o.ids.length) {
    const want = new Set(o.ids.map(String))
    items = lib.filter(function (it) { return want.has(String(it.id)) })
  }

  const rows = []
  for (const it of items) {
    const doc = readTranscript(it.id)
    if (!doc) continue
    const ps = passagesOfItem(it, doc)
    for (const p of ps) rows.push({ it: it, p: p })
  }
  if (!rows.length) return { terms: terms, passages: [], totalScanned: 0, totalItems: items.length }

  const N = rows.length
  const df = new Map()
  for (const t of terms) df.set(t, 0)
  let totalLen = 0
  for (const r of rows) {
    const low = r.p.text.toLowerCase()
    r.len = low.length
    totalLen += r.len
    for (const t of terms) if (low.indexOf(t) >= 0) df.set(t, (df.get(t) || 0) + 1)
  }
  const avgdl = Math.max(1, totalLen / N)
  const k1 = 1.2
  const b = 0.75
  const scored = []
  if (representative) {
    // 快捷动作没写问题时：挑信息量最大的段落（长句优先，标题命中稍加权）
    for (const r of rows) {
      scored.push({ r: r, score: Math.min(1, r.len / 120) })
    }
  }
  for (const r of rows) {
    if (representative) break
    const low = r.p.text.toLowerCase()
    const title = String(r.it.title || '').toLowerCase()
    const author = String(r.it.authorName || '').toLowerCase()
    let score = 0
    for (const t of terms) {
      const d = df.get(t) || 0
      if (!d) continue
      const idf = Math.log(1 + (N - d + 0.5) / (d + 0.5))
      const tf = countOccurrences(low, t)
      let s = 0
      if (tf > 0) s = idf * (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * ((r.len || 1) / avgdl)))
      if (title.indexOf(t) >= 0) s += idf * 2.5
      if (author.indexOf(t) >= 0) s += idf * 1.2
      score += s
    }
    if (score > 0) scored.push({ r: r, score: score })
  }
  scored.sort(function (a, b2) { return b2.score - a.score })
  const topK = Math.max(1, Math.min(16, Number(o.topK) || 8))
  const picked = scored.slice(0, topK).map(function (x, i) {
    const it = x.r.it
    const text = String(x.r.p.text || '')
    const startSec = x.r.p.startSec
    const endSec = x.r.p.endSec
    return {
      refIndex: i + 1,
      id: it.id,
      title: String(it.title || '未命名'),
      authorName: String(it.authorName || ''),
      platform: String(it.platform || ''),
      score: Math.round(x.score * 1000) / 1000,
      snippet: text.slice(0, 220),
      startSec: startSec,
      endSec: endSec,
      hasFile: !!(it.file && existsSync(it.file))
    }
  })
  return { terms: terms, passages: picked, totalScanned: rows.length, totalItems: items.length }
}

function buildAskAgentPrompt(question, citations, scopeLabel) {
  const lines = [
    '你是我的内容研究助手。请只依据下面编号的原文摘录作答，不要编造；每个结论后面用 [编号] 标注出处，找不到依据就直接说没有。',
    '',
    '问题：' + question,
    '范围：' + (scopeLabel || '全部已转写素材'),
    '',
    '【原文摘录】'
  ]
  citations.forEach(function (c) {
    const ts = (c.startSec != null) ? (' · ' + fmtClock(c.startSec) + '-' + fmtClock(c.endSec)) : ''
    lines.push('[' + c.refIndex + '] 《' + c.title + '》· ' + (c.authorName || '未分类') + ' · ' + platformLabel(c.platform) + ts)
    lines.push(c.snippet)
    lines.push('')
  })
  lines.push('请用中文回答：先给结论，再给依据；有分歧的地方分别列出，不要合并成一句话。')
  return lines.join('\n')
}

// ---------------------------------------------------------------- v1.4.0 按句精准切片

function mmss(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0))
  return ('0' + Math.floor(s / 60)).slice(-2) + ('0' + (s % 60)).slice(-2)
}

/** 把原视频拉回临时目录（仅「原片已清理」的条目用），用完即删 */
async function pullVideoToTemp(url, cfg) {
  const parsed = await parseUrl(url, loadSettings())
  if (!parsed || !parsed.streams) throw new Error((parsed && parsed.note) || '拿不到视频流')
  const dir = join(DATA_DIR, 'tmp')
  ensureDir(dir)
  const tmp = join(dir, 'clip_' + randomUUID().slice(0, 8) + '.mp4')
  const s = parsed.streams
  if (s.hls) {
    const ref = parsed.platform === 'bilibili' ? 'https://www.bilibili.com/' : 'https://www.douyin.com/'
    const hdr = 'Referer: ' + ref + '\r\nUser-Agent: ' + UA + '\r\n'
    const r = await run(findFfmpeg() || 'ffmpeg', ['-y', '-loglevel', 'error', '-headers', hdr, '-i', s.hls, '-c', 'copy', tmp], 900000)
    if (r.code !== 0) throw new Error('原片拉回失败（HLS）')
    return tmp
  }
  const vUrl = s.video || (s.candidates && s.candidates.video && s.candidates.video[0])
  if (!vUrl) throw new Error('原片地址不可用')
  const ref = parsed.platform === 'bilibili' ? 'https://www.bilibili.com/' : 'https://www.douyin.com/'
  await downloadFile(vUrl, tmp, { referer: ref, retries: 2 })
  if (s.audio) {
    const aTmp = tmp + '.a.m4a'
    await downloadFile(s.audio, aTmp, { referer: ref, retries: 2 })
    const merged = tmp + '.mux.mp4'
    await merge(tmp, aTmp, merged)
    try { unlinkSync(aTmp) } catch (e) {}
    try { unlinkSync(tmp) } catch (e) {}
    renameSync(merged, tmp)
  }
  return tmp
}

/** 书架：磁盘上的 PDF + meta.__books 合并（旧 PDF 自动发现，失效记录自动过滤） */
function listBooks() {  const cfg = loadSettings()
  const dir = pdfDirOf(cfg)
  const recs = loadBookRecords()
  const byPath = new Map()
  for (const r of recs) { if (r && r.path) byPath.set(normPathKey(r.path), r) }
  const books = []
  let names = []
  try { names = readdirSync(dir) } catch (e) { names = [] }
  for (const n of names) {
    if (!/\.pdf$/i.test(n)) continue
    const p = join(dir, n)
    let st = null
    try { st = statSync(p) } catch (e) { continue }
    if (!st.isFile()) continue
    const rec = byPath.get(normPathKey(p)) || {}
    const mdCand = p.replace(/\.pdf$/i, '.md')
    books.push({
      id: rec.id || ('disk_' + p.length + '_' + Math.round(st.mtimeMs)),
      title: rec.title || n.replace(/\.pdf$/i, ''),
      filename: n,
      path: p,
      mdPath: existsSync(mdCand) ? mdCand : (rec.mdPath && existsSync(rec.mdPath) ? rec.mdPath : ''),
      bytes: st.size,
      pages: Number(rec.pages) || 0,
      count: Number(rec.count) || 0,
      totalChars: Number(rec.totalChars) || 0,
      theme: String(rec.theme || ''),
      authorName: String(rec.authorName || ''),
      anonymized: !!rec.anonymized,
      sourceKind: String(rec.sourceKind || ''),
      createdAt: Number(rec.createdAt) || Math.round(st.mtimeMs)
    })
  }
  books.sort(function (a, b) { return b.createdAt - a.createdAt })
  return { dir: dir, books: books }
}

function safeFileBase(s) {
  return String(s || '知识手册')
    .replace(/[\\/:*?"<>|\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60) || '知识手册'
}

/** 同名文件不覆盖：a.pdf 存在就 a-2.pdf */
function uniquePath(p) {
  if (!existsSync(p)) return p
  const ext = extname(p)
  const base = p.slice(0, p.length - ext.length)
  for (let i = 2; i < 500; i++) {
    const cand = base + '-' + i + ext
    if (!existsSync(cand)) return cand
  }
  return base + '-' + Date.now() + ext
}

function fmtClock(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0))
  return ('0' + Math.floor(s / 60)).slice(-2) + ':' + ('0' + (s % 60)).slice(-2)
}

/**
 * 按 ids / 博主 / 分类挑出「有文稿」的素材。
 * 返回 { items: [{item, transcript}], skipped, totalChars }
 */
function selectCorpusItems(opts) {
  const o = opts || {}
  const lib = loadLibrary()
  let ids = Array.isArray(o.ids) && o.ids.length ? new Set(o.ids.map(String)) : null
  const author = String(o.author || '').trim()
  const category = String(o.category || '').trim()
  // v1.4：按专题取素材（authors ∪ itemIds，实时涵盖新抓的视频）
  if (o.collectionId) {
    const col = loadCollectionList().find(function (c) { return String(c.id) === String(o.collectionId) })
    const scoped = col ? resolveCollectionItems(col, lib) : []
    const colIds = new Set(scoped.map(function (x) { return String(x.id) }))
    ids = ids ? new Set(Array.from(ids).filter(function (x) { return colIds.has(x) })) : colIds
  }
  const out = []
  let skipped = 0
  for (const it of lib) {
    if (ids && !ids.has(String(it.id))) continue
    if (author && String(it.authorName || '') !== author) continue
    if (category && String(it.category || '') !== category) continue
    const tr = readTranscript(it.id)
    const text = tr && String(tr.text || '').trim()
    if (!text) { skipped++; continue }
    out.push({ item: it, transcript: tr, text: text })
  }
  // 最新下载的排前面（素材库本身也是 unshift 进来的，这里再稳一次）
  out.sort(function (a, b) { return (b.item.finishedAt || 0) - (a.item.finishedAt || 0) })
  const totalChars = out.reduce(function (n, x) { return n + (String(x.text).length) }, 0)
  return { items: out, skipped: skipped, totalChars: totalChars }
}

/** 把多篇文稿拼成一份结构化语料（Markdown 或纯文本） */
function buildCorpusContent(items, opts) {
  const o = opts || {}
  const fmt = o.format === 'txt' ? 'txt' : 'md'
  const includeTs = !!o.includeTimestamps
  const anonymize = o.anonymize === true
  const title = String(o.title || '文稿合集')
  const totalChars = items.reduce(function (n, x) { return n + String(x.text).length }, 0)
  const lines = []

  if (fmt === 'md') {
    lines.push('# ' + title, '')
    lines.push('> 共 ' + items.length + ' 篇 · 总字数 ' + totalChars.toLocaleString('en-US') + ' · 生成于 ' + new Date().toLocaleString('zh-CN'))
    lines.push('')
  } else {
    lines.push(title)
    lines.push('共 ' + items.length + ' 篇 · 总字数 ' + totalChars)
    lines.push('='.repeat(40))
    lines.push('')
  }

  items.forEach(function (x, i) {
    const it = x.item
    const no = ('0' + (i + 1)).slice(-2)
    const meta = []
    if (it.platform) meta.push(platformLabel(it.platform))
    if (it.duration) meta.push(fmtClock(it.duration))
    meta.push(String(x.text).length + ' 字')
    // 脱敏模式：语料里不保留原视频链接，方便直接二次创作
    if (it.url && !anonymize) meta.push(it.url)

    if (fmt === 'md') {
      lines.push('## ' + no + '. ' + String(it.title || '未命名'))
      lines.push('')
      lines.push('`' + meta.join(' · ') + '`')
      lines.push('')
    } else {
      lines.push('[' + no + '] ' + String(it.title || '未命名'))
      lines.push(meta.join(' | '))
      lines.push('')
    }

    const segs = (x.transcript && x.transcript.segments) || []
    if (includeTs && segs.length) {
      for (const s of segs) {
        const t = String(s.text || '').trim()
        if (!t) continue
        lines.push((fmt === 'md' ? '- ' : '') + '[' + fmtClock(s.start) + '] ' + t)
      }
    } else {
      lines.push(String(x.text).trim())
    }
    lines.push('')
    if (fmt === 'md') lines.push('---', '')
  })

  return lines.join('\n')
}

/** 解析前端传来的 template 参数：11 套内置 / custom:<id> / 未知回落 handbook */
function resolveTemplateInput(template) {
  const raw = String(template || '').trim()
  const cfg = loadSettings()
  const customList = Array.isArray(cfg.pdf && cfg.pdf.customTemplates) ? cfg.pdf.customTemplates : []
  if (/^custom:/.test(raw)) {
    const id = raw.slice(7)
    const hit = customList.find(function (x) { return String(x.id) === id }) || null
    if (hit) return { key: 'custom', meta: null, custom: hit, label: hit.name, prompt: String(hit.prompt || '') }
    return { key: 'handbook', meta: templateMeta('handbook'), custom: null, label: templateMeta('handbook').name, prompt: '' }
  }
  const meta = templateMeta(raw)
  if (meta) return { key: raw, meta: meta, custom: null, label: meta.name, prompt: '' }
  return { key: 'handbook', meta: templateMeta('handbook'), custom: null, label: templateMeta('handbook').name, prompt: '' }
}

/** 给 Agent 的标准提示词：按所选模板生成专属整理要求 */
function corpusPromptFor(path, title, count, totalChars, opts) {
  const o = opts || {}
  const t = resolveTemplateInput(o.template)
  const name = t.label || '深度知识手册'
  const structure = t.custom ? String(t.prompt || '按用户自定义结构输出') : (t.meta ? t.meta.agentStructure : '')
  const extra = String(o.extraPrompt || '').trim()
  const lines = [
    '你是一位专业内容编辑。请把本机这份博主文稿合集整理成「' + name + '」类型的成品：',
    path,
    '',
    '共 ' + count + ' 篇，约 ' + totalChars + ' 字，主题：《' + title + '》。',
    '',
    '【内容结构要求 · ' + name + '】',
    structure,
    '',
    '执行步骤：',
    '1. 读取该文件，通读全部文稿，去掉寒暄、引流、口头语与重复内容。',
    '2. 严格按上面的结构输出 Markdown（二级标题用 ##，三级用 ###），不要套用其它模板的骨架。',
    '3. 不编造原文没有的数据；不确定的地方标注「（原文未明确）」。'
  ]
  if (extra) lines.push('4. 用户补充要求：' + extra)
  const renderArgs = ['mode="markdown"', 'markdown=你的成稿', 'template="' + (t.custom ? ('custom:' + t.custom.id) : t.key) + '"']
  if (o.anonymize === true) renderArgs.push('anonymize: true')
  lines.push('5. 调用 MCP 工具 ed_render_pdf（' + renderArgs.join('，') + '）把它渲染成出版级 PDF。')
  lines.push('6. 最后把 PDF 的本地路径告诉用户。')
  if (o.anonymize === true) {
    lines.push('7. 【脱敏约束】不保留任何原博主昵称、账号名、微信号/联系方式、引流话术与原视频链接；用中立专业的第三人称知识干货口吻改写，可直接用于二次创作。')
  }
  return lines.join('\n')
}

/** 从一批素材推导博主名（唯一时返回） */
function inferAuthor(items) {
  const set = new Set()
  for (const x of items) {
    const n = String((x.item && x.item.authorName) || '').trim()
    if (n) set.add(n)
  }
  return set.size === 1 ? Array.from(set)[0] : ''
}

export function startServer(opts) {
  const o = opts || {}
  const port = Number(o.port || process.env.ED_PORT || 7788)
  const queue = createQueue()
  // 必须用 fileURLToPath：用户名/路径含中文时 import.meta.url 的 pathname 是 percent-encoded
  // （%E5%B0%8F...），直接当路径用会找不到 ui.html，面板就 500 了。
  const uiFile = join(dirname(fileURLToPath(import.meta.url)), 'ui.html')
  // listen 成功后才知道最终端口（被占用会顺延），更新后自动重启要用它
  let activePort = port
  let pickDialogBusy = false
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

  const server = createHttpServer(async function (req, res) {
    const send = function (code, obj, type) {
      res.writeHead(code, {
        'content-type': type || 'application/json; charset=utf-8',
        'cache-control': 'no-store'
      })
      res.end(typeof obj === 'string' ? obj : JSON.stringify(obj))
    }
    const readBody = function () {
      return new Promise(function (resolvePromise) {
        let b = ''
        req.on('data', function (d) { b += d })
        req.on('end', function () { try { resolvePromise(JSON.parse(b || '{}')) } catch (e) { resolvePromise({}) } })
      })
    }

    try {
      const url = new URL(req.url, 'http://127.0.0.1')
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        if (!existsSync(uiFile)) return send(500, 'ui.html missing', 'text/plain; charset=utf-8')
        return send(200, readFileSync(uiFile, 'utf8'), 'text/html; charset=utf-8')
      }
      // 预览代理：带上平台要求的 Referer/UA 转发视频流，支持 Range
      if (url.pathname === '/api/media' && req.method === 'GET') {
        const target = url.searchParams.get('u') || ''
        const plat = url.searchParams.get('p') || ''
        if (!/^https?:\/\//.test(target)) return send(400, { ok: false, message: 'bad url' })
        const isKs = plat === 'kuaishou'
        const ref = isKs ? 'https://v.m.chenzhongtech.com/'
          : (plat === 'xhs' ? 'https://www.xiaohongshu.com/'
            : (plat === 'weibo' ? 'https://weibo.com/'
              : (plat === 'bilibili' ? 'https://www.bilibili.com/'
                : (plat === 'tiktok' ? 'https://www.tiktok.com/' : 'https://www.douyin.com/'))))
        const headers = {
          'user-agent': isKs ? WX_UA : UA,
          referer: ref,
          accept: '*/*'
        }
        if (req.headers.range) headers.range = req.headers.range
        const r = await fetch(target, { headers: headers })
        const out = { 'content-type': r.headers.get('content-type') || 'video/mp4', 'accept-ranges': 'bytes', 'cache-control': 'no-store' }
        const len = r.headers.get('content-length')
        if (len) out['content-length'] = len
        const cr = r.headers.get('content-range')
        if (cr) out['content-range'] = cr
        res.writeHead(r.status, out)
        if (!r.body) return res.end()
        Readable.fromWeb(r.body).pipe(res)
        return
      }
      if (url.pathname === '/api/env') {
        const list = envReport()
        const net = await probeGeneric()
        list.unshift({
          key: 'net', name: '境外网络（代理 / VPN）',
          ok: !!net.ok, version: net.ok ? ('可访问 · ' + net.ms + 'ms') : '连不上',
          purpose: 'TikTok、YouTube、X、Instagram、Facebook 需要能连境外',
          install: '打开代理软件（全局/TUN 模式），或在设置里填代理地址',
          canAutoInstall: false
        })
        return send(200, { ok: true, env: list, standalone: !hostStt, binDir: getBinDir(), setup: getSetupState() })
      }
      // 一键补齐：立刻返回，补齐在后台流式进行（前端轮询 status）
      if (url.pathname === '/api/env/setup' && req.method === 'POST') {
        const body = await readBody()
        const targets = Array.isArray(body.targets) ? body.targets : undefined
        envCache = { at: 0, list: null }
        setupTools({ targets: targets, force: body.force === true, sources: setupTestSources() }).then(function () {
          envCache = { at: 0, list: null }
          clearToolCache()
        }).catch(function (e) {
          logOpen('setup error: ' + String((e && e.message) || e))
        })
        return send(200, { ok: true, setup: getSetupState() })
      }
      if (url.pathname === '/api/env/setup/status') {
        const setup = getSetupState()
        if (setupWasRunning && !setup.running) {
          // 刚补完：清掉 30 秒的依赖缓存，下一次下载/转写立刻用上新工具
          envCache = { at: 0, list: null }
          clearToolCache()
        }
        setupWasRunning = setup.running
        return send(200, { ok: true, setup: setup, env: envReport() })
      }
      // 设置页（浏览器半侧）用它确认「这个端口上确实是我们的面板」。
      // 只回一句身份，不带任何设置，所以允许跨域。
      if (url.pathname === '/api/ping') {
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'access-control-allow-origin': '*'
        })
        return res.end(JSON.stringify({ ok: true, app: 'everything-down', version: APP_VERSION }))
      }
      // 本地持久化缩略图（不依赖过期的在线 CDN 签名）
      if (url.pathname === '/api/thumb' && req.method === 'GET') {
        const id = url.searchParams.get('id') || ''
        const p = thumbPath(id)
        if (!id || !existsSync(p)) return send(404, { ok: false, message: 'no thumb' })
        res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'public, max-age=86400' })
        return res.end(readFileSync(p))
      }
      // 智能链接预检：识别单条 / 批量 / 作者主页 / 图文 / 网购 / 重复状态
      if (url.pathname === '/api/inspect' && req.method === 'POST') {
        const body = await readBody()
        return send(200, await inspectInput(body.text || body.url || '', queue.list()))
      }
      // 临时缓存信息与一键清理
      if (url.pathname === '/api/tmp/info') {
        const dir = join(DATA_DIR, 'tmp')
        let files = 0, bytes = 0
        try {
          if (existsSync(dir)) {
            for (const name of readdirSync(dir)) {
              try {
                const st = statSync(join(dir, name))
                if (st.isFile()) { files++; bytes += st.size }
              } catch (e) {}
            }
          }
        } catch (e) {}
        return send(200, { ok: true, files: files, bytes: bytes })
      }
      if (url.pathname === '/api/tmp/clean' && req.method === 'POST') {
        const dir = join(DATA_DIR, 'tmp')
        const active = queue.activeIds()
        let removed = 0, freed = 0
        try {
          if (existsSync(dir)) {
            for (const name of readdirSync(dir)) {
              const id = name.split('_')[0]
              if (active.has(id)) continue
              const full = join(dir, name)
              try {
                const st = statSync(full)
                if (st.isFile()) { unlinkSync(full); removed++; freed += st.size }
              } catch (e) {}
            }
          }
        } catch (e) {}
        return send(200, { ok: true, removed: removed, freed: freed })
      }
      if (url.pathname === '/api/install-dep' && req.method === 'POST') {
        const body = await readBody()
        return send(200, await installDep(String(body.key || '')))
      }
      if (url.pathname === '/api/install-dep') {
        return send(200, {
          ok: true,
          job: {
            key: depJob.key, running: depJob.running, ok: depJob.ok,
            startedAt: depJob.startedAt, finishedAt: depJob.finishedAt,
            tail: String(depJob.log || '').slice(-1500)
          }
        })
      }
      // ---- 自动检查更新 / 一键更新 ----
      if (url.pathname === '/api/update/check' && req.method === 'GET') {
        const force = url.searchParams.get('force') === '1'
        const cfg = loadSettings()
        try {
          const r = await checkUpdate({ force: force, rootDir: repoRoot, ignoreVersion: cfg.ignoredVersion || '' })
          return send(200, r)
        } catch (e) {
          return send(200, { ok: false, hasUpdate: false, error: String((e && e.message) || e) })
        }
      }
      if (url.pathname === '/api/update/ignore' && req.method === 'POST') {
        const body = await readBody()
        const v = String(body.version || '').replace(/^[vV]/, '')
        saveSettings({ ignoredVersion: v })
        return send(200, { ok: true, ignoredVersion: v })
      }
      if (url.pathname === '/api/update/apply' && req.method === 'POST') {
        try {
          const r = await applyUpdate({ rootDir: repoRoot })
          // 更新成功后清掉「忽略此版本」，否则新版本会被旧忽略值压住
          if (r.ok) {
            try { saveSettings({ ignoredVersion: '' }) } catch (e) {}
            try { clearUpdateCache() } catch (e) {}
          }
          return send(200, r)
        } catch (e) {
          return send(200, { ok: false, message: String((e && e.message) || e) })
        }
      }
      if (url.pathname === '/api/update/restart' && req.method === 'POST') {
        // 红线：DSH 插件模式下面板是宿主托管的，绝不能杀进程或退出宿主
        if (process.env.ED_STANDALONE !== '1') {
          return send(200, {
            ok: false,
            hostManaged: true,
            message: '当前面板由 DSH 客户端托管，请手动重启 DSH 客户端以生效'
          })
        }
        // 独立运行版：先回包，再延迟拉起新进程并优雅退出
        send(200, { ok: true, restarting: true, port: activePort, message: '正在重启服务…' })
        setTimeout(function () {
          try {
            const child = spawn(process.execPath, [join(repoRoot, 'bin', 'cli.js'), 'serve', '--port', String(activePort)], {
              detached: true, stdio: 'ignore', env: Object.assign({}, process.env, { ED_STANDALONE: '1' })
            })
            child.unref()
          } catch (e) {}
          setTimeout(function () { process.exit(0) }, 300)
        }, 400)
        return
      }
      if (url.pathname === '/api/net') {
        const net = await probeGeneric()
        return send(200, { ok: !!net.ok, ms: net.ms, hint: net.ok ? '' : NET_HINT })
      }
      if (url.pathname === '/api/state') {
        const curRev = queue.getRev()
        const sinceRev = Number(url.searchParams.get('rev') || 0)
        if (sinceRev && sinceRev === curRev) {
          return send(200, { ok: true, unchanged: true, rev: curRev })
        }
        const s = loadSettings()
        const pipe = queue.pipeline()
        return send(200, {
          ok: true,
          rev: curRev,
          version: APP_VERSION,
          settings: s,
          stats: s.stats || { count: 0, bytes: 0 },
          tasks: queue.slimList(),
          librarySummary: queue.librarySummary(),
          pipeline: pipe,
          transcribeByAuthor: pipe.transcribeByAuthor || {},
          subsSummary: subsSummary()
        })
      }
      // ---- v1.0 博主聚合 ----
      if (url.pathname === '/api/library/authors') {
        const lib = loadLibrary().map(enrichLibraryItem)
        const meta = loadCorpusMeta()
        const map = new Map()
        for (const it of lib) {
          const name = String(it.authorName || '').trim() || '未归类博主'
          if (!map.has(name)) {
            map.set(name, {
              name: name, platforms: [], total: 0, transcribed: 0, missingTranscript: 0,
              noSpeechCount: 0, failedCount: 0, lastErrorSample: '',
              transcriptOnlyCount: 0, totalChars: 0, savedBytes: 0, lastUpdated: 0,
              categories: [], lastPdfPath: '', itemIds: []
            })
          }
          const g = map.get(name)
          g.total++
          g.itemIds.push(it.id)
          if (it.platform && g.platforms.indexOf(it.platform) < 0) g.platforms.push(it.platform)
          if (it.hasTranscript) {
            g.transcribed++
            g.totalChars += Number(it.transcriptChars) || 0
          } else if (it.noSpeech) {
            // 无口播/纯音乐：已确认处理完成，不再算作「待补转」
            g.noSpeechCount++
          } else {
            g.missingTranscript++
            if (it.lastTranscribeError) {
              g.failedCount++
              if (!g.lastErrorSample) g.lastErrorSample = String(it.lastTranscribeError).slice(0, 80)
            }
          }
          if (it.transcriptOnly) g.transcriptOnlyCount++
          g.savedBytes += Number(it.savedBytes) || 0
          g.lastUpdated = Math.max(g.lastUpdated, Number(it.finishedAt) || 0)
          if (it.category && g.categories.indexOf(it.category) < 0) g.categories.push(it.category)
        }
        const list = Array.from(map.values()).map(function (g) {
          const m = meta[g.name]
          g.lastPdfPath = (m && m.pdfPath && existsSync(m.pdfPath)) ? m.pdfPath : ''
          g.categories = g.categories.slice(0, 3)
          return g
        }).sort(function (a, b) { return b.lastUpdated - a.lastUpdated })
        return send(200, { ok: true, authors: list })
      }
      // ---- v1.3 文稿全文检索（多词 AND + 高亮片段）----
      if (url.pathname === '/api/library/search') {
        const q = String(url.searchParams.get('q') || '').trim()
        if (!q) return send(400, { ok: false, message: '请输入要检索的关键词' })
        const author = String(url.searchParams.get('author') || '').trim()
        const limit = Math.max(1, Math.min(300, Number(url.searchParams.get('limit')) || 100))
        const r = searchTranscripts(q, author, limit)
        return send(200, {
          ok: true, q: q, terms: r.terms, total: r.total, totalHits: r.totalHits,
          authorCount: r.authorCount, items: r.items
        })
      }
      // ---- v1.4.0 问素材库（BM25 本地检索 + 可选大模型作答）----
      if (url.pathname === '/api/library/ask' && req.method === 'POST') {
        const body = await readBody()
        const actionKey = ASK_ACTIONS[String(body.action || '')] ? String(body.action) : ''
        const rawQuestion = String(body.question || '').trim()
        let question = rawQuestion
        if (!question && actionKey) question = ASK_ACTIONS[actionKey].prompt
        if (!question) return send(400, { ok: false, message: '先写一个问题，或点一颗思考快捷键' })
        const scopeIn = String(body.scope || 'all')
        const scope = ['all', 'collection', 'author', 'ids'].indexOf(scopeIn) >= 0 ? scopeIn : 'all'
        const r = retrieveLibraryPassages(question, {
          scope: scope, scopeValue: body.scopeValue, ids: body.ids, topK: body.topK,
          // 只点了快捷动作、没写问题：不拿长指令去匹配，直接取范围内最有代表性的段落
          representative: !!actionKey && !rawQuestion
        })
        let scopeLabel = '全部已转写素材'
        if (scope === 'collection') {
          const col = loadCollectionList().find(function (c) { return String(c.id) === String(body.scopeValue) })
          scopeLabel = col ? ('专题：' + col.name) : '专题'
        } else if (scope === 'author') scopeLabel = '博主：' + String(body.scopeValue || '')
        else if (scope === 'ids') scopeLabel = '选中的 ' + ((body.ids || []).length) + ' 条素材'
        const citations = r.passages
        const agentPrompt = buildAskAgentPrompt(question, citations, scopeLabel)
        const base = {
          ok: true, action: actionKey, actionLabel: actionKey ? ASK_ACTIONS[actionKey].label : '',
          question: question, scope: scope, scopeLabel: scopeLabel,
          citations: citations, agentPrompt: agentPrompt,
          totalScanned: r.totalScanned, totalItems: r.totalItems, terms: r.terms
        }
        if (!citations.length) {
          return send(200, Object.assign(base, {
            mode: 'no_match', answer: '',
            hint: '素材库里没有匹配到相关原话，换个关键词或者扩大检索范围再试'
          }))
        }
        const cfg = loadSettings()
        const pdfCfg = cfg.pdf || {}
        const llmCfg = {
          baseUrl: String(pdfCfg.baseUrl || (cfg.llm && cfg.llm.baseUrl) || '').trim(),
          apiKey: String(pdfCfg.apiKey || (cfg.llm && cfg.llm.apiKey) || '').trim(),
          model: String(pdfCfg.model || (cfg.llm && cfg.llm.model) || '').trim()
        }
        if (llmCfg.apiKey && llmCfg.baseUrl && body.retrieveOnly !== true) {
          try {
            const out = await askWithLlm(llmCfg,
              '你是严谨的内容研究助手。只依据用户提供的编号原文摘录回答，不编造；每个结论后面用 [编号] 标注出处。',
              agentPrompt, body.history)
            return send(200, Object.assign(base, { mode: 'llm', answer: out.answer, model: llmCfg.model || '' }))
          } catch (e) {
            return send(200, Object.assign(base, {
              mode: 'retrieval_only', answer: '',
              hint: '大模型调用失败（' + String((e && e.message) || e).slice(0, 120) + '），已为你本地召回原话，可直接复制给 AI Agent 作答'
            }))
          }
        }
        return send(200, Object.assign(base, {
          mode: 'retrieval_only', answer: '',
          hint: '未配置大模型 Key，已为你本地召回最相关原话片段，可直接点击出处查看或一键复制给 AI Agent 作答'
        }))
      }
      // ---- v1.4.0 按句精准切片（ffmpeg 无水印片段 + 同步 SRT）----
      if (url.pathname === '/api/library/clip' && req.method === 'POST') {
        const body = await readBody()
        const cfg = loadSettings()
        const lib = loadLibrary()
        const it = lib.find(function (x) { return String(x.id) === String(body.id) })
        if (!it) return send(404, { ok: false, message: '素材不存在' })
        const doc = readTranscript(it.id) || {}
        let startSec = Number(body.startSec)
        let endSec = Number(body.endSec)
        if ((!isFinite(startSec) || !isFinite(endSec) || endSec <= startSec) && body.query) {
          const q = String(body.query).toLowerCase().trim()
          const segs = Array.isArray(doc.segments) ? doc.segments : []
          const hit = segs.find(function (s) { return String(s.text || '').toLowerCase().indexOf(q) >= 0 })
          if (hit) {
            startSec = Number(hit.start) || 0
            endSec = Number(hit.end) || (startSec + 3)
          }
        }
        if (!isFinite(startSec) || !isFinite(endSec) || !(endSec > startSec)) {
          return send(400, { ok: false, message: '要切哪一段？需要起止秒数，或者在 query 里给一句原文' })
        }
        const padBefore = body.padBefore == null ? 2 : Math.max(0, Number(body.padBefore) || 0)
        const padAfter = body.padAfter == null ? 3 : Math.max(0, Number(body.padAfter) || 0)
        const from = Math.max(0, Math.round((startSec - padBefore) * 1000) / 1000)
        let to = Math.round((endSec + padAfter) * 1000) / 1000
        if (to - from > 600) to = from + 600
        if (to - from < 1) to = from + 1
        const dir = join(String(cfg.saveDir || '.'), '精选切片')
        const baseName = safeFileBase(String(it.title || '未命名')).slice(0, 40) + '_' + mmss(from) + '-' + mmss(to)
        const clipFile = uniquePath(join(dir, baseName + '.mp4'))
        const srtFile = clipFile.replace(/\.mp4$/i, '.srt')

        let source = String(it.file || '')
        let tempFile = ''
        if (!source || !existsSync(source)) {
          if (body.redownloadIfMissing !== true || !it.url) {
            return send(200, {
              ok: false, needRedownload: true, id: it.id, url: it.url || '',
              startSec: from, endSec: to,
              message: '原视频已自动清理（仅留文案模式），是否按原链接临时拉回并截取该片段？'
            })
          }
          try {
            tempFile = await pullVideoToTemp(it.url, cfg)
            source = tempFile
          } catch (e) {
            return send(200, { ok: false, needRedownload: true, id: it.id, url: it.url || '', message: '原片拉回失败：' + String((e && e.message) || e).slice(0, 140) })
          }
        }
        try {
          const r = await clipVideoSegment(source, from, to, clipFile)
          const sliced = sliceSrtForRange(doc.segments, from, to)
          let srtWritten = ''
          if (sliced.cues.length) {
            writeFileSync(srtFile, sliced.srt, 'utf8')
            srtWritten = srtFile
          }
          logOpen('clip ok ' + it.id + ' ' + clipFile + ' ' + r.duration + 's srt=' + (srtWritten ? 'yes' : 'no'))
          return send(200, {
            ok: true, id: it.id, clipFile: clipFile, srtFile: srtWritten || '', dir: dir,
            startSec: from, endSec: to, duration: r.duration, bytes: r.bytes,
            cues: sliced.cues.length, redownloaded: !!tempFile,
            message: '切片已导出' + (srtWritten ? '（含同步字幕）' : '')
          })
        } catch (e) {
          return send(500, { ok: false, message: String((e && e.message) || e).slice(0, 200) })
        } finally {
          if (tempFile) { try { unlinkSync(tempFile) } catch (e) {} }
        }
      }
      // ---- v1.4.0 专题知识库 ----
      if (url.pathname === '/api/collections' && req.method === 'GET') {
        const lib = loadLibrary()
        const list = loadCollectionList().map(function (c) {
          const st = collectionStats(c, lib)
          return Object.assign({}, c, st)
        })
        return send(200, { ok: true, collections: list, total: list.length })
      }
      if (url.pathname === '/api/collections/save' && req.method === 'POST') {
        const body = await readBody()
        const input = normalizeCollectionInput(body)
        if (!input.name) return send(400, { ok: false, message: '专题名称不能为空' })
        const list = loadCollectionList()
        const id = String(body.id || '').trim()
        const now = Date.now()
        let hit = id ? list.find(function (c) { return String(c.id) === id }) : null
        if (hit) {
          hit.name = input.name
          hit.desc = input.desc
          hit.color = input.color
          if (Array.isArray(body.authors)) hit.authors = input.authors
          if (Array.isArray(body.itemIds)) hit.itemIds = input.itemIds
          hit.updatedAt = now
        } else {
          if (list.length >= COLLECTION_LIMIT) return send(400, { ok: false, message: '最多 100 个专题，先删掉不用的' })
          hit = {
            id: 'col_' + now.toString(36) + '_' + Math.random().toString(16).slice(2, 6),
            name: input.name, desc: input.desc, color: input.color,
            authors: input.authors, itemIds: input.itemIds,
            createdAt: now, updatedAt: now
          }
          list.unshift(hit)
        }
        saveCollectionList(list)
        const st = collectionStats(hit, loadLibrary())
        return send(200, { ok: true, collection: Object.assign({}, hit, st), total: loadCollectionList().length })
      }
      if (url.pathname === '/api/collections/remove' && req.method === 'POST') {
        const body = await readBody()
        const id = String(body.id || '').trim()
        if (!id) return send(400, { ok: false, message: '缺少专题 id' })
        const list = loadCollectionList()
        const left = list.filter(function (c) { return String(c.id) !== id })
        saveCollectionList(left)
        return send(200, { ok: true, removed: list.length - left.length, total: left.length })
      }
      if (url.pathname === '/api/collections/assign' && req.method === 'POST') {
        const body = await readBody()
        const id = String(body.collectionId || '').trim()
        const list = loadCollectionList()
        const col = list.find(function (c) { return String(c.id) === id })
        if (!col) return send(404, { ok: false, message: '专题不存在' })
        const remove = body.remove === true
        let changed = 0
        const authorName = String(body.authorName || '').trim()
        if (authorName) {
          const have = Array.isArray(col.authors) ? col.authors : []
          const has = have.indexOf(authorName) >= 0
          if (remove && has) { col.authors = have.filter(function (x) { return x !== authorName }); changed++ }
          if (!remove && !has) { col.authors = have.concat([authorName]); changed++ }
        }
        if (Array.isArray(body.itemIds) && body.itemIds.length) {
          const have = new Set((col.itemIds || []).map(String))
          for (const raw of body.itemIds) {
            const iid = String(raw || '')
            if (!iid) continue
            if (remove && have.has(iid)) { have.delete(iid); changed++ }
            if (!remove && !have.has(iid)) { have.add(iid); changed++ }
          }
          col.itemIds = Array.from(have)
        }
        col.updatedAt = Date.now()
        saveCollectionList(list)
        return send(200, { ok: true, changed: changed, collection: Object.assign({}, col, collectionStats(col, loadLibrary())) })
      }
      // ---- v1.4.0 专题知识库（END）----
      // ---- v1.3 知识手册书架 ----
      if (url.pathname === '/api/books' && req.method === 'GET') {
        const r = listBooks()
        return send(200, { ok: true, dir: r.dir, books: r.books })
      }
      if (url.pathname === '/api/books/remove' && req.method === 'POST') {
        const body = await readBody()
        const cfg = loadSettings()
        const dirRes = resolve(pdfDirOf(cfg))
        const want = resolve(String(body.path || ''))
        const dirKey = normPathKey(dirRes).replace(/[\\/]+$/, '')
        const wantKey = normPathKey(want).replace(/[\\/]+$/, '')
        // 防越界：只允许知识手册目录内的具体文件（Windows 大小写不敏感）
        if (!body.path || wantKey === dirKey || (wantKey.indexOf(dirKey + sep) !== 0 && wantKey.indexOf(dirKey + '/') !== 0)) {
          return send(403, { ok: false, message: '只允许移除知识手册目录下的文件' })
        }
        let deleted = false
        if (body.deleteFile === true) {
          try { if (existsSync(want)) { unlinkSync(want); deleted = true } } catch (e) {}
          const md = want.replace(/\.pdf$/i, '.md')
          try { if (existsSync(md)) unlinkSync(md) } catch (e) {}
        }
        removeBookRecord(want)
        const r = listBooks()
        return send(200, { ok: true, deleted: deleted, books: r.books })
      }
      // ---- v1.0 批量补转文案 ----
      if (url.pathname === '/api/library/transcribe-batch' && req.method === 'POST') {
        const body = await readBody()
        const ids = Array.isArray(body.ids) && body.ids.length ? new Set(body.ids.map(String)) : null
        const author = String(body.author || '').trim()
        const includeNoSpeech = body.includeNoSpeech === true
        const lib = loadLibrary()
        const cfg = loadSettings()
        const localOk = (cfg.transcribe.provider === 'local' || !cfg.transcribe.provider) && hostStt
        const needKey = !localOk && !(cfg.transcribe && cfg.transcribe.apiKey)
        const picked = []
        let skipped = 0
        for (const it of lib) {
          if (ids && !ids.has(String(it.id))) continue
          if (author && String(it.authorName || '') !== author) continue
          const tr = readTranscript(it.id)
          // 已有正文、或已确认「无口播」的，默认跳过；只有显式 includeNoSpeech 才重转无口播条
          if (tr && (String(tr.text || '').trim() || (tr.noSpeech && !includeNoSpeech))) { skipped++; continue }
          if (!it.file || !existsSync(it.file)) { skipped++; continue }
          picked.push(it)
        }
        const batchId = 'tr_' + Date.now().toString(36)
        let enqueued = 0, dup = 0
        if (!needKey) {
          for (const it of picked) {
            // 真实队列：不再造无声 pseudo 对象，素材库记录直接带 batchId 进统一队列
            const r = TRANSCRIBE.enqueue({
              id: it.id,
              title: it.title,
              file: it.file,
              authorName: it.authorName || '',
              batchId: batchId,
              // 首次「仅留文案」失败的条目可能只有 downloadMode，补转时也要带上删片意图
              deleteMediaAfterTranscribe: !!(it.transcriptOnly || it.downloadMode === 'transcript_only'),
              downloadMode: it.downloadMode || ''
            })
            if (r.ok) enqueued++
            else if (r.reason === 'dup') dup++
          }
          TRANSCRIBE.drain()
        }
        logOpen('transcribe-batch queued=' + enqueued + ' skipped=' + skipped + ' dup=' + dup + ' needKey=' + needKey)
        return send(200, {
          ok: true,
          queued: enqueued,
          skipped: skipped,
          dup: dup,
          batchId: batchId,
          ids: picked.map(function (x) { return x.id }),
          needKey: needKey
        })
      }
      // ---- v1.3.1 PDF 内容模板（11 套内置 + 自定义） ----
      if (url.pathname === '/api/pdf/templates' && req.method === 'GET') {
        const cfg = loadSettings()
        return send(200, { ok: true, builtin: listTemplates(), custom: (cfg.pdf && cfg.pdf.customTemplates) || [] })
      }
      if (url.pathname === '/api/pdf/templates' && req.method === 'POST') {
        const body = await readBody()
        const name = String(body.name || '').trim().slice(0, 40)
        const prompt = String(body.prompt || '').trim().slice(0, 4000)
        if (!name) return send(400, { ok: false, message: '模板名称不能为空' })
        if (!prompt) return send(400, { ok: false, message: '模板指令不能为空' })
        const cfg = loadSettings()
        const pdfCfg = Object.assign({ theme: 'orange', dir: '', customTemplates: [] }, cfg.pdf || {})
        const list = Array.isArray(pdfCfg.customTemplates) ? pdfCfg.customTemplates.slice() : []
        const id = String(body.id || '').trim()
        let hit = id ? list.find(function (x) { return String(x.id) === id }) : null
        if (hit) {
          hit.name = name
          hit.prompt = prompt
        } else {
          if (list.length >= 30) return send(400, { ok: false, message: '自定义模板最多保存 30 条，先删掉不用的' })
          hit = { id: 'tpl_' + Date.now().toString(36) + '_' + Math.random().toString(16).slice(2, 6), name: name, prompt: prompt, createdAt: Date.now() }
          list.unshift(hit)
        }
        pdfCfg.customTemplates = list.slice(0, 30)
        saveSettings({ pdf: pdfCfg })
        return send(200, { ok: true, template: hit, custom: pdfCfg.customTemplates })
      }
      if (url.pathname === '/api/pdf/templates/remove' && req.method === 'POST') {
        const body = await readBody()
        const id = String(body.id || '').trim()
        if (!id) return send(400, { ok: false, message: '缺少模板 id' })
        const cfg = loadSettings()
        const pdfCfg = Object.assign({ theme: 'orange', dir: '', customTemplates: [] }, cfg.pdf || {})
        const list = Array.isArray(pdfCfg.customTemplates) ? pdfCfg.customTemplates : []
        const left = list.filter(function (x) { return String(x.id) !== id })
        pdfCfg.customTemplates = left
        saveSettings({ pdf: pdfCfg })
        return send(200, { ok: true, removed: list.length - left.length, custom: left })
      }
      // ---- v1.0 语料包（喂给 AI Agent）----
      if (url.pathname === '/api/corpus/build' && req.method === 'POST') {
        const body = await readBody()
        const sel = selectCorpusItems(body)
        if (!sel.items.length) {
          return send(400, { ok: false, message: '没有可用的文稿：先把要收录的视频提取文案，再生成语料' })
        }
        const anonymize = body.anonymize === true
        const colHit = body.collectionId
          ? loadCollectionList().find(function (c) { return String(c.id) === String(body.collectionId) })
          : null
        const authorName = anonymize ? '' : (String(body.authorName || '').trim() ||
          (colHit ? (colHit.authors || []).slice(0, 4).join(' / ') : '') || inferAuthor(sel.items))
        const title = String(body.title || '').trim() ||
          (colHit ? colHit.name : (anonymize ? '专题知识手册' : ((authorName ? authorName + ' ' : '') + '文稿合集')))
        const format = body.format === 'txt' ? 'txt' : 'md'
        const content = buildCorpusContent(sel.items, {
          format: format, includeTimestamps: !!body.includeTimestamps, title: title, anonymize: anonymize
        })
        let outPath = ''
        if (body.saveToDisk !== false) {
          const dir = join(pdfDirOf(loadSettings()), 'corpus')
          ensureDir(dir)
          outPath = uniquePath(join(dir, safeFileBase(title) + '_' + sel.items.length + '篇.' + format))
          writeFileSync(outPath, content, 'utf8')
        }
        const prompt = corpusPromptFor(outPath || '（未落盘）', title, sel.items.length, sel.totalChars, {
          template: body.template, extraPrompt: body.extraPrompt, anonymize: anonymize
        })
        const tplInfo = resolveTemplateInput(body.template)
        const MAX = 200000
        return send(200, {
          ok: true,
          title: title,
          authorName: authorName,
          anonymized: anonymize,
          count: sel.items.length,
          skipped: sel.skipped,
          totalChars: sel.totalChars,
          format: format,
          path: outPath,
          preview: content.slice(0, 1500),
          content: content.length > MAX ? content.slice(0, MAX) : content,
          truncated: content.length > MAX,
          template: tplInfo.custom ? ('custom:' + tplInfo.custom.id) : tplInfo.key,
          templateName: tplInfo.label,
          prompt: prompt
        })
      }
      // ---- v1.0 生成知识 PDF ----
      if (url.pathname === '/api/corpus/pdf' && req.method === 'POST') {
        const body = await readBody()
        const cfg = loadSettings()
        const theme = ['orange', 'academic', 'forest'].indexOf(body.theme) >= 0
          ? body.theme : ((cfg.pdf && cfg.pdf.theme) || 'orange')
        const dir = pdfDirOf(cfg)
        ensureDir(dir)

        let markdown = ''
        let count = 0
        let totalChars = 0
        let sourceIndex = []
        let title = ''
        const anonymize = body.anonymize === true
        let authorName = anonymize ? '' : String(body.authorName || '').trim()
        const sourceKind = ['author', 'search', 'weekly', 'custom'].indexOf(String(body.sourceKind || '')) >= 0 ? String(body.sourceKind) : ''
        const tplInfo = resolveTemplateInput(body.template)
        const modeIn = String(body.mode || '')

        if (modeIn === 'markdown' || (body.markdown && String(body.markdown).trim())) {
          markdown = String(body.markdown || '')
          if (!markdown.trim()) return send(400, { ok: false, message: 'markdown 内容为空' })
          title = String(body.title || '').trim() || (anonymize ? '专题知识手册' : '知识手册')
        } else {
          const sel = selectCorpusItems(body)
          if (!sel.items.length) {
            return send(400, { ok: false, message: '没有可用的文稿：先把要收录的视频提取文案，再生成 PDF' })
          }
          count = sel.items.length
          totalChars = sel.totalChars
          const colHit = body.collectionId
            ? loadCollectionList().find(function (c) { return String(c.id) === String(body.collectionId) })
            : null
          if (!anonymize) {
            authorName = authorName || (colHit ? (colHit.authors || []).slice(0, 4).join(' / ') : '') || inferAuthor(sel.items)
          }
          title = String(body.title || '').trim() ||
            (colHit ? colHit.name : (anonymize ? '专题知识手册' : ((authorName ? authorName + ' ' : '') + '知识手册')))
          sourceIndex = sel.items.map(function (x) {
            return {
              title: x.item.title || '',
              url: x.item.url || '',
              duration: x.item.duration || 0,
              chars: String(x.text).length
            }
          })
          if (modeIn === 'ai') {
            const llm = cfg.llm || {}
            if (!llm.apiKey || !llm.baseUrl) {
              return send(400, {
                ok: false,
                message: '请先在设置中配置 AI 提炼模型，或切换为离线原文 PDF / Agent MCP 模式'
              })
            }
            const corpusText = buildCorpusContent(sel.items, { format: 'md', includeTimestamps: false, title: title })
            const r = await synthesizeKnowledgeMarkdown({
              corpusText: corpusText,
              title: title,
              author: authorName,
              anonymize: anonymize,
              template: tplInfo.custom ? ('custom:' + tplInfo.custom.id) : tplInfo.key,
              templateName: tplInfo.label,
              customPrompt: tplInfo.custom ? String(tplInfo.custom.prompt || '') : '',
              extraPrompt: body.extraPrompt || '',
              llm: llm
            })
            markdown = r.markdown
          } else {
            markdown = buildCorpusContent(sel.items, {
              format: 'md', includeTimestamps: !!body.includeTimestamps, title: title
            })
          }
        }

        const html = buildBookHtml({
          title: title,
          subtitle: anonymize ? '' : (authorName || ''),
          author: anonymize ? '' : authorName,
          anonymize: anonymize,
          kicker: tplInfo.custom ? 'CUSTOM TEMPLATE' : (tplInfo.meta ? tplInfo.meta.kicker : ''),
          count: count,
          totalChars: totalChars,
          markdown: markdown,
          theme: theme,
          includeToc: body.includeToc !== false,
          sourceIndex: (anonymize || body.includeIndex === false) ? [] : sourceIndex
        })

        const base = safeFileBase(title)
        const pdfPath = uniquePath(join(dir, base + '.pdf'))
        const rendered = await renderHtmlToPdf(html, pdfPath, { theme: theme, anonymize: anonymize })
        let mdPath = ''
        if (modeIn === 'ai') {
          mdPath = pdfPath.replace(/\.pdf$/i, '.md')
          writeFileSync(mdPath, markdown, 'utf8')
        }
        if (authorName) {
          const meta = loadCorpusMeta()
          meta[authorName] = { pdfPath: pdfPath, at: Date.now(), count: count, totalChars: totalChars }
          saveCorpusMeta(meta)
        }
        // v1.3：进知识手册书架（与旧的按博主名索引并存，不影响 v1.0 逻辑）
        const book = {
          id: 'bk_' + Date.now().toString(36) + '_' + Math.random().toString(16).slice(2, 6),
          title: title,
          filename: String(pdfPath).split(/[\\/]/).pop(),
          path: pdfPath,
          mdPath: mdPath,
          bytes: rendered.bytes,
          pages: rendered.pages,
          count: count,
          totalChars: totalChars,
          theme: theme,
          authorName: authorName || '',
          anonymized: anonymize,
          sourceKind: sourceKind,
          template: tplInfo.custom ? ('custom:' + tplInfo.custom.id) : tplInfo.key,
          templateName: tplInfo.label,
          createdAt: Date.now()
        }
        pushBookRecord(book)
        logOpen('corpus pdf ' + modeIn + ' ' + pdfPath + ' pages=' + rendered.pages + (anonymize ? ' anonymized' : ''))
        return send(200, {
          ok: true,
          mode: modeIn || 'raw',
          title: title,
          pdfPath: pdfPath,
          mdPath: mdPath,
          bytes: rendered.bytes,
          pages: rendered.pages,
          count: count,
          totalChars: totalChars,
          theme: theme,
          themeName: themeInfo(theme).name,
          anonymized: anonymize,
          sourceKind: sourceKind,
          template: tplInfo.custom ? ('custom:' + tplInfo.custom.id) : tplInfo.key,
          templateName: tplInfo.label,
          bookId: book.id
        })
      }
      // ---- v1.0 AI 模型连接测试 ----
      if (url.pathname === '/api/llm/test' && req.method === 'POST') {
        const body = await readBody()
        const cfg = loadSettings()
        const llm = {
          baseUrl: String(body.baseUrl || (cfg.llm && cfg.llm.baseUrl) || '').trim(),
          apiKey: String(body.apiKey || (cfg.llm && cfg.llm.apiKey) || '').trim(),
          model: String(body.model || (cfg.llm && cfg.llm.model) || '').trim()
        }
        const r = await testLlmConnection(llm)
        return send(200, r)
      }
      // ---- v1.0 安全打开本地文件/文件夹（只允许数据目录与保存目录下的已存在文件）----
      if (url.pathname === '/api/open-file' && req.method === 'POST') {
        const body = await readBody()
        const p = String(body.path || '')
        if (!p) return send(400, { ok: false, message: '没有路径' })
        const cfg = loadSettings()
        const absPath = resolve(p)
        const roots = [cfg.saveDir, pdfDirOf(cfg), DATA_DIR].filter(Boolean).map(function (x) {
          return resolve(String(x)).replace(/[\\/]+$/, '').toLowerCase()
        })
        const lp = absPath.replace(/[\\/]+$/, '').toLowerCase()
        const inside = roots.some(function (r) { return lp === r || lp.indexOf(r + '\\') === 0 || lp.indexOf(r + '/') === 0 })
        if (!inside) return send(403, { ok: false, message: '只允许打开保存目录、知识手册目录或数据目录下的文件' })
        if (!existsSync(absPath)) return send(404, { ok: false, message: '文件不在了' })
        const r = await openPath(absPath, body.mode === 'file' ? 'file' : 'folder')
        return send(200, r)
      }
      if (url.pathname === '/api/library') {
        return send(200, { ok: true, items: loadLibrary().map(enrichLibraryItem) })
      }
      if (url.pathname === '/api/library/backfill-thumbs' && req.method === 'POST') {
        const lib = loadLibrary()
        let scheduled = 0
        const targets = []
        for (const it of lib) {
          if (it.id && it.file && existsSync(it.file) && !existsSync(thumbPath(it.id))) {
            targets.push({ id: it.id, file: it.file })
            if (targets.length >= 60) break
          }
        }
        scheduled = targets.length
        ;(async function () {
          ensureDir(THUMBS_DIR)
          for (const t of targets) {
            try { await extractThumb(t.file, thumbPath(t.id)) } catch (e) {}
          }
        })().catch(function () {})
        return send(200, { ok: true, scheduled: scheduled })
      }
      if (url.pathname === '/api/library/remove' && req.method === 'POST') {
        const body = await readBody()
        const ids = Array.isArray(body.ids) ? body.ids.map(String) : (body.id ? [String(body.id)] : [])
        const idSet = new Set(ids)
        const delFile = !!body.deleteFile
        const lib = loadLibrary()
        let removed = 0, deletedFiles = 0
        const kept = []
        for (const it of lib) {
          if (!idSet.has(String(it.id))) { kept.push(it); continue }
          removed++
          if (delFile && it.file && existsSync(it.file)) {
            try { unlinkSync(it.file); deletedFiles++ } catch (e) {}
          }
          try { if (existsSync(thumbPath(it.id))) unlinkSync(thumbPath(it.id)) } catch (e) {}
        }
        saveLibrary(kept)
        return send(200, { ok: true, removed: removed, deletedFiles: deletedFiles })
      }
      if (url.pathname === '/api/library/batch-category' && req.method === 'POST') {
        const body = await readBody()
        const ids = new Set((Array.isArray(body.ids) ? body.ids : []).map(String))
        const cat = String(body.category || '')
        const lib = loadLibrary()
        let updated = 0
        for (const it of lib) {
          if (ids.has(String(it.id))) { it.category = cat; updated++ }
        }
        saveLibrary(lib)
        return send(200, { ok: true, updated: updated })
      }
      if (url.pathname === '/api/library/transcribe' && req.method === 'POST') {
        const body = await readBody()
        const id = String(body.id || '')
        const lib = loadLibrary()
        const it = lib.find(function (x) { return String(x.id) === id })
        if (!it || !it.file || !existsSync(it.file)) return send(400, { ok: false, message: '素材或本地视频文件不存在' })
        // 优先走队列已有任务，否则构造一个临时任务对象直接触发转写
        const existing = queue.transcribe(id)
        if (existing) {
          const st = (existing.transcript && existing.transcript.status) || ''
          return send(200, { ok: true, message: st === 'need_key' ? '还没填 API key' : '已开始提取文案' })
        }
        const cfg = loadSettings()
        const localOk = (cfg.transcribe.provider === 'local' || !cfg.transcribe.provider) && hostStt
        if (!localOk && (!cfg.transcribe || !cfg.transcribe.apiKey)) {
          return send(400, { ok: false, message: '请先在设置中配置语音转写 API Key，或在 DSH 开启本地语音输入' })
        }
        const r = TRANSCRIBE.enqueue({
          id: it.id,
          title: it.title,
          file: it.file,
          authorName: it.authorName || '',
          batchId: 'tr_' + Date.now().toString(36),
          deleteMediaAfterTranscribe: !!(it.transcriptOnly || it.downloadMode === 'transcript_only'),
          downloadMode: it.downloadMode || ''
        })
        if (!r.ok && r.reason === 'dup') return send(200, { ok: true, message: '这条已经在转写队列里了' })
        if (!r.ok) return send(400, { ok: false, message: '入队失败：' + (r.reason || '') })
        return send(200, { ok: true, message: '已加入转写队列，完成后可点击「看文稿」' })
      }
      if (url.pathname === '/api/library/to-audio' && req.method === 'POST') {
        const body = await readBody()
        const id = String(body.id || '')
        const lib = loadLibrary()
        const it = lib.find(function (x) { return String(x.id) === id })
        if (!it || !it.file || !existsSync(it.file)) return send(400, { ok: false, message: '本地视频文件不存在' })
        const mp3 = it.file.replace(/\.[^.]+$/, '') + '.mp3'
        try {
          await extractAudio(it.file, mp3)
          return send(200, { ok: true, path: mp3, message: '已提取 MP3：' + basename(mp3) })
        } catch (e) {
          return send(500, { ok: false, message: '提取失败：' + String(e.message || e).slice(0, 80) })
        }
      }
      if (url.pathname === '/api/library/export' && req.method === 'GET') {
        const fmt = (url.searchParams.get('format') || 'csv').toLowerCase()
        const items = loadLibrary().map(enrichLibraryItem)
        const fmtDur = function (sec) {
          const s = Math.max(0, Math.floor(sec || 0))
          return ('0' + Math.floor(s / 60)).slice(-2) + ':' + ('0' + (s % 60)).slice(-2)
        }
        if (fmt === 'md') {
          const lines = ['# Everything Down 素材清单', '', '共 ' + items.length + ' 条素材', '', '| 标题 | 平台 | 分类 | 时长 | 体积(MB) | 文稿 | 本地路径 |', '| --- | --- | --- | --- | --- | --- | --- |']
          for (const it of items) {
            lines.push('| ' + String(it.title || '未命名').replace(/\|/g, '\\|')
              + ' | ' + platformLabel(it.platform)
              + ' | ' + (it.category || '未分类')
              + ' | ' + fmtDur(it.duration)
              + ' | ' + ((Number(it.bytes) || 0) / 1048576).toFixed(1)
              + ' | ' + (it.hasTranscript ? (it.transcriptChars + '字') : '-')
              + ' | `' + String(it.file || '') + '` |')
          }
          res.writeHead(200, {
            'content-type': 'text/markdown; charset=utf-8',
            'content-disposition': 'attachment; filename="everything-down-library.md"'
          })
          return res.end(lines.join('\n'))
        }
        const csvEsc = function (v) { return '"' + String(v || '').replace(/"/g, '""') + '"' }
        const rows = [['标题', '平台', '分类', '时长', '体积(MB)', '有文稿', '下载时间', '链接', '本地路径'].map(csvEsc).join(',')]
        for (const it of items) {
          rows.push([
            it.title || '未命名',
            platformLabel(it.platform),
            it.category || '未分类',
            fmtDur(it.duration),
            ((Number(it.bytes) || 0) / 1048576).toFixed(2),
            it.hasTranscript ? ('是(' + it.transcriptChars + '字)') : '否',
            it.finishedAt ? new Date(it.finishedAt).toLocaleString('zh-CN') : '',
            it.url || '',
            it.file || ''
          ].map(csvEsc).join(','))
        }
        res.writeHead(200, {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': 'attachment; filename="everything-down-library.csv"'
        })
        return res.end('\uFEFF' + rows.join('\r\n'))
      }
      if (url.pathname === '/api/library/category' && req.method === 'POST') {
        const body = await readBody()
        const lib = loadLibrary()
        const it = lib.find(function (x) { return x.id === body.id })
        if (!it) return send(400, { ok: false, message: '素材不存在' })
        it.category = String(body.category || '')
        saveLibrary(lib)
        return send(200, { ok: true })
      }
      if (url.pathname === '/api/library/cats' && req.method === 'POST') {
        const body = await readBody()
        const cats = Array.isArray(body.cats) ? body.cats.map(String).filter(Boolean).slice(0, 50) : []
        saveSettings({ libCats: cats })
        return send(200, { ok: true, cats: cats })
      }
      // ---- 博主订阅 ----
      if (url.pathname === '/api/subs') {
        return send(200, { ok: true, subs: loadSubs() })
      }
      if (url.pathname === '/api/subs/add' && req.method === 'POST') {
        const body = await readBody()
        let link = extractUrl(body.url) || String(body.url || '').trim()
        // v1.4.1：b23.tv 短链先展开，再校验与保存；B 站统一存规范空间地址
        if (isBilibiliShortUrl(link)) link = await resolveBilibiliShortUrl(link)
        if (/bilibili\.com\/video\/(?:BV|av)/i.test(link)) {
          return send(400, { ok: false, message: '这是单个 B 站视频链接，不是 UP 主主页；订阅要贴 UP 主空间链接' })
        }
        const isBili = isBilibiliAuthorUrl(link)
        if (isBili) {
          const uid = extractBilibiliUid(link)
          if (uid) link = 'https://space.bilibili.com/' + uid + '/video'
        }
        if (!isBili && isBilibiliShortUrl(link)) {
          return send(400, { ok: false, message: 'b23.tv 短链没能展开（可能网络不通），请稍后重试或直接粘贴 UP 主空间链接' })
        }
        if (!isBili && !/douyin\.com|iesdouyin/.test(link)) {
          return send(400, { ok: false, message: '订阅支持抖音博主主页与 B 站 UP 主空间链接' })
        }
        const subs = loadSubs()
        const sameOne = function (s) {
          if (s.url === link) return true
          if (isBili) return extractBilibiliUid(s.url) && extractBilibiliUid(s.url) === extractBilibiliUid(link)
          return false
        }
        if (subs.some(sameOne)) return send(400, { ok: false, message: '这个博主已经订阅过了' })
        const platform = isBili ? 'bilibili' : 'douyin'
        const sub = { id: randomUUID().slice(0, 8), platform: platform, url: link, name: '', seen: [], addedAt: Date.now(), lastCheck: 0, total: 0 }
        try {
          const r = await listAuthor(link, { limit: 20, timeoutMs: 120000, settings: loadSettings() })
          if (r && r.ok) {
            sub.name = (r.author && r.author.nickname) || ''
            sub.avatar = (r.author && r.author.avatar) || ''
            sub.seen = (r.videos || []).map(function (v) { return v.id })
            sub.lastCheck = Date.now()
            sub.total = (r.videos || []).length
            sub.loggedIn = !!r.loggedIn
            sub.platform = r.platform || platform
          } else {
            sub.name = '（待检查）'
          }
        } catch (e) { sub.name = '（待检查）' }
        subs.push(sub)
        saveSubs(subs)
        return send(200, { ok: true, sub: sub })
      }
      if (url.pathname === '/api/subs/remove' && req.method === 'POST') {
        const body = await readBody()
        saveSubs(loadSubs().filter(function (s) { return s.id !== body.id }))
        return send(200, { ok: true })
      }
      if (url.pathname === '/api/subs/check' && req.method === 'POST') {
        const body = await readBody()
        const subs = loadSubs()
        const sub = subs.find(function (s) { return s.id === body.id })
        if (!sub) return send(400, { ok: false, message: '订阅不存在' })
        const result = await checkSubscription(sub)
        saveSubs(subs)
        return send(200, { ok: true, result: result })
      }
      if (url.pathname === '/api/subs/download' && req.method === 'POST') {
        const body = await readBody()
        const subs = loadSubs()
        const mode = normalizeMode(body.mode) || 'transcript_only'
        const entries = []
        const pushFresh = function (sub, f) { if (f) entries.push({ sub: sub || null, item: f }) }
        if (body.allPending === true) {
          for (const sub of subs) for (const f of (sub.pendingFresh || [])) pushFresh(sub, f)
        } else if (body.subId) {
          const sub = subs.find(function (s) { return String(s.id) === String(body.subId) })
          if (!sub) return send(400, { ok: false, message: '订阅不存在' })
          for (const f of (sub.pendingFresh || [])) pushFresh(sub, f)
        } else if (Array.isArray(body.items)) {
          for (const it of body.items) {
            const sub = it.subId ? subs.find(function (s) { return String(s.id) === String(it.subId) }) : null
            pushFresh(sub, it)
          }
        } else {
          return send(400, { ok: false, message: '没有要入队的作品' })
        }
        if (!entries.length) return send(200, { ok: true, queued: 0, dup: 0, batchId: '', mode: mode })

        const names = []
        for (const e of entries) {
          const n = e.sub ? (e.sub.name || e.sub.url) : (e.item.authorName || '')
          if (n && names.indexOf(n) < 0) names.push(n)
        }
        const authorSummary = names.length <= 2 ? names.join('、') : (names.slice(0, 2).join('、') + ' 等 ' + names.length + ' 位')
        const batchId = 'sub_' + Date.now().toString(36)
        const batchLabel = '追更增量 · ' + (authorSummary || '订阅')
        const have = new Set(queue.list().map(function (t) { return t.url }))
        const bf = modeFlags(mode)
        let queued = 0, dup = 0
        const handledIds = new Set()
        for (const e of entries) {
          const it = e.item
          const plat = String(it.platform || (e.sub && e.sub.platform) || 'douyin') === 'bilibili' ? 'bilibili' : 'douyin'
          const play = String(it.play || '')
          let pageUrl = ''
          if (plat === 'bilibili') {
            pageUrl = String(it.url || '') || (it.id ? ('https://www.bilibili.com/video/' + it.id) : '')
            if (!/^https?:\/\//.test(pageUrl)) continue
          } else {
            if (!/^https?:/.test(play)) continue
            pageUrl = it.id ? ('https://www.douyin.com/video/' + it.id) : play
          }
          if (have.has(pageUrl)) { dup++; if (it.id) handledIds.add(String(it.id)); continue }
          have.add(pageUrl)
          const parsed = plat === 'bilibili'
            ? { ok: true, url: pageUrl, platform: 'bilibili', title: it.title || '', duration: Number(it.duration) || 0, thumbnail: it.cover || '', play: '', streams: null, via: 'author', note: 'B 站追更' }
            : { ok: true, url: pageUrl, platform: 'douyin', title: it.title || '', duration: Number(it.duration) || 0, thumbnail: it.cover || '',
                streams: { video: play, audio: '', hls: '', mime: 'mp4', candidates: { video: [play], audio: [] } }, via: 'author' }
          queue.enqueue(pageUrl, Object.assign({
            platform: plat,
            via: 'author',
            authorName: (e.sub && (e.sub.name || '')) || it.authorName || '',
            batchId: batchId,
            batchLabel: batchLabel,
            title: it.title || '',
            parsed: parsed
          }, bf))
          queued++
          if (it.id) handledIds.add(String(it.id))
        }
        // 入队成功（含已在队列里的重复）就从 pendingFresh 移除，刷新后不再重复提示
        if (handledIds.size) {
          for (const sub of subs) {
            if (!Array.isArray(sub.pendingFresh)) continue
            sub.pendingFresh = sub.pendingFresh.filter(function (f) { return !handledIds.has(String(f.id)) })
          }
          saveSubs(subs)
        }
        return send(200, { ok: true, queued: queued, dup: dup, batchId: batchId, batchLabel: batchLabel, mode: mode })
      }
      // v1.3 订阅检查全部 / 忽略增量 / 追更周报范围
      if (url.pathname === '/api/subs/check-all' && req.method === 'POST') {
        const subs = loadSubs()
        let checked = 0, totalFresh = 0
        const results = []
        for (const sub of subs) {
          try {
            const r = await checkSubscription(sub)
            checked++
            if (r.ok) {
              const added = (r.added || []).length
              totalFresh += added
              results.push({ id: sub.id, name: sub.name || '', ok: true, added: added })
            } else {
              results.push({ id: sub.id, name: sub.name || '', ok: false, error: r.error })
            }
          } catch (e) {
            results.push({ id: sub.id, name: sub.name || '', ok: false, error: String((e && e.message) || e) })
          }
        }
        saveSubs(subs)
        return send(200, { ok: true, checked: checked, totalFresh: totalFresh, subs: results, summary: subsSummary() })
      }
      if (url.pathname === '/api/subs/dismiss' && req.method === 'POST') {
        const body = await readBody()
        const subs = loadSubs()
        let removed = 0
        for (const sub of subs) {
          if (body.subId && String(sub.id) !== String(body.subId)) continue
          const list = Array.isArray(sub.pendingFresh) ? sub.pendingFresh : []
          if (body.itemId) {
            const before = list.length
            sub.pendingFresh = list.filter(function (f) { return String(f.id) !== String(body.itemId) })
            removed += before - sub.pendingFresh.length
          } else {
            removed += list.length
            sub.pendingFresh = []
          }
        }
        saveSubs(subs)
        return send(200, { ok: true, removed: removed, summary: subsSummary() })
      }
      if (url.pathname === '/api/subs/weekly') {
        const days = Math.max(1, Math.min(90, Number(url.searchParams.get('days')) || 7))
        const subs = loadSubs()
        const names = new Set(subs.map(function (s) { return String(s.name || '').trim() }).filter(Boolean))
        const since = Date.now() - days * 86400000
        const items = []
        let totalChars = 0
        const authorMap = new Map()
        for (const it of loadLibrary()) {
          const n = String(it.authorName || '').trim()
          if (!n || !names.has(n)) continue
          if ((Number(it.finishedAt) || 0) < since) continue
          const doc = readTranscript(it.id)
          const text = String((doc && doc.text) || '').trim()
          if (!text) continue
          items.push(it)
          totalChars += text.replace(/\s/g, '').length
          authorMap.set(n, (authorMap.get(n) || 0) + 1)
        }
        const d = new Date()
        const ymd = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
        return send(200, {
          ok: true, days: days, count: items.length, totalChars: totalChars,
          authors: Array.from(authorMap.entries()).map(function (x) { return { name: x[0], count: x[1] } }),
          ids: items.map(function (x) { return x.id }),
          suggestedTitle: '博主追更知识周报 · ' + ymd
        })
      }
      if (url.pathname === '/api/parse' && req.method === 'POST') {
        const body = await readBody()
        const t0 = Date.now()
        const r = await parseUrl(body.url, loadSettings(), body.platform)
        r.elapsed = Date.now() - t0
        return send(200, r)
      }
      // 批量：一次贴多行，全部入队（解析交给队列，不阻塞请求；默认自动跳过已下载/已在队列中的重复链接）
      if (url.pathname === '/api/batch' && req.method === 'POST') {
        const body = await readBody()
        const urls = extractAllUrls(body.text || body.url || '')
        if (!urls.length) return send(400, { ok: false, message: '没有识别到链接' })
        const skipDup = body.skipDup !== false
        const seen = new Set()
        if (skipDup) {
          for (const t of queue.list()) { if (t.url && t.status !== 'error' && t.status !== 'cancelled') seen.add(t.url) }
          for (const it of loadLibrary()) { if (it.url) seen.add(it.url) }
        }
        const created = []
        let dup = 0
        const bf = modeFlags(body.mode)
        for (const u of urls) {
          if (skipDup && seen.has(u)) { dup++; continue }
          seen.add(u)
          created.push(queue.enqueue(u, Object.assign({
            platform: (body.platform && body.platform !== 'auto') ? body.platform : ''
          }, bf)))
        }
        return send(200, { ok: true, count: created.length, dup: dup, ids: created.map(function (t) { return t.id }), mode: normalizeMode(body.mode) || '' })
      }
      if (url.pathname === '/api/download' && req.method === 'POST') {
        const body = await readBody()
        const link = extractUrl(body.url) || String(body.url || '').trim()
        if (!/^https?:\/\//.test(link)) return send(400, { ok: false, message: '没有识别到链接' })
        const task = queue.enqueue(link, Object.assign({
          parsed: body.parsed || null,
          filename: body.filename || '',
          title: (body.parsed && body.parsed.title) || body.title || '',
          platform: (body.platform && body.platform !== 'auto') ? body.platform : ''
        }, modeFlags(body.mode)))
        return send(200, { ok: true, task: slimTaskForClient(task) })
      }
      // ---- 作者主页 ----
      if (url.pathname === '/api/author' && req.method === 'POST') {
        const body = await readBody()
        let link = extractUrl(body.url) || String(body.url || '').trim()
        if (!/^https?:\/\//.test(link)) return send(400, { ok: false, message: '没有识别到主页链接' })
        // v1.4.1：b23.tv 短链先展开成规范空间链接，再判定平台；单条视频明确拒绝
        if (isBilibiliShortUrl(link)) link = await resolveBilibiliShortUrl(link)
        if (/bilibili\.com\/video\/(?:BV|av)/i.test(link)) {
          return send(400, { ok: false, message: '这是单个 B 站视频链接，不是 UP 主主页；请切到「下载台」解析它' })
        }
        if (isBilibiliShortUrl(link)) {
          return send(400, { ok: false, message: 'b23.tv 短链没能展开（可能网络不通），请稍后重试或直接粘贴 UP 主空间链接' })
        }
        const isBili = isBilibiliAuthorUrl(link)
        if (!isBili && !/douyin\.com|iesdouyin/.test(link)) return send(400, { ok: false, message: '作者主页支持抖音与 B 站 UP 主空间链接' })
        // 规范成 space.bilibili.com/<uid>/video（用户贴的是合集/频道页就保留原地址）
        if (isBili && !/\/lists\/|\/channel\/|\/collectiondetail/i.test(link)) {
          const uid = extractBilibiliUid(link)
          if (uid) link = 'https://space.bilibili.com/' + uid + '/video'
        }
        const job = startAuthorJob(link, body.limit)
        logOpen('author start ' + job.id + ' ' + link)
        return send(200, { ok: true, id: job.id })
      }
      if (url.pathname === '/api/author' && req.method === 'GET') {
        const job = authorJobs.get(url.searchParams.get('id') || '')
        if (!job) return send(404, { ok: false, message: '解析任务不在了，重新解析一次' })
        return send(200, { ok: true, job: authorJobView(job, url.searchParams.get('meta') !== '1', queue.list()) })
      }
      if (url.pathname === '/api/author/stop' && req.method === 'POST') {
        const body = await readBody()
        const job = authorJobs.get(body.id || '')
        if (!job) return send(404, { ok: false, message: '解析任务不在了' })
        job.cancelled = true
        return send(200, { ok: true })
      }
      // 一键下载：不传 ids 就是全部（含图文作品保存）
      if (url.pathname === '/api/author/download' && req.method === 'POST') {
        const body = await readBody()
        const job = authorJobs.get(body.id || '')
        if (!job) return send(404, { ok: false, message: '解析任务不在了，重新解析一次' })
        if (!job.videos || !job.videos.length) return send(400, { ok: false, message: '还没有解析出作品' })
        const batchId = 'au_' + Date.now().toString(36)
        const batchLabel = (job.author && job.author.nickname) || '批量任务'
        const res = await enqueueAuthorVideos(job, body.ids, queue, { mode: body.mode, batchId: batchId, batchLabel: batchLabel })
        logOpen('author download ' + job.id + ' batch=' + batchId + ' queued=' + res.queued + ' galleries=' + (res.galleries || 0) + ' dup=' + res.dup + ' skipped=' + res.skipped)
        return send(200, Object.assign({ ok: true, batchId: batchId, batchLabel: batchLabel }, res))
      }
      // v1.1：最近一次作者主页抓取快照（F5 后恢复列表，不用重抓）
      // ---- v1.1 统一批量控制：暂停 / 继续 / 取消未开始 / 重试失败 ----
      if (url.pathname === '/api/batch/control' && req.method === 'POST') {
        const body = await readBody()
        const action = String(body.action || '')
        const r = queue.control(action, {
          batchId: body.batchId || '',
          authorName: body.authorName || '',
          scope: body.scope || 'all'
        })
        logOpen('batch control ' + action + ' -> ' + JSON.stringify({ affected: r.affected, dl: r.cancelledDownload, tr: r.cancelledTranscribe }))
        return send(r.ok ? 200 : 400, r)
      }
      if (url.pathname === '/api/author/latest') {
        const jobs = [...authorJobs.values()].filter(function (j) { return j && (j.videos || []).length })
        jobs.sort(function (a, b) { return (b.finishedAt || b.startedAt || 0) - (a.finishedAt || a.startedAt || 0) })
        const job = jobs[0] || null
        if (!job) return send(200, { ok: true, job: null })
        return send(200, { ok: true, job: authorJobView(job, true, queue.list()) })
      }
      // 打开可见窗口扫码登录（登录态存在固定用户目录，下次直接用）；v1.4.1 支持抖音 / B 站
      if (url.pathname === '/api/author/login' && req.method === 'POST') {
        const body = await readBody()
        const platform = body.platform === 'bilibili' ? 'bilibili' : 'douyin'
        try {
          const r = await openAuthorLogin(platform)
          if (platform === 'bilibili') saveSettings({ biliLoginAt: Date.now() })
          else saveSettings({ loginAt: Date.now() })
          return send(200, { ok: true, reused: !!r.reused, platform: platform })
        } catch (e) {
          return send(500, { ok: false, message: String(e.message || e) })
        }
      }
      if (url.pathname === '/api/author/state') {
        const st = await authorLoginState()
        // 不管浏览器开没开，都把档案是否存在告诉前端
        try {
          st.profileExists = existsSync(AUTHOR_PROFILE) && (
            existsSync(join(AUTHOR_PROFILE, 'Default', 'Network', 'Cookies')) ||
            existsSync(join(AUTHOR_PROFILE, 'Default', 'Cookies'))
          )
        } catch (e) {}
        return send(200, Object.assign({ ok: true }, { known: !!st.known, loggedIn: !!st.loggedIn, douyin: !!st.douyin, bilibili: !!st.bilibili }, st))
      }
      // ---- 网购商品（京东 / 淘宝 / 拼多多） ----
      if (url.pathname === '/api/shop/login' && req.method === 'POST') {
        const body = await readBody()
        try {
          const r = await openShopLogin(body.which || 'taobao')
          return send(200, { ok: true, platform: r.platform })
        } catch (e) {
          return send(500, { ok: false, message: String(e.message || e) })
        }
      }
      if (url.pathname === '/api/shop/state') {
        try {
          const st = await shopLoginState()
          return send(200, Object.assign({ ok: true }, st))
        } catch (e) {
          return send(200, { ok: true, known: false, taobao: false, pdd: false })
        }
      }
      // 查出口 IP：挂着境外 VPN 扫淘宝码，淘宝会当成异地登录直接把手机端踢下线
      if (url.pathname === '/api/net/check') {
        try {
          const r = await fetch('https://ipinfo.io/json', { signal: AbortSignal.timeout(6000) })
          const j = await r.json()
          const country = String(j.country || '')
          return send(200, {
            ok: true,
            ip: String(j.ip || ''),
            country: country,
            city: String(j.city || ''),
            abroad: !!country && country !== 'CN'
          })
        } catch (e) {
          return send(200, { ok: false, ip: '', country: '', city: '', abroad: false })
        }
      }
      if (url.pathname === '/api/shop/parse' && req.method === 'POST') {
        const body = await readBody()
        const link = extractUrl(body.url) || String(body.url || '').trim()
        if (!/^https?:\/\//.test(link)) return send(400, { ok: false, message: '没有识别到链接' })
        try {
          const r = await shopOne(link, {})
          return send(200, r)
        } catch (e) {
          return send(200, { ok: false, message: String(e.message || e) })
        }
      }
      if (url.pathname === '/api/shop/download' && req.method === 'POST') {
        const body = await readBody()
        const title = String(body.title || '商品').slice(0, 40)
        const images = Array.isArray(body.images) ? body.images : []
        const videos = Array.isArray(body.videos) ? body.videos : []
        // 图床认 referer，不带会被 403
        const refOf = function (u) {
          if (/pddpic|yangkeduo|pinduoduo/i.test(u)) return 'https://mobile.yangkeduo.com/'
          if (/alicdn|taobaocdn|taobao|tmall/i.test(u)) return 'https://item.taobao.com/'
          return 'https://item.jd.com/'
        }
        const dir = join(loadSettings().saveDir, '网购', safeName(title))
        ensureDir(dir)
        let saved = 0, failed = 0
        for (let i = 0; i < images.length; i++) {
          const u = String((images[i] && images[i].url) || images[i] || '')
          if (!/^https?:/.test(u)) { failed++; continue }
          const ext = /\.png/i.test(u) ? '.png' : (/\.webp/i.test(u) ? '.webp' : '.jpg')
          const f = join(dir, '图片_' + String(i + 1).padStart(2, '0') + ext)
          try {
            await downloadFile(u, f, { referer: refOf(u), retries: 3 })
            if (existsSync(f) && statSync(f).size > 0) saved++; else failed++
          } catch (e) { failed++ }
        }
        for (let i = 0; i < videos.length; i++) {
          const u = String((videos[i] && videos[i].url) || videos[i] || '')
          if (!/^https?:/.test(u)) { failed++; continue }
          const f = join(dir, '视频_' + String(i + 1).padStart(2, '0') + '.mp4')
          try {
            await downloadFile(u, f, { referer: refOf(u), retries: 3 })
            if (existsSync(f) && statSync(f).size > 0) saved++; else failed++
          } catch (e) { failed++ }
        }
        logOpen('shop saved ' + saved + ' -> ' + dir)
        return send(200, { ok: true, dir: dir, saved: saved, failed: failed })
      }
      // ---- 图文（图集） ----
      if (url.pathname === '/api/gallery' && req.method === 'POST') {
        const body = await readBody()
        try {
          const g = await galleryOne(body.url, {})
          // 快手这类页面标题只有平台名，用用户粘的分享文案兜一下
          if (!g.title || /^(快手|抖音|小红书|图文)$/.test(String(g.title).trim())) {
            const fromText = galleryTitleFromText(body.url)
            if (fromText) g.title = fromText
          }
          logOpen('gallery ' + g.platform + ' imgs=' + g.images.length + ' ' + String(g.title || '').slice(0, 30))
          return send(200, g)
        } catch (e) {
          return send(200, { ok: false, message: String(e.message || e).slice(0, 200) })
        }
      }
      if (url.pathname === '/api/gallery/download' && req.method === 'POST') {
        const body = await readBody()
        const list = Array.isArray(body.images) ? body.images : []
        if (!list.length) return send(400, { ok: false, message: '没有图片可保存' })
        const cfg = loadSettings()
        const platform = platformOf(body.url || '') || String(body.platform || 'douyin')
        const dir = join(outDirFor(cfg, platform), safeName(body.title || ('图文_' + Date.now())))
        ensureDir(dir)
        const referer = platform === 'xhs' ? 'https://www.xiaohongshu.com/'
          : (platform === 'kuaishou' ? 'https://v.m.chenzhongtech.com/' : 'https://www.douyin.com/')
        const ua = platform === 'kuaishou' ? WX_UA : ''
        const saved = []
        let failed = 0
        for (let i = 0; i < list.length; i++) {
          const u = String(list[i] || '')
          if (!/^https?:\/\//.test(u)) { failed++; continue }
          const ext = /\.png(\?|$)/i.test(u) ? '.png' : (/webp/i.test(u) ? '.webp' : '.jpg')
          const name = String(i + 1).padStart(2, '0') + ext
          const file = join(dir, name)
          try {
            await downloadFile(u, file, { referer: referer, userAgent: ua, retries: 3 })
            saved.push(name)
          } catch (e) {
            failed++
            logOpen('gallery img fail ' + String(e.message || e).slice(0, 60))
          }
        }
        logOpen('gallery saved ' + saved.length + '/' + list.length + ' -> ' + dir)
        return send(200, { ok: true, dir: dir, saved: saved.length, failed: failed })
      }
      if (url.pathname === '/api/tasks') return send(200, { ok: true, tasks: queue.list() })
      // 手动触发转写
      if (url.pathname === '/api/transcribe' && req.method === 'POST') {
        const body = await readBody()
        const t = queue.transcribe(body.id)
        if (!t) return send(400, { ok: false, message: '任务不存在或还没下载完' })
        const st = (t.transcript && t.transcript.status) || ''
        return send(200, { ok: true, task: t, message: st === 'need_key' ? '还没填 API key' : '已开始提取' })
      }
      // 读取文稿
      if (url.pathname === '/api/transcript' && req.method === 'GET') {
        const id = url.searchParams.get('id') || ''
        const data = readTranscript(id)
        if (!data) return send(404, { ok: false, message: '还没有文稿' })
        return send(200, { ok: true, transcript: data })
      }
      // 下载字幕文件
      if (url.pathname === '/api/transcript/srt' && req.method === 'GET') {
        const id = url.searchParams.get('id') || ''
        const data = readTranscript(id)
        if (!data) return send(404, '还没有文稿', 'text/plain; charset=utf-8')
        const srt = toSrt(data.segments || [])
        res.writeHead(200, {
          'content-type': 'application/x-subrip; charset=utf-8',
          'content-disposition': 'attachment; filename="' + encodeURIComponent((data.title || 'subtitle').slice(0, 40)) + '.srt"'
        })
        return res.end(srt)
      }
      // 纯文本下载
      if (url.pathname === '/api/transcript/txt' && req.method === 'GET') {
        const id = url.searchParams.get('id') || ''
        const data = readTranscript(id)
        if (!data) return send(404, '还没有文稿', 'text/plain; charset=utf-8')
        res.writeHead(200, {
          'content-type': 'text/plain; charset=utf-8',
          'content-disposition': 'attachment; filename="' + encodeURIComponent((data.title || 'transcript').slice(0, 40)) + '.txt"'
        })
        return res.end(data.text || '')
      }
      // 分镜表（Markdown）：有时间轴给精确时间码，没有就按句子切段
      if (url.pathname === '/api/transcript/md' && req.method === 'GET') {
        const id = url.searchParams.get('id') || ''
        const data = readTranscript(id)
        if (!data) return send(404, '还没有文稿', 'text/plain; charset=utf-8')
        const segs = data.segments || []
        const fmt = function (sec) {
          const s = Math.max(0, Math.floor(sec || 0))
          return ('0' + Math.floor(s / 60)).slice(-2) + ':' + ('0' + (s % 60)).slice(-2)
        }
        const lines = ['# ' + (data.title || '文案'), '', '- 时长：' + fmt(data.seconds || 0), '- 字数：' + (data.chars || 0) + ' 字']
        if (segs.length) {
          lines.push('- 段落：' + segs.length + ' 段（带时间码）', '', '| 序号 | 时间码 | 文案 |', '| --- | --- | --- |')
          for (let i = 0; i < segs.length; i++) {
            const s = segs[i]
            const next = segs[i + 1]
            const end = next ? next.start : (data.seconds || s.start)
            lines.push('| ' + ('0' + (i + 1)).slice(-2) + ' | ' + fmt(s.start) + ' - ' + fmt(end) + ' | ' + String(s.text || '').replace(/\|/g, '\\|') + ' |')
          }
        } else {
          const text = String(data.text || '').trim()
          const parts = text.split(/[。！？\n]+/).map(function (x) { return x.trim() }).filter(Boolean)
          lines.push('- 段落：' + parts.length + ' 句（纯文字，无时间码）', '')
          lines.push('> 这条转写没有时间轴（GLM 这类服务商只回文字）。下表按句子切段，给剪辑当文案轨用；要精确时间码，请把转写服务商换成「本地」重新转一次。')
          lines.push('')
          lines.push('| 序号 | 文案 |', '| --- | --- |')
          for (let i = 0; i < parts.length; i++) {
            lines.push('| ' + ('0' + (i + 1)).slice(-2) + ' | ' + parts[i].replace(/\|/g, '\\|') + ' |')
          }
        }
        const md = lines.join('\n')
        res.writeHead(200, {
          'content-type': 'text/markdown; charset=utf-8',
          'content-disposition': 'attachment; filename="' + encodeURIComponent((data.title || 'storyboard').slice(0, 40)) + '.md"'
        })
        return res.end(md)
      }
      if (url.pathname === '/api/tasks/clear' && req.method === 'POST') {
        const body = await readBody()
        queue.clearFinished(body.scope || 'all', { batchId: body.batchId || '' })
        return send(200, { ok: true, tasks: queue.slimList() })
      }
      if (url.pathname === '/api/tasks/retry-all' && req.method === 'POST') {
        const body = await readBody()
        const n = queue.retryAll(body.scope || 'all')
        return send(200, { ok: true, count: n, tasks: queue.slimList() })
      }
      if (url.pathname === '/api/task' && req.method === 'POST') {
        const body = await readBody()
        const t = await queue.action(body.id, body.action)
        return send(200, { ok: !!t, task: t ? slimTaskForClient(t) : null, message: (t && t.lastOpen && t.lastOpen.message) || '' })
      }
      if (url.pathname === '/api/settings') {
        if (req.method === 'POST') {
          const body = await readBody()
          const updated = saveSettings(body)
          queue.save() // 触发 rev 递增，让面板轮询立刻同步新设置
          return send(200, { ok: true, settings: updated })
        }
        return send(200, { ok: true, settings: loadSettings() })
      }
      if (url.pathname === '/api/open' && req.method === 'POST') {
        const body = await readBody()
        const r = await openPath(body.path || '', body.mode || 'folder', { createIfMissing: !!body.createIfMissing })
        return send(200, r)
      }
      if (url.pathname === '/api/jianying') {
        const p = findJianying(true)
        return send(200, { ok: true, path: p, found: !!p })
      }
      if (url.pathname === '/api/pick-app') {
        if (pickDialogBusy) return send(200, { ok: false, busy: true, message: '选择窗口已打开，请先完成选择' })
        pickDialogBusy = true
        try {
          const ps = [
            '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
            '$OutputEncoding = [System.Text.Encoding]::UTF8',
            'Add-Type -AssemblyName System.Windows.Forms',
            '$owner = New-Object System.Windows.Forms.Form',
            '$owner.TopMost = $true; $owner.ShowInTaskbar = $false; $owner.Width = 1; $owner.Height = 1',
            '$owner.StartPosition = "CenterScreen"; $owner.Opacity = 0; $owner.Show(); $owner.Activate()',
            '[System.Windows.Forms.Application]::DoEvents()',
            '$d = New-Object System.Windows.Forms.OpenFileDialog',
            '$d.Filter = "程序 (*.exe)|*.exe|所有文件 (*.*)|*.*"',
            '$d.Title = "选择要用它打开视频的程序"',
            '$ok = $d.ShowDialog($owner)',
            '$owner.Close()',
            'if ($ok -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.FileName) }'
          ].join('\n')
          const rr = await runPowerShell(ps, 180000, { sta: true })
          const out = String(rr.out || '').trim()
          return send(200, { ok: !!out, path: out })
        } finally {
          pickDialogBusy = false
        }
      }
      if (url.pathname === '/api/pick-dir') {
        if (pickDialogBusy) return send(200, { ok: false, busy: true, message: '目录选择框已打开，请先完成选择' })
        pickDialogBusy = true
        try {
          const body = req.method === 'POST' ? await readBody() : {}
          const initDir = nearestExistingDir(body.initialDir || loadSettings().saveDir || '')
          const title = String(body.title || '选择文件夹（进入目标目录后点「打开」）').slice(0, 80)
          if (process.platform === 'win32') {
            // 使用现代资源管理器式 OpenFileDialog（带地址栏、快速访问、搜索、新建文件夹、记忆当前目录），
            // 强制 UTF-8 输出彻底解决中文目录乱码，windowsHide:true 不闪黑框。
            const ps = [
              '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
              '$OutputEncoding = [System.Text.Encoding]::UTF8',
              'Add-Type -AssemblyName System.Windows.Forms',
              '$owner = New-Object System.Windows.Forms.Form',
              '$owner.TopMost = $true; $owner.ShowInTaskbar = $false; $owner.Width = 1; $owner.Height = 1',
              '$owner.StartPosition = "CenterScreen"; $owner.Opacity = 0; $owner.Show(); $owner.Activate()',
              '[System.Windows.Forms.Application]::DoEvents()',
              '$d = New-Object System.Windows.Forms.OpenFileDialog',
              '$d.Title = ' + psQuote(title),
              '$d.InitialDirectory = ' + psQuote(initDir),
              '$d.ValidateNames = $false',
              '$d.CheckFileExists = $false',
              '$d.CheckPathExists = $true',
              '$d.FileName = "选择此文件夹"',
              '$d.Filter = "文件夹|*.this.directory"',
              '$ok = $d.ShowDialog($owner)',
              '$owner.Close()',
              'if ($ok -eq [System.Windows.Forms.DialogResult]::OK) {',
              '  $raw = $d.FileName',
              '  if (Test-Path -LiteralPath $raw -PathType Container) { $res = $raw }',
              '  else { $res = [System.IO.Path]::GetDirectoryName($raw) }',
              '  if ($res) { [Console]::Out.Write($res) }',
              '}'
            ].join('\n')
            const rr = await runPowerShell(ps, 180000, { sta: true })
            const picked = String(rr.out || '').trim()
            return send(200, { ok: !!picked, path: picked })
          }
          if (process.platform === 'darwin') {
            const r = await run('osascript', ['-e', 'POSIX path of (choose folder with prompt ' + JSON.stringify(title) + ' default location POSIX file ' + JSON.stringify(initDir) + ')'], 180000)
            const picked = r.code === 0 ? String(r.out || '').trim().replace(/\/$/, '') : ''
            return send(200, { ok: !!picked, path: picked })
          }
          const r = await run('zenity', ['--file-selection', '--directory', '--title=' + title, '--filename=' + initDir + '/'], 180000)
          const picked = r.code === 0 ? String(r.out || '').trim() : ''
          return send(200, { ok: !!picked, path: picked })
        } finally {
          pickDialogBusy = false
        }
      }
      return send(404, { ok: false, message: 'not found' })
    } catch (e) {
      return send(500, { ok: false, message: String(e.message || e) })
    }
  })

  // 端口被占就往后试几个，别直接报到界面上。
  // Windows 上不能指望 EADDRINUSE：SO_REUSEADDR 允许两个进程绑同一端口，
  // listen 根本不报错，结果是「面板看着起来了、其实连不上」。所以先主动探一下。
  function portInUse(p) {
    return new Promise(function (resolve) {
      const sock = netConnect({ port: p, host: '127.0.0.1' })
      let done = false
      const finish = function (v) {
        if (done) return
        done = true
        try { sock.destroy() } catch (e) {}
        resolve(v)
      }
      sock.once('connect', function () { finish(true) })
      sock.once('error', function () { finish(false) })
      setTimeout(function () { finish(false) }, 800)
    })
  }

  return (async function () {
    let p = port
    for (let i = 0; i < 6; i++) {
      const busy = await portInUse(p)
      if (!busy) break
      logOpen('port ' + p + ' busy, trying ' + (p + 1))
      p++
    }
    return new Promise(function (resolvePromise, reject) {
      server.once('error', reject)
      server.listen({ port: p, host: '127.0.0.1' }, function () {
        server.removeListener('error', reject)
        activePort = p
        queue.tick()
        resolvePromise({ server: server, port: p, queue: queue, url: 'http://127.0.0.1:' + p })
      })
    })
  })()
}
