// send.mjs —— 把 agent 说的话送回手机
//
// 分工：detect.mjs 负责「看」（读屏幕），这里负责「写」（点、灌字、发）。
// 三步都靠 adb；坐标兜底值来自 720×1600 测试机，
//   点输入框 → 广播 base64 灌字 → 点发送
// 不同机型请按屏幕尺寸调整下方 INPUT_TAP / SEND_TAP（或依赖控件树自动查找）。
//
// 两个必须防的坑（2026-11-14 实测）：
//   1. ADB_INPUT_TEXT 会中途失效（广播返回 success 但字不进）——所以只走 ADB_INPUT_B64。
//   2. 发之前必须确认手机**还停在聊天页**：tick 到发送之间可能隔了几分钟，
//      用户切到别的应用了，这时盲点坐标就会点到别的地方去。
//      detect() 的 active + inChat 两个条件都满足才发。

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { detect, appName, ADB, SERIAL } from './detect.mjs'

// 720×1600 测试机上：输入框在未聚焦时
// uiautomator 报的 bounds 会偏到导航栏上（点了会回桌面），所以输入框用截图实测坐标：
const INPUT_TAP = [330, 1480]     // 实测：点进输入框（未聚焦态）
const SEND_TAP = [657, 1436]      // 实测：发送按钮（聚焦后；优先 findSendButton 从树里找）
const TMP = path.join(os.tmpdir(), '_pw-send.xml')
const TMP_CHK = path.join(os.tmpdir(), '_pw-send-chk.xml')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function adb(args, timeout = 20000) {
  return new Promise((resolve) => {
    const serialArgs = SERIAL ? ['-s', SERIAL] : []
    execFile(ADB, [...serialArgs, ...args], { timeout, windowsHide: true }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: String(stdout || ''), err: String(stderr || err?.message || '') })
    })
  })
}

// ── 清洗：把「模型的输出」变成「能发出去的一句话」 ────────────────────────────
// 那个会话里的模型有时不直接说话，而是给建议：「主推：… / 备选：…」，
// 有时套引号、`>` 引用、代码块。这些都不能原样发到手机上。
export function cleanReply(raw) {
  let t = String(raw ?? '').trim()
  if (!t) return ''

  // 代码块整体丢掉（真要发代码也该他自己复制）
  t = t.replace(/```[\s\S]*?```/g, '').trim()

  // 它要是在用「主推/备选」的老格式，真正要发的是「主推」那一段——
  // 前面那些是它说给自己听的（2026-11-14 实测：seq=30 那条第一段是「他这是黏上了」）。
  const allLines = t.split(/\r?\n/)
  const anchorAt = allLines.findIndex((l) => /^\s*(?:主推|推荐|建议)\s*[:：]/.test(l))
  const body = anchorAt >= 0 ? allLines.slice(anchorAt) : allLines

  // 逐行剥掉 markdown 装饰与「主推/推荐/回复：」这类前缀
  const lines = body.map((line) => line
    .replace(/^\s{0,3}(?:>\s*)+/, '')                          // > 引用
    .replace(/^\s{0,3}(?:[-*+]\s+|\d+[.、)]\s+)/, '')          // - * 1. 列表（数字后要有空格，别把 0.3 当编号）
    .replace(/^\s*[*_]{1,3}(.*?)[*_]{1,3}\s*$/, '$1')          // **粗体**
    .replace(/^\s*(?:主推|推荐|建议|回复|答复|拟稿|就这样回)\s*[:：]\s*/, '')
    .trim())

  // 空行分段：取第一段非空的（真正的回复通常就是第一段）
  const blocks = []
  let cur = []
  for (const line of lines) {
    if (line === '') { if (cur.length) { blocks.push(cur); cur = [] } }
    else cur.push(line)
  }
  if (cur.length) blocks.push(cur)
  t = (blocks[0] || []).join('\n').trim()

  // 成对引号/书名号包着的，剥掉外层
  t = t.replace(/^[「『“"'\u2018]\s*/, '').replace(/\s*[」』”"'\u2019]$/, '').trim()

  // 「不回」是约定的沉默信号：太短且含不回，当作不回
  if (/^(不回|不用回|不回啦|不用回了)[。.!！~～\s]*$/.test(t)) return ''

  // 上限兜底：一条短信不该这么长，多半是它又在解释
  if (t.length > 500) t = t.slice(0, 500)

  return t
}

// 部分设备上 uiautomator dump 偶发失败（文件都不生成）——重试 3 次。
async function readUi(tag) {
  for (let i = 0; i < 3; i++) {
    const remote = `/sdcard/_pw_${tag}_${i}.xml`
    const local = path.join(os.tmpdir(), `_pw-${tag}-${i}.xml`)
    try {
      await adb(['shell', 'uiautomator', 'dump', remote])
      try { fs.unlinkSync(local) } catch {}
      await adb(['pull', remote, local])
      if (fs.existsSync(local)) {
        const raw = fs.readFileSync(local, 'utf8')
        if (raw.length > 500) return raw
      }
    } catch {}
    await sleep(400)
  }
  return null
}

async function findInputTap() {
  const raw = await readUi('in')
  if (raw) {
    const re = /<node\b[^>]*>/g
    let m
    while ((m = re.exec(raw))) {
      const node = m[0]
      if (!/class="android\.widget\.EditText"/.test(node)) continue
      const b = node.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/)
      if (!b) continue
      const cy = Math.round((+b[2] + +b[4]) / 2)
      if (cy > 1480) return null    // 键盘收起时的 bounds 会偏到导航栏上，不可信
      return [Math.round((+b[1] + +b[3]) / 2), cy]
    }
  }
  return null
}

