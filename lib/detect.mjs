// detect.mjs —— 手机聊天界面检测（纯代码，不经过模型）
// 用法：node detect.mjs            -> 打印 JSON
//      import { detect, diffTexts } from './detect.mjs'
//
// 为什么不用截图指纹：手机上 uiautomator dump 是正常的（平板才返回空树），
// 直接比文字更快更准，还能顺带拿到消息内容。

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

export const ADB = process.env.PW_ADB || 'adb'
export const SERIAL = process.env.PW_SERIAL || ''
const TMP = path.join(os.tmpdir(), '_pw-watch.xml')

function adb(args, timeout = 20000) {
  return new Promise((resolve) => {
    const serialArgs = SERIAL ? ['-s', SERIAL] : []
    execFile(ADB, [...serialArgs, ...args], { timeout, windowsHide: true }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: String(stdout || ''), err: String(stderr || err?.message || '') })
    })
  })
}

let screenW = 0
let screenH = 0
async function getScreenSize() {
  if (screenH && screenW) return { w: screenW, h: screenH }
  const r = await adb(['shell', 'wm', 'size'])
  const m = r.out.match(/(\d+)x(\d+)/)
  if (m) { screenW = parseInt(m[1], 10); screenH = parseInt(m[2], 10) }
  return { w: screenW || 720, h: screenH || 1600 }
}

// 只留聊天区，并且**只留对方说的话**：
//   · 纵中线落在屏幕 8%~86% 之外 → 标题栏 / 输入栏，丢
//   · 右边界超过屏幕宽 70% → 自己发的气泡，丢
//     判据来自实测：QQ 里自己的消息 bounds 右边界是 623（720 屏 = 86%），
//     对方的是 400（56%），时间戳居中 427（59%）。用**中线**判断会失败，
//     因为 bounds 含头像列，自己那行是从 98 拉到 623 的「跨中」宽框。
function parseTexts(raw, w, h) {
  const out = []
  const TIME_RE = /^(?:今天|昨天|前天|星期[一二三四五六日天]|周[一二三四五六日天])?\s*(?:上午|下午|晚上|凌晨|中午|傍晚)?\s*\d{1,2}:\d{2}$/
  // 底边用聊天输入框（EditText）的顶边当界，别再写死 86%：
  // 实测：一条紧贴输入框的最新消息 midY=1441（约 90.1%）曾被旧的 86% 阈值切掉。
  let inputTop = h * 0.93
  const em = raw.match(/<node\b[^>]*class="android\.widget\.EditText"[^>]*>/)
  const eb = em && em[0].match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/)
  if (eb) inputTop = +eb[2]
  const re = /<node\b[^>]*>/g
  let m
  while ((m = re.exec(raw))) {
    const node = m[0]
    const t = (node.match(/text="([^"]*)"/) || [])[1] || ''
    if (!t) continue
    if (TIME_RE.test(t.trim())) continue    // 微信的时间戳不是消息（2026-12-14 误报「晚上10:26」）
    const b = node.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/)
    if (b) {
      const midY = (+b[2] + +b[4]) / 2
      if (midY < h * 0.08 || midY >= inputTop) continue
      const x1 = +b[1]
      const x2 = +b[3]
      // 自己发的气泡靠右停，对方发的靠左停；长消息的对方气泡右缘也会超过屏宽 70%，
      // 不能只看 x2。比较“离左边近还是离右边近”：右边距更小 = 自己发的。
      if (w && (w - x2) < x1) continue
    }
    out.push(t)
  }
  return out
}

export async function detect() {
  const act = await adb(['shell', 'dumpsys', 'activity', 'activities'])
  const m = act.out.match(/mResumedActivity[^\n]*?([a-zA-Z0-9_.]+)\/([a-zA-Z0-9_.$]+)/)
  const app = m ? m[1] : ''
  if (!/com\.tencent\.(mm|mobileqq)/.test(app)) {
    return { active: false, app, texts: [] }
  }
  const { w, h } = await getScreenSize()
  let raw = ''
  for (let i = 0; i < 3 && !raw; i++) {
    await adb(['shell', 'uiautomator', 'dump', '/sdcard/_pw.xml'])
    try { fs.unlinkSync(TMP) } catch {}
    await adb(['pull', '/sdcard/_pw.xml', TMP])
    if (fs.existsSync(TMP)) {
      const s = fs.readFileSync(TMP, 'utf8')
      if (s.length > 500) raw = s
    }
    if (!raw) await new Promise((r) => setTimeout(r, 400))
  }
  if (!raw) return { active: true, app, texts: [] }
  // 微信的聊天页和会话列表页 activity 都叫 LauncherUI，没法靠名字区分；
  // 但聊天页底部一定有输入框（EditText），列表页没有 —— 用它当判据。
  const inChat = /class="android\.widget\.EditText"/.test(raw)
  return { active: true, app, inChat, texts: parseTexts(raw, w, h) }
}

// 聊天列表会滚动：新消息把顶部挤走，所以用「上一次的末尾」当锚点。
//
// ⚠️ 2026-11-14 栽过一次：只拿**最后一条文字**当锚点，遇到重复内容就瞎。
// 实测：同一个人先后发了两遍相同的短句，锚点从后往前一找，匹配到的是新那条，
// 直接判定 same，消息一声不吭地吞了。
//
// 现在改成「取最长的后缀（最多 4 条）去匹配」：后缀越长越不容易撞车
// （时间戳「下午4:22」是唯一的），所以先试 4 条，不行再退到 3、2、1。
//
// 匹配位置一律取**最靠前**的那个：宁可多报一两条（重复叫醒一次、话重复发一句），
// 也不能漏——漏掉的那条他永远不知道，而多报只是吵一下。
export function diffTexts(prev, cur) {
  if (!prev || prev.length === 0) return { mode: 'full', added: cur }
  const maxK = Math.min(prev.length, 4)
  for (let k = maxK; k >= 1; k--) {
    const suffix = prev.slice(prev.length - k)
    for (let i = 0; i <= cur.length - k; i++) {
      let ok = true
      for (let j = 0; j < k; j++) {
        if (cur[i + j] !== suffix[j]) { ok = false; break }
      }
      if (!ok) continue
      const added = cur.slice(i + k)
      return { mode: added.length ? 'append' : 'same', added }
    }
  }
  return { mode: 'full', added: cur }
}

export function appName(pkg) {
  if (pkg.includes('com.tencent.mm')) return '微信'
  if (pkg.includes('com.tencent.mobileqq')) return 'QQ'
  return pkg
}

if (process.argv[1] && process.argv[1].endsWith('detect.mjs')) {
  const r = await detect()
  console.log(JSON.stringify({ ...r, name: appName(r.app) }, null, 2))
}
