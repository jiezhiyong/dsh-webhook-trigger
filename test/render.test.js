/**
 * Renders the configuration component with a stub React, so a broken field or a
 * missing variable fails here instead of leaving the real page blank.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const React = {
  createElement(type, props, ...children) {
    return { type, props: { ...(props ?? {}), children: children.flat(Infinity) } }
  },
  useState(initial) { return [typeof initial === 'function' ? initial() : initial, () => {}] },
  useEffect() {},
}

async function loadComponent() {
  let registered
  const win = { __ModuleLoader__: { load(mod) { registered = mod } } }
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  new Function('window', source)(win)
  const mod = registered.factory(name => {
    if (name === 'react') return React
    throw new Error(`unexpected require: ${name}`)
  })
  let component
  mod.apply({
    slots: { inject: (_name, cb) => cb(), register: (_options, value) => { component = value } },
    remote: { workspace: {} },
  })
  return { id: registered.id, inject: mod.inject, component }
}

/** Walk the element tree, invoking function components like React would. */
function renderText(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(renderText).join(' ')
  if (typeof node.type === 'function') return renderText(node.type(node.props))
  // Input values live in props, not children, so include them for assertions.
  const own = typeof node.props?.value === 'string' ? `${node.props.value} ` : ''
  return own + (node.props?.children ?? []).map(renderText).join(' ')
}

const readyForm = {
  state: {
    status: 'ready',
    value: {
      path: '/webhook', skills: ['troubleshoot'], publicHostname: 'https://hooks.example.com',
      promptTemplate: '', cooldownMinutes: 30, maxPerHour: 10, tunnel: true,
    },
    revision: 0,
    writable: true,
  },
  mutate: async () => true,
}

test('the client module registers a row configuration page', async () => {
  globalThis.fetch = async () => { throw new Error('offline') }
  const { id, inject, component } = await loadComponent()
  assert.equal(id, 'dsh-webhook-trigger')
  assert.ok(inject.includes('slots'))
  assert.equal(typeof component, 'function')
})

test('the page view renders every field', async () => {
  globalThis.fetch = async () => { throw new Error('offline') }
  const { component } = await loadComponent()
  const text = renderText(component({ view: 'page', form: readyForm }))
  for (const label of ['接收地址', '新会话工作区', 'prompt 模板', '每小时上限', '去重窗口', '保存']) {
    assert.ok(text.includes(label), `missing ${label}`)
  }
  assert.ok(text.includes('https://hooks.example.com/webhook'), 'falls back to the configured public URL')
})

test('the default template is shown when the stored one is empty', async () => {
  globalThis.fetch = async () => { throw new Error('offline') }
  const { component } = await loadComponent()
  const text = renderText(component({ view: 'page', form: readyForm }))
  assert.ok(text.includes('技能处理这条 webhook 消息'), 'default template rendered into the textarea')
})

test('the summary view stays short and the missing-form case explains itself', async () => {
  globalThis.fetch = async () => { throw new Error('offline') }
  const { component } = await loadComponent()
  assert.match(renderText(component({ view: 'summary', form: readyForm })), /配置接收地址/)
  assert.match(renderText(component({ view: 'page', form: undefined })), /没有可编辑配置/)
})
