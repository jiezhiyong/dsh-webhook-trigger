/**
 * Browser half of the webhook trigger bundle: the row configuration page.
 *
 * The page reads the row's accepted configuration from the Plugin Manager and
 * writes fields back through the Host's configuration editor, so a value typed
 * here lands in the user's profile layer, never in the published bundle.
 *
 * The working directory field is a dropdown of the Host's registered Workspaces
 * (via `ctx.remote.workspace`); when that namespace is unavailable or the path
 * is not a known Workspace, it falls back to a plain text input.
 */
window.__ModuleLoader__.load({
  id: 'dsh-webhook-trigger',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const TEXT_FIELDS = [
      { key: 'skills', label: '技能 (skills)', hint: '逗号分隔可多选，例如 troubleshoot, sentry-fix-issues；新会话会依次加载。' },
      { key: 'publicHostname', label: '固定域名 (publicHostname)', hint: 'named tunnel 的对外地址，例如 https://hooks.example.com；留空则用随机 trycloudflare 域名。' },
      { key: 'tunnelName', label: '隧道名 (tunnelName)', hint: '填 cloudflared tunnel list 里的 NAME，例如 dsh-webhook。插件会自己执行 cloudflared tunnel token 取回凭据并写盘，不需要你手动重定向。' },
      { key: 'tunnelTokenFile', label: 'token 存放路径 (tunnelTokenFile)', hint: '留空则用 ~/.cloudflared/<隧道名>.token；一般不用填。' },
      { key: 'path', label: '路径 (path)', hint: 'webhook 接收路径，默认 /webhook。' },
      { key: 'maxPerHour', label: '每小时上限 (maxPerHour)', hint: '一小时内最多触发多少个会话，超出的请求直接 429；填 0 表示不限。' },
    ]

    const MANUAL = '__manual__'

    // Fallback shown when the stored template is empty. Keep in sync with
    // DEFAULT_PROMPT_TEMPLATE in index.js, which also applies it at runtime.
    const DEFAULT_PROMPT_TEMPLATE = `使用 {{skills}} 技能处理这条 webhook 消息。

1. 先识别这是哪类事件；如果是 Sentry 告警，从原始内容里取出 issue id / shortId 和链接。
2. 需要的上下文一律以文末「webhook 原始内容」为准，不要编造。
3. 按技能流程做全链路排查，输出报告：问题现状 / 关键时间线与证据 / 可能原因（含文件与行号）/ 解决方案 / 客服话术。
4. 证据不足就标注缺失环节与下一步核查建议。
时间：{{now}}`

    const TUNNEL_KEYS = ['tunnel', 'cloudflared', 'tunnelTokenFile', 'publicHostname']

    const styles = {
      wrap: { display: 'flex', flexDirection: 'column', gap: '14px', maxWidth: '720px' },
      row: { display: 'flex', flexDirection: 'column', gap: '4px' },
      label: { fontSize: '13px', fontWeight: 600 },
      hint: { fontSize: '12px', opacity: 0.7, lineHeight: 1.45 },
      input: {
        fontSize: '13px', padding: '6px 8px', borderRadius: '6px',
        border: '1px solid rgba(127,127,127,0.35)', background: 'transparent',
        color: 'inherit', fontFamily: 'inherit', width: '100%',
      },
      textarea: { minHeight: '120px', resize: 'vertical', fontFamily: 'ui-monospace, monospace' },
      actions: { display: 'flex', gap: '10px', alignItems: 'center' },
      button: {
        fontSize: '13px', padding: '6px 14px', borderRadius: '6px', cursor: 'pointer',
        border: '1px solid rgba(127,127,127,0.35)', background: 'transparent', color: 'inherit',
      },
      status: { fontSize: '12px', opacity: 0.8 },
      mono: { fontFamily: 'ui-monospace, monospace', fontSize: '12px', wordBreak: 'break-all' },
    }

    function statusText(form) {
      if (form === undefined) return '这个插件在当前 profile 没有可编辑配置。'
      if (form.state.status === 'loading') return '正在读取配置…'
      if (form.state.status === 'unavailable') return '当前连接不能编辑配置。'
      if (form.state.writable === false) return '当前 profile 不接受写入。'
      return ''
    }

    /** Load the Host Workspace list once, returning `[{ path, title }]`. */
    function useWorkspaces(remote) {
      const [items, setItems] = React.useState(null) // null = loading
      const [error, setError] = React.useState('')
      React.useEffect(() => {
        if (remote === undefined || remote === null) {
          setItems([])
          setError('workspace namespace unavailable')
          return
        }
        const controller = new AbortController()
        let active = true
        ;(async () => {
          try {
            for await (const frame of remote.follow(controller.signal)) {
              if (frame.type !== 'baseline') continue
              const list = (frame.value?.items ?? []).map(item => ({
                path: item.path,
                title: item.title,
              }))
              if (active) setItems(list)
              break
            }
          } catch (cause) {
            if (active) setError(String(cause))
          } finally {
            controller.abort()
          }
        })()
        return () => {
          active = false
          controller.abort()
        }
      }, [remote])
      return { items, error }
    }

    /** Read the running instance's live status; the Host allows this only from loopback pages. */
    function useLiveStatus(pathValue) {
      const [status, setStatus] = React.useState(null)
      React.useEffect(() => {
        const controller = new AbortController()
        fetch(`http://localhost:45871${pathValue}`, { signal: controller.signal })
          .then(response => (response.ok ? response.json() : null))
          .then(value => { if (!controller.signal.aborted) setStatus(value) })
          .catch(() => { if (!controller.signal.aborted) setStatus(null) })
        return () => controller.abort()
      }, [pathValue])
      return status
    }

    function RowConfigForm(props) {
      const form = props.form
      const accepted = form?.state?.value ?? {}
      const [draft, setDraft] = React.useState({})
      const [message, setMessage] = React.useState('')
      const [saving, setSaving] = React.useState(false)
      const [manualCwd, setManualCwd] = React.useState(false)
      const { items: workspaces, error: workspaceError } = useWorkspaces(props.workspaceRemote)
      const acceptedPath = (() => {
        const raw = String(accepted.path || '/webhook')
        return raw.startsWith('/') ? raw : `/${raw}`
      })()
      const liveStatus = useLiveStatus(acceptedPath)

      if (props.view === 'summary') {
        return h('span', null, '配置接收地址、技能与隧道')
      }

      const blocked = statusText(form)
      if (blocked !== '') return h('p', { style: styles.hint }, blocked)

      const valueOf = (key) => {
        const raw = Object.prototype.hasOwnProperty.call(draft, key) ? draft[key] : accepted[key]
        if (raw === undefined || raw === null) return ''
        if (Array.isArray(raw)) return raw.join(', ')
        return raw
      }
      // The skills field is entered as a comma list but stored as an array.
      const toConfigValue = (key, raw) => key === 'skills'
        ? String(raw).split(/[,，]/).map(item => item.trim()).filter(item => item !== '')
        : raw
      const update = (key, value) => setDraft(current => ({ ...current, [key]: value }))

      const save = async () => {
        setSaving(true)
        setMessage('')
        const promptText = String(Object.prototype.hasOwnProperty.call(draft, 'promptTemplate')
          ? (draft.promptTemplate ?? '')
          : (accepted.promptTemplate ?? DEFAULT_PROMPT_TEMPLATE))
        if (promptText.trim() === '') {
          setMessage('prompt 模板不能为空：留空的指令会让会话没有可执行的内容。')
          setSaving(false)
          return
        }
        const touchesTunnel = TUNNEL_KEYS.some(key => Object.prototype.hasOwnProperty.call(draft, key))
        const ops = []
        for (const key of Object.keys(draft)) {
          ops.push({ op: 'set', path: [key], value: toConfigValue(key, draft[key]) })
        }
        if (ops.length === 0) {
          setMessage('没有改动。')
          setSaving(false)
          return
        }
        try {
          const acceptedWrite = await form.mutate(ops, form.state.revision)
          setMessage(acceptedWrite
            ? (touchesTunnel ? '已保存；隧道相关改动会在几秒内重连。' : '已保存，立即生效。')
            : 'Host 拒绝了这次写入，请重试。')
          if (acceptedWrite) setDraft({})
        } catch (error) {
          setMessage(`保存失败：${String(error)}`)
        } finally {
          setSaving(false)
        }
      }

      const cwdValue = String(valueOf('cwd'))
      const knownPaths = workspaces === null ? [] : workspaces.map(item => item.path)
      const cwdIsKnown = cwdValue === '' || knownPaths.includes(cwdValue)
      const showManualInput = manualCwd || (cwdValue !== '' && !cwdIsKnown && workspaces !== null)
      const selectValue = showManualInput ? MANUAL : cwdValue

      const pathValue = (() => {
        const raw = String(valueOf('path') || '/webhook')
        return raw.startsWith('/') ? raw : `/${raw}`
      })()
      const hostname = String(valueOf('publicHostname') || '').replace(/\/+$/, '')
      const publicUrl = hostname === '' ? '' : `${hostname}${pathValue}`
      const localUrl = `http://localhost:45871${pathValue}`
      const promptValue = String(valueOf('promptTemplate')) || DEFAULT_PROMPT_TEMPLATE
      const effectiveUrl = (liveStatus !== null && typeof liveStatus.publicUrl === 'string' && liveStatus.publicUrl !== '')
        ? liveStatus.publicUrl
        : (publicUrl !== '' ? publicUrl : localUrl)

      const onCwdSelect = (value) => {
        if (value === MANUAL) {
          setManualCwd(true)
        } else {
          setManualCwd(false)
          update('cwd', value)
        }
      }

      return h('div', { style: styles.wrap },
        h('div', { style: styles.row },
          h('span', { style: styles.label }, '接收地址（填给发送方）'),
          h('input', {
            style: styles.input,
            readOnly: true,
            value: effectiveUrl,
            onFocus: event => event.target.select(),
          }),
          liveStatus !== null && liveStatus.webhookUrl !== undefined
            ? h('input', {
              style: styles.input,
              readOnly: true,
              value: liveStatus.webhookUrl,
              onFocus: event => event.target.select(),
            })
            : null,
          h('span', { style: styles.hint },
            liveStatus === null
              ? `读不到运行状态（本机端点未响应，端口可能不是 45871）。本机地址：${localUrl}`
              : `隧道 ${liveStatus.tunnel ?? '?'} · ${liveStatus.tunnelMode ?? '?'} · 最近一小时已触发 `
                + `${liveStatus.acceptedLastHour ?? 0}/${liveStatus.maxPerHour ?? '∞'} 个会话。`
                + (liveStatus.webhookUrl !== undefined
                  ? '第二行已含 ?token=，可直接粘贴；也可以只填第一行 + 在发送方填 Secret 走签名校验。'
                  : `这个页面来源读不到密钥（只有纯 file:// 页面会这样），用 curl ${localUrl} 取 webhookUrl。`)),
        ),
        h('div', { style: styles.row },
          h('span', { style: styles.label }, '新会话工作区 (cwd)'),
          workspaces === null
            ? h('span', { style: styles.hint }, workspaceError === '' ? '加载工作区列表…' : `读取工作区失败：${workspaceError}`)
            : h('select', { style: styles.input, value: selectValue, onChange: event => onCwdSelect(event.target.value) },
              h('option', { value: '' }, '（Host 默认工作目录）'),
              workspaces.map(item => h('option', { key: item.path, value: item.path }, `${item.title} — ${item.path}`)),
              h('option', { value: MANUAL }, '手动输入路径…'),
            ),
          showManualInput
            ? h('input', {
              style: styles.input,
              value: cwdValue,
              spellCheck: false,
              placeholder: '/absolute/path/to/repo',
              onChange: event => update('cwd', event.target.value),
            })
            : null,
          h('span', { style: styles.hint }, '触发的会话会建在这个目录、归入对应的工作区；留空用 Host 默认。'),
        ),
        TEXT_FIELDS.map(field => h('label', { key: field.key, style: styles.row },
          h('span', { style: styles.label }, field.label),
          h('input', {
            style: styles.input,
            value: String(valueOf(field.key)),
            spellCheck: false,
            onChange: event => update(field.key, event.target.value),
          }),
          h('span', { style: styles.hint }, field.hint),
        )),
        h('label', { style: styles.row },
          h('span', { style: styles.label }, 'prompt 模板 (promptTemplate)'),
          h('textarea', {
            style: { ...styles.input, ...styles.textarea },
            value: promptValue,
            spellCheck: false,
            onChange: event => update('promptTemplate', event.target.value),
          }),
          h('span', { style: styles.hint },
            '默认模板已填入，可直接改，不能留空。占位符：{{skills}} {{skill}} {{now}} 是运行信息；'
            + '{{title}} {{url}} {{issueId}} {{body}} 或任意字段路径（如 {{data.issue.title}}）取 payload 字段，'
            + '取不到时 {{title}} 这类还会回落到 payload 里的同名字段。'
            + '无论是否引用占位符，webhook 原始 JSON 都会附在末尾；模板里写了 {{body}} 就不再重复附加。'),
        ),
        h('label', { style: styles.row },
          h('span', { style: styles.label }, '去重窗口（分钟）'),
          h('span', { style: styles.hint },
            '同一个 issue 在这个时间窗内重复告警只处理一次，避免一次故障刷出几十个会话；填 0 表示不去重。'),
          h('input', {
            style: { ...styles.input, maxWidth: '160px' },
            type: 'number',
            value: String(valueOf('cooldownMinutes')),
            onChange: event => update('cooldownMinutes', Number(event.target.value)),
          }),
        ),
        h('label', { style: { ...styles.row, flexDirection: 'row', alignItems: 'center', gap: '8px' } },
          h('input', {
            type: 'checkbox',
            checked: valueOf('tunnel') !== false,
            onChange: event => update('tunnel', event.target.checked),
          }),
          h('span', { style: styles.label }, '启动 cloudflared 隧道'),
        ),
        h('div', { style: styles.actions },
          h('button', {
            style: styles.button,
            type: 'button',
            disabled: saving,
            onClick: save,
          }, saving ? '保存中…' : '保存'),
          message === '' ? null : h('span', { style: styles.status }, message),
        ),
        h('p', { style: styles.hint },
          'webhook 签名密钥不在这里编辑：它由 Host 生成并保存在凭据存储中，在本机执行 ',
          h('code', { style: styles.mono }, 'curl http://localhost:' + String(accepted.port ?? 45871) + String(valueOf('path') || '/webhook')),
          ' 查看地址与密钥（公网访问不会返回密钥）；轮换：POST 本机 /webhook?rotate=1&token=当前密钥。'),
      )
    }

    return {
      inject: ['slots', 'remote', 'remote.workspace'],
      apply(ctx) {
        const workspaceRemote = ctx.remote === undefined ? undefined : ctx.remote.workspace
        ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: 'dsh-webhook-trigger#webhook-trigger',
        }, props => h(RowConfigForm, { ...props, workspaceRemote })))
      },
    }
  },
})
