/**
 * 自动检查更新与一键安全更新（零第三方依赖）
 *
 * 设计原则：
 *   1. 只碰程序文件，绝不碰 ~/.everything-down 里的用户数据（设置、任务、素材库、登录档案）。
 *   2. Git 安装方式：工作区脏了就安全拦截，绝不强覆盖用户本地改动。
 *   3. 压缩包安装方式：先备份再覆盖，中途失败自动回滚。
 *   4. DSH 插件模式下绝不重启/杀宿主，只提示用户手动重启。
 *   5. 网络失败一律静默降级，不阻塞面板。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, copyFileSync, readdirSync, statSync, renameSync, unlinkSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_ROOT = resolve(HERE, '..')

const REPO = 'hzwym8912-code/dsh-everything-down'
const DEFAULT_SOURCES = {
  releases: 'https://api.github.com/repos/' + REPO + '/releases/latest',
  rawPackage: 'https://raw.githubusercontent.com/' + REPO + '/main/package.json',
  rawChangelog: 'https://raw.githubusercontent.com/' + REPO + '/main/CHANGELOG.md',
  zip: 'https://codeload.github.com/' + REPO + '/zip/refs/heads/main'
}

const DATA_DIR = process.env.ED_DATA_DIR || join(homedir(), '.everything-down')
const SUFFIX = process.env.ED_TASKS_SUFFIX || ''
const CACHE_FILE = join(DATA_DIR, 'update-cache' + SUFFIX + '.json')
const CACHE_TTL_MS = 6 * 60 * 60 * 1000
const NET_TIMEOUT_MS = 5000
const DOWNLOAD_TIMEOUT_MS = 60000

// 只备份/覆盖这些程序文件，用户数据与下载目录一律不碰
const PROGRAM_ITEMS = ['lib', 'bin', 'scripts', 'package.json', 'SKILL.md', 'README.md', 'README.en.md', 'CHANGELOG.md', 'cordis.patch.yml']

let running = false

function readJson(p) {
  try { return JSON.parse(readFileSync(p, 'utf8')) } catch (e) { return null }
}

function pkgVersion(root) {
  const j = readJson(join(root, 'package.json'))
  return j && j.version ? String(j.version) : ''
}

function ensureDir(p) { try { mkdirSync(p, { recursive: true }) } catch (e) {} }

function rmrf(p) { try { rmSync(p, { recursive: true, force: true }) } catch (e) {} }

function copyRecursive(src, dest) {
  const st = statSync(src)
  if (st.isDirectory()) {
    ensureDir(dest)
    for (const name of readdirSync(src)) copyRecursive(join(src, name), join(dest, name))
  } else {
    ensureDir(dirname(dest))
    copyFileSync(src, dest)
  }
}

async function fetchWithTimeout(url, opts, timeoutMs) {
  const o = Object.assign({ cache: 'no-store' }, opts || {})
  o.signal = AbortSignal.timeout(timeoutMs || NET_TIMEOUT_MS)
  o.headers = Object.assign({ 'User-Agent': 'everything-down' }, o.headers || {})
  return fetch(url, o)
}

/**
 * 语义化版本比较：去掉前导 v 与 prerelease/build 后缀，逐段比数字。
 * 返回 1（a > b）、-1（a < b）、0（相等）。
 */
export function compareSemver(a, b) {
  const norm = function (v) {
    return String(v == null ? '' : v)
      .trim()
      .replace(/^[vV]/, '')
      .split('-')[0]
      .split('+')[0]
      .split('.')
      .map(function (x) { return Number(String(x).replace(/\D/g, '')) || 0 })
  }
  const pa = norm(a)
  const pb = norm(b)
  const len = Math.max(pa.length, pb.length, 3)
  for (let i = 0; i < len; i++) {
    const x = pa[i] || 0
    const y = pb[i] || 0
    if (x > y) return 1
    if (x < y) return -1
  }
  return 0
}

/** 清掉更新缓存（更新成功后调用，避免还报旧版本） */
export function clearUpdateCache(cacheFile) {
  rmrf(cacheFile || CACHE_FILE)
}

function baseResult(root, currentVersion, extra) {
  return Object.assign({
    ok: true,
    currentVersion: currentVersion,
    latestVersion: currentVersion,
    hasUpdate: false,
    ignored: false,
    notes: '',
    releaseUrl: 'https://github.com/' + REPO + '/releases',
    zipUrl: '',
    checkedAt: Date.now(),
    fromCache: false,
    isGitRepo: existsSync(join(root, '.git')),
    isStandalone: process.env.ED_STANDALONE === '1',
    error: ''
  }, extra || {})
}

