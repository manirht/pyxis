import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { startApi } from '../src/api/server.ts'
import { openService } from '../src/service.ts'
import { RunStore, type RunEvent } from '../src/store.ts'
import { pinInput } from '../src/workspace.ts'
import type { AgentCall, RunRecord } from '../src/types.ts'
import { renderRunReport } from '../src/run-report.ts'
import { issue, makeFixture } from './fixture.ts'

const agents = { A: { adapter: 'codex', model: 'fixture-a' }, B: { adapter: 'copilot', model: 'fixture-b' } }
const eventsAt = async (path: string) => (await readFile(path, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as RunEvent)
async function terminal(service: Awaited<ReturnType<typeof openService>>, id: string) {
  for (let i = 0; i < 400; i++) {
    const run = await service.get(id)
    if (run && ['failed', 'finalized', 'unresolved'].includes(run.status) && !run.cleanupPending) return run
    await delay(20)
  }
  throw new Error('Run did not finish')
}

test('running snapshots retain call audits without recording prompts while accepted history stays public', async t => {
  const f = await makeFixture()
  t.after(f.cleanup)
  const runsDir = join(f.root, 'runs')
  const calls: AgentCall[] = []
  let first!: () => void
  let release!: () => void
  const started = new Promise<void>(resolve => { first = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  const adapter = async (call: AgentCall) => {
    calls.push(call)
    if (call.stage === 'investigate') {
      if (calls.filter(value => value.stage === 'investigate').length === 2) first()
      await gate
      return { hypothesis: 'HYPOTHESIS_' + call.role, evidence: [f.evidence], gaps: ['GAP_' + call.role] }
    }
    if (call.stage === 'critique') return { assessment: 'ASSESSMENT_' + call.role, evidence: [], objections: [] }
    if (call.stage === 'draft') return { cause: 'CAUSE', explanation: 'FINAL_EXPLANATION', evidence: [f.evidence], gaps: ['FINAL_GAP'] }
    const input = JSON.parse(call.prompt.split('Stage inputs:\n').at(-1)!)
    return { version: input.version, digest: input.digest, decision: 'approve', objections: [] }
  }
  const service = await openService({ runsDir, tempRoot: join(f.root, 'worktrees'), adapters: { A: adapter, B: adapter },
    claudeModel: 'fixture-a', codexModel: 'fixture-b', deferStart: true })
  t.after(service.close)
  const api = await startApi(service, 0)
  t.after(api.close)
  const run = await service.submit({ repo: f.repo, issue, base: f.base })
  await assert.rejects(readFile(join(runsDir, run.id, 'REPORT.md')), { code: 'ENOENT' })
  service.start()
  await started
  assert.equal((await service.get(run.id))?.status, 'running')
  await assert.rejects(readFile(join(runsDir, run.id, 'REPORT.md')), { code: 'ENOENT' })
  const runningReport = await service.report(run.id)
  assert.ok(runningReport?.includes('not reached a terminal outcome'))
  assert.ok(runningReport?.includes(f.head))
  assert.ok(runningReport?.includes(f.base))
  assert.deepEqual(await service.artifacts(run.id), {})
  try { await assert.rejects(stat(join(runsDir, run.id, 'prompts')), { code: 'ENOENT' }) }
  finally { release() }
  const finished = await terminal(service, run.id)
  assert.equal(finished.status, 'finalized')
  await assert.rejects(stat(join(runsDir, run.id, 'prompts')), { code: 'ENOENT' })
  const report = await (await fetch(api.origin + '/runs/' + run.id + '/report', { headers: { Authorization: 'Bearer ' + api.accessToken } })).text()
  for (const text of ['HYPOTHESIS_A', 'HYPOTHESIS_B', 'GAP_A', 'GAP_B', 'ASSESSMENT_A', 'ASSESSMENT_B',
    'CAUSE', 'FINAL_EXPLANATION', 'FINAL_GAP', f.evidence.excerpt, f.head, f.base, finished.proposalDigests.v1!]) {
    assert.ok(report.includes(text), 'missing report content: ' + text)
  }
  const artifacts = await service.artifacts(run.id)
  assert.ok(Object.keys(artifacts).every(name => report.includes(name)))
  const audit = await eventsAt(join(runsDir, run.id, 'events.jsonl'))
  const starts = audit.filter(event => event.kind === 'call-started')
  const ends = audit.filter(event => event.kind === 'call-finished')
  assert.equal(starts.length, 7)
  assert.equal(ends.length, 7)
  for (const start of starts) {
    const end = ends.find(event => event.stage === start.stage && event.role === start.role && event.attempt === start.attempt)
    assert.equal(end?.status, 'validated')
    assert.equal(end?.startedAt, start.startedAt)
    assert.ok(end?.finishedAt)
    assert.ok((end?.durationMs ?? -1) >= 0)
    assert.equal(start.provider, finished.agents[start.role!].adapter)
    assert.equal(start.model, finished.agents[start.role!].model)
    assert.ok(!Object.hasOwn(start, 'prompt'))
  }
  assert.ok(audit.some(event => event.kind === 'run-state' && event.status === 'finalized'))
  assert.equal((await service.list())[0]?.id, run.id)
  assert.equal(service.storageRoot, runsDir)
  assert.deepEqual(service.reviewers, finished.agents)
  const history = await (await fetch(api.origin + '/runs', { headers: { Authorization: 'Bearer ' + api.accessToken } })).json() as { reviewers: RunRecord['agents'] }
  assert.deepEqual(history.reviewers, finished.agents)
  // The downloadable report is rebuilt from canonical records, rather than serving a stale cache.
  await writeFile(join(runsDir, run.id, 'REPORT.md'), 'STALE_CONTENT')
  assert.equal(await service.report(run.id), report)
  assert.equal(await readFile(join(runsDir, run.id, 'REPORT.md'), 'utf8'), 'STALE_CONTENT')
})

test('rejected output stays private without recording retry prompts across terminal failure and restart', async t => {
  const f = await makeFixture()
  t.after(f.cleanup)
  const runsDir = join(f.root, 'runs')
  const store = new RunStore(runsDir)
  await mkdir(runsDir)
  const run = await store.create(await pinInput({ repo: f.repo, issue }), agents)
  let attempts = 0
  const privateText = 'PRIVATE_REJECTED_OUTPUT_NEVER_PUBLISH'
  const service = await openService({ runsDir, tempRoot: join(f.root, 'worktrees'), adapters: {
    A: async () => ({ hypothesis: 'Accepted peer report', evidence: [f.evidence], gaps: [] }),
    B: async () => {
      for (let i = 0; !(await store.get(run.id))!.artifacts.includes('reports/A.json'); i++) {
        assert.ok(i < 400, 'peer report was not published')
        await delay(20)
      }
      attempts++
      return privateText
    },
  } })
  const failed = await terminal(service, run.id)
  assert.equal(failed.status, 'failed')
  assert.equal(attempts, 3)
  assert.ok(failed.error?.message.includes('3 attempts'))
  const report = await service.report(run.id)
  const artifacts = await service.artifacts(run.id)
  assert.ok(report?.includes('Accepted peer report'))
  assert.ok(report?.includes('attempts/investigate/B-3.json'))
  assert.ok(!report?.includes(privateText))
  assert.ok(!JSON.stringify(artifacts).includes(privateText))
  await assert.rejects(stat(join(runsDir, run.id, 'prompts')), { code: 'ENOENT' })
  const audit = await eventsAt(join(runsDir, run.id, 'events.jsonl'))
  assert.equal(audit.filter(event => event.kind === 'call-finished' && event.role === 'B' && event.status === 'rejected').length, 3)
  assert.ok(!JSON.stringify(audit).includes(privateText))
  await service.close()
  const reopened = await openService({ runsDir })
  try {
    assert.equal((await reopened.list())[0]?.status, 'failed')
    assert.equal(await reopened.report(run.id), report)
    assert.deepEqual(await reopened.artifacts(run.id), artifacts)
    const diagnostic = join(runsDir, run.id, 'diagnostics/investigate/B-3.json')
    if (process.platform === 'win32') await assert.rejects(readFile(diagnostic), { code: 'ENOENT' })
    else assert.ok((await readFile(diagnostic, 'utf8')).includes(privateText))
  } finally { await reopened.close() }
})

test('recent history is bounded, sorted and compatible with legacy terminal records without audits', async t => {
  const f = await makeFixture()
  t.after(f.cleanup)
  const root = join(f.root, 'runs')
  await mkdir(root)
  const store = new RunStore(root)
  const template = await store.create(await pinInput({ repo: f.repo, issue }), agents)
  const records: RunRecord[] = []
  for (let i = 0; i < 102; i++) {
    const id = randomUUID()
    const run = { ...template, id, status: 'failed' as const, stage: 'investigate',
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), finishedAt: '2026-01-02T00:00:00Z' }
    records.push(run)
    await mkdir(join(root, id))
    await writeFile(join(root, id, 'run.json'), JSON.stringify(run))
  }
  const listing = await store.list()
  assert.equal(listing.length, 100)
  const expected = [...records, template].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id)).slice(0, 100)
  assert.deepEqual(listing.map(run => run.id), expected.map(run => run.id))
  await mkdir(join(root, 'validation'))
  assert.equal((await store.list()).length, 100)
  const legacy = records[0]!
  const service = await openService({ runsDir: root, deferStart: true })
  try {
    const report = await service.report(legacy.id)
    assert.ok(report?.includes(legacy.id))
    assert.equal((await service.get(legacy.id))?.status, 'failed')
    assert.equal(await service.report('missing'), null)
  } finally { await service.close() }
  const invalid = randomUUID()
  await mkdir(join(root, invalid))
  await writeFile(join(root, invalid, 'run.json'), '{ truncated')
  assert.equal((await store.list()).length, 100)
})


