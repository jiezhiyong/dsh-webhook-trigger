/** Unit tests for the pure parsing, templating, and de-duplication helpers. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { asTaskTitle, buildPrompt, dedupeKey, pickIssue, renderTemplate, resolveOptions } from '../index.js'

/** The legacy Webhooks-plugin payload shape, captured from a real Sentry delivery. */
const FLAT = {
  id: '1616759',
  project: 'tcloan-h5',
  project_name: 'tcloan-h5',
  project_slug: 'tcloan-h5',
  level: 'error',
  culprit: 'raven.scripts.runner in main',
  message: 'This is an example Python exception',
  url: 'https://sentry.example/issues/1616759/?referrer=webhooks_plugin',
  triggering_rules: [],
  event: { event_id: 'abc', level: 'error', environment: 'prod', logentry: { formatted: 'inner message' } },
}

/** The internal-integration payload shape. */
const NESTED = {
  action: 'created',
  data: {
    issue: {
      id: '42', shortId: 'APP-42', title: '支付超时', culprit: 'src/pay.ts in run',
      permalink: 'https://sentry.example/issues/42/',
      project: { slug: 'tcloan-h5' }, level: 'error',
    },
    event: { environment: 'prod', level: 'error' },
  },
}

test('pickIssue reads the legacy flat shape', () => {
  const issue = pickIssue(FLAT)
  assert.equal(issue.issueId, '1616759')
  assert.equal(issue.title, 'This is an example Python exception')
  assert.equal(issue.url, FLAT.url)
  assert.equal(issue.project, 'tcloan-h5')
  assert.equal(issue.culprit, 'raven.scripts.runner in main')
  assert.equal(issue.environment, 'prod')
  assert.equal(issue.level, 'error')
})

test('pickIssue reads the nested internal-integration shape', () => {
  const issue = pickIssue(NESTED)
  assert.equal(issue.issueId, '42')
  assert.equal(issue.shortId, 'APP-42')
  assert.equal(issue.title, '支付超时')
  assert.equal(issue.project, 'tcloan-h5')
  assert.equal(issue.action, 'created')
})

test('pickIssue tolerates non-object payloads', () => {
  for (const value of [null, 42, 'text', [], undefined]) {
    const issue = pickIssue(value)
    assert.equal(issue.issueId, '')
    assert.equal(issue.title, '')
  }
})

test('asTaskTitle prefers shortId, then title, then the issue id', () => {
  assert.equal(asTaskTitle(pickIssue(NESTED)), 'Webhook：APP-42')
  assert.equal(asTaskTitle(pickIssue(FLAT)), 'Webhook：This is an example Python exception')
  assert.equal(asTaskTitle(pickIssue({ id: '777' })), 'Webhook：#777')
  assert.equal(asTaskTitle(pickIssue({})), 'Webhook：未命名消息')
})

test('asTaskTitle stays within the 120-character Schedule limit', () => {
  const long = { id: '1', message: 'x'.repeat(400) }
  assert.ok([...asTaskTitle(pickIssue(long))].length <= 120)
})

test('dedupeKey falls back to a body digest only without an identity', () => {
  assert.equal(dedupeKey(pickIssue(FLAT), '{"a":1}'), '1616759')
  assert.equal(dedupeKey(pickIssue(NESTED), '{"a":1}'), '42')
  const first = dedupeKey(pickIssue({}), '{"a":1}')
  const second = dedupeKey(pickIssue({}), '{"a":2}')
  assert.notEqual(first, second)
  assert.match(first, /^body:[0-9a-f]{16}$/)
})

test('renderTemplate resolves Sentry shorthands and falls back to payload keys', () => {
  const named = { title: '', now: '2026-12-07 12:00:00' }
  assert.equal(renderTemplate('{{title}}', named, { title: 'flat title' }), 'flat title')
  assert.equal(renderTemplate('{{now}}', named, {}), '2026-12-07 12:00:00')
  assert.equal(renderTemplate('x{{missing}}y', named, {}), 'xy')
  assert.equal(renderTemplate('{{data.issue.title}}', named, NESTED), '支付超时')
})

test('buildPrompt uses the default template and appends the payload', () => {
  const prompt = buildPrompt(pickIssue(FLAT), resolveOptions({}), JSON.stringify(FLAT), FLAT)
  assert.match(prompt, /技能处理这条 webhook 消息/)
  assert.match(prompt, /## webhook 原始内容/)
  assert.match(prompt, /1616759/)
})

test('buildPrompt does not duplicate the payload when the template embeds {{body}}', () => {
  const options = resolveOptions({ promptTemplate: 'payload: {{body}}', skills: ['troubleshoot'] })
  const prompt = buildPrompt(pickIssue(FLAT), options, JSON.stringify(FLAT), FLAT)
  assert.equal(prompt.match(/## webhook 原始内容/g), null)
  assert.match(prompt, /1616759/)
})

test('resolveOptions normalizes skills, paths, and defaults', () => {
  const options = resolveOptions({ skills: [' a ', 'a', 'b'], path: 'hook', cooldownMinutes: 5, maxPerHour: 3 })
  assert.deepEqual(options.skills, ['a', 'b'])
  assert.equal(options.path, '/hook')
  assert.equal(options.cooldownMinutes, 5)
  assert.equal(options.maxPerHour, 3)
  assert.deepEqual(resolveOptions({}).skills, ['troubleshoot'])
})
