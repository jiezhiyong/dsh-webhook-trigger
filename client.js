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
      { key: 'tunnelTokenFile', label: '隧道 token 文件 (tunnelTokenFile)', hint: '把 cloudflared tunnel token 写进这个文件，密钥就不进配置。' },
      { key: 'path', label: '路径 (path)', hint: 'webhook 接收路径，默认 /webhook。' },
    ]

    const MANUAL = '__manual__'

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

    function RowConfigForm(props) {
      const form = props.form
      const accepted = form?.state?.value ?? {}
      const [draft, setDraft] = React.useState({})
      const [message, setMessage] = React.useState('')
      const [saving, setSaving] = React.useState(false)
      const [manualCwd, setManualCwd] = React.useState(false)
      const { items: workspaces, error: workspaceError } = useWorkspaces(props.workspaceRemote)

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
          setMessage(acceptedWrite ? '已保存，立即生效（隧道相关改动会在几秒内重连）。' : 'Host 拒绝了这次写入，请重试。')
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
            value: String(valueOf('promptTemplate')),
            spellCheck: false,
            onChange: event => update('promptTemplate', event.target.value),
          }),
          h('span', { style: styles.hint },
            '留空使用内置模板。只写自然语言即可（如「从 webhook 里取出 sentry issue id，用 {{skill}} 技能排查」）：'
            + '没引用数据占位符时会自动把 webhook 原始 JSON 附在末尾；用 {{title}} {{url}} {{issueId}} {{body}} '
            + '或 {{data.issue.title}} 这类占位符则按你写的来，不再重复贴 payload。'),
        ),
        h('label', { style: styles.row },
          h('span', { style: styles.label }, '去重窗口（分钟）'),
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
          h('code', { style: styles.mono }, 'curl http://127.0.0.1:' + String(accepted.port ?? 45871) + String(valueOf('path') || '/webhook')),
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
