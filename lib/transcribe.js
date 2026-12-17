/**
 * 文字提取（语音转写）
 *
 * 流程：视频 → ffmpeg 抽成小音频 → 需要时切片 → 调服务商接口 → 合并文本
 * 只上传音频，视频文件始终在本机。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, statSync, unlinkSync, writeFileSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { findFfmpeg, findFfprobe } from './engine.js'

// 一键补齐后立刻生效：每次转写都重新探测，不缓存模块加载期的结果
function ffmpegPath() {
  const p = findFfmpeg()
  if (!p) throw new Error('没有找到 ffmpeg，无法提取音频。运行 `everything-down setup` 或在工作台点「一键自动补齐」即可。')
  return p
}
function ffprobePath() {
  const p = findFfprobe()
  if (p) return p
  // 有些机器只装了 ffmpeg，同目录下没有 ffprobe：退回同目录同名规则
  const ff = findFfmpeg()
  if (ff) return ff.replace(/ffmpeg(\.exe)?$/i, function (m, ext) { return 'ffprobe' + (ext || '') })
  throw new Error('没有找到 ffprobe，无法读取视频时长。运行 `everything-down setup` 或在工作台点「一键自动补齐」即可。')
}

// 各家对单次音频的限制不一样：GLM 只收 30 秒，OpenAI 能收 25 分钟
const CHUNK_LIMITS = { glm: 30, openai: 1200, siliconflow: 300, custom: 300 }
const MAX_CHUNK_SEC = 1200   // 上限值，具体按服务商收窄
const MAX_BYTES = 24 * 1024 * 1024

function run(cmd, args, timeoutMs) {
  return new Promise(function (resolvePromise) {
    const child = spawn(cmd, args, { windowsHide: true })
    let out = ''
    let err = ''
    const timer = setTimeout(function () { try { child.kill('SIGKILL') } catch (e) {} }, timeoutMs || 600000)
    child.stdout.on('data', function (d) { out += d.toString() })
    child.stderr.on('data', function (d) { err += d.toString() })
    child.on('error', function (e) { clearTimeout(timer); resolvePromise({ code: -1, out: out, err: err + ' ' + e.message }) })
    child.on('close', function (c) { clearTimeout(timer); resolvePromise({ code: c, out: out, err: err }) })
  })
}

/** 取视频时长（秒） */
export async function probeDuration(file) {
  const r = await run(ffprobePath(), [
    '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file
  ], 60000)
  const n = parseFloat(String(r.out).trim())
  return Number.isFinite(n) ? n : 0
}

/**
 * 把 ffmpeg 写出的 WAV 削成「44 字节标准头 + PCM16」
 *
 * 宿主的本地识别（SenseVoice）只收最朴素的 WAV：fmt 块必须紧跟 WAVE、
 * data 块必须在第 36 字节开始。而 ffmpeg 会往里塞 LIST/INFO 块（ICMT/Lavf 版本号），
 * 头一变长就直接被判 Invalid speech WAV。所以这里重写一遍头，只保留真正的音频数据。
 */
export function canonicalWav(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input)
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('不是 WAV 数据')
  }
  let fmt = null
  let pcm = null
  let off = 12
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4)
    const size = buf.readUInt32LE(off + 4)
    const body = off + 8
    if (id === 'fmt ' && size >= 16 && body + 16 <= buf.length) {
      fmt = buf.subarray(body, Math.min(body + size, buf.length))
    } else if (id === 'data') {
      // 有些 ffmpeg 版本把 data size 写成 0 或超出实际文件，按实际剩下的字节算
      const end = size > 0 && body + size <= buf.length ? body + size : buf.length
      pcm = buf.subarray(body, end)
      break
    }
    off = body + size + (size % 2)
  }
  if (!fmt || !pcm) throw new Error('WAV 缺少 fmt/data 块')
  const channels = fmt.readUInt16LE(2)
  const rate = fmt.readUInt32LE(4)
  const bits = fmt.readUInt16LE(14)
  if (channels !== 1 || rate !== 16000 || bits !== 16) {
    throw new Error('WAV 格式不对（需要 16k 单声道 16bit，实际 ' + rate + 'Hz/' + channels + '声道/' + bits + 'bit）')
  }
  const usable = pcm.length - (pcm.length % 2)
  const out = Buffer.allocUnsafe(44 + usable)
  out.write('RIFF', 0, 'ascii')
  out.writeUInt32LE(out.length - 8, 4)
  out.write('WAVE', 8, 'ascii')
  out.write('fmt ', 12, 'ascii')
  out.writeUInt32LE(16, 16)
  out.writeUInt16LE(1, 20)   // PCM
  out.writeUInt16LE(1, 22)   // 单声道
  out.writeUInt32LE(16000, 24)
  out.writeUInt32LE(32000, 28)
  out.writeUInt16LE(2, 32)
  out.writeUInt16LE(16, 34)
  out.write('data', 36, 'ascii')
  out.writeUInt32LE(usable, 40)
  pcm.copy(out, 44, 0, usable)
  return out
}

