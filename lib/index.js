// index.js —— dsh-phone-watch 插件入口
//
// 设计照抄 dsh-bili-whale 的 dmTick：**判断走代码（不花 token），命中才叫醒 agent（花钱）**。
// 每 30 秒跑一次 detect，画面文字有新增 → sessionController.prompt 把内容塞进会话。
//
// 配置（环境变量，可选）：
//   PW_SESSION  要叫醒的会话 id（当 PW_CHAT_SESSION 设为空时使用）
//   PW_INTERVAL 轮询间隔毫秒（默认 15000）
//   PW_CHAT_SESSION / PW_CHAT_TITLE / PW_CHAT_CWD 手机聊天专用会话配置
//   PW_ADB / PW_SERIAL 见 detect.mjs

import { detect, diffTexts, appName } from './detect.mjs'
import { sendToPhone, pickAssistantText } from './send.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const SESSION_ID = process.env.PW_SESSION || ''
const INTERVAL_MS = Number(process.env.PW_INTERVAL || 15000)
const COOLDOWN_MS = Number(process.env.PW_COOLDOWN || 15000)

// 手机聊天专用会话，跟工作台那个窗口分开。
// PW_CHAT_SESSION 留空 = 仍投到 PW_SESSION（兼容旧行为）。
const CHAT_SESSION = process.env.PW_CHAT_SESSION ?? 'phone-watch-chat'
const CHAT_TITLE = process.env.PW_CHAT_TITLE || '手机聊天'
const CHAT_CWD = process.env.PW_CHAT_CWD || process.cwd()
const TARGET_SESSION = CHAT_SESSION || SESSION_ID

// 每 MAX_PER_SESSION 条就换一个新会话（phone-watch-chat → -2 → -3 …），
// 免得单个会话上下文一直涨。计数器落盘，重启不归零。
const MAX_PER_SESSION = Number(process.env.PW_MAX_PER_SESSION || 200)
// 等那个会话说完话的上限。deepseek-flash 说一句通常十几秒，留三分钟余量。
const WAIT_MS = Number(process.env.PW_WAIT_MS || 180000)
const STATE_FILE = path.join(os.homedir(), '.dsh', 'phone-watch-state.json')
// 日志必须落盘：插件跑在宿主进程里，console 看不到，
// 一出问题就只能靠猜（2026-11-14 猜了四分钟，最后发现是 wait 立刻返回空）。
const LOG_FILE = path.join(os.homedir(), '.dsh', 'phone-watch.log')

function log(level, msg) {
  const line = `[${new Date().toISOString()}] ${level} ${msg}\n`
  try { fs.appendFileSync(LOG_FILE, line, 'utf8') } catch {}
  if (level === 'ERROR' || level === 'WARN') console.error('[phone-watch]', msg)
  else console.log('[phone-watch]', msg)
}
const logInfo = (m) => log('INFO', m)
const logWarn = (m) => log('WARN', m)
const logError = (m) => log('ERROR', m)

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) } catch { return {} }
}
function writeState(s) {
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2) + '\n', 'utf8') } catch {}
}

// 新会话是 create 出来的，不会自动注入工作区的 AGENTS.md 人设，
// 所以每条消息自带一小段通用身份；可用 PW_PERSONA 覆盖。
const PERSONA = process.env.PW_PERSONA || [
  '你是运行在 DSH 里的 AI 伙伴。',
  '说话方式：先说人话、短、不列选项、不用客服腔（不说「好的收到」）、敢下判断。',
  '',
  '手机上来消息了。你要做的只有一件事：判断要不要回。',
  '· 要回：只写那一句要发到手机上的话。不加引号，不写「主推」「备选」，不解释，不给多个版本。',
  '· 不回：只写两个字「不回」。',
  '你写的第一段会被原样发到手机上——所以别写给自己看的分析。',
].join('\n')

