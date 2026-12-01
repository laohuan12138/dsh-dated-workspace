// Regression: a reasoning model that answers with thinking only, and a model
// that answers with a non-name ("未提供"), must both end up with a real name
// instead of leaving the placeholder folder name behind.
import { apply } from '../index.js'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let fails = 0
const check = (name, cond, extra = '') => {
  if (cond) console.log(`ok   ${name}`)
  else { fails++; console.log(`FAIL ${name} ${extra}`) }
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

/** A host whose model answers with the given texts, in order. */
function makeHost(workspace, answers) {
  const state = { current: undefined, calls: [], handlers: new Map() }
  const queue = [...answers]
  const api = { state, handlers: state.handlers }
  api.llm = {
    async prepareCall(config, _signal, configure) {
      state.calls.push({ ...config })
      const controls = configure ? configure({ ...config }, { reasoning: { efforts: [{ id: 'off' }] } }) : config
      const answer = queue.length > 1 ? queue.shift() : queue[0]
      return {
        config: controls,
        stream: async function* () {
          if (answer) yield { type: 'text-delta', text: answer }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }
  api.ctx = {
    effect: (fn) => fn(),
    on: (n, fn) => { state.handlers.set(n, fn); return () => {} },
    get: (n) => n === 'llm' ? api.llm
      : n === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'p', model: 'm' }) }
      : n === 'agents' ? { get: () => api.agent }
      : undefined,
    logger: { warn: (m) => console.log('   warn:', m) },
    workingDirectory: {
      defaultDirectory: workspace,
      get: () => state.current,
      set: async (_a, d) => { state.current = d },
    },
  }
  return api
}

const config = (workspace) => ({
  enabled: true, workspace, folderName: '{date}-{title}', titleChars: 10,
  summaryMode: 'ai', summaryChars: 15, summaryTimeoutMs: 5000,
  collision: 'suffix', createMode: 'immediate',
})
const userMessage = (text) => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
const makeSession = (id, cwd) => {
  const log = []
  return { id, header: { id, cwd, createdAt: new Date().toISOString(), origin: 'user' }, snapshotEvents: () => log, append: (t, d) => log.push({ type: t, data: d }), log }
}

// ---- 1. empty first answer is retried inline with a wider budget ----------
{
  const workspace = await mkdtemp(join(tmpdir(), 'dw-empty-'))
  const session = makeSession('session-empty-1', workspace)
  const host = makeHost(workspace, ['', '插件异常排查'])
  host.agent = { session }
  host.state.current = workspace
  apply(host.ctx, config(workspace))
  await host.handlers.get('agent/created')({ agent: host.agent })
  await wait(60)
  const msg = userMessage('排查一下这个插件为什么会异常')
  session.append('user/message', msg)
  await host.handlers.get('agent/pre-step')({ agent: host.agent, messages: [msg] }, () => Promise.resolve())
  await wait(250)
  const entries = await readdir(workspace)
  check('empty answer is retried within the same turn', host.state.calls.length === 2, String(host.state.calls.length))
  check('retry widens the output budget', host.state.calls[1].maxTokens > host.state.calls[0].maxTokens, JSON.stringify(host.state.calls.map((c) => c.maxTokens)))
  check('folder gets the name from the retry', entries[0].endsWith('-插件异常排查'), entries[0])
  await rm(workspace, { recursive: true, force: true })
}

// ---- 2. a non-name ("未提供") is refused, not written to a folder ----------
{
  const workspace = await mkdtemp(join(tmpdir(), 'dw-nonname-'))
  const session = makeSession('session-nonname-1', workspace)
  const host = makeHost(workspace, ['未提供'])
  host.agent = { session }
  host.state.current = workspace
  apply(host.ctx, config(workspace))
  await host.handlers.get('agent/created')({ agent: host.agent })
  await wait(60)
  const msg = userMessage('看看这个构建为什么不通过')
  session.append('user/message', msg)
  await host.handlers.get('agent/pre-step')({ agent: host.agent, messages: [msg] }, () => Promise.resolve())
  await wait(250)
  const entries = await readdir(workspace)
  check('non-name is refused', !entries[0].includes('未提供'), entries[0])
  check('folder falls back to the sliced title', entries[0].endsWith('-看看这个构建为什么不'), entries[0])
  await rm(workspace, { recursive: true, force: true })
}

console.log(fails === 0 ? 'ALL PASS' : `${fails} FAILURES`)
process.exit(fails === 0 ? 0 : 1)

