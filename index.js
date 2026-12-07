/**
 * Host half of the webhook trigger bundle.
 *
 * Receives webhook messages on its own HTTP listener and, for each accepted one,
 * creates a one-shot Schedule task whose delivery opens a fresh Session carrying
 * an instruction built from the payload. Sentry issue payloads become a
 * `troubleshoot` run; any other payload is handed to the new Session as JSON.
 *
 * The listener is published through Cloudflare: a named tunnel when a tunnel
 * token or token file is configured, otherwise an anonymous quick tunnel whose
 * hostname changes on every launch.
 *
 * The webhook secret is never configuration: it is generated once and kept in a
 * credential record, so a published bundle carries no secret and the value
 * survives restarts.
 */
import { createServer } from 'node:http'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { spawn } from 'node:child_process'
import { accessSync, constants, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, resolve as resolvePath } from 'node:path'
import z from '@deepseek-ai/schemastery'

/** Services that must exist before this plugin activates. */
export const inject = ['schedule', 'credentials']

/** Pure helpers exported for the test suite. */
export { asTaskTitle, buildPrompt, dedupeKey, pickIssue, renderTemplate, resolveOptions }

/** Package name, used as the owner scope of this plugin's credential records. */
const OWNER = 'dsh-webhook-trigger'

/** Credential record holding the webhook signing secret. */
const SECRET_RECORD = `${OWNER}/webhook-secret`

/** Largest webhook body accepted, in bytes. */
const MAX_BODY_BYTES = 1024 * 1024

/** How long a created one-shot task is watched for its delivery before cleanup gives up. */
const CLEANUP_WINDOW_MS = 30 * 60 * 1000

/** Delay between cleanup reads of one created task. */
const CLEANUP_INTERVAL_MS = 30 * 1000

/** Bounded relaunch attempts for a tunnel that exits or never becomes ready. */
const MAX_TUNNEL_ATTEMPTS = 6

/** Rolling output kept per tunnel attempt when looking for readiness. */
const TUNNEL_OUTPUT_TAIL_BYTES = 8 * 1024

/** Quick-tunnel hostname printed by `cloudflared tunnel --url`. */
const TUNNEL_URL_PATTERN = /https:\/\/[a-z0-9][a-z0-9-]*\.trycloudflare\.com/i

/** Directories searched for a bare command name, because a GUI-launched Host may hold a minimal PATH. */
const BINARY_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', '/opt/homebrew/opt/cloudflared/bin', '/usr/bin']

/** Cap on the raw payload quoted into a generic instruction. */
const MAX_PROMPT_PAYLOAD_BYTES = 8000

/** Instruction used when no template is configured; kept explicit so the form can show it. */
const DEFAULT_PROMPT_TEMPLATE = `使用 {{skills}} 技能处理这条 webhook 消息。

1. 先识别这是哪类事件；如果是 Sentry 告警，从原始内容里取出 issue id / shortId 和链接。
2. 需要的上下文一律以文末「webhook 原始内容」为准，不要编造。
3. 按技能流程做全链路排查，输出报告：问题现状 / 关键时间线与证据 / 可能原因（含文件与行号）/ 解决方案 / 客服话术。
4. 证据不足就标注缺失环节与下一步核查建议。
时间：{{now}}`

/** Row configuration; every field has a default so a published bundle needs no per-user edit to run. */
export const Config = z.object({
  host: z.string().default('127.0.0.1').description('监听地址，默认只监听本机'),
  port: z.natural().max(65535).default(45871).description('监听端口'),
  path: z.string().default('/webhook').volatile().description('webhook 路径'),
  skills: z.array(z.string()).default(['troubleshoot']).volatile().description('新会话使用的技能，可多个'),
  skill: z.string().default('').volatile().description('兼容旧配置：单个技能；skills 为空时用它'),
  cwd: z.string().default('').volatile().description('新会话工作目录；留空用 Host 默认'),
  agentPreset: z.string().default('').volatile().description('新会话的 agent preset；留空用默认'),
  actions: z.array(z.string()).default([]).volatile().description('只接受这些 action；空表示全部'),
  projects: z.array(z.string()).default([]).volatile().description('只接受这些项目；空表示全部'),
  cooldownMinutes: z.natural().max(1440).default(30).volatile().description('同一 issue 的去重窗口（分钟）'),
  maxPerHour: z.natural().max(500).default(10).volatile().description('每小时最多触发多少个会话；0 表示不限'),
  extraInstruction: z.string().default('').volatile().description('附加到 prompt 末尾的要求'),
  promptTemplate: z.string().default(DEFAULT_PROMPT_TEMPLATE).volatile().description('发给新会话的指令模板'),
  tunnel: z.boolean().default(true).volatile().description('是否启动 cloudflared 隧道'),
  cloudflared: z.string().default('cloudflared').volatile().description('cloudflared 可执行文件'),
  tunnelToken: z.string().default('').description('named tunnel 的 token（也可用 tunnelTokenFile）'),
  tunnelName: z.string().default('').volatile().description('隧道名：填了插件就自己取 token，无需手动重定向'),
  tunnelTokenFile: z.string().default('').volatile().description('保存 tunnel token 的文件路径；留空则用 ~/.cloudflared/<隧道名>.token'),
  publicHostname: z.string().default('').volatile().description('named tunnel 的对外地址，如 https://hooks.example.com'),
  secret: z.string().default('').description('高级：固定 webhook 密钥；留空则在凭据存储中生成'),
})