/** 抽 WAV 给本地模型用（16k 单声道，已削成标准头） */
export async function extractWav(video, outDir) {
  mkdirSync(outDir, { recursive: true })
  const out = join(outDir, 'audio.wav')
  const r = await run(ffmpegPath(), [
    '-y', '-loglevel', 'error', '-i', video,
    '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le',
    '-map_metadata', '-1', '-fflags', '+bitexact',
    out
  ], 1800000)
  if (r.code !== 0 || !existsSync(out)) throw new Error('抽音频失败：' + String(r.err).slice(-160))
  writeFileSync(out, canonicalWav(readFileSync(out)))
  return out
}

/** 用宿主自带的本地语音模型转写（不联网、不花钱） */
// 宿主本地模型单次最多收 4MB 音频（16k 单声道约 2 分钟），超了必须切
const LOCAL_CHUNK_SEC = 110
// 16kHz / 单声道 / 16bit PCM = 32000 B/s；少于 0.1 秒就当作空切片，不送识别
const MIN_LOCAL_PCM_BYTES = 3200

const EMPTY_LOCAL_RESULT = function (seconds) {
  return { text: '', segments: [], chars: 0, seconds: Math.round(seconds || 0), noSpeech: true }
}

const LOCAL_NOT_READY_PHASES = new Set(['unprepared', 'failed', 'cancelled', 'unavailable'])

/**
 * 从宿主 speechToText 服务中显式锁定本地离线引擎（如 sensevoice-local）。
 * 新版 DSH 默认 autoOrder 把云端付费 deepseek-asr 排在前面，不传 providerId 会误走云端并触发 402 余额不足。
 * 兼容旧版 DSH 与无 snapshot/listProviders 的精简实现（返回 null 时按旧逻辑调用 resolve）。
 */
export function pickLocalHostProvider(stt) {
  if (!stt) return null
  let providers = null
  try {
    if (typeof stt.snapshot === 'function') {
      const snap = stt.snapshot()
      if (snap && Array.isArray(snap.providers)) providers = snap.providers
    }
  } catch (e) {}
  if (!providers) {
    try {
      if (typeof stt.listProviders === 'function') {
        const list = stt.listProviders()
        if (Array.isArray(list)) providers = list
      }
    } catch (e) {}
  }
  if (!providers || !providers.length) return null

  const local = providers.find(function (p) {
    return p && (p.location === 'host-local' || p.location === 'local')
  }) || providers.find(function (p) {
    return p && /sensevoice|local/i.test(String(p.id || ''))
  })

  if (!local || !local.id) return { providerId: '', cloudOnly: true }

  const phase = local.preparation && local.preparation.phase ? String(local.preparation.phase) : ''
  if (LOCAL_NOT_READY_PHASES.has(phase)) {
    throw new Error('本地离线语音模型（' + (local.name || local.id) + '）尚未就绪（状态：' + phase + '），请在 DSH「设置 → 语音输入」下载/启用本地模型，或在本工具设置里切换为云端转写（如硅基流动）')
  }
  return { providerId: String(local.id), name: String(local.name || local.id), phase: phase }
}

export function formatLocalSttError(e, segIndex, total) {
  const raw = String((e && e.message) || e || '')
  const seg = '（第 ' + segIndex + '/' + total + ' 段）：'
  if (/\b402\b|Insufficient Balance|quota-exceeded/i.test(raw)) {
    return '语音识别失败' + seg + '宿主云端语音识别余额不足（HTTP 402）。请在 DSH「设置 → 语音输入」启用本地 SenseVoice 模型，或在本工具设置里切换其他转写服务'
  }
  if (/sign-in-required|Cloud recognition requires/i.test(raw)) {
    return '语音识别失败' + seg + '宿主云端语音识别需要登录账号，请在 DSH「设置 → 语音输入」启用本地 SenseVoice 模型'
  }
  if (/Prepare the local speech provider/i.test(raw)) {
    return '本地识别失败' + seg + '本地 SenseVoice 模型尚未准备就绪，请在 DSH「设置 → 语音输入」下载/启用本地模型，或在本工具设置里切换云端转写'
  }
  return '本地识别失败' + seg + raw.slice(0, 140)
}

