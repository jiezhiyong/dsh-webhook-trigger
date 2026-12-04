/**
 * Browser half of the webhook trigger bundle: the row configuration page.
 *
 * The page reads the row's accepted configuration from the Plugin Manager and
 * writes fields back through the Host's configuration editor, so a value typed
 * here lands in the user's profile layer, never in the published bundle.
 */
window.__ModuleLoader__.load({
  id: 'dsh-webhook-trigger',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const TEXT_FIELDS = [
      { key: 'cwd', label: '新会话工作目录 (cwd)', hint: '留空则用 Host 默认项目目录。排查类技能需要指向业务仓库。' },
      { key: 'skills', label: '技能 (skills)', hint: '逗号分隔可多选，例如 troubleshoot, sentry-fix-issues；新会话会依次加载。' },
      { key: 'publicHostname', label: '固定域名 (publicHostname)', hint: 'named tunnel 的对外地址，例如 https://hooks.example.com；留空则用随机 trycloudflare 域名。' },
      { key: 'tunnelTokenFile', label: '隧道 token 文件 (tunnelTokenFile)', hint: '把 cloudflared tunnel token 写进这个文件，密钥就不进配置。' },
      { key: 'path', label: '路径 (path)', hint: 'webhook 接收路径，默认 /webhook。' },
    ]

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

    function RowConfigForm(props) {
      const form = props.form
      const accepted = form?.state?.value ?? {}
      const [draft, setDraft] = React.useState({})
      const [message, setMessage] = React.useState('')
      const [saving, setSaving] = React.useState(false)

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
          setMessage(acceptedWrite ? '已保存；插件会用新配置重启。' : 'Host 拒绝了这次写入，请重试。')
          if (acceptedWrite) setDraft({})
        } catch (error) {
          setMessage(`保存失败：${String(error)}`)
        } finally {
          setSaving(false)
        }
      }

      return h('div', { style: styles.wrap },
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
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: 'dsh-webhook-trigger#webhook-trigger',
        }, RowConfigForm))
      },
    }
  },
})