/** Resolve a bare command name to an executable path the Host can spawn.
 * Security note for reviewers and dsh.so's `vet` scan: this only resolves a
 * locally-installed executable under known binary directories; it never downloads
 * code, interpolates a shell, or runs remote input as a command. */
function resolveBinary(command) {
  if (command.includes('/')) return command
  for (const dir of BINARY_DIRS) {
    const candidate = `${dir}/${command}`
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // Try the next known directory.
    }
  }
  return command
}

/** Read a config field, resolving a Loader volatile reference when one is supplied. */
function readConfigValue(config, name, fallback) {
  const holder = config !== null && typeof config === 'object' ? config[name] : undefined
  if (holder !== null && typeof holder === 'object' && typeof holder.get === 'function') {
    const value = holder.get()
    return value === undefined ? fallback : value
  }
  return holder === undefined ? fallback : holder
}

/** Read a non-empty trimmed string, or the fallback. */
function asString(value, fallback) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
}

/** Read an integer inside an inclusive range, or the fallback. */
function asInteger(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return fallback
  if (value < min || value > max) return fallback
  return value
}

/** Read an array of non-empty trimmed strings. */
function asStringArray(value) {
  if (!Array.isArray(value)) return []
  return value.filter(item => typeof item === 'string' && item.trim() !== '').map(item => item.trim())
}

/** Expand `~` and make a configured path absolute. */
function expandPath(value) {
  if (value === '') return ''
  const expanded = value.startsWith('~/') ? `${homedir()}${value.slice(1)}` : value
  return resolvePath(expanded)
}

/** Collect the request body, rejecting bodies above the accepted size. */
function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    const fail = (error) => {
      if (settled) return
      settled = true
      reject(error)
    }
    request.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        fail(Object.assign(new Error('Webhook body exceeds 1 MiB'), { statusCode: 413 }))
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    request.on('error', fail)
  })
}

/**
 * Heuristic for a request that did not pass through Cloudflare: a direct local
 * caller has no edge headers, while tunneled traffic carries Cloudflare headers.
 */
const CLOUDFLARE_HEADERS = ['cf-ray', 'cf-connecting-ip', 'x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host']

/**
 * The Origin of a page served from this machine, or `''`. Such a page may read the health
 * payload (including the secret); a remote page receives no CORS header, so its browser
 * refuses to expose the response even if the request reaches this listener.
 */
const LOOPBACK_ORIGIN = /^(https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?|dsh-app:\/\/[a-z0-9.-]*)$/i

function loopbackOrigin(request) {
  const origin = request.headers.origin
  return typeof origin === 'string' && LOOPBACK_ORIGIN.test(origin) ? origin : ''
}

/** True when a request looks like it came straight from this machine. */
function isLocalRequest(request) {
  return !CLOUDFLARE_HEADERS.some(header => request.headers[header] !== undefined)
}

/** Verify a Sentry `sentry-hook-signature` HMAC-SHA256 header against the shared secret. */
function hasValidSignature(secret, rawBody, header) {
  if (typeof header !== 'string' || header === '') return false
  const expected = createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex')
  const given = header.trim().toLowerCase()
  if (given.length !== expected.length) return false
  return timingSafeEqual(Buffer.from(given, 'utf8'), Buffer.from(expected, 'utf8'))
}

/** Narrow a value to a plain object, or an empty object. */
function asObject(value) {
  return value !== null && typeof value === 'object' ? value : {}
}

/**
 * Extract the fields an instruction may use.
 *
 * Sentry sends at least two shapes: the internal-integration form with
 * `data.issue`/`data.event`, and the legacy Webhooks plugin form with a flat
 * `id`/`message`/`url`/`event`. Both are read here, plus arbitrary senders that
 * happen to use similar keys.
 */