export async function transcribeLocal(video, stt, workDir, onProgress) {
  if (!stt) throw new Error('宿主没有提供本地语音服务')
  // 先校验本地离线引擎状态，避免白跑 ffmpeg 抽音频后再报错，同时锁死 sensevoice-local 防止误走云端扣费
  const localChoice = pickLocalHostProvider(stt)
  const duration = await probeDuration(video)
  const wav = await extractWav(video, workDir)
  mkdirSync(workDir, { recursive: true })

  // 容器时长常常比真实音轨长（实测 597.63s 容器 / 532.32s 音轨）：
  // 用实际 WAV 字节数算时长，按它决定切几段，避免最后一片落在音轨之外变成 44 字节空壳。
  const wavSize = statSync(wav).size
  const actualDuration = Math.max(0, (wavSize - 44) / 32000)
  const useDuration = actualDuration > 0 ? actualDuration : duration
  const secondsOut = Math.round(useDuration || duration || 0)

  const chunks = []
  if (useDuration <= LOCAL_CHUNK_SEC) {
    if (wavSize - 44 < MIN_LOCAL_PCM_BYTES) {
      // 整条音轨几乎没声音：不送识别，直接按「无口播」返回
      try { unlinkSync(wav) } catch (e) {}
      if (onProgress) onProgress('transcribing', 100)
      return EMPTY_LOCAL_RESULT(secondsOut)
    }
    chunks.push({ file: wav, offset: 0 })
  } else {
    const count = Math.ceil(useDuration / LOCAL_CHUNK_SEC)
    for (let i = 0; i < count; i++) {
      const start = i * LOCAL_CHUNK_SEC
      const file = join(workDir, 'w' + i + '.wav')
      const r = await run(ffmpegPath(), [
        '-y', '-loglevel', 'error', '-ss', String(start), '-t', String(LOCAL_CHUNK_SEC),
        '-i', wav, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le',
        '-map_metadata', '-1', '-fflags', '+bitexact', file
      ], 600000)
      if (r.code !== 0 || !existsSync(file)) continue
      // 切片同样会被 ffmpeg 塞元数据块，一并削成标准头
      let buf = null
      try { buf = canonicalWav(readFileSync(file)) } catch (e) { buf = null }
      if (!buf || buf.length - 44 < MIN_LOCAL_PCM_BYTES) {
        // 空尾巴（或坏片）：立刻删掉，绝不送给 stt.transcribe()
        try { unlinkSync(file) } catch (e) {}
        continue
      }
      writeFileSync(file, buf)
      chunks.push({ file: file, offset: start })
    }
    try { unlinkSync(wav) } catch (e) {}
  }
  if (!chunks.length) {
    // 全部切片都空（纯静音/纯音乐）：按无口播处理，不报错
    try { unlinkSync(wav) } catch (e) {}
    if (onProgress) onProgress('transcribing', 100)
    return EMPTY_LOCAL_RESULT(secondsOut)
  }

  let text = ''
  let segments = []
  for (let i = 0; i < chunks.length; i++) {
    if (onProgress) onProgress('transcribing', Math.round((i / chunks.length) * 100))
    // 兜底再规整一次：宿主只认 44 字节标准头
    const audio = canonicalWav(readFileSync(chunks[i].file))
    let raw
    try {
      const req = localChoice && localChoice.providerId
        ? { audio: audio, language: 'zh', providerId: localChoice.providerId }
        : { audio: audio, language: 'zh' }
      const spec = stt.resolve(req)
      raw = await stt.transcribe(spec, new AbortController().signal)
    } catch (e) {
      for (const c of chunks) { try { unlinkSync(c.file) } catch (err) {} }
      throw new Error(formatLocalSttError(e, i + 1, chunks.length))
    }
    let t = ''
    if (typeof raw === 'string') t = raw
    else if (raw && typeof raw === 'object') {
      t = String(raw.text || raw.transcript || '')
      if (Array.isArray(raw.segments)) {
        segments = segments.concat(raw.segments.map(function (s) {
          return { start: Number(s.start || 0) + chunks[i].offset, end: Number(s.end || 0) + chunks[i].offset, text: String(s.text || '').trim() }
        }))
      }
    }
    if (t) text += (text ? '\n' : '') + t.trim()
    if (chunks[i].file !== wav) { try { unlinkSync(chunks[i].file) } catch (e) {} }
  }
  if (onProgress) onProgress('transcribing', 100)
  if (!text.trim()) {
    // 识别正常完成但没文字 = 无口播/纯音乐，不是失败
    return EMPTY_LOCAL_RESULT(secondsOut)
  }
  return { text: text.trim(), segments: segments, chars: text.replace(/\s/g, '').length, seconds: secondsOut }
}

/** 抽音频：16k 单声道 mp3，体积约为原视频的百分之一 */
export async function extractAudio(video, outDir, onProgress) {
  mkdirSync(outDir, { recursive: true })
  const out = join(outDir, 'audio.mp3')
  const r = await run(ffmpegPath(), [
    '-y', '-loglevel', 'error', '-i', video,
    '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k', out
  ], 1800000)
  if (r.code !== 0 || !existsSync(out)) throw new Error('抽音频失败：' + String(r.err).slice(-160))
  if (onProgress) onProgress('audio', statSync(out).size)
  return out
}

