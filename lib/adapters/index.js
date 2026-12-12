/**
 * 平台适配器能力清单（单一事实源）
 *
 * 这里只描述「每个平台能干什么、要什么条件」，不实现抓取。
 * 真正的抓取逻辑全在 lib/engine.js（platformOf / sniff / listAuthor / galleryOne / shopOne）。
 *
 * 为什么单独放一份清单：
 *   - CLI 的 doctor、MCP 的 ed_health 需要按平台解释"为什么抓不到、该干什么"
 *   - 贡献者要知道每个平台走的是哪条引擎，不用翻 1600 行的 engine.js
 *   - 新增平台时只改这一处 + engine 里对应的抓取函数，界面和工具自动跟上
 *
 * 红线：本文件不得被 engine.js 依赖（避免循环依赖），也不要在此实现任何网络请求。
 */

/**
 * 引擎说明（与 lib/engine.js 实际实现严格对应）：
 *   cdp-sniff  = 常驻 Chrome + CDP 嗅探页面真实播放地址（音视频分离流要 ffmpeg 合并）
 *   yt-dlp     = 调本机 yt-dlp 二进制解析下载（境外站点需能连外网）
 *   cdp-shop   = 无头 Chrome 打开商品页，抓图床原图与商品视频直链
 */
export const ENGINE_LABELS = {
  'cdp-sniff': '浏览器嗅探（CDP）',
  'yt-dlp': 'yt-dlp 解析',
  'cdp-shop': '商品页抓取（CDP）'
}

/**
 * 分类说明：
 *   video    单条视频下载
 *   gallery  图文/图集多图保存
 *   author   作者主页批量列出与下载
 *   shop     电商商品图与原视频
 */
export const ADAPTERS = [
  {
    id: 'douyin',
    name: '抖音',
    categories: ['video', 'gallery', 'author'],
    domains: ['douyin.com', 'iesdouyin.com', 'v.douyin.com'],
    needsLogin: true,
    needsProxy: false,
    engine: 'cdp-sniff',
    notes: '必须登录（未登录会被 Please wait... 验证页挡住），登录态存在 ~/.everything-down/chrome。音视频是分离的两条流，下载后自动合并；作者主页只能截包不能直接请求接口（会被 ArgusSecurityPlugin 拦 403）。'
  },
  {
    id: 'kuaishou',
    name: '快手',
    categories: ['video', 'gallery'],
    domains: ['kuaishou.com', 'gifshow.com', 'chenzhongtech.com', 'v.kuaishou.com'],
    needsLogin: false,
    needsProxy: false,
    engine: 'cdp-sniff',
    notes: '必须用移动端 UA（桌面版详情页只播推荐流，不播目标视频）；标题只能从分享文案里取。图集的图片是懒加载，必须滚动到底。'
  },
  {
    id: 'xhs',
    name: '小红书',
    categories: ['video', 'gallery'],
    domains: ['xiaohongshu.com', 'xhslink.com'],
    needsLogin: false,
    needsProxy: false,
    engine: 'cdp-sniff',
    notes: '图片直链必须带 Referer: https://www.xiaohongshu.com/ 才给，否则 403。图集数据从页面 __INITIAL_STATE__ 读最准。'
  },
  {
    id: 'bilibili',
    name: 'B站',
    categories: ['video'],
    domains: ['bilibili.com', 'b23.tv'],
    needsLogin: false,
    needsProxy: false,
    engine: 'cdp-sniff',
    notes: '不走 yt-dlp（解析新版页面必失败，白等 7 秒）。嗅探 DASH 双轨合并，未登录最高 480P。'
  },
  {
    id: 'weibo',
    name: '微博',
    categories: ['video'],
    domains: ['weibo.com', 'weibo.cn'],
    needsLogin: false,
    needsProxy: false,
    engine: 'yt-dlp',
    notes: '公开视频可直下；私密/会员内容需要登录态，暂不支持。'
  },
  {
    id: 'xigua',
    name: '西瓜视频',
    categories: ['video'],
    domains: ['ixigua.com'],
    needsLogin: false,
    needsProxy: false,
    engine: 'cdp-sniff',
    notes: '抓取逻辑与抖音同源；抖音短链里如果实际是西瓜内容，按标题改判平台。'
  },
  {
    id: 'youtube',
    name: 'YouTube',
    categories: ['video'],
    domains: ['youtube.com', 'youtu.be'],
    needsLogin: false,
    needsProxy: true,
    engine: 'yt-dlp',
    notes: '必须能连境外网络（开代理或全局 VPN）。支持画质选择（最好/1080P/720P/480P）。'
  },
  {
    id: 'tiktok',
    name: 'TikTok',
    categories: ['video'],
    domains: ['tiktok.com'],
    needsLogin: false,
    needsProxy: true,
    engine: 'yt-dlp',
    notes: '三件事必须一起做：yt-dlp 加 --impersonate chrome（需本机 Python 装了 curl_cffi）、设置里填代理（或全局 VPN）、格式优先 h264（1080P 常是 h265，很多播放器不认）。CDN 校验 TLS 指纹，Node 转发一律 403，所以不做在线预览。'
  },
  {
    id: 'x',
    name: 'X（推特）',
    categories: ['video'],
    domains: ['x.com', 'twitter.com'],
    needsLogin: false,
    needsProxy: true,
    engine: 'yt-dlp',
    notes: '公开视频可下；需连境外网络。私密账号内容需要登录态，暂不支持。'
  },
  {
    id: 'instagram',
    name: 'Instagram',
    categories: ['video'],
    domains: ['instagram.com'],
    needsLogin: false,
    needsProxy: true,
    engine: 'yt-dlp',
    notes: '公开 Reels/帖文可下；需连境外网络。私密账号需登录，暂不支持。'
  },
  {
    id: 'facebook',
    name: 'Facebook',
    categories: ['video'],
    domains: ['facebook.com', 'fb.watch'],
    needsLogin: false,
    needsProxy: true,
    engine: 'yt-dlp',
    notes: '公开视频可下；需连境外网络。私密内容需登录，暂不支持。'
  },
  {
    id: 'jd',
    name: '京东',
    categories: ['shop'],
    domains: ['jd.com', '3.cn', '360buyimg.com', 'jingxi.com'],
    needsLogin: false,
    needsProxy: false,
    engine: 'cdp-shop',
    notes: '不用登录，商品图和商品视频都能抓。视频直链藏在跳转后地址的 playInfo 参数里；短链 3.cn 会自动跳转。'
  },
  {
    id: 'taobao',
    name: '淘宝 / 天猫',
    categories: ['shop'],
    domains: ['taobao.com', 'tmall.com', 'tb.cn', 'alicdn.com'],
    needsLogin: true,
    needsProxy: false,
    engine: 'cdp-shop',
    notes: '要扫码登录一次（手机上必须点「确认登录」，否则只写入半截 cookie）。电脑挂境外 VPN 时扫码会被判异地登录、手机端被踢，先关 VPN。商品图能抓全（自动去缩略图后缀还原原图），商品视频多半抓不到——淘宝会把后台浏览器判为「访问异常」并降级页面。'
  },
  {
    id: 'pdd',
    name: '拼多多',
    categories: ['shop'],
    domains: ['yangkeduo.com', 'pinduoduo.com', 'pddpic.com'],
    needsLogin: true,
    needsProxy: false,
    engine: 'cdp-shop',
    notes: '要扫码登录一次。商品图能抓（去掉 imageMogr2 缩放参数还原原图），商品视频看该商品本身有没有。'
  }
]

