import { spawn } from 'node:child_process'

const PLUGIN_NAME = 'speaker-hail'
const TOOL_NAME = 'call_user'

const DEFAULTS = {
  voice: 'auto',
  rate: -1,
  volume: 100,
  repeat: 1,
  chime: true,
  maxChars: 400,
  // ⚠️ 2026-11-18 加：用来实现「一直喊到你回应」。
  // rounds = 一共喊几轮；intervalSeconds = 两轮之间停多久。
  rounds: 3,
  intervalSeconds: 3,
}

function toInt(value, fallback, min, max) {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(parsed)))
}

function readConfig(config) {
  const raw = config && typeof config === 'object' ? config : {}
  const voice = typeof raw.voice === 'string' && raw.voice.trim() !== '' ? raw.voice.trim() : DEFAULTS.voice
  return {
    voice,
    rate: toInt(raw.rate, DEFAULTS.rate, -10, 10),
    volume: toInt(raw.volume, DEFAULTS.volume, 0, 100),
    repeat: toInt(raw.repeat, DEFAULTS.repeat, 1, 5),
    chime: raw.chime !== false,
    maxChars: toInt(raw.maxChars, DEFAULTS.maxChars, 20, 2000),
    rounds: toInt(raw.rounds, DEFAULTS.rounds, 1, 9999),
    intervalSeconds: toInt(raw.intervalSeconds, DEFAULTS.intervalSeconds, 3, 300),
    shellPath: typeof raw.shellPath === 'string' ? raw.shellPath.trim() : '',
  }
}

/** Quote one value as a PowerShell single-quoted literal. */
function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

function buildScript({ textBase64, voice, rate, volume, repeat, chime }) {
  const lines = [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.Speech',
    `$text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(${psQuote(textBase64)}))`,
    '$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer',
    '$selectedVoice = "system-default"',
  ]

  // SpeechSynthesizer.Voice.VoiceInfo.Name reads back empty on this Windows build, so the label
  // comes from the voice actually selected here rather than from the synthesizer afterwards.
  if (voice.toLowerCase() === 'auto') {
    lines.push(
      'try {',
      '  $zh = $synth.GetInstalledVoices() | Where-Object { $_.Enabled -and $_.VoiceInfo.Culture.TwoLetterISOLanguageName -eq "zh" } | Select-Object -First 1',
      '  if ($zh) { $synth.SelectVoice($zh.VoiceInfo.Name); $selectedVoice = $zh.VoiceInfo.Name }',
      '} catch { }',
    )
  } else {
    lines.push(
      `$requested = ${psQuote(voice)}`,
      'try { $synth.SelectVoice($requested); $selectedVoice = $requested } catch { }',
    )
  }

  lines.push(
    `$synth.Rate = ${rate}`,
    `$synth.Volume = ${volume}`,
    '[Console]::Out.WriteLine("VOICE=" + $selectedVoice)',
  )

  if (chime) {
    lines.push(
      'try { [System.Media.SystemSounds]::Asterisk.Play() } catch { }',
      'Start-Sleep -Milliseconds 450',
    )
  }

  lines.push(`for ($i = 0; $i -lt ${repeat}; $i++) { $synth.Speak($text) }`, '$synth.Dispose()', '[Console]::Out.WriteLine("DONE")')

  return lines.join('\n')
}

function tail(text, limit = 700) {
  const trimmed = String(text ?? '').trim()
  return trimmed.length > limit ? `…${trimmed.slice(-limit)}` : trimmed
}