async function findSendButton() {
  const raw = await readUi('send')
  if (raw) {
    const re = /<node\b[^>]*>/g
    let m
    while ((m = re.exec(raw))) {
      const node = m[0]
      const text = (node.match(/text="([^"]*)"/) || [])[1] || ''
      const desc = (node.match(/content-desc="([^"]*)"/) || [])[1] || ''
      if (!/^(发送|Send)$/i.test(text.trim()) && !/发送/.test(desc)) continue
      const b = node.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/)
      if (!b) continue
      return [Math.round((+b[1] + +b[3]) / 2), Math.round((+b[2] + +b[4]) / 2)]
    }
  }
  return null
}

// 无障碍中继 App（com.dsh.a11yrelay 0.2）的广播点击入口：
// 触摸探索开着时 input tap 只会挪「朗读焦点」，点不动；
// 用 AccessibilityNodeInfo 的 ACTION_CLICK 直接点控件才稳。
async function relayClick(key, value) {
  const r = await adb(['shell', 'am', 'broadcast', '-a', 'com.dsh.a11yrelay.CMD',
    '-n', 'com.dsh.a11yrelay/.CmdReceiver', '--es', key, value])
  return r.ok
}

async function inputFocused() {
  const raw = await readUi('foc')
  return !!raw && /<node[^>]*class="android\.widget\.EditText"[^>]*focused="true"[^>]*>/.test(raw)
}