/**
 * 检查更新。
 * opts: { force, rootDir, updateUrl, ignoreVersion, sources, cacheFile }
 *   - sources 仅供自动化测试替换 URL（默认走 GitHub）
 *   - cacheFile 仅测试用，默认按 ED_TASKS_SUFFIX 隔离
 */
export async function checkUpdate(opts) {
  const o = opts || {}
  const root = o.rootDir || DEFAULT_ROOT
  const currentVersion = pkgVersion(root) || '0.0.0'
  const direct = String(o.updateUrl || process.env.ED_UPDATE_URL || '').trim()
  const sources = Object.assign({}, DEFAULT_SOURCES, o.sources || {})
  const cacheFile = o.cacheFile || CACHE_FILE

  if (!o.force) {
    const hit = (function () {
      const j = readJson(cacheFile)
      if (!j || !j.data || !j.checkedAt) return null
      if (Date.now() - Number(j.checkedAt) > CACHE_TTL_MS) return null
      return j
    })()
    if (hit && String(hit.data.direct || '') === direct) {
      const data = Object.assign({}, hit.data)
      delete data.direct
      // 用当前版本重算 hasUpdate，避免缓存套到别的版本上
      data.currentVersion = currentVersion
      data.hasUpdate = compareSemver(data.latestVersion, currentVersion) > 0
      data.ignored = !!o.ignoreVersion && String(o.ignoreVersion) === String(data.latestVersion)
      data.fromCache = true
      return data
    }
  }

  const finish = function (latestVersion, notes, releaseUrl, zipUrl, extra) {
    const latest = String(latestVersion || '').replace(/^[vV]/, '')
    const res = baseResult(root, currentVersion, Object.assign({
      latestVersion: latest || currentVersion,
      notes: String(notes || '').slice(0, 4000),
      releaseUrl: releaseUrl || ('https://github.com/' + REPO + '/releases'),
      zipUrl: zipUrl || '',
      hasUpdate: !!latest && compareSemver(latest, currentVersion) > 0,
      ignored: !!o.ignoreVersion && String(o.ignoreVersion).replace(/^[vV]/, '') === latest
    }, extra || {}))
    // 写缓存前把 direct 一起存（缓存命中判断要用）；临时文件 + rename 原子落盘
    try {
      ensureDir(dirname(cacheFile))
      const tmp = cacheFile + '.tmp.' + process.pid + '.' + Math.random().toString(16).slice(2, 8)
      try {
        writeFileSync(tmp, JSON.stringify({ checkedAt: Date.now(), data: Object.assign({}, res, { direct: direct }) }, null, 1), 'utf8')
        renameSync(tmp, cacheFile)
      } finally {
        if (existsSync(tmp)) { try { unlinkSync(tmp) } catch (e) {} }
      }
    } catch (e) {}
    return res
  }

  // ---- ① 指定了直连 JSON（企业镜像 / 自动化测试）
  if (direct) {
    try {
      const r = await fetchWithTimeout(direct)
      if (!r.ok) throw new Error('HTTP ' + r.status)
      const j = await r.json()
      const latest = j.version || j.latestVersion || ''
      if (!latest) throw new Error('返回里没有 version 字段')
      return finish(latest, j.notes || j.body || '', j.releaseUrl || j.html_url || '', j.zipUrl || j.zipball_url || '')
    } catch (e) {
      return baseResult(root, currentVersion, {
        ok: false, hasUpdate: false,
        error: '检查更新失败：' + String((e && e.message) || e)
      })
    }
  }

  // ---- ② GitHub Releases
  try {
    const r = await fetchWithTimeout(sources.releases, { headers: { Accept: 'application/vnd.github+json' } })
    if (r.ok) {
      const j = await r.json()
      const tag = String(j.tag_name || j.name || '')
      if (tag) {
        return finish(tag, j.body || '', j.html_url || '', j.zipball_url || sources.zip, { source: 'github-release' })
      }
    }
    // ③ 404 / 403（没打 Release 或被限流）→ 降级读 raw package.json
  } catch (e) {
    // 网络类错误也走降级，降级也失败才报错
  }

  try {
    const r2 = await fetchWithTimeout(sources.rawPackage)
    if (!r2.ok) throw new Error('HTTP ' + r2.status)
    const pkg = await r2.json()
    let notes = ''
    try {
      const r3 = await fetchWithTimeout(sources.rawChangelog)
      if (r3.ok) notes = String(await r3.text()).slice(0, 1500)
    } catch (e) {}
    return finish(pkg.version, notes, 'https://github.com/' + REPO, sources.zip, { source: 'raw-package' })
  } catch (e) {
    return baseResult(root, currentVersion, {
      ok: false, hasUpdate: false,
      error: '检查更新失败（网络不通？）：' + String((e && e.message) || e)
    })
  }
}