function runPowerShell(script, executable, signal, onChild) {
  return new Promise((resolve, reject) => {
    // UTF-16LE + base64 keeps Chinese text and quotes out of the command line entirely.
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    const argv = ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded]

    let child
    try {
      child = spawn(executable, argv, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      reject(error)
      return
    }

    let stdout = ''
    let stderr = ''
    // ⚠️ 2026-11-18：把 child 交给调用方，让它能从外部 kill。
    // stop_hailing 就是靠这个把后台那串喊话掐断的。
    if (onChild) onChild(child)

    let settled = false

    const stop = () => {
      if (settled) return
      settled = true
      try {
        child.kill()
      } catch {
        // the process may already be gone
      }
    }

    if (signal) {
      if (signal.aborted) stop()
      else signal.addEventListener('abort', stop, { once: true })
    }

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 8000) stderr += chunk
    })

    child.on('error', (error) => {
      if (settled) return
      settled = true
      if (signal) signal.removeEventListener('abort', stop)
      error.speakerExecutable = executable
      reject(error)
    })

    child.on('close', (code) => {
      if (settled) return
      settled = true
      if (signal) signal.removeEventListener('abort', stop)
      if (signal?.aborted) {
        reject(new Error('speaker: utterance was interrupted'))
        return
      }
      if (code === 0) {
        resolve({ stdout, stderr })
        return
      }
      const detail = stderr.trim() || stdout.trim()
      reject(new Error(`speaker: PowerShell exited with code ${code}${detail ? ` — ${tail(detail)}` : ''}`))
    })
  })
}

/**
 * 等待 ms 毫秒，可被 exec.signal 打断。
 *
 * ⚠️ 不能写 `await new Promise(r => setTimeout(r, ms))` —— 那样中止信号来了
 * 也得干等完这一轮，用户点「停止」要 30 秒后才生效。
 */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('speaker: aborted'))
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      reject(new Error('speaker: aborted'))
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

/**
 * 当前正在跑的那串喊话（后台那部分）。
 *
 * ⚠️ 只能有一个：新的 call_user 会先把旧的掐断。
 * 否则两个声音叠在一起，用户听不清。
 */
let activeHail = null

/**
 * 把当前喊话掐断；没有就返回 null。
 *
 * 停不了的情况也不报错 —— 进程可能已经自己结束了，
 * 那时 kill 会抛 ESRCH，对用户来说没任何意义。
 */
function stopActiveHail() {
  if (!activeHail) return null
  const hail = activeHail
  activeHail = null
  hail.cancelled = true
  if (hail.timer) clearTimeout(hail.timer)
  try { hail.child?.kill() } catch { /* 进程已经没了 */ }
  return hailSummary(hail)
}

function hailSummary(hail) {
  return {
    message: hail.message,
    roundsSpoken: hail.spokenRounds,
    roundsPlanned: hail.rounds,
    elapsedMs: Date.now() - hail.startedAt,
  }
}

async function speak({ message, repeat, config, signal, onChild }) {
  const script = buildScript({
    textBase64: Buffer.from(message, 'utf8').toString('base64'),
    voice: config.voice,
    rate: config.rate,
    volume: config.volume,
    repeat,
    chime: config.chime,
  })

  const candidates = config.shellPath ? [config.shellPath] : ['powershell.exe', 'pwsh.exe', 'pwsh']
  let lastError = null

  for (const executable of candidates) {
    try {
      return await runPowerShell(script, executable, signal, onChild)
    } catch (error) {
      lastError = error
      const missing = error && (error.code === 'ENOENT' || /ENOENT/.test(String(error.message)))
      if (!missing) throw error
    }
  }

  throw lastError ?? new Error('speaker: no PowerShell executable is available')
}

// ⚠️ 2026-11-18 补：Cordis 不允许访问未在 inject 里声明的服务。
// 原文件直接用了 `ctx.tools.register(...)` 却没有这一行，启动时报
//   Error: cannot get property "tools" without inject
// 于是插件状态停在「启动失败」，call_user 工具根本没注册进来。
export const inject = ['tools']