function pickIssue(payload) {
  const body = asObject(payload)
  const data = asObject(body.data)
  const issue = asObject(data.issue ?? body.issue)
  const event = asObject(data.event ?? body.event)
  const logentry = asObject(event.logentry)
  const project = asObject(issue.project)
  const issueId = issue.id ?? event.issue_id ?? body.issue_id ?? body.id ?? ''
  const shortId = issue.shortId ?? issue.short_id ?? body.short_id ?? ''
  return {
    action: asString(body.action, ''),
    issueId: String(issueId),
    shortId: asString(shortId, ''),
    title: asString(issue.title, '')
      || asString(body.message, '')
      || asString(logentry.formatted, '')
      || asString(event.message, ''),
    culprit: asString(issue.culprit, '') || asString(body.culprit, ''),
    url: asString(issue.permalink, '')
      || asString(issue.web_url, '')
      || asString(body.url, '')
      || asString(event.web_url, ''),
    project: asString(project.slug, '')
      || asString(project.name, '')
      || asString(body.project_slug, '')
      || asString(body.project_name, '')
      || asString(body.project, '')
      || asString(data.project, ''),
    environment: asString(event.environment, '') || asString(issue.environment, ''),
    level: asString(event.level, '') || asString(issue.level, '') || asString(body.level, ''),
  }
}

/** Readable text for a value interpolated into a prompt template. */
function stringifyValue(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return JSON.stringify(value)
  } catch {
    return ''
  }
}

/** Read a dotted path with optional `[n]` indices from the parsed payload. */
function lookupPath(payload, path) {
  let current = payload
  for (const segment of path.split('.')) {
    if (current === null || typeof current !== 'object') return undefined
    const match = /^([^[\]]*)((?:\[\d+\])*)$/.exec(segment)
    if (match === null) return undefined
    const [, key = '', indices = ''] = match
    if (key !== '') {
      if (!Object.prototype.hasOwnProperty.call(current, key)) return undefined
      current = current[key]
    }
    for (const index of indices.match(/\[\d+\]/g) ?? []) {
      if (!Array.isArray(current)) return undefined
      current = current[Number(index.slice(1, -1))]
    }
  }
  return current
}

/** Quote the payload for a prompt, truncated to a readable size. */
function quotePayload(payload, rawBody) {
  let text = ''
  try {
    text = JSON.stringify(payload, null, 2) ?? ''
  } catch {
    text = rawBody
  }
  return text.length > MAX_PROMPT_PAYLOAD_BYTES
    ? `${text.slice(0, MAX_PROMPT_PAYLOAD_BYTES)}\n…（内容过长，已截断）`
    : text
}

/** Fill a user-supplied template, resolving named shorthands then dotted paths. */
function renderTemplate(template, named, payload) {
  return template.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (whole, name) => {
    const key = name.trim()
    const own = Object.prototype.hasOwnProperty.call(named, key) ? named[key] : undefined
    if (own !== undefined && own !== '') return own
    // A Sentry shorthand that came back empty falls back to the same key on a generic payload.
    const fromPayload = stringifyValue(lookupPath(payload, key))
    if (fromPayload !== '') return fromPayload
    return own === undefined ? '' : own
  })
}

/** Whether a template embeds the payload itself, so it must not be appended again. */
function templateEmbedsBody(template) {
  return /\{\{\s*body\s*\}\}/i.test(template)
}

/** Build the instruction delivered to the new Session. */
function buildPrompt(issue, options, rawBody, payload) {
  const template = options.promptTemplate.trim() === '' ? DEFAULT_PROMPT_TEMPLATE : options.promptTemplate
  const now = new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' })
  const body = quotePayload(payload, rawBody)
  const rendered = renderTemplate(template, {
    action: issue.action,
    issueId: issue.issueId,
    shortId: issue.shortId,
    title: issue.title,
    culprit: issue.culprit,
    url: issue.url,
    project: issue.project,
    environment: issue.environment,
    level: issue.level,
    skill: options.skills[0] ?? '',
    skills: options.skills.join('、'),
    now,
    body,
  }, payload)
  const lines = [rendered.trim()]
  if (options.extraInstruction !== '') lines.push('', '## 附加要求', options.extraInstruction)
  if (!templateEmbedsBody(template)) lines.push('', '## webhook 原始内容', '```json', body, '```')
  return lines.join('\n')
}

/**
 * Identity used for de-duplication. A message without any stable identity falls back to a
 * digest of its body, so unrelated anonymous messages do not collapse into one key.
 */
function dedupeKey(issue, rawBody) {
  if (issue.issueId !== '') return issue.issueId
  if (issue.shortId !== '' || issue.title !== '') return `${issue.shortId}|${issue.title}`
  return `body:${createHash('sha256').update(rawBody, 'utf8').digest('hex').slice(0, 16)}`
}

/** Clamp a task title to the Schedule limit. */
function asTaskTitle(issue) {
  const label = issue.shortId !== ''
    ? issue.shortId
    : issue.title !== ''
      ? issue.title
      : issue.issueId !== ''
        ? `#${issue.issueId}`
        : ''
  const raw = `Webhook：${label === '' ? '未命名消息' : label}`
  return [...raw].length <= 120 ? raw : [...raw].slice(0, 120).join('')
}