/** 按 id 取适配器，找不到返回 null */
export function getAdapter(id) {
  const key = String(id || '').trim().toLowerCase()
  if (!key) return null
  return ADAPTERS.find(function (a) { return a.id === key }) || null
}

/** 按分类筛选（video / gallery / author / shop），不传则返回全部 */
export function listAdapters(category) {
  if (!category) return ADAPTERS.slice()
  const key = String(category).trim().toLowerCase()
  return ADAPTERS.filter(function (a) { return (a.categories || []).indexOf(key) >= 0 })
}

/**
 * 从链接识别平台 id。与 engine.js 的 platformOf 保持一致的判定顺序，
 * 额外补上电商三家和 shop 专用域名。
 * 认不出返回 'other'（与 platformOf 的行为一致，调用方不用另写分支）。
 */
export function detectPlatformByUrl(url) {
  const u = String(url || '').toLowerCase()
  if (!u) return 'other'
  if (/ixigua\.com/.test(u)) return 'xigua'
  if (/douyin\.com|iesdouyin/.test(u)) return 'douyin'
  if (/kuaishou\.com|gifshow\.com|chenzhongtech/.test(u)) return 'kuaishou'
  if (/xiaohongshu\.com|xhslink/.test(u)) return 'xhs'
  if (/bilibili\.com|b23\.tv/.test(u)) return 'bilibili'
  if (/weibo\.(com|cn)/.test(u)) return 'weibo'
  if (/youtube\.com|youtu\.be/.test(u)) return 'youtube'
  if (/tiktok\.com/.test(u)) return 'tiktok'
  if (/x\.com|twitter\.com/.test(u)) return 'x'
  if (/instagram\.com/.test(u)) return 'instagram'
  if (/facebook\.com|fb\.watch/.test(u)) return 'facebook'
  if (/jd\.com|3\.cn|360buy|jingxi/.test(u)) return 'jd'
  if (/taobao|tmall|tb\.cn/.test(u)) return 'taobao'
  if (/yangkeduo|pinduoduo|pdd/.test(u)) return 'pdd'
  return 'other'
}

/** 该平台能不能做图文（图集）保存 */
export function supportsGallery(id) {
  const a = getAdapter(id)
  return !!a && a.categories.indexOf('gallery') >= 0
}

/** 该平台能不能列出作者主页 */
export function supportsAuthor(id) {
  const a = getAdapter(id)
  return !!a && a.categories.indexOf('author') >= 0
}

/** 该平台是不是电商商品（走网购流程） */
export function isShopPlatform(id) {
  const a = getAdapter(id)
  return !!a && a.categories.indexOf('shop') >= 0
}
