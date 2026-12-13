/**
 * Everything Down — 免安装依赖一键补齐引擎（v1.2）
 *
 * 纯 Node.js 原生实现：fetch 流式下载 + fs 原子落盘 + 系统 tar/PowerShell 解压，零新增 npm 依赖。
 *
 * 设计要点：
 *   1. 单并发锁：已有任务在跑时，第二次调用直接返回当前状态，不会重复下载。
 *   2. 私有工具箱：所有产物落 <数据目录>/bin，不需要管理员权限，也不污染系统 PATH。
 *   3. 装完立刻生效：每次成功落盘后清掉 lib/engine.js 的探测缓存，下一秒 findFfmpeg() 就能认出来。
 *   4. 失败不留垃圾：.part、临时 zip、临时解压目录全部在 finally 里清掉。
 *   5. 可注入测试源：options.sources 可覆盖下载地址与校验阈值，自动化测试不依赖外网。
 */
import { createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, chmodSync, copyFileSync, openSync, readSync, closeSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { getBinDir, clearToolCache, findFfmpeg, findYtdlp } from './engine.js'

const IS_WIN = process.platform === 'win32'
const DATA_DIR = function () {
  return process.env.ED_DATA_DIR || join(homedir(), '.everything-down')
}

const TARGETS = {
  ffmpeg: {
    name: 'ffmpeg',
    // Windows 才做自动下载；mac/linux 给无 sudo 风险的建议命令
    autoInstall: IS_WIN,
    install: IS_WIN
      ? '在工作台点「一键自动补齐」，或运行 everything-down setup ffmpeg'
      : (process.platform === 'darwin' ? 'brew install ffmpeg' : 'sudo apt install -y ffmpeg（需要你本人确认）')
  },
  'yt-dlp': {
    name: 'yt-dlp',
    autoInstall: true,
    install: IS_WIN ? '在工作台点「一键自动补齐」，或运行 everything-down setup yt-dlp' : 'brew install yt-dlp / pip install -U yt-dlp'
  }
}

function defaultSources() {
  const ghMirror = String(process.env.ED_GH_MIRROR || 'https://gh-proxy.com/').replace(/\/?$/, '/')
  const ytFile = IS_WIN ? 'yt-dlp.exe' : (process.platform === 'darwin' ? 'yt-dlp_macos' : 'yt-dlp_linux')
  const ytUrl = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/' + ytFile
  const ffMirrorUrl = 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip'
  return {
    'yt-dlp': {
      url: ytUrl,
      mirror: ghMirror + ytUrl,
      file: IS_WIN ? 'yt-dlp.exe' : 'yt-dlp',
      minSize: IS_WIN ? 5 * 1024 * 1024 : 1024 * 1024,
      magic: IS_WIN ? 'MZ' : '',
      checkExe: true
    },
    ffmpeg: {
      url: 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip',
      mirror: process.env.ED_GH_MIRROR ? (ghMirror + ffMirrorUrl) : ffMirrorUrl,
      minSize: IS_WIN ? 8 * 1024 * 1024 : 1024 * 1024,
      checkExe: true
    }
  }
}

const STATE = {
  running: false,
  current: '',
  percent: 0,
  message: '',
  updatedAt: Date.now(),
  error: '',
  items: {
    ffmpeg: { status: 'missing', path: '', version: '', percent: 0, message: '', error: '', source: '', canAutoInstall: TARGETS.ffmpeg.autoInstall },
    'yt-dlp': { status: 'missing', path: '', version: '', percent: 0, message: '', error: '', source: '', canAutoInstall: TARGETS['yt-dlp'].autoInstall }
  }
}

function touch() { STATE.updatedAt = Date.now() }

function cloneState() {
  return JSON.parse(JSON.stringify(STATE))
}

/** 当前补齐状态（只读快照）。不跑任务时顺手把「已就绪」刷新成真实探测结果。 */
export function getSetupState() {
  if (!STATE.running) {
    const ff = findFfmpeg()
    const yt = findYtdlp()
    // 失败的项保留错误信息（给 UI 显示「重试」），下一次补齐开始时才重置
    if (ff && STATE.items.ffmpeg.status !== 'error') {
      STATE.items.ffmpeg = Object.assign(STATE.items.ffmpeg, { status: 'ready', path: ff, percent: 100, message: '', error: '' })
    }
    if (yt && STATE.items['yt-dlp'].status !== 'error') {
      STATE.items['yt-dlp'] = Object.assign(STATE.items['yt-dlp'], { status: 'ready', path: yt, percent: 100, message: '', error: '' })
    }
  }
  return cloneState()
}

function emit(opts) {
  touch()
  if (opts && typeof opts.onProgress === 'function') {
    try { opts.onProgress(cloneState()) } catch (e) {}
  }
}

function setItem(key, patch, opts) {
  STATE.items[key] = Object.assign(STATE.items[key], patch)
  if (STATE.running && STATE.current === key) {
    if (typeof patch.percent === 'number') STATE.percent = patch.percent
    if (patch.message) STATE.message = (TARGETS[key] ? TARGETS[key].name : key) + '：' + patch.message
  }
  emit(opts)
}

function dirSize(p) {
  try { return statSync(p).size } catch (e) { return 0 }
}

/** 流式下载到 dest，实时上报字节进度 */
async function downloadTo(url, dest, onBytes, timeoutMs) {
  mkdirSync(dirname(dest), { recursive: true })
  const ctrl = new AbortController()
  const timer = setTimeout(function () { try { ctrl.abort() } catch (e) {} }, timeoutMs || 300000)
  try {
    const res = await fetch(url, { signal: ctrl.signal, redirect: 'follow' })
    if (!res.ok || !res.body) throw new Error('下载失败：HTTP ' + res.status)
    const total = Number(res.headers.get('content-length') || 0)
    let got = 0
    const body = Readable.fromWeb(res.body)
    body.on('data', function (chunk) {
      got += chunk.length
      try { onBytes(got, total) } catch (e) {}
    })
    await pipeline(body, createWriteStream(dest))
    return { got: got, total: total }
  } finally {
    clearTimeout(timer)
  }
}

function cleanFile(p) {
  try { if (existsSync(p)) unlinkSync(p) } catch (e) {}
}
function cleanDir(p) {
  try { if (existsSync(p)) rmSync(p, { recursive: true, force: true }) } catch (e) {}
}

/** 递归找某个文件名（最多 4 层，ffmpeg 官方 zip 里是 bin/ffmpeg.exe） */
function findFile(root, name, depth) {
  if ((depth || 0) > 4) return ''
  let list = []
  try { list = readdirSync(root, { withFileTypes: true }) } catch (e) { return '' }
  for (const ent of list) {
    const full = join(root, ent.name)
    if (ent.isDirectory()) {
      const hit = findFile(full, name, (depth || 0) + 1)
      if (hit) return hit
    } else if (ent.name.toLowerCase() === name.toLowerCase()) {
      return full
    }
  }
  return ''
}

function extractZip(zip, dest) {
  mkdirSync(dest, { recursive: true })
  // Windows 10+ 自带 bsdtar，能直接解 zip，速度最快
  let r = spawnSync('tar', ['-xf', zip, '-C', dest], { windowsHide: true, timeout: 180000 })
  if (r.status === 0) return { ok: true, via: 'tar' }
  // 兜底 1：PowerShell Expand-Archive（Windows）
  if (IS_WIN) {
    r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      'Expand-Archive -LiteralPath ' + JSON.stringify(zip).replace(/"/g, "'") + ' -DestinationPath ' + JSON.stringify(dest).replace(/"/g, "'") + ' -Force'],
    { windowsHide: true, timeout: 180000 })
    if (r.status === 0) return { ok: true, via: 'powershell' }
  }
  // 兜底 2：unzip（mac / 部分 Linux）
  r = spawnSync('unzip', ['-o', zip, '-d', dest], { windowsHide: true, timeout: 180000 })
  if (r.status === 0) return { ok: true, via: 'unzip' }
  return { ok: false, via: '', error: '解压失败：系统没有可用的解压工具（tar / PowerShell / unzip）' }
}

function runCheck(path, args) {
  const r = spawnSync(path, args, { timeout: 15000, windowsHide: true, encoding: 'utf8' })
  if (r.error) return { ok: false, error: String(r.error.message || r.error).slice(0, 160) }
  const out = String(r.stdout || '').split(/\r?\n/).filter(Boolean)[0] || ''
  return { ok: r.status === 0, version: out.slice(0, 120), error: r.status === 0 ? '' : ('退出码 ' + r.status) }
}

/** 校验下载产物：体积 + 文件头（不做会误把 403 页面当 exe） */
function verifyBinary(file, spec) {
  const size = dirSize(file)
  const minSize = Number(spec.minSize) || 0
  if (!size) return '下载结果为空文件'
  if (minSize && size < minSize) return '文件体积异常（' + size + ' B，小于 ' + minSize + ' B）'
  if (spec.magic) {
    try {
      const buf = Buffer.alloc(spec.magic.length)
      const fd = openSync(file, 'r')
      readSync(fd, buf, 0, buf.length, 0)
      closeSync(fd)
      if (buf.toString('latin1') !== spec.magic) return '文件头不是 ' + spec.magic + '，可能下到了错误页面'
    } catch (e) { return '无法读取文件头：' + String(e.message || e) }
  }
  return ''
}

async function installYtdlp(spec, opts) {
  const binDir = getBinDir()
  const final = join(binDir, spec.file || (IS_WIN ? 'yt-dlp.exe' : 'yt-dlp'))
  const part = final + '.part'
  mkdirSync(binDir, { recursive: true })
  cleanFile(part)

  const attempt = async function (url, tag) {
    if (!url) throw new Error('没有可用的下载地址')
    cleanFile(part)
    const onBytes = function (got, total) {
      const pct = total > 0 ? Math.min(99, Math.round(got / total * 100)) : 0
      setItem('yt-dlp', { status: 'downloading', percent: pct, message: (tag ? tag + ' · ' : '') + '下载中 ' + pct + '%' }, opts)
    }
    await downloadTo(url, part, onBytes, opts.timeoutMs)
    const bad = verifyBinary(part, spec)
    if (bad) throw new Error(bad)
    cleanFile(final)
    renameSync(part, final)
    if (!IS_WIN) { try { chmodSync(final, 0o755) } catch (e) {} }
    const check = spec.checkExe === false ? { ok: true, version: '' } : runCheck(final, ['--version'])
    if (!check.ok) {
      cleanFile(final)
      throw new Error('下载的文件无法运行（' + (check.error || '校验失败') + '）')
    }
    return check.version || ''
  }

  let version = ''
  try {
    try {
      version = await attempt(spec.url, '')
    } catch (e1) {
      if (!spec.mirror) throw e1
      setItem('yt-dlp', { message: '主源失败，切换备用源…' }, opts)
      version = await attempt(spec.mirror, '备用源')
    }
  } catch (e) {
    cleanFile(part)
    throw e
  }
  setItem('yt-dlp', { status: 'ready', percent: 100, path: final, version: version, message: '已就绪', error: '' }, opts)
  return final
}

async function installFfmpeg(spec, opts) {
  if (!IS_WIN) {
    setItem('ffmpeg', {
      status: 'manual', percent: 0, message: '请手动安装',
      error: process.platform === 'darwin' ? '运行 brew install ffmpeg（不需要管理员权限）' : '运行 sudo apt install -y ffmpeg（需要你本人确认）'
    }, opts)
    return ''
  }
  const binDir = getBinDir()
  const tmpRoot = join(DATA_DIR(), 'tmp')
  mkdirSync(binDir, { recursive: true })
  mkdirSync(tmpRoot, { recursive: true })
  const zip = join(tmpRoot, 'setup-ffmpeg-' + Date.now() + '.zip')
  const unpack = join(tmpRoot, 'setup-ffmpeg-' + Date.now() + '-x')
  cleanFile(zip)
  cleanDir(unpack)

  const attempt = async function (url, tag) {
    if (!url) throw new Error('没有可用的下载地址')
    cleanFile(zip)
    cleanDir(unpack)
    const onBytes = function (got, total) {
      const pct = total > 0 ? Math.min(95, Math.round(got / total * 95)) : 0
      setItem('ffmpeg', { status: 'downloading', percent: pct, message: (tag ? tag + ' · ' : '') + '下载中 ' + pct + '%' }, opts)
    }
    await downloadTo(url, zip, onBytes, opts.timeoutMs)
    const size = dirSize(zip)
    const minSize = Number(spec.minSize) || 0
    if (!size) throw new Error('下载结果为空文件')
    if (minSize && size < minSize) throw new Error('压缩包体积异常（' + size + ' B）')
    setItem('ffmpeg', { status: 'extracting', percent: 96, message: '解压中…' }, opts)
    const ex = extractZip(zip, unpack)
    if (!ex.ok) throw new Error(ex.error)
    const ff = findFile(unpack, IS_WIN ? 'ffmpeg.exe' : 'ffmpeg')
    const fp = findFile(unpack, IS_WIN ? 'ffprobe.exe' : 'ffprobe')
    if (!ff) throw new Error('压缩包里没有找到 ffmpeg')
    const ffDst = join(binDir, IS_WIN ? 'ffmpeg.exe' : 'ffmpeg')
    const fpDst = join(binDir, IS_WIN ? 'ffprobe.exe' : 'ffprobe')
    cleanFile(ffDst); cleanFile(fpDst)
    copyFileSync(ff, ffDst + '.part'); renameSync(ffDst + '.part', ffDst)
    if (fp) { copyFileSync(fp, fpDst + '.part'); renameSync(fpDst + '.part', fpDst) }
    if (!IS_WIN) { try { chmodSync(ffDst, 0o755) } catch (e) {} }
    const check = spec.checkExe === false ? { ok: true, version: '' } : runCheck(ffDst, ['-version'])
    if (!check.ok) {
      cleanFile(ffDst); cleanFile(fpDst)
      throw new Error('解压出的 ffmpeg 无法运行（' + (check.error || '校验失败') + '）')
    }
    return { path: ffDst, version: check.version || '', hasProbe: !!fp }
  }

  let result = null
  try {
    try {
      result = await attempt(spec.url, '')
    } catch (e1) {
      if (!spec.mirror) throw e1
      setItem('ffmpeg', { message: '主源失败，切换备用源…' }, opts)
      result = await attempt(spec.mirror, '备用源')
    }
  } catch (e) {
    cleanFile(zip)
    cleanDir(unpack)
    throw e
  } finally {
    cleanFile(zip)
    cleanDir(unpack)
  }
  setItem('ffmpeg', {
    status: 'ready', percent: 100, path: result.path, version: result.version || '',
    message: result.hasProbe ? '已就绪（含 ffprobe）' : '已就绪（缺 ffprobe，时长读取会受限）', error: ''
  }, opts)
  return result.path
}

/**
 * 一键补齐。已有任务在跑时直接返回当前状态（单并发锁）。
 * @param {{targets?:string[], force?:boolean, onProgress?:Function, sources?:object, timeoutMs?:number}} options
 */
export async function setupTools(options) {
  const opts = options || {}
  if (STATE.running) return getSetupState()

  const wanted = (Array.isArray(opts.targets) && opts.targets.length ? opts.targets : ['ffmpeg', 'yt-dlp'])
    .filter(function (t) { return t === 'ffmpeg' || t === 'yt-dlp' })
  const targets = wanted.length ? wanted : ['ffmpeg', 'yt-dlp']

  const defaults = defaultSources()
  const plan = []
  for (const t of targets) {
    const spec = Object.assign({}, defaults[t], (opts.sources && opts.sources[t]) || {})
    const found = t === 'ffmpeg' ? findFfmpeg() : findYtdlp()
    if (found && !opts.force) {
      STATE.items[t] = Object.assign(STATE.items[t], { status: 'ready', path: found, percent: 100, message: '', error: '' })
      continue
    }
    if (!TARGETS[t].autoInstall && !opts.force) {
      STATE.items[t] = Object.assign(STATE.items[t], {
        status: 'manual', percent: 0, message: '需要手动安装', error: TARGETS[t].install
      })
      continue
    }
    plan.push({ key: t, spec: spec })
  }

  if (!plan.length) {
    STATE.message = '依赖已就绪，无需补齐'
    touch()
    return getSetupState()
  }

  STATE.running = true
  STATE.error = ''
  STATE.message = '开始补齐：' + plan.map(function (p) { return TARGETS[p.key].name }).join('、')
  for (const p of plan) STATE.items[p.key] = Object.assign(STATE.items[p.key], { status: 'downloading', percent: 0, error: '', message: '准备下载…' })
  touch()
  emit(opts)

  const done = []
  try {
    for (const p of plan) {
      STATE.current = p.key
      try {
        if (p.key === 'yt-dlp') await installYtdlp(p.spec, opts)
        else await installFfmpeg(p.spec, opts)
        clearToolCache()   // 装完立刻生效：面板/CLI 下一个请求就能探测到
        done.push(p.key)
      } catch (e) {
        const msg = String((e && e.message) || e)
        STATE.items[p.key] = Object.assign(STATE.items[p.key], {
          status: 'error', percent: 0, message: '补齐失败', error: msg
        })
        STATE.error = TARGETS[p.key].name + '：' + msg
        emit(opts)
      }
    }
  } finally {
    STATE.running = false
    STATE.current = ''
    STATE.percent = done.length === plan.length ? 100 : 0
    STATE.message = STATE.error
      ? ('补齐未全部成功：' + STATE.error + '。可手动安装：' + (plan[0] ? TARGETS[plan[0].key].install : 'winget install Gyan.FFmpeg'))
      : '依赖已补齐，可立即使用'
    touch()
    clearToolCache()
    emit(opts)
  }
  return getSetupState()
}

export { TARGETS }
export { getBinDir }