function inputText(raw) {
  const m = raw.match(/<node[^>]*class="android\.widget\.EditText"[^>]*>/)
  return m ? ((m[0].match(/text="([^"]*)"/) || [])[1] || '') : ''
}

/**
 * 把一句话发到手机当前所在的聊天里。
 * @returns {{sent:boolean, reason?:string, app?:string, text?:string, tap?:number[], ms?:number}}
 */
export async function sendToPhone(rawText, logger) {
  const started = Date.now()
  const text = cleanReply(rawText)
  if (!text) return { sent: false, reason: 'empty-or-silent' }

  // 门槛一：手机必须还停在微信/QQ 的聊天页，否则一个字都不点
  const st = await detect()
  if (!st.active) return { sent: false, reason: 'not-wechat-or-qq', app: st.app }
  if (!st.inChat) return { sent: false, reason: 'not-in-chat', app: st.app }

  const name = appName(st.app)

  // 先走无障碍中继：广播点输入框（触摸探索下唯一稳的路）
  await relayClick('clickclass', 'android.widget.EditText')
  await sleep(400)
  if (!(await inputFocused())) {
    // 兜底：坐标点击（键盘收起时有效）
    const inTap = (await findInputTap()) || INPUT_TAP
    const tapIn = await adb(['shell', 'input', 'tap', String(inTap[0]), String(inTap[1])])
    if (!tapIn.ok) return { sent: false, reason: `tap-input-failed: ${tapIn.err}` }
    await sleep(400)
    if (!(await inputFocused())) return { sent: false, reason: 'input-not-focused' }
  }

  // 平时默认是机主的华为输入法（他点输入框能弹键盘）；发消息这一刻临时切到 ADBKeyboard 灌字，
  // 发完（无论成败）切回原输入法。
  const imeNow = (await adb(['shell', 'settings', 'get', 'secure', 'default_input_method'])).out.trim()
  const imeSwitched = !!imeNow && !imeNow.includes('adbkeyboard')
  if (imeSwitched) {
    await adb(['shell', 'ime', 'set', 'com.android.adbkeyboard/.AdbIME'])
    await sleep(300)
  }
  let restored = false
  const restoreIme = async () => {
    if (restored || !imeSwitched) return
    restored = true
    await adb(['shell', 'ime', 'set', imeNow])
    await sleep(200)
  }

  try {
    // 清掉框里可能留着的旧字（ADBKeyboard 的 ADB_CLEAR_TEXT），免得跟新句粘在一起
    await adb(['shell', 'am', 'broadcast', '-a', 'ADB_CLEAR_TEXT'])
    await sleep(200)

    const b64 = Buffer.from(text, 'utf8').toString('base64')
    const bc = await adb(['shell', 'am', 'broadcast', '-a', 'ADB_INPUT_B64', '--es', 'msg', b64])
    if (!bc.ok) return { sent: false, reason: `broadcast-failed: ${bc.err}` }
    await sleep(500)

    // 发送 + 验证分开做：dump 偶发失败时别急着判失败，多给几次机会（2026-12-14 实测：
    // 消息已发出但验证 dump 恰好失败，被误报 send-not-verified）。
    const probe = text.split('\n')[0].replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').slice(0, 24)
    let btn = null
    const sentCheck = (raw) => !!raw && !!probe && raw.includes(probe) && !inputText(raw).includes(probe)
    let tapped = false
    for (let attempt = 0; attempt < 2 && !tapped; attempt++) {
      btn = await findSendButton()
      if (btn) {
        await relayClick('clicktext', '发送')
        tapped = true
      } else {
        // 按钮没文字（或 dump 失败）：先确认字在不在框里，在才按兜底坐标点
        const raw1 = await readUi('chk')
        if (sentCheck(raw1)) tapped = true   // 可能上一回已经发出去了（按钮没了）
        else if (raw1 && probe && inputText(raw1).includes(probe)) {
          const tapSend = await adb(['shell', 'input', 'tap', String(SEND_TAP[0]), String(SEND_TAP[1])])
          if (!tapSend.ok) return { sent: false, reason: `tap-send-failed: ${tapSend.err}` }
          tapped = true
        }
        if (!tapped) await sleep(400)
      }
    }
    if (!tapped) return { sent: false, reason: 'input-no-text', app: name, text }

    // 发完自检：必须「聊天里找得到」且「输入框里已经没了」才算真发出去；最多读 6 次
    let sent = false
    for (let i = 0; i < 6 && !sent; i++) {
      await sleep(700)
      const raw = await readUi('chk')
      if (sentCheck(raw)) { sent = true; break }
      // 中继广播点击偶发 ok=false（拿不到根窗口）：框里还有字且「发送」还在 → 再点一次
      if (raw && probe && inputText(raw).includes(probe) && /<node[^>]*text="发送"[^>]*>/.test(raw)) {
        await relayClick('clicktext', '发送')
      }
    }
    if (!sent) {
      logger?.warn?.(`[phone-watch] 点了发送但聊天里没找到这句: ${text.slice(0, 30)}`)
      return { sent: false, reason: 'send-not-verified', app: name, text, tap: btn }
    }

    const ms = Date.now() - started
    logger?.info?.(`[phone-watch] sent ${text.length} chars to ${name}: ${text.slice(0, 40)}… (${ms}ms)`)
    return { sent: true, app: name, text, tap: btn, ms }
  } finally {
    await restoreIme()
  }
}

// ── 从会话记录里取「它最后说的那句话」 ────────────────────────────────────────
// records 是 SessionHistoryRecord[]：API 给的是 { type:'event', event:{...} }，
// 磁盘上存的是扁平的 { type:'assistant/message', ... } —— 两种都认。
export function pickAssistantText(records) {
  const list = Array.isArray(records) ? records : []
  for (let i = list.length - 1; i >= 0; i--) {
    const rec = list[i]
    const ev = rec && rec.type === 'event' ? rec.event : rec
    if (!ev || ev.type !== 'assistant/message') continue
    const content = ev?.data?.message?.content
    if (!Array.isArray(content)) continue
    const text = content.filter((c) => c?.type === 'text').map((c) => c.text || '').join('\n').trim()
    if (text) return text
  }
  return ''
}