test('call audits omit prompt files on every platform and preserve raw rejection privacy', async t => {
  const f = await makeFixture()
  t.after(f.cleanup)
  const input = await pinInput({ repo: f.repo, issue })
  const privateOutput = 'PRIVATE_RAW_REJECTED_RESPONSE'
  for (const platform of ['win32', 'linux'] as const) {
    const root = join(f.root, platform)
    await mkdir(root)
    const store = new RunStore(root, platform)
    const run = await store.create(input, agents)
    await store.change(run.id, value => { value.status = 'running'; value.stage = 'investigate' })
    const call = await store.startCall(run.id, { stage: 'investigate', action: 'investigate', role: 'A', attempt: 1 })
    await store.finishCall(run.id, call, 'rejected', 'json')
    await store.recordRejection(run.id, 'attempts/investigate/A-1.json', {
      stage: 'investigate', role: 'A', attempt: 1, category: 'json', message: 'Invalid JSON response.', willRetry: false,
    }, privateOutput)
    await store.publish(run.id, 'reports/B.json', { hypothesis: 'Safe accepted output', evidence: [f.evidence], gaps: [] })
    await store.finish(run.id, { status: 'failed', stage: 'investigate', error: { message: 'Fixture stopped' },
      artifacts: (await store.get(run.id))!.artifacts })
    const retain = process.platform !== 'win32' && platform !== 'win32'
    await assert.rejects(stat(join(root, run.id, 'prompts')), { code: 'ENOENT' })
    const diagnostic = join(root, run.id, 'diagnostics/investigate/A-1.json')
    if (retain) assert.equal((await stat(diagnostic)).mode & 0o777, 0o600)
    else await assert.rejects(readFile(diagnostic), { code: 'ENOENT' })
    const publicData = JSON.stringify(await store.artifacts(run.id)) + await store.report(run.id)
    assert.ok(publicData.includes('Safe accepted output'))
    assert.ok(!publicData.includes(privateOutput))
    const audit = await eventsAt(join(root, run.id, 'events.jsonl'))
    assert.equal(audit.filter(event => event.kind === 'call-finished').length, 1)
    assert.ok(audit.every(event => !Object.hasOwn(event, 'prompt')))
    assert.ok(!JSON.stringify(audit).includes(privateOutput))
  }
})