export default {
  name: 'dsh-phone-watch',
  inject: ['sessionController'],

  apply(ctx) {
    let prev = []
    let busy = false
    let lastPromptAt = 0
    let ticks = 0
    let hits = 0
    // cooldown 期间攒着没叫醒的内容：不能直接丢，否则比对基线已经前进、
    // 那几条消息就永远看不到了（2026-11-14 踩到：连发四条只数到三条）。
    let pending = []
    // 第一次 detect 只用来建基线：那时 prev 是空的，diff 必然判 full，
    // 会把整屏历史当成「新消息」全报一遍（2026-11-14 实测踩到）。
    let primed = false

    // ── 发送队列：「说话」和「送信」分开 ──────────────────────────────────
    // agent 在会话里说完话之后，由这里把话取出来发到手机上。
    // 串行跑：一台手机只有一个窗口，并发发会互相踩（而且 tick 不该被它卡住）。
    const outbox = []
    let draining = false

    const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms))

    async function waitForAssistantText(sid, afterSeq) {
      // ① prompt 返回 ≠ agent 已开跑。会话此刻可能还是 idle，wait() 会**立刻**返回 idle
      //    并且 records 为空——2026-11-14 就是这么栽的：四分钟毫无动静，
      //    其实它第一秒就退出了，日志里只有一句「没有正文可发」。先等 running 出现。
      let sawRunning = false
      for (let i = 0; i < 25; i++) {
        try {
          const st = await ctx.sessionController.state({ sessionId: sid }, new AbortController().signal)
          if (st?.running) { sawRunning = true; break }
        } catch (e) {
          logWarn(`state probe failed: ${e?.message || e}`)
        }
        await sleepMs(200)
      }
      logInfo(`wait start: sid=${sid} afterSeq=${afterSeq} sawRunning=${sawRunning}`)

      // ② 再 wait 到静止。拿不到正文就短等重试（模型有时先只出 reasoning）。
      for (let attempt = 1; attempt <= 4; attempt++) {
        let w = null
        try {
          w = await ctx.sessionController.wait({
            sessionId: sid,
            timeoutMs: WAIT_MS,
            afterSeq,
            maxMessages: 30,
          }, new AbortController().signal)
        } catch (e) {
          logWarn(`wait failed (attempt ${attempt}): ${e?.message || e}`)
          await sleepMs(800)
          continue
        }
        const records = w?.output?.records || []
        const text = pickAssistantText(records)
        logInfo(`wait#${attempt} reason=${w?.reason} records=${records.length} textLen=${text.length}`)
        if (text) return text
        if (w?.reason === 'timeout') break
        await sleepMs(1000)
      }
      return ''
    }

    async function runSendJob(job) {
      logInfo(`send job start: sid=${job.sid} afterSeq=${job.afterSeq}`)
      const text = await waitForAssistantText(job.sid, job.afterSeq)
      if (!text) {
        logWarn(`${job.sid} 没有正文可发（只在 reasoning 里想／还没说完／没被叫起来）`)
        return
      }
      logInfo(`reply to send: ${JSON.stringify(text.slice(0, 80))}`)

      let r
      try {
        r = await sendToPhone(text, { info: logInfo, warn: logWarn })
      } catch (e) {
        logError(`sendToPhone threw: ${e?.message || e}`)
        return
      }
      logInfo(`send result: ${JSON.stringify({ sent: r.sent, reason: r.reason, app: r.app, ms: r.ms })}`)
      if (!r.sent && r.reason && r.reason !== 'empty-or-silent') {
        logError(`没发出去: ${r.reason} (text=${text.slice(0, 60)})`)
      }
    }

    async function drainOutbox() {
      if (draining) return
      draining = true
      try {
        while (outbox.length) {
          const job = outbox.shift()
          try {
            await runSendJob(job)
          } catch (e) {
            console.error('[phone-watch] send job failed:', e?.message || e)
          }
        }
      } finally {
        draining = false
      }
    }

    logInfo(`start: target=${TARGET_SESSION} interval=${INTERVAL_MS}ms log=${LOG_FILE}`)

    // 建一个专用会话并改名（手机聊天独立窗口，不跟工作台混）
    // 每 MAX_PER_SESSION 条消息换一个新的：phone-watch-chat → -2 → -3 …
    const st0 = readState()
    let chatIndex = Math.max(1, Number(st0.chatIndex) || 1)
    let msgCount = Math.max(0, Number(st0.msgCount) || 0)
    let chatReady = false

    const sessionIdFor = (idx) => (idx <= 1 ? CHAT_SESSION : `${CHAT_SESSION}-${idx}`)

    async function ensureChatSession() {
      if (chatReady) return
      const sid = sessionIdFor(chatIndex)
      try {
        await ctx.sessionController.create({ sessionId: sid, cwd: CHAT_CWD })
      } catch {
        // 已存在就忽略
      }
      try {
        await ctx.sessionController.rename({ sessionId: sid, title: CHAT_TITLE })
      } catch (e) {
        logWarn(`[phone-watch] rename failed: ${e?.message || e}`)
      }
      chatReady = true
      logInfo(`[phone-watch] chat session ready: ${sid} (${CHAT_TITLE})`)
    }

    // 只在「状态变了」的时候记一行，免得一天几千行把日志灌满
    let lastStateKey = ''
    function noteState(key, msg) {
      if (key === lastStateKey) return
      lastStateKey = key
      logInfo(msg)
    }

    async function tick() {
      if (busy) return
      busy = true
      ticks += 1
      try {
        const r = await detect()
        if (!r.active) {
          noteState(`away:${r.app || '?'}`, `skip: 前台不是微信/QQ (${r.app || '未知'})`)
          prev = []
          primed = false
          return
        }
        if (!r.inChat) {
          noteState(`list:${r.app}`, `skip: 在 ${appName(r.app)} 列表页，没进聊天`)
          prev = []
          primed = false
          return
        }
        noteState(`chat:${r.app}`, `watching ${appName(r.app)}, ${r.texts.length} nodes`)

        const d = diffTexts(prev, r.texts)
        prev = r.texts

        // 第一轮只建基线，不叫醒
        if (!primed) {
          primed = true
          logInfo(`baseline: ${r.texts.length} nodes (${appName(r.app)})`)
          return
        }

        if (d.mode !== 'same' && d.added.length > 0) {
          logInfo(`new ${d.mode}: +${d.added.length} -> ${JSON.stringify(d.added.slice(-3).join(' | ').slice(0, 120))}`)
          pending.push(...d.added)
        }

        // 攒着的消息在冷却结束后必须自己发出去：
        // 以前这里先判「本轮没新消息就 return」，导致冷却期里的单条消息一直卡在 pending。
        if (pending.length === 0) return

        const now = Date.now()
        if (now - lastPromptAt < COOLDOWN_MS) {
          // 还在冷却期：先攒着，下一轮冷却过了就发，别丢
          return
        }
        lastPromptAt = now
        hits += 1

        const name = appName(r.app)
        const body = pending.join('\n')
        pending = []

        // 到量就翻页：换下一个会话，计数器归零
        if (msgCount >= MAX_PER_SESSION) {
          chatIndex += 1
          msgCount = 0
          chatReady = false
          logInfo(`[phone-watch] rotate -> ${sessionIdFor(chatIndex)} (after ${MAX_PER_SESSION} msgs)`)
        }
        await ensureChatSession()
        const sid = sessionIdFor(chatIndex)

        // 投递前先记下游标：发送时只看这之后的事件，不会把上一轮的话再发一遍。
        let afterSeq = 0
        try {
          const st1 = await ctx.sessionController.state(
            { sessionId: sid },
            new AbortController().signal,
          )
          afterSeq = Number(st1?.cursor) || 0
        } catch (e) {
          logWarn(`[phone-watch] state before prompt failed: ${e?.message || e}`)
        }

        await ctx.sessionController.prompt({
          requestId: `phone-watch-${now}`,
          sessionId: sid,
          mode: 'queue',
          content: [{
            type: 'text',
            text: [
              PERSONA,
              '',
              `【${name} 新消息】`,
              body,
            ].join('\n'),
          }],
        }, new AbortController().signal)

        msgCount += 1
        writeState({ chatIndex, msgCount, updatedAt: new Date().toISOString() })

        // 丢进发送队列，不 await：tick 继续盯新消息，送信在后面慢慢来
        outbox.push({ sid, afterSeq, at: now })
        void drainOutbox()
      } catch (e) {
        // 出错必须进文件日志——这里是最后一个盲点：用 console.error 谁看得见
        logError(`tick failed (tick #${ticks}): ${e?.stack || e?.message || e}`)
      } finally {
        busy = false
      }
    }

    const timer = setInterval(tick, INTERVAL_MS)
    if (typeof timer.unref === 'function') timer.unref()

    // 每秒记一次心跳没必要；留着给以后调试用
    ctx.on?.('dispose', () => {
      clearInterval(timer)
      console.log(`[phone-watch] disposed after ${ticks} ticks / ${hits} hits`)
    })
  },
}