export function apply(ctx, config) {
  const settings = readConfig(config)

  const description =
    'Speak a short message aloud through this computer\'s speakers so the user hears it away from the screen — ' +
    'for example when a long task they started has finished, when you are blocked waiting on their answer, or when something they should know about just happened. ' +
    'Ordinary answers belong in chat; use this only when the words must be heard. ' +
    'Write plain spoken sentences in the user\'s language, without Markdown, links, or code, because they are read by text-to-speech. ' +
    'Returns only after the last repetition has finished playing.'

  const definition = {
    name: TOOL_NAME,
    description,
    // ⚠️ 2026-12-21：parameters 必须是标准 JSON Schema（type / properties / required 数组）。
    // 原来把字段直接摊在 parameters 下、把 required 写成属性里的布尔值 —— DeepSeek 能容忍，
    // 但 Gemini（AI Studio）的 function declaration 会直接 400 "Request contains an invalid argument"。
    parameters: {
      type: 'object',
      properties: {
        message: {
          type: 'string',
          description:
            `What to say out loud, in the user's language: one or two short sentences (at most ${settings.maxChars} characters) phrased the way you would call them across a room.`,
        },
        repeat: {
          type: 'integer',
          description:
            `How many times to repeat the phrase (1-5). Default ${settings.repeat}; use 2-3 when the user may be in another room.`,
        },
        rounds: {
          type: 'integer',
          description:
            `How many rounds to hail (1-9999). Default ${settings.rounds}. Each round speaks the phrase, then waits intervalSeconds. Use 1 for a single call; 3-8 when the user is likely away from the screen.`,
        },
        intervalSeconds: {
          type: 'integer',
          description:
            `Seconds to wait between rounds (3-300). Default ${settings.intervalSeconds}. 25-40 suits a room-scale hail; keep it under a minute so it still sounds like calling, not an alarm.`,
        },
      },
      required: ['message'],
    },
    output: {
      // ⚠️ 2026-11-18：DSH 的 output.schema 是**标准 JSON Schema**，
      // 不认属性里的 `required: true`（会报
      // `required is not supported on type "string"`，整个插件启动失败）。
      // 必填项得写成对象级的 required 数组。
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          spoken: { type: 'string' },
          repeats: { type: 'integer' },
          rounds: { type: 'integer' },
          spokenRounds: { type: 'integer' },
          hailing: { type: 'boolean' },
          volume: { type: 'integer' },
          voice: { type: 'string' },
          durationMs: { type: 'integer' },
        },
        required: [
          'spoken', 'repeats', 'rounds', 'spokenRounds',
          'hailing', 'volume', 'voice', 'durationMs',
        ],
      },
      render: (_args, value) => [
        {
          type: 'text',
          text: `喇叭已念出「${value.spoken}」（${value.repeats} 遍，语音 ${value.voice}，音量 ${value.volume}，用时 ${(value.durationMs / 1000).toFixed(1)} 秒）。`,
        },
      ],
    },
    presentCall: (args) => ({
      card: 'generic',
      title: '用喇叭喊话',
      kind: 'other',
      rawInput: args,
    }),
    // ⚠️ 30 轮 × 5 分钟的极端情况得兜得住，所以放到 1 小时。
    timeoutMs: 3600000,
    async execute(args, exec) {
      const message = typeof args?.message === 'string' ? args.message.trim() : ''
      if (message === '') throw new Error('call_user needs a non-empty message to say out loud')
      if (message.length > settings.maxChars) {
        throw new Error(
          `message is ${message.length} characters, over the ${settings.maxChars}-character limit for a spoken call; say the short version aloud and keep the details in your chat reply`,
        )
      }

      const repeat = toInt(args?.repeat, settings.repeat, 1, 5)
      const rounds = toInt(args?.rounds, settings.rounds, 1, 9999)
      const intervalSeconds = toInt(args?.intervalSeconds, settings.intervalSeconds, 3, 300)
      const startedAt = Date.now()

      // ⚠️ 2026-11-18：**新的顶掉旧的**。不先掐断的话，
      // 两组声音会叠在一起，用户听不清。
      stopActiveHail()

      // 第一轮**同步等**：要确认真的响了、拿到真实的语音名。
      // 喊不出来就直接报错——不能让工具看起来成功了却没声音。
      let firstChild = null
      const first = await speak({
        message, repeat, config: settings, signal: exec?.signal,
        onChild: (c) => { firstChild = c },
      })
      const spokenVoice = /VOICE=(.+)/.exec(first.stdout ?? '')?.[1]?.trim() || settings.voice

      if (rounds <= 1) {
        return {
          spoken: message,
          repeats: repeat,
          rounds: 1,
          spokenRounds: 1,
          hailing: false,
          volume: settings.volume,
          voice: spokenVoice,
          durationMs: Date.now() - startedAt,
        }
      }

      // 剩下的轮次丢后台，**工具立刻返回** —— 这才是「你随便说句话
      // 我就能收到」成立的前提。
      const hail = {
        message,
        child: firstChild,     // 第一轮的进程（基本已经结束了）
        timer: null,
        cancelled: false,
        rounds,
        spokenRounds: 1,
        startedAt,
      }
      activeHail = hail

      const tick = (next) => {
        if (hail.cancelled || activeHail !== hail) return
        if (next >= rounds) {
          if (activeHail === hail) activeHail = null
          return
        }
        hail.timer = setTimeout(async () => {
          if (hail.cancelled || activeHail !== hail) return
          try {
            const res = await speak({
              message, repeat, config: settings,
              onChild: (c) => { hail.child = c },
            })
            if (hail.cancelled) return
            hail.spokenRounds = next + 1
            tick(next + 1)
          } catch {
            // 单轮失败不报错：工具已经返回了，没人听得到。
            // 但不能因此丢掉整串—— 继续下一轮。
            if (!hail.cancelled) tick(next + 1)
          }
        }, intervalSeconds * 1000)
      }
      tick(1)

      return {
        spoken: message,
        repeats: repeat,
        rounds: rounds,
        spokenRounds: 1,
        hailing: true,
        volume: settings.volume,
        voice: spokenVoice,
        durationMs: Date.now() - startedAt,
      }
    },
  }

  ctx.tools.register(definition)

  // ── 第二个工具：掐断后台那串喊话 ──
  //
  // ⚠️ 存在的理由：call_user 现在**立刻返回**，剩下的轮次在后台跑。
  // 所以模型重新获得自由、能收到用户的新消息。
  // 用户随便说句什么（「行了」「听见了」「别喊了」），
  // 模型读懂意思后调这个工具，喊话立刻停。
  const stopDefinition = {
    name: 'stop_hailing',
    description:
      'Stop the background rounds started by call_user. Call this as soon as the user responds in any way \u2014 ' +
      'you decide from the meaning of what they said, not from a fixed keyword. ' +
      'Returns what was still running, or a note that nothing was.',
    parameters: { type: 'object', properties: {} },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          wasRunning: { type: 'boolean' },
          message: { type: 'string' },
          roundsSpoken: { type: 'integer' },
          roundsPlanned: { type: 'integer' },
          elapsedMs: { type: 'integer' },
        },
        // ⚠️ 标准 JSON Schema：必填项写成数组，不能写在属性里。
        required: ['wasRunning'],
      },
      render: (_args, value) => [
        {
          type: 'text',
          text: value.wasRunning
            ? `\u5df2\u505c\u6389\u558a\u8bdd\uff08\u5ff5\u4e86 ${value.roundsSpoken}/${value.roundsPlanned} \u8f6e\uff0c\u5171 ${(value.elapsedMs / 1000).toFixed(1)} \u79d2\uff09`
            : '\u5f53\u524d\u6ca1\u6709\u5728\u8dd1\u7684\u558a\u8bdd',
        },
      ],
    },
    timeoutMs: 10000,
    async execute() {
      const stopped = stopActiveHail()
      if (!stopped) return { wasRunning: false }
      return {
        wasRunning: true,
        message: stopped.message,
        roundsSpoken: stopped.roundsSpoken,
        roundsPlanned: stopped.roundsPlanned,
        elapsedMs: stopped.elapsedMs,
      }
    },
  }

  ctx.tools.register(stopDefinition)
}