test('a terminal run with a corrupt artifact does not prevent service startup', async t => {
  const f = await makeFixture()
  t.after(f.cleanup)
  const root = join(f.root, 'runs')
  await mkdir(root)
  const store = new RunStore(root)
  const run = await store.create(await pinInput({ repo: f.repo, issue }), agents)
  await store.change(run.id, r => { r.status = 'running' })
  await store.publish(run.id, 'reports/A.json', { hypothesis: 'Saved report', evidence: [], gaps: [] })
  await store.finish(run.id, { status: 'failed', stage: 'investigate', error: { message: 'Original failure' }, artifacts: ['reports/A.json'] })
  await writeFile(join(root, run.id, 'reports/A.json'), '{ truncated')
  const service = await openService({ runsDir: root, deferStart: true })
  t.after(service.close)
  assert.equal((await service.get(run.id))?.status, 'failed')
  await assert.rejects(service.report(run.id), SyntaxError)
})

test('failed derived report and audit writes do not reject committed state or hide the original failure', async t => {
  const f = await makeFixture()
  t.after(f.cleanup)
  const root = join(f.root, 'runs')
  await mkdir(root)
  const store = new RunStore(root)
  const run = await store.create(await pinInput({ repo: f.repo, issue }), agents)
  await store.change(run.id, r => { r.status = 'running'; r.stage = 'investigate' })
  for (const name of ['REPORT.md', 'events.jsonl']) {
    const file = join(root, run.id, name)
    await rm(file, { force: true })
    await mkdir(file)
  }
  const call = await store.startCall(run.id, { stage: 'investigate', action: 'investigate', role: 'A', attempt: 1 })
  await store.finishCall(run.id, call, 'rejected', 'schema')
  await store.recordRejection(run.id, 'attempts/investigate/A-1.json', { category: 'schema', willRetry: false }, 'Rejected input')
  await store.publish(run.id, 'reports/B.json', { hypothesis: 'Accepted peer report', evidence: [], gaps: [] })
  await store.finish(run.id, { status: 'failed', stage: 'investigate', error: { message: 'Original provider failure' }, artifacts: ['reports/B.json'] })
  await store.change(run.id, r => { r.cleanupPending = false })
  assert.equal((await store.get(run.id))?.error?.message, 'Original provider failure')
  assert.ok((await store.get(run.id))?.artifacts.includes('reports/B.json'))
  assert.ok((await store.artifacts(run.id))['attempts/investigate/A-1.json'])
  const service = await openService({ runsDir: root })
  t.after(service.close)
  const api = await startApi(service, 0)
  t.after(api.close)
  const response = await fetch(api.origin + '/runs/' + run.id + '/report', { headers: { Authorization: 'Bearer ' + api.accessToken } })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('Content-Type'), 'text/markdown; charset=utf-8')
  const report = await response.text()
  assert.ok(report.includes('Original provider failure'))
  assert.ok(report.includes('Accepted peer report'))
  assert.ok(!report.includes('Rejected input'))
  assert.ok((await stat(join(root, run.id, 'REPORT.md'))).isDirectory())
})