// ------------------------------------------------------------------ 更新执行

function git(root, args) {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 120000 })
  return {
    ok: r.status === 0,
    out: String(r.stdout || '').trim(),
    err: String(r.stderr || '').trim() || (r.error ? String(r.error.message) : '')
  }
}

/** 单测用：判断哪些改动需要重启服务 */
export function needsRestartFor(changed) {
  const list = (changed || []).filter(Boolean)
  if (!list.length) return false
  // 只改了前端页面或文档 → 刷新即可；动了 js / package.json → 需要重启
  return list.some(function (f) {
    if (f === 'lib/ui.html') return false
    if (/\.md$/i.test(f)) return false
    if (f.indexOf('docs/') === 0) return false
    return true
  })
}

function extractZip(zipPath, destDir) {
  ensureDir(destDir)
  if (process.platform === 'win32') {
    const ps = 'Expand-Archive -LiteralPath ' + "'" + zipPath.replace(/'/g, "''") + "'" +
      ' -DestinationPath ' + "'" + destDir.replace(/'/g, "''") + "' -Force"
    const r = spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 180000 })
    if (r.status !== 0) throw new Error('解压失败：' + String((r.stderr || r.stdout || '')).slice(0, 200))
  } else {
    const r = spawnSync('unzip', ['-oq', zipPath, '-d', destDir], { encoding: 'utf8', windowsHide: true, timeout: 180000 })
    if (r.status !== 0) throw new Error('解压失败：' + String((r.stderr || '')).slice(0, 200))
  }
}

/** 解压后定位源码根（含 package.json 的那一层） */
function findSourceRoot(dir) {
  if (existsSync(join(dir, 'package.json'))) return dir
  let names = []
  try { names = readdirSync(dir) } catch (e) { return '' }
  for (const name of names) {
    const p = join(dir, name)
    try {
      if (statSync(p).isDirectory() && existsSync(join(p, 'package.json'))) return p
    } catch (e) {}
  }
  return ''
}

/**
 * 执行更新。
 * opts: { rootDir, updateUrl, sources, backupRoot, cacheFile }
 *   - backupRoot 仅测试用，默认 ~/.everything-down/update-backup
 */
