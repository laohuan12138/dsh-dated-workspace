// Regression: a folder created just before a DSH restart must still get its
// AI name afterwards. The restart path adopts the folder by its marker; that
// adoption must not be read as "this folder is already named".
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

function makeHost(workspace) {
  const state = { current: undefined, modelCalls: [], handlers: new Map() }
  const api = { state, handlers: state.handlers }
  api.llm = {
    async prepareCall(config, _signal, configure) {
      state.modelCalls.push({ ...config })
      const controls = configure ? configure({ ...config }, { reasoning: { efforts: [{ id: 'off' }] } }) : config
      state.modelCalls[state.modelCalls.length - 1] = controls
      return {
        config: controls,
        stream: async function* () {
          yield { type: 'text-delta', text: '插件异常排查' }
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
  enabled: true,
  workspace,
  folderName: '{date}-{title}',
  titleChars: 10,
  summaryMode: 'ai',
  summaryChars: 15,
  summaryTimeoutMs: 5000,
  collision: 'suffix',
  createMode: 'immediate',
})

const userMessage = (text) => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
const makeSession = (id, cwd) => {
  const log = []
  return {
    id,
    header: { id, cwd, createdAt: new Date().toISOString(), origin: 'user' },
    snapshotEvents: () => log,
    append: (t, d) => log.push({ type: t, data: d }),
    log,
  }
}

// ---- process 1: opens a session, folder is created before any message -----
const workspace = await mkdtemp(join(tmpdir(), 'dw-restart-'))
const session = makeSession('session-ea85ed2d-aaa', workspace)
const host1 = makeHost(workspace)
host1.agent = { session }
host1.state.current = workspace
apply(host1.ctx, config(workspace))
await host1.handlers.get('agent/created')({ agent: host1.agent })
await wait(80)
const before = await readdir(workspace)
check('p1 creates the folder before the first message', before.length === 1, JSON.stringify(before))
check('p1 names it from the session id tail (no title yet)', /^2026-\d\d-\d\d-[0-9a-f]{8}$/.test(before[0]), before[0])
check('p1 asks the model nothing (no human text yet)', host1.state.modelCalls.length === 0, String(host1.state.modelCalls.length))

// ---- process 2: DSH restarts; the session is resumed with its message -----
host1.state.handlers.clear() // a new process starts with fresh listeners
const host2 = makeHost(workspace)
host2.agent = { session }
host2.state.current = join(workspace, before[0]) // replay: cwd already inside the folder
session.append('user/message', userMessage('排查一下这个插件为什么会异常，Computer Use 也不工作'))
apply(host2.ctx, config(workspace))

await host2.handlers.get('agent/pre-step')({ agent: host2.agent, messages: [userMessage('排查一下这个插件为什么会异常，Computer Use 也不工作')] }, () => Promise.resolve())
await wait(300)
const after = await readdir(workspace)
check('p2 still sees exactly one folder', after.length === 1, JSON.stringify(after))
check('p2 asked the model for a name after the restart', host2.state.modelCalls.length >= 1, String(host2.state.modelCalls.length))
check('p2 renamed the folder to the AI summary', after[0].endsWith('-插件异常排查'), after[0])

await rm(workspace, { recursive: true, force: true })
console.log(fails === 0 ? 'ALL PASS' : `${fails} FAILURES`)
process.exit(fails === 0 ? 0 : 1)