test('readable reports keep HTML and Markdown fence payloads inside longer literal fences', async t => {
  const f = await makeFixture()
  t.after(f.cleanup)
  const root = join(f.root, 'runs')
  await mkdir(root)
  const store = new RunStore(root)
  const run = await store.create(await pinInput({ repo: f.repo, issue }), agents)
  const payload = '<img src=x onerror=alert(1)>\n`\n```\n````\n## injected heading'
  const report = renderRunReport(run, { 'reports/A.json': { hypothesis: payload, evidence: [{ ...f.evidence, excerpt: payload }], gaps: ['`'] } })
  const fenced = '`````text\n' + payload + '\n`````'
  assert.equal(report.split(fenced).length - 1, 2)
  assert.ok(report.includes('```text\n`\n```'))
})

test('an audit failure while rejecting an answer does not hide its retry or prevent finalization', async t => {
  const f = await makeFixture()
  t.after(f.cleanup)
  const root = join(f.root, 'runs')
  let rejections = 0
  let release!: () => void
  const auditBroken = new Promise<void>(resolve => { release = resolve })
  const adapter = async (call: AgentCall) => {
    if (call.stage === 'investigate') {
      if (call.role === 'A') await auditBroken
      if (call.role === 'B' && rejections++ === 0) {
        const audit = join(root, call.runId, 'events.jsonl')
        try { await rm(audit); await mkdir(audit) } finally { release() }
        return 'bad JSON answer'
      }
      return { hypothesis: 'Unit mismatch', evidence: [f.evidence], gaps: [] }
    }
    if (call.stage === 'critique') return { assessment: 'Supported', evidence: [], objections: [] }
    if (call.stage === 'draft') return { cause: 'Unit mismatch', explanation: 'Seconds compared with milliseconds', evidence: [f.evidence], gaps: [] }
    const { version, digest } = JSON.parse(call.prompt.split('Stage inputs:\n').at(-1)!)
    return { version, digest, decision: 'approve', objections: [] }
  }
  const service = await openService({ runsDir: root, tempRoot: join(f.root, 'worktrees'), adapters: { A: adapter, B: adapter } })
  t.after(service.close)
  const run = await service.submit({ repo: f.repo, issue })
  assert.equal((await terminal(service, run.id)).status, 'finalized')
  assert.equal(rejections, 2)
  assert.ok((await service.artifacts(run.id))['attempts/investigate/B-1.json'])
})