export async function applyUpdate(opts) {
  const o = opts || {}
  if (running) return { ok: false, busy: true, message: '正在更新中，请稍候' }
  running = true
  const root = o.rootDir || DEFAULT_ROOT
  const isStandalone = process.env.ED_STANDALONE === '1'
  const fromVersion = pkgVersion(root) || ''
  let tempDir = ''

  try {
    // ---------- 分支 A：Git 仓库
    if (existsSync(join(root, '.git'))) {
      const st = git(root, ['status', '--porcelain'])
      if (!st.ok) return { ok: false, message: '无法读取 git 状态：' + (st.err || '').slice(0, 200) }
      if (st.out) {
        return {
          ok: false, dirty: true,
          message: '检测到插件目录有本地未提交改动，为防止覆盖丢失已取消自动更新。请先提交或备份后再试。'
        }
      }
      const prev = git(root, ['rev-parse', 'HEAD'])
      const prevSha = prev.ok ? prev.out : ''
      const fetch1 = git(root, ['fetch', '--tags', 'origin'])
      if (!fetch1.ok) {
        return { ok: false, message: '拉取远端失败（网络不通？）：' + (fetch1.err || '').slice(0, 200) }
      }
      const pull = git(root, ['pull', '--ff-only'])
      if (!pull.ok) {
        return { ok: false, message: '无法快进合并（本地有分叉或冲突）：' + (pull.err || '').slice(0, 200) }
      }
      const next = git(root, ['rev-parse', 'HEAD'])
      const nextSha = next.ok ? next.out : ''
      let changed = []
      if (prevSha && nextSha && prevSha !== nextSha) {
        const d = git(root, ['diff', '--name-only', prevSha, nextSha])
        changed = d.ok ? d.out.split('\n').map(function (s) { return s.trim() }).filter(Boolean) : []
      }
      const toVersion = pkgVersion(root) || fromVersion
      clearUpdateCache(o.cacheFile)
      const needsRestart = needsRestartFor(changed)
      return {
        ok: true, method: 'git', fromVersion: fromVersion, toVersion: toVersion,
        changed: changed, needsRestart: needsRestart, isStandalone: isStandalone,
        message: changed.length
          ? ('已从 v' + fromVersion + ' 更新到 v' + toVersion + '，改动 ' + changed.length + ' 个文件')
          : ('已是最新版本 v' + toVersion)
      }
    }

    // ---------- 分支 B：压缩包安装
    const info = await checkUpdate({ force: true, rootDir: root, updateUrl: o.updateUrl, sources: o.sources, cacheFile: o.cacheFile })
    if (!info || !info.ok) {
      return { ok: false, message: '检查更新失败：' + ((info && info.error) || '未知原因') }
    }
    if (!info.hasUpdate) return { ok: false, message: '已是最新版本 v' + info.currentVersion }
    if (!info.zipUrl) return { ok: false, message: '没有可用的下载地址' }

    tempDir = join(tmpdir(), 'ed-update-' + Date.now() + '-' + Math.random().toString(16).slice(2, 8))
    ensureDir(tempDir)
    const zipPath = join(tempDir, 'pkg.zip')
    const r = await fetchWithTimeout(info.zipUrl, {}, DOWNLOAD_TIMEOUT_MS)
    if (!r.ok) return { ok: false, message: '下载新版本失败：HTTP ' + r.status }
    const buf = Buffer.from(await r.arrayBuffer())
    writeFileSync(zipPath, buf)

    const extractDir = join(tempDir, 'extract')
    extractZip(zipPath, extractDir)
    const srcRoot = findSourceRoot(extractDir)
    if (!srcRoot) return { ok: false, message: '新版本包里没有找到 package.json，已取消更新' }
    // 防止下到 404 页面 / 坏包把程序覆盖坏
    if (!existsSync(join(srcRoot, 'lib', 'server.js'))) {
      return { ok: false, message: '新版本包里缺少 lib/server.js，已取消更新' }
    }

    const backupRoot = o.backupRoot || join(DATA_DIR, 'update-backup')
    const backupDir = join(backupRoot, (fromVersion || 'unknown') + '-' + Date.now())
    ensureDir(backupDir)

    // 备份现有程序文件
    const existed = []
    for (const item of PROGRAM_ITEMS) {
      const p = join(root, item)
      if (!existsSync(p)) continue
      existed.push(item)
      copyRecursive(p, join(backupDir, item))
    }

    // 覆盖
    const copied = []
    try {
      for (const item of PROGRAM_ITEMS) {
        const src = join(srcRoot, item)
        if (!existsSync(src)) continue
        const dest = join(root, item)
        if (statSync(src).isDirectory()) {
          rmrf(dest)
          ensureDir(dest)
          copyRecursive(src, dest)
        } else {
          copyFileSync(src, dest)
        }
        copied.push(item)
      }
    } catch (e) {
      // 中途失败：从备份还原
      for (const item of existed) {
        const b = join(backupDir, item)
        if (!existsSync(b)) continue
        try {
          const dest = join(root, item)
          if (statSync(b).isDirectory()) { rmrf(dest); copyRecursive(b, dest) }
          else copyFileSync(b, dest)
        } catch (e2) {}
      }
      return {
        ok: false, rolledBack: true,
        message: '覆盖时出错，已自动从备份回滚：' + String((e && e.message) || e).slice(0, 200)
      }
    }

    const toVersion = pkgVersion(root) || info.latestVersion
    clearUpdateCache(o.cacheFile)
    return {
      ok: true, method: 'zip', fromVersion: fromVersion, toVersion: toVersion,
      changed: copied, needsRestart: true, isStandalone: isStandalone,
      backupDir: backupDir,
      message: '已从 v' + fromVersion + ' 更新到 v' + toVersion + '，原文件已备份到 ' + backupDir
    }
  } catch (e) {
    return { ok: false, message: '更新失败：' + String((e && e.message) || e).slice(0, 300) }
  } finally {
    running = false
    if (tempDir) rmrf(tempDir)
  }
}

export { DEFAULT_ROOT as repoRoot, CACHE_FILE as updateCacheFile, DEFAULT_SOURCES as updateSources }