/** 超过限制就切片，返回 [{file, offset}] */
export async function sliceAudio(audio, durationSec, outDir, provider) {
  const limit = Math.min(CHUNK_LIMITS[provider] || 300, MAX_CHUNK_SEC)
  const size = statSync(audio).size
  const needByTime = durationSec > limit
  const needBySize = size > MAX_BYTES
  if (!needByTime && !needBySize) return [{ file: audio, offset: 0 }]

  const parts = []
  const count = Math.ceil(durationSec / limit)
  for (let i = 0; i < count; i++) {
    const start = i * limit
    const file = join(outDir, 'part' + i + '.mp3')
    const r = await run(ffmpegPath(), [
      '-y', '-loglevel', 'error', '-ss', String(start), '-t', String(limit),
      '-i', audio, '-c', 'copy', file
    ], 600000)
    if (r.code !== 0 || !existsSync(file)) continue
    // 超出音轨末尾的空尾巴只有几十字节，直接跳过并清掉，不浪费一次接口调用
    if (statSync(file).size < 512) { try { unlinkSync(file) } catch (e) {}; continue }
    parts.push({ file: file, offset: start })
  }
  return parts.length ? parts : [{ file: audio, offset: 0 }]
}

/** 调服务商（OpenAI 兼容的 /audio/transcriptions） */
export async function callApi(part, cfg) {
  const buf = readFileSync(part.file)
  const form = new FormData()
  form.append('file', new Blob([buf], { type: 'audio/mpeg' }), 'audio.mp3')
  form.append('model', cfg.model || 'whisper-1')
  form.append('response_format', 'verbose_json')
  if (cfg.language) form.append('language', cfg.language)

  const base = String(cfg.baseUrl || 'https://api.openai.com/v1').replace(/\/$/, '')
  let res
  try {
    res = await fetch(base + '/audio/transcriptions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + cfg.apiKey },
      body: form
    })
  } catch (e) {
    const cause = e && e.cause ? (e.cause.code || e.cause.message || '') : ''
    throw new Error('连不上这个接口' + (cause ? '（' + cause + '）' : '') +
      '。国外服务在国内常常连不上，换个能访问的服务商试试')
  }
  if (!res.ok) {
    let detail = ''
    try { detail = (await res.text()).slice(0, 200) } catch (e) {}
    throw new Error('接口返回 ' + res.status + '：' + detail)
  }
  const j = await res.json()
  return {
    text: String(j.text || ''),
    segments: Array.isArray(j.segments)
      ? j.segments.map(function (s) {
        return { start: Number(s.start || 0) + part.offset, end: Number(s.end || 0) + part.offset, text: String(s.text || '').trim() }
      })
      : []
  }
}

/** 完整流程；返回 { text, segments, chars, seconds } */
export async function transcribeVideo(video, cfg, workDir, onProgress) {
  if (!cfg || !cfg.apiKey) throw new Error('还没有填写 API key')
  const duration = await probeDuration(video)
  const audio = await extractAudio(video, workDir, onProgress)
  const parts = await sliceAudio(audio, duration, workDir, cfg.provider)
  if (onProgress) onProgress('sliced', parts.length)

  let text = ''
  let segments = []
  for (let i = 0; i < parts.length; i++) {
    if (onProgress) onProgress('transcribing', Math.round((i / parts.length) * 100))
    const r = await callApi(parts[i], cfg)
    text += (text ? '\n' : '') + r.text
    segments = segments.concat(r.segments)
  }
  // 清理中间文件
  for (const p of parts) { if (p.file !== audio) { try { unlinkSync(p.file) } catch (e) {} } }
  try { unlinkSync(audio) } catch (e) {}

  // 全部切片都正常返回但没文字 = 无口播/纯音乐，不是失败
  if (!text.trim()) return { text: '', segments: [], chars: 0, seconds: Math.round(duration), noSpeech: true }
  return { text: text.trim(), segments: segments, chars: text.replace(/\s/g, '').length, seconds: Math.round(duration) }
}

/** verbose_json 的分段转成 SRT */
export function toSrt(segments) {
  const pad = function (n, w) { return String(n).padStart(w || 2, '0') }
  const fmt = function (sec) {
    const s = Math.max(0, sec)
    const h = Math.floor(s / 3600)
    const m = Math.floor((s % 3600) / 60)
    const ss = Math.floor(s % 60)
    const ms = Math.round((s - Math.floor(s)) * 1000)
    return pad(h) + ':' + pad(m) + ':' + pad(ss) + ',' + pad(ms, 3)
  }
  return segments.map(function (s, i) {
    return (i + 1) + '\n' + fmt(s.start) + ' --> ' + fmt(s.end) + '\n' + s.text + '\n'
  }).join('\n')
}