test('a missing published artifact fails report downloads without replacing the saved report', async t => {
  const f = await makeFixture()
  t.after(f.cleanup)
  const root = join(f.root, 'runs')
  await mkdir(root)
  const store = new RunStore(root)
  const run = await store.create(await pinInput({ repo: f.repo, issue }), agents)
  await store.finish(run.id, { status: 'failed', stage: 'investigate', error: { message: 'Saved failure' }, artifacts: [] })
  const cache = join(root, run.id, 'REPORT.md')
  const saved = await readFile(cache, 'utf8')
  await rm(join(root, run.id, 'result.json'))
  const service = await openService({ runsDir: root, deferStart: true })
  t.after(service.close)
  const api = await startApi(service, 0)
  t.after(api.close)
  const response = await fetch(api.origin + '/runs/' + run.id + '/report', { headers: { Authorization: 'Bearer ' + api.accessToken } })
  assert.equal(response.status, 500)
  assert.deepEqual(await response.json(), { error: 'The local service could not complete the request.' })
  assert.deepEqual(await store.artifacts(run.id), { 'result.json': null })
  assert.equal(await readFile(cache, 'utf8'), saved)
})

test('a misfiled manifest stays unavailable without blocking healthy runs at startup', async t => {
  const f = await makeFixture()
  t.after(f.cleanup)
  const root = join(f.root, 'runs')
  await mkdir(root)
  const store = new RunStore(root)
  const input = await pinInput({ repo: f.repo, issue })
  const first = await store.create(input, agents)
  const second = await store.create({ ...input, issue: 'Another investigation' }, agents)
  for (const run of [first, second])
    await store.finish(run.id, { status: 'failed', stage: 'investigate', error: { message: run.id }, artifacts: [] })
  const firstCache = join(root, first.id, 'REPORT.md')
  const secondCache = join(root, second.id, 'REPORT.md')
  const savedFirst = await readFile(firstCache, 'utf8')
  const savedSecond = await readFile(secondCache, 'utf8')
  const manifest = (await store.get(first.id))!
  const misfiled = JSON.stringify({ ...manifest, id: second.id })
  await writeFile(join(root, first.id, 'run.json'), misfiled)
  const service = await openService({ runsDir: root, deferStart: true })
  t.after(service.close)
  assert.deepEqual((await service.list()).map(run => run.id), [second.id])
  assert.equal((await service.get(second.id))?.id, second.id)
  assert.equal(await store.get(first.id), null)
  assert.equal(await store.report(first.id), null)
  assert.deepEqual(await store.artifacts(first.id), {})
  const api = await startApi(service, 0)
  t.after(api.close)
  for (const suffix of ['', '/artifacts', '/report']) {
    const response = await fetch(api.origin + '/runs/' + first.id + suffix, { headers: { Authorization: 'Bearer ' + api.accessToken } })
    assert.equal(response.status, 404)
    assert.deepEqual(await response.json(), { error: 'Run not found.' })
  }
  assert.equal(await readFile(join(root, first.id, 'run.json'), 'utf8'), misfiled)
  assert.equal(await readFile(firstCache, 'utf8'), savedFirst)
  assert.equal(await readFile(secondCache, 'utf8'), savedSecond)
})