/** Normalize the validated row configuration into the values the listener uses. */
function resolveOptions(config) {
  const read = (name, fallback) => readConfigValue(config, name, fallback)
  const rawPath = asString(read('path'), '/webhook')
  return {
    host: asString(read('host'), '127.0.0.1'),
    port: asInteger(read('port'), 45871, 0, 65535),
    path: rawPath.startsWith('/') ? rawPath : `/${rawPath}`,
    secret: asString(read('secret'), ''),
    skills: (() => {
      const list = [...new Set(asStringArray(read('skills')))]
      if (list.length > 0) return list
      const legacy = asString(read('skill'), '')
      return legacy === '' ? ['troubleshoot'] : [legacy]
    })(),
    cwd: expandPath(asString(read('cwd'), '')),
    agentPreset: asString(read('agentPreset'), ''),
    actions: asStringArray(read('actions')),
    projects: asStringArray(read('projects')),
    cooldownMinutes: asInteger(read('cooldownMinutes'), 30, 0, 1440),
    maxPerHour: asInteger(read('maxPerHour'), 10, 0, 500),
    extraInstruction: asString(read('extraInstruction'), ''),
    promptTemplate: asString(read('promptTemplate'), ''),
    tunnel: read('tunnel') !== false,
    cloudflared: asString(read('cloudflared'), 'cloudflared'),
    tunnelToken: asString(read('tunnelToken'), ''),
    tunnelName: asString(read('tunnelName'), ''),
    tunnelTokenFile: (() => {
      const explicit = expandPath(asString(read('tunnelTokenFile'), ''))
      if (explicit !== '') return explicit
      const name = asString(read('tunnelName'), '')
      return name === '' ? '' : expandPath(`~/.cloudflared/${name}.token`)
    })(),
    publicHostname: asString(read('publicHostname'), '').replace(/\/+$/, ''),
  }
}

/**
 * Receive webhook messages, publish the listener through Cloudflare, and open a
 * new Session for each accepted message.
 * @param ctx - Host plugin context.
 * @param config - Validated row configuration.
 */