test('a malformed manifest is skipped without blocking healthy runs at startup', async t => {
  const f = await makeFixture()
  t.after(f.cleanup)
  const root = join(f.root, 'runs')
  await mkdir(root)
  const store = new RunStore(root)
  const input = await pinInput({ repo: f.repo, issue })
  const healthy = await store.create(input, agents)
  const broken = await store.create({ ...input, issue: 'Another investigation' }, agents)
  for (const run of [healthy, broken])
    await store.finish(run.id, { status: 'failed', stage: 'investigate', error: { message: run.id }, artifacts: [] })
  const manifest = 'PRIVATE_ISSUE_TEXT'
  await writeFile(join(root, broken.id, 'run.json'), manifest)
  const warning = t.mock.method(console, 'error', () => {})
  const service = await openService({ runsDir: root, deferStart: true })
  t.after(service.close)
  assert.deepEqual(warning.mock.calls.map(call => call.arguments), [
    ['Saved run manifest could not be read at startup', broken.id],
  ])
  assert.deepEqual((await service.list()).map(run => run.id), [healthy.id])
  await assert.rejects(service.get(broken.id), SyntaxError)
  assert.equal(await readFile(join(root, broken.id, 'run.json'), 'utf8'), manifest)
})

test('startup fails when it cannot save an interrupted run result', async t => {
  const f = await makeFixture()
  t.after(f.cleanup)
  const root = join(f.root, 'runs')
  await mkdir(root)
  const store = new RunStore(root)
  const run = await store.create(await pinInput({ repo: f.repo, issue }), agents)
  await store.change(run.id, saved => { saved.status = 'running'; saved.stage = 'investigate' })
  const writeError = new Error('Could not save interrupted result')
  t.mock.method(RunStore.prototype, 'finish', async () => { throw writeError })
  await assert.rejects(async () => {
    const service = await openService({ runsDir: root, deferStart: true })
    await service.close()
  }, writeError)
})

test('a paused report read does not block another run from publishing', async t => {
  const f = await makeFixture()
  t.after(f.cleanup)
  const root = join(f.root, 'runs')
  await mkdir(root)
  const store = new RunStore(root)
  const input = await pinInput({ repo: f.repo, issue })
  const first = await store.create(input, agents)
  const second = await store.create(input, agents)
  await store.change(second.id, run => { run.status = 'running' })
  let entered!: () => void, release!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  const get = store.get.bind(store)
  t.mock.method(store, 'get', async (id: string) => {
    if (id === first.id) { entered(); await gate }
    return get(id)
  })
  const report = store.report(first.id)
  await started
  try {
    await Promise.race([
      store.publish(second.id, 'reports/A.json', { hypothesis: 'Accepted while reading', evidence: [], gaps: [] }),
      delay(1500).then(() => { throw new Error('Report read blocked the writer queue') }),
    ])
  } finally { release() }
  assert.ok((await report)?.includes(first.id))
  assert.ok((await store.artifacts(second.id))['reports/A.json'])
})