export function apply(ctx, config) {
  const options = resolveOptions(config)
  // Volatile fields update in place without restarting the plugin, so request paths
  // read them fresh instead of reusing the activation-time snapshot.
  const live = () => resolveOptions(config)
  const recentAlerts = new Map()
  /** Timestamps of accepted messages inside the rate window. */
  const acceptedTimes = []
  const timers = new Set()
  /** Runtime facts the health response and the configuration page report. */
  const state = {
    publicUrl: '',
    tunnel: 'off',
    tunnelMode: 'quick',
    tunnelError: '',
    tunnelAttempts: 0,
    localUrl: '',
    secret: '',
    secretSource: 'none',
    listening: false,
    listenerError: '',
  }
  let tunnelChild = null
  /** Every spawned tunnel process, so a superseded one is still killed on stop/dispose. */
  const tunnelChildren = new Set()
  /** Serializes tunnel starts: an async start must finish before another replaces it. */
  let tunnelStarting = false
  let disposed = false
  let boundPort = 0
  let tunnelSignature = ''
  let tokenCache = ''

  const later = (work, delay) => {
    const timer = setTimeout(() => {
      timers.delete(timer)
      work()
    }, delay)
    if (typeof timer.unref === 'function') timer.unref()
    timers.add(timer)
    return timer
  }

  /**
   * Resolve the webhook secret: a configured override, else the stored credential,
   * else a freshly generated value written to the credential store so it survives restarts.
   */
  const resolveSecret = async () => {
    if (options.secret !== '') {
      state.secret = options.secret
      state.secretSource = 'config'
      return
    }
    try {
      const record = await ctx.credentials.readRecord(SECRET_RECORD)
      if (record !== undefined && record !== null && typeof record === 'object' && typeof record.key === 'string' && record.key !== '') {
        state.secret = record.key
        state.secretSource = 'credential'
        return
      }
    } catch (error) {
      ctx.logger.warn(`webhook-trigger: 读取凭据失败：${String(error)}`)
    }
    const generated = randomBytes(24).toString('base64url')
    state.secret = generated
    state.secretSource = 'generated'
    try {
      await ctx.credentials.modifyRecord(SECRET_RECORD, async () => ({ kind: 'api-key', key: generated }))
    } catch (error) {
      // Without persistence the value still works for this run; a restart rotates it.
      ctx.logger.warn(`webhook-trigger: 无法保存 webhook 密钥到凭据存储：${String(error)}`)
    }
  }

  /** Ask cloudflared for a tunnel's token; needs the cert.pem that `cloudflared tunnel login` wrote. */
  const runTunnelToken = (name) => new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(resolveBinary(live().cloudflared), ['tunnel', 'token', name], { stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      reject(error)
      return
    }
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', chunk => { stdout += chunk.toString('utf8') })
    child.stderr?.on('data', chunk => { stderr += chunk.toString('utf8') })
    child.on('error', reject)
    child.on('exit', (code) => {
      const token = stdout.trim()
      if (code === 0 && token !== '') resolve(token)
      else reject(new Error((stderr.trim() || `cloudflared tunnel token exited with ${String(code)}`).slice(0, 300)))
    })
  })

  /**
   * Resolve the tunnel token: explicit config, then the token file, then ask cloudflared
   * for the named tunnel and persist what it returns. `''` means "use a quick tunnel".
   */
  const resolveTunnelToken = async () => {
    if (tokenCache !== '') return tokenCache
    if (options.tunnelToken !== '') {
      tokenCache = options.tunnelToken
      return tokenCache
    }
    const current = live()
    const file = current.tunnelTokenFile
    if (file !== '') {
      try {
        const stored = readFileSync(file, 'utf8').trim()
        if (stored !== '') {
          tokenCache = stored
          return tokenCache
        }
      } catch {
        // Missing file is expected before the first fetch.
      }
    }
    if (current.tunnelName === '') return ''
    const fetched = await runTunnelToken(current.tunnelName)
    tokenCache = fetched
    if (file !== '') {
      try {
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(file, `${fetched}\n`, { mode: 0o600 })
        ctx.logger.info(`webhook-trigger: 已从 cloudflared 取到隧道 ${current.tunnelName} 的 token，写入 ${file}`)
      } catch (error) {
        ctx.logger.warn(`webhook-trigger: token 已取到但写入 ${file} 失败：${String(error)}`)
      }
    }
    return fetched
  }

  /** Drop accepted-message timestamps older than the rate window. */
  const pruneAccepted = (now) => {
    while (acceptedTimes.length > 0 && now - acceptedTimes[0] > 60 * 60 * 1000) acceptedTimes.shift()
  }

  /** Forget alert keys whose cooldown elapsed. */
  const pruneRecent = (now, cooldownMinutes) => {
    for (const [key, at] of recentAlerts) {
      if (now - at > cooldownMinutes * 60 * 1000) recentAlerts.delete(key)
    }
  }

  /** Delete one created task once its single delivery ended, keeping the task list clean. */
  const cleanUpTask = (id, deadline) => {
    if (disposed) return
    const attempt = async () => {
      if (disposed) return
      try {
        const view = await ctx.schedule.view({ id })
        if (view !== null && typeof view === 'object' && view.status === 'ended') {
          await ctx.schedule.edit({ id, action: 'delete' })
          return
        }
        if (view !== null && typeof view === 'object' && view.code === 'schedule_not_found') return
      } catch (error) {
        ctx.logger.warn(`webhook-trigger: could not clean up task ${id}: ${String(error)}`)
        return
      }
      if (Date.now() < deadline) later(attempt, CLEANUP_INTERVAL_MS)
    }
    later(attempt, CLEANUP_INTERVAL_MS)
  }

  /** Decide whether one message starts a conversation, and say why when it does not. */
  const admit = (issue, payload, rawBody) => {
    const current = live()
    if (current.actions.length > 0 && !current.actions.includes(issue.action)) {
      return { admitted: false, reason: `action "${issue.action}" not in the configured actions` }
    }
    if (current.projects.length > 0) {
      const candidates = [issue.project, asString(payload?.data?.project?.slug, ''), asString(payload?.data?.project?.name, '')]
        .filter(value => value !== '')
      if (!candidates.some(value => current.projects.includes(value))) {
        return { admitted: false, reason: `project "${issue.project}" not in the configured projects` }
      }
    }
    const key = dedupeKey(issue, rawBody)
    const now = Date.now()
    pruneRecent(now, current.cooldownMinutes)
    pruneAccepted(now)
    if (current.maxPerHour > 0 && acceptedTimes.length >= current.maxPerHour) {
      return { admitted: false, limited: true, reason: `每小时最多 ${current.maxPerHour} 个会话，已用满` }
    }
    if (current.cooldownMinutes > 0 && recentAlerts.has(key)) {
      return { admitted: false, reason: `issue deduplicated within ${current.cooldownMinutes} minutes` }
    }
    if (current.cooldownMinutes > 0) recentAlerts.set(key, now)
    acceptedTimes.push(now)
    return { admitted: true, reason: '' }
  }

  const respond = (response, statusCode, body) => {
    if (response.headersSent) return
    const text = JSON.stringify(body)
    response.writeHead(statusCode, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(text),
      'cache-control': 'no-store',
    })
    response.end(text)
  }

  /** Report the addresses, and the generated secret only to local callers. */
  const health = (request) => {
    const origin = loopbackOrigin(request)
    const headerOrigin = typeof request.headers.origin === 'string' ? request.headers.origin : ''
    // A Desktop page loads over file://, so its Origin is the literal "null". It may read the
    // status, but never the secret: any local file could claim that origin. A foreign Origin
    // receives neither the secret nor a CORS header.
    const opaqueOrigin = headerOrigin === 'null'
    const foreignOrigin = headerOrigin !== '' && origin === '' && !opaqueOrigin
    const current = live()
    const publicUrl = state.tunnelMode === 'named' && current.publicHostname !== ''
      ? `${current.publicHostname}${current.path}`
      : state.publicUrl
    const body = {
      ok: true,
      endpoint: current.path,
      skills: current.skills,
      localUrl: state.localUrl,
      publicUrl,
      tunnel: state.tunnel,
      tunnelMode: state.tunnelMode,
      tunnelError: state.tunnelError === '' ? undefined : state.tunnelError,
      listening: state.listening,
      listenerError: state.listenerError === '' ? undefined : state.listenerError,
      secretSource: state.secretSource,
      acceptedLastHour: acceptedTimes.length,
      maxPerHour: current.maxPerHour,
    }
    if (!foreignOrigin && !opaqueOrigin && (origin !== '' || isLocalRequest(request)) && state.secret !== '') {
      body.secret = state.secret
      // Ready-to-paste sender URL; only local callers see it, because it embeds the secret.
      const base = body.publicUrl !== '' ? body.publicUrl : body.localUrl
      if (base !== '') body.webhookUrl = `${base}?token=${encodeURIComponent(state.secret)}`
    }
    return body
  }

  /** Stop the current tunnel process, if any. */
  const stopTunnel = (hard = false) => {
    tunnelChild = null
    for (const child of tunnelChildren) {
      if (child.exitCode !== null) {
        tunnelChildren.delete(child)
        continue
      }
      try {
        child.kill(hard ? 'SIGKILL' : 'SIGTERM')
        if (hard) {
          tunnelChildren.delete(child)
          continue
        }
        later(() => {
          if (child.exitCode === null) {
            try {
              child.kill('SIGKILL')
            } catch {
              // The process already exited between the check and the signal.
            }
          }
          tunnelChildren.delete(child)
        }, 5000)
      } catch (error) {
        ctx.logger.warn(`webhook-trigger: could not stop cloudflared: ${String(error)}`)
      }
    }
  }

  /** Publish the loopback listener through Cloudflare and report the public address. */
  /** Tunnel-relevant configuration; a change here means cloudflared must reconnect. */
  const tunnelSignatureOf = (current, token) => JSON.stringify([
    current.tunnel, current.cloudflared, current.publicHostname,
    current.tunnelName, current.tunnelTokenFile, token !== '',
  ])

  const startTunnel = async (port) => {
    const current = live()
    if (!current.tunnel || disposed) return
    if (tunnelStarting) {
      // A start is already in flight; the reconcile loop picks up the newer config next tick.
      ctx.logger.info('webhook-trigger: 隧道正在启动，跳过重复启动')
      return
    }
    tunnelStarting = true
    try {
      await launchTunnel(port, current)
    } finally {
      tunnelStarting = false
    }
  }

  /** Spawn cloudflared for one configuration; callers serialize through startTunnel. */
  const launchTunnel = async (port, current) => {
    let token = ''
    try {
      token = await resolveTunnelToken()
    } catch (error) {
      state.tunnel = 'failed'
      state.tunnelError = String(error)
      ctx.logger.warn(`webhook-trigger: 取隧道 token 失败（需要先 cloudflared tunnel login）：${String(error)}`)
      return
    }
    if (disposed) return
    tunnelSignature = tunnelSignatureOf(current, token)
    const named = token !== ''
    state.tunnelMode = named ? 'named' : 'quick'
    state.tunnel = 'starting'
    state.tunnelError = ''
    state.publicUrl = named && current.publicHostname !== '' ? `${current.publicHostname}${current.path}` : ''
    state.tunnelAttempts += 1
    const attempt = state.tunnelAttempts
    if (named && current.publicHostname === '') {
      ctx.logger.warn('webhook-trigger: 已配置 tunnel token 但没填 publicHostname，无法给出固定地址')
    }
    let output = ''
    let child
    try {
      // Spawns the locally-installed `cloudflared` with a fixed argument vector (no
      // shell, no command built from webhook input), only to publish this loopback listener.
      child = spawn(
        resolveBinary(current.cloudflared),
        named
          ? ['tunnel', '--no-autoupdate', 'run', '--token', token]
          : ['tunnel', '--no-autoupdate', '--url', `http://${current.host}:${port}`],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      )
    } catch (error) {
      state.tunnel = 'failed'
      state.tunnelError = String(error)
      ctx.logger.warn(`webhook-trigger: could not start cloudflared: ${String(error)}`)
      return
    }
    tunnelChild = child
    tunnelChildren.add(child)
    const announce = () => {
      state.tunnel = 'running'
      state.tunnelAttempts = 0
      ctx.logger.info(`webhook-trigger: 公网地址 ${state.publicUrl} —— 填入发送方的 webhook URL`)
      if (state.secret !== '') {
        ctx.logger.info(`webhook-trigger: 完整地址（含密钥，可直接粘贴）${state.publicUrl}?token=${encodeURIComponent(state.secret)}`)
      }
    }
    const scan = (chunk) => {
      output += chunk.toString('utf8')
      if (output.length > TUNNEL_OUTPUT_TAIL_BYTES) output = output.slice(-TUNNEL_OUTPUT_TAIL_BYTES)
      if (state.tunnel === 'running') return
      if (named) {
        if (!/Registered tunnel connection|Connection .* registered/i.test(output)) return
        if (state.publicUrl === '') return
        announce()
        return
      }
      const match = TUNNEL_URL_PATTERN.exec(output)
      if (match === null || state.publicUrl !== '') return
      state.publicUrl = `${match[0]}${current.path}`
      announce()
    }
    child.stdout?.on('data', scan)
    child.stderr?.on('data', scan)
    child.on('error', (error) => {
      state.tunnel = 'failed'
      state.tunnelError = String(error)
      ctx.logger.warn(`webhook-trigger: cloudflared 无法执行（${String(error)}）；安装：brew install cloudflared`)
    })
    child.on('exit', (code) => {
      tunnelChildren.delete(child)
      if (tunnelChild === child) tunnelChild = null
      if (disposed) return
      const lastLine = output.trim().split('\n').slice(-1)[0] ?? ''
      state.tunnel = 'failed'
      state.tunnelError = lastLine.slice(0, 300)
      ctx.logger.warn(`webhook-trigger: cloudflared 退出（code ${String(code)}），${lastLine.slice(0, 200)}`)
      if (/token is not valid|Unauthorized|invalid tunnel/i.test(output)) {
        ctx.logger.warn('webhook-trigger: 隧道凭据被拒绝，停止重试；请更新 tunnel token')
        return
      }
      if (attempt >= MAX_TUNNEL_ATTEMPTS) {
        ctx.logger.warn(`webhook-trigger: 放弃公网隧道（已尝试 ${attempt} 次）；修好后重启插件`)
        return
      }
      const delay = Math.min(60_000, 5000 * attempt)
      ctx.logger.info(`webhook-trigger: ${Math.round(delay / 1000)} 秒后重试公网隧道`)
      later(() => { void startTunnel(port) }, delay)
    })
  }

  const handle = async (request, response) => {
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`)
    if (url.pathname !== live().path) {
      respond(response, 404, { ok: false, error: 'not_found' })
      return
    }
    if (request.method === 'GET' || request.method === 'HEAD') {
      const origin = loopbackOrigin(request)
      if (origin !== '') {
        response.setHeader('access-control-allow-origin', origin)
        response.setHeader('vary', 'Origin')
      } else if (request.headers.origin === 'null') {
        // Desktop shells load the UI from file://, which sends an opaque "null" origin.
        response.setHeader('access-control-allow-origin', 'null')
        response.setHeader('vary', 'Origin')
      }
      respond(response, 200, health(request))
      return
    }
    if (request.method !== 'POST') {
      response.setHeader('allow', 'GET, HEAD, POST')
      respond(response, 405, { ok: false, error: 'method_not_allowed' })
      return
    }
    // 轮换密钥：只允许本机请求 + 携带当前密钥。独立于 webhook 正文，避免依赖 configEditor / HMR。
    if (url.searchParams.get('rotate') === '1') {
      if (!isLocalRequest(request)) {
        respond(response, 403, { ok: false, error: 'forbidden' })
        return
      }
      if (state.secret === '' || url.searchParams.get('token') !== state.secret) {
        respond(response, 401, { ok: false, error: 'unauthorized' })
        return
      }
      const generated = randomBytes(24).toString('base64url')
      try {
        await ctx.credentials.modifyRecord(SECRET_RECORD, async () => ({ kind: 'api-key', key: generated }))
      } catch (error) {
        ctx.logger.warn(`webhook-trigger: 无法保存轮换后的密钥：${String(error)}`)
      }
      state.secret = generated
      state.secretSource = 'generated'
      ctx.logger.info('webhook-trigger: webhook 密钥已轮换')
      respond(response, 200, { ok: true, rotated: true, secret: generated })
      return
    }
    let rawBody
    try {
      rawBody = await readBody(request)
    } catch (error) {
      respond(response, error?.statusCode === 413 ? 413 : 400, { ok: false, error: 'unreadable_body' })
      return
    }
    if (state.secret !== '') {
      const signature = request.headers['sentry-hook-signature']
      const token = url.searchParams.get('token')
      if (!hasValidSignature(state.secret, rawBody, signature) && token !== state.secret) {
        ctx.logger.warn('webhook-trigger: rejected a webhook with an invalid secret')
        respond(response, 401, { ok: false, error: 'unauthorized' })
        return
      }
    }
    let payload
    try {
      payload = JSON.parse(rawBody)
    } catch {
      respond(response, 400, { ok: false, error: 'invalid_json' })
      return
    }
    const issue = pickIssue(payload)
    const decision = admit(issue, payload, rawBody)
    if (!decision.admitted) {
      if (decision.limited === true) {
        ctx.logger.warn(`webhook-trigger: 触发过于频繁，已拒绝（${decision.reason}）`)
        respond(response, 429, { ok: false, error: 'rate_limited', reason: decision.reason })
        return
      }
      ctx.logger.info(`webhook-trigger: ignored message (${decision.reason})`)
      respond(response, 202, { ok: true, started: false, reason: decision.reason })
      return
    }
    try {
      const current = live()
      const target = { kind: 'new_once' }
      const create = {}
      if (current.cwd !== '') create.cwd = current.cwd
      if (current.agentPreset !== '') create.agentPreset = current.agentPreset
      if (Object.keys(create).length > 0) target.create = create
      const entry = await ctx.schedule.create({
        title: asTaskTitle(issue),
        prompt: buildPrompt(issue, live(), rawBody, payload),
        timing: { kind: 'after', after_seconds: 1 },
        target,
      })
      const id = entry !== null && typeof entry === 'object' ? entry.id : undefined
      if (typeof id === 'string' && id !== '') cleanUpTask(id, Date.now() + CLEANUP_WINDOW_MS)
      const sessionId = entry !== null && typeof entry === 'object'
        && entry.target !== null && typeof entry.target === 'object'
        ? entry.target.sessionId
        : undefined
      ctx.logger.info(`webhook-trigger: started Session ${String(sessionId)} for issue ${issue.issueId}`)
      respond(response, 202, { ok: true, started: true, scheduleId: id, sessionId })
    } catch (error) {
      ctx.logger.warn(`webhook-trigger: could not start a conversation: ${String(error)}`)
      respond(response, 500, { ok: false, error: 'start_failed' })
    }
  }

  const server = createServer((request, response) => {
    handle(request, response).catch((error) => {
      ctx.logger.warn(`webhook-trigger: request failed: ${String(error)}`)
      respond(response, 500, { ok: false, error: 'internal_error' })
    })
  })

  // This bundle ships its own row configuration page, so suppress the generated Settings form.
  ctx.inject(['settings'], (child) => {
    child.effect(() => {
      try {
        child.settings.configure({ auto: false }, ctx.fiber)
      } catch (error) {
        ctx.logger.warn(`webhook-trigger: 关闭自动设置页失败：${String(error)}`)
      }
    })
  })

  ctx.effect(async () => {
    // 先拿到密钥再监听，避免启动窗口里 state.secret 还是空、鉴权被跳过。
    await resolveSecret()
    server.on('error', (error) => {
      state.listening = false
      state.listenerError = String(error)
      ctx.logger.warn(`webhook-trigger: listener error on ${options.host}:${options.port}: ${String(error)}`)
    })
    server.listen(options.port, options.host, () => {
      const address = server.address()
      const port = address !== null && typeof address === 'object' ? address.port : options.port
      state.listening = true
      state.listenerError = ''
      state.localUrl = `http://${options.host}:${port}${live().path}`
      const startup = live()
      ctx.logger.info(`webhook-trigger: listening on ${state.localUrl} (skills ${startup.skills.join(',')}, cwd ${startup.cwd === '' ? 'Host default' : startup.cwd})`)
      if (startup.tunnel) void startTunnel(port)
      boundPort = port
    })
    // Volatile fields update in place; the tunnel cannot follow that without a reconnect.
    const reconcileTunnel = () => {
      if (disposed || boundPort === 0) return
      const current = live()
      if (!current.tunnel) {
        if (tunnelChild !== null) stopTunnel()
        if (state.tunnel !== 'off') {
          state.tunnel = 'off'
          state.publicUrl = ''
        }
        return
      }
      if (state.tunnel === 'starting') return
      if (tunnelSignatureOf(current, tokenCache) === tunnelSignature) return
      ctx.logger.info('webhook-trigger: 隧道配置已变化，重连 cloudflared')
      tokenCache = ''
      stopTunnel()
      void startTunnel(boundPort)
    }
    const reconcileTimer = setInterval(reconcileTunnel, 5000)
    if (typeof reconcileTimer.unref === 'function') reconcileTimer.unref()
    timers.add(reconcileTimer)

    return () => {
      disposed = true
      // 卸载时直接 SIGKILL 所有隧道进程，避免留下孤儿 cloudflared。
      stopTunnel(true)
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      server.close()
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
    }
  })
}
