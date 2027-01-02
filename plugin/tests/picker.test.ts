import { expect, mock, test } from 'claude-code/testing'
import type { Plugin } from 'claude-code/testing'

import type { AutoModelState } from '../types'
import { EMPTY, SHAPE } from '../hooks/picker'
import { DECISIONS_KEEP } from '../hooks/rules'
import type { Decision, TopicView } from '../hooks/rules'

const NOW = 1_800_000_000_000

// The main thread's cache and context as the engine measures them.
type Cache = { tokens?: number; isWarm?: boolean }
const SMALL: Cache = { tokens: 12_000, isWarm: true }
const WARM_BIG: Cache = { tokens: 150_000, isWarm: true }
const COLD_BIG: Cache = { tokens: 150_000, isWarm: false }
// From a compaction to the next response, the engine gives no size.
const COMPACTED: Cache = { isWarm: true }

// A classifier reply for the tests, its fields in the contract's order.
const reply = (p: { model: string; effort: string; reason?: string; size?: string; feasibility?: string; effortReason?: string }) => ({
  size: p.size ?? 'medium',
  model: p.model,
  modelReason: p.reason ?? '',
  feasibility: p.feasibility ?? 'switch',
  effort: p.effort,
  effortReason: p.effortReason ?? '',
})

type Options = {
  cache?: Cache
  auto?: Partial<AutoModelState>
  /** The topics mod's register as it stores it; absent: the mod is not there. */
  topics?: unknown
  pick?: object | string | null
  dropPrompts?: boolean
  /** The started subagent as the engine keeps it: its definition's model and effort, if any. */
  agent?: object
  /** The model the engine resolves for a spawned subagent; absent, the call's or its parent's. */
  spawned?: string
  /** What context-guard publishes as the model asked for; absent: the mod is not there. */
  askedModel?: unknown
  /** What context-guard publishes as the turn the resumed work shares with another prompt. */
  sharedTurn?: unknown
  /** What the person answers to a held prompt's question: a label, `null` to dismiss it, or a function of the question. */
  answer?: string | null | ((question: string) => string | null | Promise<string | null>)
  /** The main conversation's rows, by uuid, oldest first. */
  rows?: string[]
  /** Every state write fails once the person answered a held prompt's question. */
  failWritesAfterAnswer?: boolean
  /** The engine's measures cannot be read. */
  usageFails?: boolean
  /** The test's engine, through which the spawned subagent starts and sends its first request before the spawn answers. */
  stepsBeforeSpawnAnswers?: any
  /** The tool uses each main-thread request answers with. */
  toolUses?: { id: string; name: string; input: unknown }[]
  /** Why the engine refuses a compaction, or each of the first ones; absent, it compacts. */
  compactSkip?: string | string[]
  /** What `gh issue view` gives: the issue, a failed exit, or `missing` when it cannot start. */
  gh?: { title: string; body: string } | 'failed' | 'missing'
}

// What a compaction leaves: its summary, at least.
const SUMMARY = [{ role: 'user', text: 'The conversation so far, summarized.', toolUses: [] }]

// Stands for what the mod stored, the topics mod's register, the engine's
// measures, the classifier's reply, the person's answers, and the bottom of
// each chain the tests raise.
const engine = (on: any, opts: Options) => {
  const values: Record<string, any> = { picker: { ...EMPTY, session: 's1', ...opts.auto } }
  let version = 1
  let session = 's1'
  let cache = opts.cache ?? {}
  let rows = opts.rows ?? []
  // How many of the oldest rows a compaction left behind: still listed, refused as anchors.
  let behind = 0
  let isFailing = false
  const seen = {
    asks: [] as string[],
    questions: [] as { question: string; options: string[] }[],
    steps: [] as any[],
    spawns: [] as any[],
    submitted: [] as string[],
    filled: [] as string[],
    compactions: 0,
    loads: [] as any[],
    commands: [] as (readonly string[])[],
    /** The prompts the mod sent, as the engine takes them. */
    sent: [] as any[],
    logs: [] as string[],
    isPickingDuringAsk: [] as boolean[],
    /** What the main thread was told, by the request it was told at. */
    told: [] as { step: number; text: string }[],
  }
  const clock = mock.clock(on, { now: NOW })
  on('session.id', () => ({ value: session }))
  on('process.run', (_: any, e: any) => {
    seen.commands.push(e.argv)
    if (opts.gh === undefined || opts.gh === 'missing') throw new Error('gh: command not found')
    const ran = { stderr: '', isStdoutTruncated: false, isStderrTruncated: false }
    if (opts.gh === 'failed') return { value: { ...ran, exitCode: 1, stdout: '', stderr: 'gh auth login' } }
    return { value: { ...ran, exitCode: 0, stdout: JSON.stringify(opts.gh) } }
  })
  on('session.usage', () => {
    if (opts.usageFails) throw new Error('no measures')
    return {
    value: { startedAt: 0, context: { window: 200_000, ...(cache.tokens === undefined ? {} : { tokens: cache.tokens }) }, rateLimits: [], ...(cache.isWarm === undefined ? {} : { promptCache: { isWarm: cache.isWarm, ttl: '5m' } }) },
    }
  })
  // The rows as the engine reads them: the newest, those a compaction left behind among them; or on from a row,
  // refused for one left behind or taken away by a rewind.
  const row = (uuid: string) => ({ role: 'user', text: uuid, toolUses: [], uuid })
  on('session.messages', (_: any, e: any) => {
    if (e.as === 'api') return { value: rows.map(() => ({ role: 'user', content: 'x' })) }
    if (e.after !== undefined) {
      const at = rows.indexOf(e.after)
      return { value: at < behind ? { deny: `${e.after} was left behind the last compaction` } : rows.slice(at + 1).map(row) }
    }
    return { value: rows.slice(-(e.last ?? 4096)).map(row) }
  })
  on('state.get', (_: any, e: any, next: any) => {
    if (e.plugin === 'auto-model' && e.key === 'picker') return { value: { value: { shape: SHAPE, value: values.picker }, version } }
    if (e.plugin === 'topics' && e.key === 'register') return { value: { value: opts.topics, version: 1 } }
    if (e.plugin === 'context-guard' && e.key === 'askedModel') return { value: { value: opts.askedModel, version: 1 } }
    if (e.plugin === 'context-guard' && e.key === 'sharedTurn') return { value: { value: opts.sharedTurn, version: 1 } }
    return next(e)
  })
  on('session.append', (_: any, e: any, next: any) => (seen.told.push({ step: seen.steps.length, text: e.message.content[0].text }), next(e)))
  on('state.set', (_: any, e: any, next: any) => {
    if (e.plugin !== 'auto-model') return next(e)
    if (isFailing) throw new Error('the store is gone')
    if (e.ifVersion !== undefined && e.ifVersion !== version) return { value: { isSet: false, version } }
    values.picker = e.value.value
    version += 1
    return { value: { isSet: true, version } }
  })
  on('model.complete', (_: any, e: any) => {
    seen.asks.push(e.prompt)
    seen.isPickingDuringAsk.push(values.picker.isPicking === true)
    const usage = { input_tokens: 400, output_tokens: 30, cache_read_input_tokens: 2000, cache_creation_input_tokens: 0 }
    if (opts.pick === null) return { value: { isAnswered: false, reason: 'empty-reply', usage } }
    const text = typeof opts.pick === 'string' ? opts.pick : JSON.stringify(reply((opts.pick as any) ?? { model: 'sonnet', effort: 'low', reason: 'a lookup' }))
    return { value: { isAnswered: true, text, usage, model: 'claude-haiku-5-5', isSchemaApplied: true } }
  })
  // The person's answer to `$.ui.ask`, which the engine raises as an AskUserQuestion call.
  on('tool.call', { tool: 'AskUserQuestion' }, async (_: any, e: any) => {
    const q = e.questions[0]
    seen.questions.push({ question: q.question, options: q.options.map((o: any) => o.label) })
    const answer = typeof opts.answer === 'function' ? await opts.answer(q.question) : opts.answer
    if (opts.failWritesAfterAnswer) isFailing = true
    if (answer === null || answer === undefined) return { deny: 'dismissed' }
    return { result: { questions: e.questions, answers: { [q.question]: answer } } }
  })
  on('agent.spawn', async (_: any, e: any) => {
    seen.spawns.push(e)
    const $ = opts.stepsBeforeSpawnAnswers
    if ($) {
      await $.turn.start({ text: e.prompt, turnId: 's1', agentId: 'a1' })
      await request($, { turnId: 's1', index: 0, model: opts.spawned ?? 'claude-opus-5-5', agentId: 'a1' })
    }
    return { model: opts.spawned ?? e.model ?? e.parentModel, agentId: 'a1' }
  })
  on('agent.list', () => ({ value: [{ id: 'a1', model: 'claude-opus-5-5', ...opts.agent }] }))
  on('turn.start', (_: any, e: any) => ({ turnId: e.turnId }))
  on('turn.complete', (_: any, e: any) => ({ text: e.answer }))
  on('turn.step', async function* (_: any, e: any) {
    seen.steps.push(e)
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: opts.toolUses ?? [], stopReason: 'end_turn', usage: null }
  })
  on('prompt.submit', (_: any, e: any) => {
    if (opts.dropPrompts) return { drop: 'refused' }
    seen.submitted.push(e.text)
    if (e.origin?.name === 'auto-model') seen.sent.push({ text: e.text, ...(e.origin.asUser ? { asUser: true } : {}) })
    return { text: e.text }
  })
  on('ui.log', (_: any, e: any) => (seen.logs.push(e.text), { value: undefined }))
  on('prompt.fill', (_: any, e: any) => (seen.filled.push(e.text), { isFilled: true }))
  on('session.compact', () => {
    seen.compactions += 1
    const skip = typeof opts.compactSkip === 'string' ? opts.compactSkip : opts.compactSkip?.[seen.compactions - 1]
    if (skip) return { skip }
    cache = COMPACTED
    return { messages: SUMMARY }
  })
  // The kit cannot answer the `{ id }` of a swap, which only the engine does: it refuses each one.
  on('session.load', (_: any, e: any) => (seen.loads.push(e), { skip: 'the test kit swaps no conversation' }))
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('ui.toast', () => ({ value: undefined }))
  return {
    seen,
    clock,
    auto: () => values.picker as AutoModelState,
    setCache: (c: Cache) => (cache = c),
    /** The model the last request was answered on, which the mock's own answers leave out. */
    answered: (model: string) => (values.picker = { ...values.picker, lastModel: model }),
    setRows: (r: string[]) => (rows = r),
    compactRows: (...added: string[]) => {
      behind = rows.length
      rows = [...rows, ...added]
    },
    setSession: (id: string) => (session = id),
  }
}

const COMPOSER = { origin: { kind: 'composer' }, wait: false } as const

// One main turn from a typed prompt: its start, then its first request, read to the end.
const mainTurn = async ($: any, text: string, turnId = 't1') => {
  await $.prompt.submit({ text, ...COMPOSER })
  await $.turn.start({ text, turnId })
  await request($, { turnId, index: 0 })
}

// One request of a turn, read to the end.
const request = async ($: any, e: object) => {
  const stream = $.turn.step({ model: 'claude-opus-5-5', effort: 'high', messageCount: 3, ...e })
  for await (const _ of stream) {
  }
  return stream.result
}

const OPUS = 'claude-opus-5-5'
const HAIKU_PICK = { model: 'haiku', effort: 'low', reason: 'a status' }

// A turn started by a prompt the person did not type.
const sentTurn = async ($: any, text: string, origin: object, turnId = 't1', model = OPUS) => {
  await $.prompt.submit({ text, origin, wait: false } as any)
  await $.turn.start({ text, turnId })
  await request($, { turnId, index: 0, model })
}
const NOTIFICATION = { kind: 'task-notification' }

test('on a small context the main turn takes the classifier model and effort', async ($, on) => {
  const { seen, auto } = engine(on, { cache: SMALL })
  await mainTurn($, 'where is parsePrefix defined?')
  expect(seen.asks[0]).toContain('where is parsePrefix defined?')
  expect(seen.steps[0]).toMatchObject({ model: 'sonnet', effort: 'low' })
  expect(auto().applied).toEqual({ model: 'sonnet', effort: 'low', source: 'auto', isHeld: false })
  expect(auto().spent.calls).toBe(1)
})

const ISSUE_URL = 'https://github.com/octo/app/issues/6'

// What Orca types into a worker's terminal. `identity`: a line it adds about the worker.
const orcaBrief = (task: string, identity = '') =>
  `Please carry out this task from my Orca coordinator by following the brief I pasted below. \n\n<pasted_content id="3f3b">\nYou are working inside Orca, a multi-agent IDE. You are a dispatched worker.\n${identity}\n${'Orca says how to report. '.repeat(300)}\n\n=== TASK ===\n${task}\n</pasted_content id="3f3b">\n`

test("an Orca worker's brief is classified as a subagent's, on its task alone, and goes on as typed", async ($, on) => {
  const { seen, auto } = engine(on, { cache: {} })
  const brief = orcaBrief('Rename the flag in cli.ts.')
  await mainTurn($, brief)
  expect(seen.submitted).toEqual([brief])
  expect(seen.asks).toHaveLength(1)
  expect(seen.asks[0]).toContain('<request kind="subagent">')
  expect(seen.asks[0]).toContain('>\nRename the flag in cli.ts.\n</brief>')
  expect(seen.asks[0]).not.toContain('Orca says how to report')
  expect(seen.asks[0]).not.toContain('<session>')
  expect(seen.steps[0]).toMatchObject({ model: 'sonnet', effort: 'low' })
  expect(auto().history.at(-1)).toMatchObject({ wanted: 'sonnet', kept: 'sonnet', source: 'auto', isBrief: true })
  expect((await $.command.run({ command: 'auto-model', args: '' } as any)).text).toContain('sonnet low (medium, auto, delegated brief): a lookup')
})

test("a later prompt in a worker's session is classified as a typed prompt", async ($, on) => {
  const { seen, auto } = engine(on, { cache: SMALL })
  await mainTurn($, orcaBrief('Rename the flag.'))
  await mainTurn($, 'why this name?', 't2')
  expect(seen.asks[1]).toContain('<request kind="prompt">')
  expect(auto().history.at(-1)).not.toHaveProperty('isBrief')
})

test('a brief whose task marker is gone is classified as a typed prompt', async ($, on) => {
  const { seen, auto } = engine(on, { cache: SMALL })
  await mainTurn($, orcaBrief('Rename the flag.').replace('=== TASK ===', '--- TASK ---'))
  expect(seen.asks[0]).toContain('<request kind="prompt">')
  expect(auto().applied).toMatchObject({ model: 'sonnet' })
})

test('a brief linking a GitHub issue gives the classifier what it says', async ($, on) => {
  const { seen } = engine(on, { cache: SMALL, gh: { title: 'Rework the sync engine', body: 'It loses writes.' } })
  await mainTurn($, orcaBrief(`Do ${ISSUE_URL}`))
  expect(seen.asks[0]).toContain(`</brief>\n<linked_issue url="${ISSUE_URL}">\nRework the sync engine\n\nIt loses writes.\n</linked_issue>`)
})

for (const [name, cache] of [['warm', WARM_BIG], ['cold', COLD_BIG]] as const) {
  test(`a second brief over a large ${name} context is never held: the model stays, the effort follows`, async ($, on) => {
    const { seen, auto } = engine(on, { cache, auto: { lastModel: OPUS } })
    await mainTurn($, orcaBrief('Rename the flag.'))
    expect(seen.questions).toEqual([])
    expect(seen.steps[0]).toMatchObject({ model: OPUS, effort: 'low' })
    expect(auto().history.at(-1)).toMatchObject({ wanted: 'sonnet', kept: 'opus', isBrief: true })
    expect(seen.asks[0]).toContain(`the turn runs on ${OPUS}`)
  })
}

test('a brief that comes while a prompt waits on its question goes on by itself', async ($, on) => {
  let sent: Promise<unknown> | undefined
  const brief = orcaBrief('Rename the flag.')
  const { seen } = engine(on, { cache: COLD_BIG, answer: async () => ((sent = $.prompt.submit({ text: brief, ...COMPOSER })), await sent, 'Cancel') })
  await $.prompt.submit({ text: 'and the docs?', ...COMPOSER })
  expect(seen.submitted).toEqual([brief])
  expect(seen.filled).toEqual(['and the docs?'])
})

test('the model an Orca coordinator named for its worker holds as a pin, which the person can take off', async ($, on) => {
  const { seen, auto } = engine(on, { cache: SMALL })
  await mainTurn($, orcaBrief('Rename the flag.', 'Configured model=claude-opus-5-5 effort=high. If asked, quote these settings without guessing.'))
  expect(seen.steps[0]).toMatchObject({ model: OPUS, effort: 'low' })
  expect(auto()).toMatchObject({ pin: 'opus', applied: { source: 'pin' } })
  expect(seen.asks[0]).toContain('model chosen by the user: opus')
  await mainTurn($, 'go on', 't2')
  expect(seen.steps[1]).toMatchObject({ model: OPUS })
  await $.command.run({ command: 'auto-model', args: 'auto' } as any)
  await mainTurn($, 'go on', 't3')
  expect(seen.steps[2]).toMatchObject({ model: 'sonnet' })
})

test("the person's own pin wins over the model a coordinator named", async ($, on) => {
  const { seen, auto } = engine(on, { cache: SMALL, auto: { pin: 'haiku' } })
  await mainTurn($, orcaBrief('Rename the flag.', 'Configured model=claude-opus-5-5.'))
  expect(seen.steps[0]).toMatchObject({ model: 'haiku' })
  expect(auto().pin).toBe('haiku')
})

test('a prompt linking a GitHub issue gives the classifier what it says, and goes on as typed', async ($, on) => {
  const { seen } = engine(on, { cache: SMALL, gh: { title: 'Rework the sync engine', body: 'It loses writes, cause unknown.' } })
  await mainTurn($, ISSUE_URL)
  expect(seen.commands).toEqual([['gh', 'issue', 'view', ISSUE_URL, '--json', 'title,body']])
  expect(seen.asks[0]).toContain(`<linked_issue url="${ISSUE_URL}">\nRework the sync engine\n\nIt loses writes, cause unknown.\n</linked_issue>`)
  expect(seen.submitted).toEqual([ISSUE_URL])
})

test('a prompt linking no issue runs no command', async ($, on) => {
  const { seen } = engine(on, { cache: SMALL })
  await mainTurn($, 'review https://github.com/octo/app/pull/7')
  expect(seen.commands).toEqual([])
  expect(seen.asks[0]).not.toContain('<linked_issue')
})

for (const gh of ['failed', 'missing'] as const) {
  test(`an issue that cannot be read (gh ${gh}) leaves the pick to the prompt alone`, async ($, on) => {
    const { seen } = engine(on, { cache: SMALL, gh })
    await mainTurn($, ISSUE_URL)
    expect(seen.commands).toHaveLength(1)
    expect(seen.asks[0]).not.toContain('<linked_issue')
    expect(seen.steps[0]).toMatchObject({ model: 'sonnet', effort: 'low' })
  })
}

test('the picking flag is up while the classifier runs, down once the model is chosen', async ($, on) => {
  const { seen, auto } = engine(on, { cache: SMALL })
  await mainTurn($, 'where is parsePrefix defined?')
  expect(seen.isPickingDuringAsk).toEqual([true])
  expect(auto().isPicking).toBe(false)
})

test('a failing classifier still lowers the picking flag, and changes nothing', async ($, on) => {
  const { seen, auto } = engine(on, { cache: SMALL, pick: null })
  await mainTurn($, 'hello')
  expect(auto().isPicking).toBe(false)
  expect(seen.steps[0]).toMatchObject({ model: 'claude-opus-5-5', effort: 'high' })
})

test("on a warm, large context the model stays and only the effort follows, the engine's measures saying so", async ($, on) => {
  const { seen, auto } = engine(on, { cache: WARM_BIG })
  await mainTurn($, 'rename foo to bar')
  expect(seen.steps[0]).toMatchObject({ model: 'claude-opus-5-5', effort: 'low' })
  expect(seen.asks[0]).toContain('prompt cache: warm')
  expect(seen.asks[0]).toContain('context: 150k tokens')
  expect(auto().applied?.isHeld).toBe(true)
  expect(auto().pick?.feasibility).toBe('keep')
  expect(auto().history.at(-1)).toMatchObject({ wanted: 'sonnet', kept: 'opus', heldReason: '150k tokens in context, over the 80k a switch allows', effort: 'low', tokens: 150_000 })
})

test('a pinned model applies even on a warm cache, the effort staying the classifier one', async ($, on) => {
  const { seen, auto } = engine(on, { cache: WARM_BIG, auto: { pin: 'haiku' } })
  await mainTurn($, 'explain this')
  expect(seen.asks[0]).toContain('model chosen by the user: haiku')
  expect(seen.steps[0]).toMatchObject({ model: 'haiku', effort: 'low' })
  expect(auto().history.at(-1)).toMatchObject({ wanted: 'sonnet', kept: 'haiku', heldReason: 'the model is pinned', source: 'pin' })
})

test('a prompt typed during a turn makes its next request pick again, on that prompt', async ($, on) => {
  const { seen } = engine(on, { cache: SMALL })
  await mainTurn($, 'where is parsePrefix defined?')
  await $.prompt.submit({ text: 'and refactor the whole parser', ...COMPOSER, turnId: 't1' } as any)
  await request($, { turnId: 't1', index: 1 })
  expect(seen.asks).toHaveLength(2)
  expect(seen.asks[1]).toContain('and refactor the whole parser')
})

test('a prompt typed during a turn but dropped beneath picks nothing again', async ($, on) => {
  const { seen } = engine(on, { cache: SMALL, dropPrompts: true })
  await mainTurn($, 'where is it?')
  await $.prompt.submit({ text: 'rewrite everything', ...COMPOSER, turnId: 't1' } as any)
  await request($, { turnId: 't1', index: 1 })
  expect(seen.asks).toHaveLength(1)
})

test('a prompt queued to wait for the next turn does not make the running one pick again', async ($, on) => {
  const { seen } = engine(on, { cache: SMALL })
  await mainTurn($, 'where is it?')
  await $.prompt.submit({ text: 'next: write the migration', origin: { kind: 'composer' }, wait: true, turnId: 't1' } as any)
  await request($, { turnId: 't1', index: 1 })
  expect(seen.asks).toHaveLength(1)
})

test("a prompt typed before the first request is classified with the turn's own", async ($, on) => {
  const { seen } = engine(on, { cache: SMALL })
  await $.prompt.submit({ text: 'hi', ...COMPOSER })
  await $.turn.start({ text: 'hi', turnId: 't1' })
  await $.prompt.submit({ text: 'now refactor the parser', ...COMPOSER, turnId: 't1' } as any)
  await request($, { turnId: 't1', index: 0 })
  expect(seen.asks).toHaveLength(1)
  expect(seen.asks[0]).toContain('hi')
  expect(seen.asks[0]).toContain('now refactor the parser')
})

test('without a prompt typed during the turn, its later requests do not pick again', async ($, on) => {
  const { seen } = engine(on, { cache: SMALL })
  await mainTurn($, 'where is it?')
  await request($, { turnId: 't1', index: 1 })
  expect(seen.asks).toHaveLength(1)
})

test('what a turn did is read off its requests: a prompt typed into it is told so, and keeps its level', async ($, on) => {
  const opts: Options = { cache: SMALL, pick: { model: 'opus', effort: 'high', reason: 'design' }, toolUses: [{ id: 'u1', name: 'Edit', input: {} }, { id: 'u2', name: 'Bash', input: {} }] }
  const { seen } = engine(on, opts)
  await mainTurn($, 'design the cache layer')
  opts.pick = { model: 'haiku', effort: 'low', reason: 'a lookup' }
  await $.prompt.submit({ text: 'also, where is foo?', ...COMPOSER, turnId: 't1' } as any)
  await request($, { turnId: 't1', index: 1 })
  expect(seen.asks[1]).toContain('typed during a running turn: yes, 1 file edits and 2 tool calls so far')
  expect(seen.steps[1]).toMatchObject({ model: 'claude-opus-5-5', effort: 'high' })
})

test('an interrupted turn with nothing said keeps the answer before it', async ($, on) => {
  const { auto } = engine(on, { auto: { lastAnswer: 'Markdown or plain text?' } })
  await $.turn.complete({ turnId: 't1', answer: '', reason: 'aborted' } as any)
  expect(auto().lastAnswer).toBe('Markdown or plain text?')
})

test('a # prefix leaves the prompt and picks the model of the next turn', async ($, on) => {
  const { seen } = engine(on, { cache: WARM_BIG })
  await $.prompt.submit({ text: '#haiku list the TODOs', ...COMPOSER } as any)
  expect(seen.submitted).toEqual(['list the TODOs'])
  await $.turn.start({ text: 'list the TODOs', turnId: 't1' })
  await request($, { turnId: 't1', index: 0 })
  expect(seen.steps[0]).toMatchObject({ model: 'haiku', effort: 'low' })
})

test('a # prefix opens a prompt with an image too, and one sent from a phone', async ($, on) => {
  const { seen } = engine(on, { cache: WARM_BIG })
  await $.prompt.submit({ text: '#opus why is this broken', ...COMPOSER, attachments: [{ id: 'i1', type: 'image' }] } as any)
  await $.prompt.submit({ text: '#haiku list them', origin: { kind: 'bridge' }, wait: false } as any)
  expect(seen.submitted).toEqual(['why is this broken', 'list them'])
})

test('a prefixed prompt dropped further down does not carry its model to the next', async ($, on) => {
  const { auto } = engine(on, { dropPrompts: true })
  await $.prompt.submit({ text: '#fable investigate', ...COMPOSER } as any)
  expect(auto().once).toBeNull()
})

test('a request the engine moved to a fallback model keeps it, and the effort a skill sets stands', async ($, on) => {
  const { seen } = engine(on, { cache: SMALL })
  await mainTurn($, 'where is it?')
  await request($, { turnId: 't1', index: 1, model: 'claude-sonnet-5-5' })
  expect(seen.steps[1]).toMatchObject({ model: 'claude-sonnet-5-5', effort: 'low' })
  await request($, { turnId: 't1', index: 2, effort: 'max' })
  expect(seen.steps[2]).toMatchObject({ model: 'sonnet', effort: 'max' })
})

test('each classified turn joins the history with its size, both reasons, the model wanted and the one kept', async ($, on) => {
  const pick = { model: 'sonnet', effort: 'low', reason: 'a lookup', size: 'small', effortReason: 'nothing to weigh' }
  const { auto } = engine(on, { cache: SMALL, pick })
  await mainTurn($, 'where is parsePrefix defined?')
  expect(auto().pick).toEqual({ size: 'small', model: 'sonnet', modelReason: 'a lookup', feasibility: 'switch', effort: 'low', effortReason: 'nothing to weigh', guide: auto().pick!.guide })
  expect(auto().history).toEqual([{ at: NOW, size: 'small', wanted: 'sonnet', kept: 'sonnet', heldReason: null, effort: 'low', modelReason: 'a lookup', effortReason: 'nothing to weigh', source: 'auto', tokens: 12_000 }])
})

const past = (i: number, over: Partial<Decision> = {}): Decision => ({ at: NOW + i, size: 'small', wanted: 'haiku', kept: 'haiku', heldReason: null, effort: 'low', modelReason: '', effortReason: '', source: 'auto', tokens: null, ...over })

test('a turn the classifier gives no pick for adds nothing to the history; past its bound it drops its oldest', async ($, on) => {
  const full = Array.from({ length: DECISIONS_KEEP }, (_, i) => past(i - DECISIONS_KEEP))
  const opts: Options = { cache: SMALL, auto: { history: full }, pick: null }
  const { auto } = engine(on, opts)
  await mainTurn($, 'hello')
  expect(auto().history).toEqual(full)
  opts.pick = undefined
  await mainTurn($, 'where is parsePrefix defined?', 't2')
  expect(auto().history).toHaveLength(DECISIONS_KEEP)
  expect(auto().history[0]).toEqual(full[1]!)
  expect(auto().history.at(-1)?.at).toBe(NOW)
})

// ---- The topics mod, read when it is there ----

const topic = (label: string, over: Partial<TopicView> = {}): TopicView => ({
  label,
  state: 'active',
  history: ['the plan is written'],
  next: ['build it'],
  model: 'opus',
  effort: 'high',
  updatedAt: NOW - 60_000,
  ...over,
})

test("the classifier reads the topics mod's register when it is there", async ($, on) => {
  const { seen } = engine(on, { cache: SMALL, topics: [topic('design', { state: 'awaiting', next: ['choose the store'] }), { label: 'broken' }] })
  await mainTurn($, 'the second one')
  expect(seen.asks[0]).toContain('- [awaiting] design')
  expect(seen.asks[0]).toContain('remaining (opus high): choose the store')
  expect(seen.asks[0]).not.toContain('broken')
})

test('an open topic keeps its level in what the classifier reads when it only waits for the user, or gives no step', async ($, on) => {
  const topics = [
    { ...topic('design', { state: 'awaiting', next: [] }), asks: [{ step: 'Choose the store', question: 'Redis or in memory?' }] },
    { ...topic('cache', { next: ['build it'] }), asks: [{ step: 'Set the retention', question: 'How many days?' }] },
    topic('release', { state: 'waiting', next: [], waitingOn: 'CI', model: 'haiku', effort: 'low' }),
    topic('old', { state: 'done', next: [] }),
  ]
  const { seen } = engine(on, { cache: SMALL, topics })
  await mainTurn($, 'Redis')
  expect(seen.asks[0]).toContain('- [awaiting] design\n  remaining (opus high): Choose the store (waits for the user)\n')
  expect(seen.asks[0]).toContain('remaining (opus high): Set the retention (waits for the user); build it\n')
  expect(seen.asks[0]).toContain('- [waiting: CI] release\n  remaining (haiku low): not said\n')
  expect(seen.asks[0]).toContain('- [done] old\n  done:')
})

test('without the topics mod, the classifier is told none were recorded and the turn picks all the same', async ($, on) => {
  const { seen } = engine(on, { cache: SMALL })
  await mainTurn($, 'the second one')
  expect(seen.asks[0]).toContain('<topics>\n(none recorded)\n</topics>')
  expect(seen.steps[0]).toMatchObject({ model: 'sonnet', effort: 'low' })
})

const WEAK = (n: number) => Array.from({ length: n }, (_, i) => past(i, { wanted: 'haiku', kept: 'opus' }))

test('an open topic at the running level holds a cheaper model back; without the mod, the streak alone proposes it', async ($, on) => {
  const opts: Options = { cache: WARM_BIG, auto: { lastModel: 'claude-opus-5-5', history: WEAK(4) }, pick: { model: 'haiku', effort: 'low' }, topics: [topic('design')], answer: 'Keep Opus 5.5' }
  const { seen } = engine(on, opts)
  await $.prompt.submit({ text: 'ok', ...COMPOSER } as any)
  expect(seen.questions).toHaveLength(0)
  opts.topics = undefined
  await $.prompt.submit({ text: 'ok', ...COMPOSER } as any)
  expect(seen.questions[0]?.question).toContain('Haiku would do for what follows.')
})

// ---- A held prompt, asked through the dialog a phone answers too ----

test('a typed prompt over a large cold context is held and asked about; Cancel puts it back in the box', async ($, on) => {
  const { seen } = engine(on, { cache: COLD_BIG, answer: 'Cancel' })
  const r = await $.prompt.submit({ text: 'go on', ...COMPOSER } as any)
  expect(seen.questions[0]?.question).toContain('The prompt cache expired: sending now re-reads the whole context, 150k tokens.')
  expect(seen.questions[0]?.options).toEqual(['Cancel', 'New conversation', 'Compact', 'Send anyway'])
  expect(r.drop).toContain('back in the box')
  expect(seen.filled).toEqual(['go on'])
  expect(seen.submitted).toEqual([])
})

test('a dismissed question puts the held prompt back in the box', async ($, on) => {
  const { seen } = engine(on, { cache: COLD_BIG, answer: null })
  const r = await $.prompt.submit({ text: 'go on', ...COMPOSER } as any)
  expect(r.drop).toBeDefined()
  expect(seen.filled).toEqual(['go on'])
})

test('Send anyway lets the held prompt through', async ($, on) => {
  const { seen } = engine(on, { cache: COLD_BIG, answer: 'Send anyway' })
  const r = await $.prompt.submit({ text: 'go on', ...COMPOSER } as any)
  expect(r.text).toBe('go on')
  expect(seen.submitted).toEqual(['go on'])
})

// The engine refuses a compaction or a swap from a prompt.submit hook: the
// prompt leaves it, and goes again once the session call ran.
test('Compact compacts once the prompt left its hook, then sends it again as the person\'s, its prefix still naming the model', async ($, on) => {
  const { seen, auto, clock } = engine(on, { cache: COLD_BIG, answer: 'Compact' })
  const r = await $.prompt.submit({ text: '#opus go on', ...COMPOSER } as any)
  expect(r.drop).toContain('compacted, then the prompt goes')
  expect(seen.submitted).toEqual([])
  await clock.settle()
  expect(seen.compactions).toBe(1)
  expect(seen.submitted).toEqual(['go on'])
  expect(auto().isCompacted).toBe(true)
  await $.turn.start({ text: 'go on', turnId: 't1' })
  await request($, { turnId: 't1', index: 0, model: 'claude-haiku-5-5' })
  expect(seen.steps[0]).toMatchObject({ model: 'opus' })
})

test('a compaction refused puts the prompt back in the box', async ($, on) => {
  const { seen, clock } = engine(on, { cache: COLD_BIG, answer: 'Compact', compactSkip: 'nothing to compact' })
  await $.prompt.submit({ text: 'go on', ...COMPOSER } as any)
  await clock.settle()
  expect(seen.filled).toEqual(['go on'])
  expect(seen.submitted).toEqual([])
})

// The swap itself only the engine answers: the kit refuses it, which puts the prompt back.
test('New conversation clears the conversation once the prompt left its hook; refused, the prompt is back in the box', async ($, on) => {
  const { seen, clock } = engine(on, { cache: COLD_BIG, answer: 'New conversation' })
  const r = await $.prompt.submit({ text: 'go on', ...COMPOSER } as any)
  expect(r.drop).toContain('a new conversation starts')
  await clock.settle()
  expect(seen.loads).toEqual([{ messages: [] }])
  expect(seen.filled).toEqual(['go on'])
  expect(seen.submitted).toEqual([])
})

test('a prompt sent from a phone is held and asked too', async ($, on) => {
  const { seen } = engine(on, { cache: COLD_BIG, answer: 'Send anyway' })
  await $.prompt.submit({ text: 'go on', origin: { kind: 'bridge' }, wait: false } as any)
  expect(seen.questions).toHaveLength(1)
  expect(seen.submitted).toEqual(['go on'])
})

// The terminal's box is out of a phone's reach: the answer in the prompt's place says it was not sent, and holds it.
for (const answer of ['Cancel', null]) {
  test(`a phone prompt ${answer ? 'cancelled' : 'dismissed'} is said not sent, its text with it, and the terminal box is left alone`, async ($, on) => {
    const { seen } = engine(on, { cache: COLD_BIG, answer })
    const r = await $.prompt.submit({ text: 'deploy the fix', origin: { kind: 'bridge' }, wait: false } as any)
    expect(r.drop).toContain('not sent')
    expect(r.drop).toContain('deploy the fix')
    expect(seen.filled).toEqual([])
  })
}

test("a failure after the person answered never sends the prompt against their choice: it goes back to the box", async ($, on) => {
  const { seen } = engine(on, { cache: WARM_BIG, auto: { lastModel: 'claude-haiku-5-5' }, pick: OPUS_PICK, answer: 'Switch to Opus', failWritesAfterAnswer: true })
  const r = await $.prompt.submit({ text: 'now design the cache layer', ...COMPOSER } as any)
  expect(r.drop).toContain('back in the box')
  expect(seen.filled).toEqual(['now design the cache layer'])
  expect(seen.submitted).toEqual([])
})

test('a failure before any question lets the prompt through, as a broken mod never blocks one', async ($, on) => {
  const { seen } = engine(on, { usageFails: true })
  await $.prompt.submit({ text: 'go on', ...COMPOSER } as any)
  expect(seen.submitted).toEqual(['go on'])
})

test('a prompt typed over a warm cache is never held', async ($, on) => {
  const { seen } = engine(on, { cache: WARM_BIG })
  await $.prompt.submit({ text: 'typed', ...COMPOSER } as any)
  expect(seen.questions).toHaveLength(0)
  expect(seen.submitted).toEqual(['typed'])
})

// ---- Messages the person did not type, held for a cold cache ----

const CI = { text: 'CI passed on the branch fix-login', origin: { kind: 'plugin', name: 'ci-watch' }, wait: false }
const TASK = { text: '<task-notification>\n<task-id>b1</task-id>\n<summary>Background command "build" completed</summary>\n</task-notification>', origin: { kind: 'task-notification' }, wait: false }
const PEER = { text: 'the schema is merged', origin: { kind: 'peer' }, wait: false }
const SCHEDULED = { text: 'check the deploy', origin: { kind: 'scheduled-trigger' }, isMeta: true, wait: false }

// The session as a person has it open: nobody would answer in one a program runs.
const open = ($: any, isInteractive = true) => $.session.start({ cwd: '/work', surface: isInteractive ? 'terminal' : null, isInteractive })

for (const [name, message, said] of [
  ["a mod's prompt", CI, ['the ci-watch mod', CI.text]],
  ["a background task's end", TASK, ['a background task', 'Background command "build" completed\n']],
  ["another session's message", PEER, ['another session', PEER.text]],
  ['a scheduled prompt', SCHEDULED, ['a scheduled prompt', SCHEDULED.text]],
] as const) {
  test(`${name} over a large cold context is held: the question says who sends it and what it says, and Send lets it through`, async ($, on) => {
    const { seen } = engine(on, { cache: COLD_BIG, answer: 'Send' })
    await open($)
    const r = await $.prompt.submit(message as any)
    expect(seen.questions).toHaveLength(1)
    for (const part of [...said, '150k tokens']) expect(seen.questions[0]!.question).toContain(part)
    expect(seen.questions[0]!.question).not.toContain('<task-id>')
    expect(seen.questions[0]!.options).toEqual(['Send', 'Compact, then send', 'Ignore'])
    expect(r.text).toBe(message.text)
    expect(seen.submitted).toEqual([message.text])
  })

  test(`${name} is not held over a warm cache, nor in a running turn`, async ($, on) => {
    const { seen, setCache } = engine(on, { cache: WARM_BIG })
    await open($)
    await $.prompt.submit(message as any)
    setCache(COLD_BIG)
    await $.prompt.submit({ ...message, turnId: 't1' } as any)
    expect(seen.questions).toHaveLength(0)
    expect(seen.submitted).toEqual([message.text, message.text])
  })
}

test('nothing is held where nobody would answer, nor the work context-guard resumes', async ($, on) => {
  const { seen } = engine(on, { cache: COLD_BIG })
  await open($, false)
  await $.prompt.submit(CI as any)
  await open($)
  await $.prompt.submit({ text: 'go on with the tests', origin: { kind: 'plugin', name: 'context-guard' }, wait: false } as any)
  expect(seen.questions).toHaveLength(0)
  expect(seen.submitted).toEqual([CI.text, 'go on with the tests'])
})

for (const answer of ['Ignore', null]) {
  test(`a message ${answer ? 'ignored' : 'whose question is dismissed'} is dropped, its text in the reason and not in the box`, async ($, on) => {
    const { seen } = engine(on, { cache: COLD_BIG, answer })
    await open($)
    const r = await $.prompt.submit(CI as any)
    expect(r.drop).toContain(`from the ci-watch mod: ${CI.text}`)
    expect(seen.filled).toEqual([])
    expect(seen.submitted).toEqual([])
  })
}

// The engine hands over the messages that waited one at a time, each once the one before it is settled.
test('the messages that waited behind an ignored one are ignored with it, asked once; a later one asks again', async ($, on) => {
  const { seen, clock } = engine(on, { cache: COLD_BIG, answer: 'Ignore' })
  await open($)
  await $.prompt.submit(CI as any)
  for (const message of [TASK, PEER]) {
    await clock.advance(600)
    expect((await $.prompt.submit(message as any)).drop).toContain('ignored with the one before it')
  }
  expect(seen.questions).toHaveLength(1)
  await clock.advance(5_000)
  await $.prompt.submit(CI as any)
  expect(seen.questions).toHaveLength(2)
})

const APPROVAL = { text: 'request 3 is approved', origin: { kind: 'plugin', name: 'approvals', asUser: true }, wait: false }
const COMMAND = { text: '/watch-prs all', command: { name: 'watch-prs', args: 'all' }, origin: { kind: 'scheduled-trigger' }, wait: false }

// Held back to be sent again, the first would read as refused to its mod, and the second could run twice.
for (const [name, message] of [["the person's words a mod passes on", APPROVAL], ['a command', COMMAND]] as const) {
  test(`${name}: sent or ignored, never sent again, and asked about even behind an ignored message`, async ($, on) => {
    const { seen } = engine(on, { cache: COLD_BIG, answer: 'Ignore' })
    await open($)
    await $.prompt.submit(CI as any)
    await $.prompt.submit(message as any)
    expect(seen.questions.map(q => q.options)).toEqual([['Send', 'Compact, then send', 'Ignore'], ['Send', 'Ignore']])
  })

  test(`${name}, ignored, leaves the message behind it to its own question`, async ($, on) => {
    const { seen } = engine(on, { cache: COLD_BIG, answer: 'Ignore' })
    await open($)
    await $.prompt.submit(message as any)
    await $.prompt.submit(CI as any)
    expect(seen.questions).toHaveLength(2)
  })
}

test('words typed in place of a choice send the message, and follow it as the person\'s', async ($, on) => {
  const { seen, clock } = engine(on, { cache: COLD_BIG, answer: 'fix only the lint error' })
  await open($)
  expect((await $.prompt.submit(CI as any)).text).toBe(CI.text)
  await clock.settle()
  expect(seen.sent).toEqual([{ text: 'fix only the lint error', asUser: true }])
})

test('a dropped message keeps its whole text in the reason', async ($, on) => {
  engine(on, { cache: COLD_BIG, answer: 'Ignore' })
  await open($)
  const text = `${'x'.repeat(3_000)} the end`
  expect((await $.prompt.submit({ ...PEER, text } as any)).drop).toContain(text)
})

test("a worker's session is never asked about a message: nobody watches its terminal", async ($, on) => {
  const { seen } = engine(on, { cache: COLD_BIG, auto: { isWorker: true } })
  await open($)
  await $.prompt.submit(CI as any)
  expect(seen.questions).toHaveLength(0)
  expect(seen.submitted).toEqual([CI.text])
})

test('a prompt typed before the compaction starts goes with the message, without a question of its own', async ($, on) => {
  const { seen, clock } = engine(on, { cache: COLD_BIG, answer: 'Compact, then send' })
  await open($)
  await $.prompt.submit(CI as any)
  await $.prompt.submit({ text: 'start the notes', ...COMPOSER } as any)
  await clock.settle()
  expect(seen.questions).toHaveLength(1)
  expect(seen.sent[0]).toEqual({ text: 'start the notes', asUser: true })
  expect(seen.sent[1].text).toContain(CI.text)
})

test('Compact, then send: the messages that came meanwhile join, and go in one prompt naming who sent each', async ($, on) => {
  const { seen, clock } = engine(on, { cache: COLD_BIG, answer: 'Compact, then send' })
  await open($)
  expect((await $.prompt.submit(CI as any)).drop).toContain('compacted, then the message goes')
  await $.prompt.submit(PEER as any)
  await clock.settle()
  expect(seen.questions).toHaveLength(1)
  expect(seen.compactions).toBe(1)
  expect(seen.sent).toHaveLength(1)
  expect(seen.sent[0].asUser).toBeUndefined()
  expect(seen.sent[0].text).toContain(`From the ci-watch mod:\n\n${CI.text}`)
  expect(seen.sent[0].text).toContain(`From another session:\n\n${PEER.text}`)
})

test('a compaction refused while the next message is settled is asked again', async ($, on) => {
  const IN_FLIGHT = 'a turn is in flight; the conversation compacts between turns'
  const { seen, clock } = engine(on, { cache: COLD_BIG, answer: 'Compact, then send', compactSkip: [IN_FLIGHT, IN_FLIGHT] })
  await open($)
  await $.prompt.submit(CI as any)
  await clock.settle()
  await $.prompt.submit(PEER as any)
  await clock.advance(1_000)
  expect(seen.compactions).toBe(3)
  expect(seen.sent).toHaveLength(1)
  for (const { text } of [CI, PEER]) expect(seen.sent[0].text).toContain(text)
})

test('a compaction refused says which message was not sent', async ($, on) => {
  const { seen, clock } = engine(on, { cache: COLD_BIG, answer: 'Compact, then send', compactSkip: 'nothing to compact' })
  await open($)
  await $.prompt.submit(CI as any)
  await clock.settle()
  expect(seen.compactions).toBe(1)
  expect(seen.sent).toEqual([])
  expect(seen.logs.join()).toContain(CI.text)
  expect(seen.filled).toEqual([])
})

test("a message that comes while the person's prompt waits is asked about by itself: neither answer decides for the other", async ($, on) => {
  const answers: ((label: string) => void)[] = []
  const opened: (() => void)[] = []
  const isOpen = [0, 1].map(i => new Promise<void>(resolve => (opened[i] = resolve)))
  const { seen } = engine(on, { cache: COLD_BIG, answer: () => new Promise<string>(resolve => opened[answers.push(resolve) - 1]!()) })
  await open($)
  const typed = $.prompt.submit({ text: 'design it', ...COMPOSER } as any)
  await isOpen[0]
  const message = $.prompt.submit(CI as any)
  await isOpen[1]
  answers[0]!('Cancel')
  answers[1]!('Send')
  expect((await message).text).toBe(CI.text)
  expect((await typed).drop).toContain('back in the box')
  expect(seen.filled).toEqual(['design it'])
})

const OPUS_PICK = { model: 'opus', effort: 'high', reason: 'design' }

test('a prompt calling for a stronger model on a warm, large context is held, and asked which model runs it', async ($, on) => {
  const { seen } = engine(on, { cache: WARM_BIG, auto: { lastModel: 'claude-haiku-5-5' }, pick: OPUS_PICK, answer: null })
  const r = await $.prompt.submit({ text: 'now design the cache layer', ...COMPOSER } as any)
  expect(seen.questions[0]?.question).toContain('This looks like work for Opus.')
  expect(seen.questions[0]?.options).toEqual(['Compact, then Opus', 'New conversation', 'Switch to Opus', 'Keep Haiku 5.5'])
  expect(r.drop).toBeDefined()
  expect(seen.submitted).toEqual([])
})

test('Switch lets the held prompt through on the wanted model once, without pinning it', async ($, on) => {
  const { seen, auto } = engine(on, { cache: WARM_BIG, auto: { lastModel: 'claude-sonnet-5-5' }, pick: OPUS_PICK, answer: 'Switch to Opus' })
  await $.prompt.submit({ text: 'now design the cache layer', ...COMPOSER } as any)
  expect(seen.submitted).toEqual(['now design the cache layer'])
  await $.turn.start({ text: 'now design the cache layer', turnId: 't1' })
  await request($, { turnId: 't1', index: 0, model: 'claude-sonnet-5-5', effort: 'low' })
  // Asked again for the model that will run.
  expect(seen.asks).toHaveLength(2)
  expect(seen.asks[1]).toContain('model chosen by the user: opus')
  expect(seen.steps[0]).toMatchObject({ model: 'opus', effort: 'high' })
  expect(auto().pin).toBeNull()
})

test('Keep lets the held prompt through on the running model and does not propose that model again', async ($, on) => {
  const { seen, auto } = engine(on, { cache: WARM_BIG, auto: { lastModel: 'claude-haiku-5-5' }, pick: OPUS_PICK, answer: 'Keep Haiku 5.5' })
  await $.prompt.submit({ text: 'now design the cache layer', ...COMPOSER } as any)
  expect(seen.submitted).toEqual(['now design the cache layer'])
  expect(auto().declined).toBe('opus')
  await $.prompt.submit({ text: 'and the eviction policy', ...COMPOSER } as any)
  expect(seen.questions).toHaveLength(1)
  expect(seen.submitted).toEqual(['now design the cache layer', 'and the eviction policy'])
})

test('kept, the running model stays even when the cache went cold while the question was open', async ($, on) => {
  let setCache: (c: Cache) => void = () => undefined
  const e = engine(on, {
    cache: WARM_BIG,
    auto: { lastModel: 'claude-haiku-5-5' },
    pick: OPUS_PICK,
    answer: () => (setCache(COLD_BIG), 'Keep Haiku 5.5'),
  })
  setCache = e.setCache
  await $.prompt.submit({ text: 'now design the cache layer', ...COMPOSER } as any)
  await $.turn.start({ text: 'now design the cache layer', turnId: 't1' })
  await request($, { turnId: 't1', index: 0, model: 'claude-haiku-5-5', effort: 'low' })
  expect(e.seen.steps[0]).toMatchObject({ model: 'claude-haiku-5-5', effort: 'high' })
})

test('a prompt typed while another waits on its question joins it, and they go on together', async ($, on) => {
  let answer: (label: string) => void = () => undefined
  const asked = new Promise<void>(opened => {
    engine(on, {
      cache: COLD_BIG,
      answer: () =>
        new Promise<string>(resolve => {
          answer = resolve
          opened()
        }),
    })
  })
  const first = $.prompt.submit({ text: 'design it', ...COMPOSER } as any)
  await asked
  const second = await $.prompt.submit({ text: 'with tests', origin: { kind: 'bridge' }, wait: false } as any)
  expect(second.drop).toContain('joined')
  answer('Send anyway')
  expect((await first).text).toBe('design it\n\nwith tests')
})

test('a Switch whose prompt is dropped further down does not carry its model to the next prompt', async ($, on) => {
  const { auto } = engine(on, { cache: WARM_BIG, auto: { lastModel: 'claude-haiku-5-5' }, pick: OPUS_PICK, answer: 'Switch to Opus', dropPrompts: true })
  await $.prompt.submit({ text: 'now design the cache layer', ...COMPOSER } as any)
  expect(auto().once).toBeNull()
})

test('a pinned model is never proposed a change', async ($, on) => {
  const { seen } = engine(on, { cache: WARM_BIG, auto: { lastModel: 'claude-haiku-5-5', pin: 'haiku' }, pick: OPUS_PICK })
  await $.prompt.submit({ text: 'now design the cache layer', ...COMPOSER } as any)
  expect(seen.submitted).toEqual(['now design the cache layer'])
  expect(seen.asks).toHaveLength(0)
  expect(seen.questions).toHaveLength(0)
})

// ---- Compaction, from the event or from the history ----

test('a compaction of the main conversation is noted for the next turn; a precompute or a subagent one does not', async ($, on) => {
  const { auto } = engine(on, {})
  await $.session.compact({ trigger: 'precompute', messages: SUMMARY } as any)
  await $.session.compact({ trigger: 'auto', agentId: 'a1', messages: SUMMARY } as any)
  expect(auto().isCompacted).toBe(false)
  await $.session.compact({ trigger: 'auto', messages: SUMMARY } as any)
  expect(auto().isCompacted).toBe(true)
})

test('without the event, a first row the engine no longer reads on from is a compaction, seen once: the next turn alone moves up freely', async ($, on) => {
  const HAIKU = 'claude-haiku-5-5'
  const opts: Options = { cache: WARM_BIG, rows: ['r1', 'r2', 'r3'], auto: { lastModel: HAIKU }, answer: 'Keep Haiku 5.5' }
  const { seen, auto, setRows, setCache, compactRows } = engine(on, opts)
  await sentTurn($, 'go on', NOTIFICATION, 't1', HAIKU)
  expect(auto()).toMatchObject({ isCompacted: false, headRow: 'r1' })
  // A conversation that grows keeps its first row.
  setRows(['r1', 'r2', 'r3', 'r4'])
  await sentTurn($, 'go on', NOTIFICATION, 't2', HAIKU)
  expect(seen.steps[1]).toMatchObject({ model: HAIKU })
  compactRows('summary', 'r5')
  setCache(COMPACTED)
  await sentTurn($, 'go on', NOTIFICATION, 't3', HAIKU)
  expect(auto().headRow).toBe('summary')
  expect(seen.steps[2]).toMatchObject({ model: 'sonnet' })
  setCache(WARM_BIG)
  await sentTurn($, 'go on', NOTIFICATION, 't4', HAIKU)
  expect(seen.steps[3]).toMatchObject({ model: HAIKU })
})

test('a compaction inside a long turn is seen when the turn ends, however much the turn added after it', async ($, on) => {
  const opts: Options = { cache: SMALL, rows: ['r1', 'r2'] }
  const { seen, auto, setCache, compactRows } = engine(on, opts)
  await mainTurn($, 'go on')
  expect(auto().isCompacted).toBe(false)
  compactRows('summary', ...Array.from({ length: 50 }, (_, i) => `n${i}`))
  await $.turn.complete({ answer: 'done', turnId: 't1' })
  expect(auto()).toMatchObject({ isCompacted: true, headRow: 'summary' })
  // The turn went on after it: the context has grown again, and the switch costs what it did.
  setCache({ tokens: 113_000, isWarm: true })
  opts.pick = { model: 'opus', effort: 'high' }
  await sentTurn($, 'CI failed', NOTIFICATION, 't2', 'claude-sonnet-5-5')
  expect(seen.steps[1]).toMatchObject({ model: 'claude-sonnet-5-5' })
})

test('another conversation (a /clear, a resume, a branch) is no compaction: it starts over', async ($, on) => {
  const { auto, setRows, setSession } = engine(on, { cache: WARM_BIG, rows: ['r1', 'r2'], auto: { history: [past(0)] } })
  await $.prompt.submit({ text: 'go on', ...COMPOSER } as any)
  setSession('s2')
  setRows(['x1'])
  await $.prompt.submit({ text: 'something else', ...COMPOSER } as any)
  expect(auto()).toMatchObject({ session: 's2', isCompacted: false, headRow: 'x1', history: [] })
})

test('after the event, the history does not take the same compaction again', async ($, on) => {
  const { auto, compactRows, setCache } = engine(on, { cache: WARM_BIG, rows: ['r1', 'r2'] })
  await $.prompt.submit({ text: 'go on', ...COMPOSER } as any)
  await $.session.compact({ trigger: 'manual', messages: SUMMARY } as any)
  compactRows('summary')
  await $.prompt.submit({ text: 'and then', ...COMPOSER } as any)
  expect(auto()).toMatchObject({ isCompacted: true, headRow: 'summary' })
  setCache(WARM_BIG)
  await $.turn.start({ text: 'and then', turnId: 't1' })
  await request($, { turnId: 't1', index: 0 })
  // The pick ran on the cheap switch; the first row stands, so nothing marks it again.
  expect(auto().isCompacted).toBe(false)
  await $.turn.complete({ turnId: 't1', answer: 'ok', reason: 'completed' } as any)
  await $.prompt.submit({ text: 'and after', ...COMPOSER } as any)
  expect(auto().isCompacted).toBe(false)
  compactRows('summary2')
  await $.turn.complete({ answer: 'done', turnId: 't3' })
  expect(auto()).toMatchObject({ isCompacted: true, headRow: 'summary2' })
})

// ---- Over the limit, the model goes down only when someone asks for it ----

test('a notification after a compaction keeps the model, and so does the typed prompt behind it', async ($, on) => {
  const { seen, auto, setCache } = engine(on, { cache: WARM_BIG, auto: { lastModel: OPUS }, pick: HAIKU_PICK })
  await $.session.compact({ trigger: 'manual', messages: SUMMARY } as any)
  await sentTurn($, 'CI passed', NOTIFICATION)
  expect(seen.steps[0]).toMatchObject({ model: OPUS, effort: 'low' })
  setCache({ tokens: 100_000, isWarm: true })
  await mainTurn($, 'ok, merge it', 't2')
  expect(seen.steps[1]).toMatchObject({ model: OPUS, effort: 'low' })
  expect(auto().history.map(d => d.kept)).toEqual(['opus', 'opus'])
})

test('a notification on a cold cache keeps the model', async ($, on) => {
  const { seen } = engine(on, { cache: COLD_BIG, auto: { lastModel: OPUS }, pick: HAIKU_PICK })
  await sentTurn($, 'CI passed', NOTIFICATION)
  expect(seen.steps[0]).toMatchObject({ model: OPUS, effort: 'low' })
})

test('a typed prompt after a compaction keeps the model, without a question', async ($, on) => {
  const { seen } = engine(on, { cache: WARM_BIG, auto: { lastModel: OPUS }, pick: HAIKU_PICK })
  await $.session.compact({ trigger: 'manual', messages: SUMMARY } as any)
  await mainTurn($, 'where is parsePrefix defined?')
  expect(seen.questions).toEqual([])
  expect(seen.steps[0]).toMatchObject({ model: OPUS, effort: 'low' })
})

for (const [current, want, pick, history] of [
  ['claude-haiku-5-5', 'opus', { model: 'opus', effort: 'high' }, []],
  ['claude-opus-5-5', 'haiku', HAIKU_PICK, WEAK(4)],
] as const) {
  test(`"Compact, then <model>" runs the held prompt on ${want}, whatever is picked after the compaction or goes first`, async ($, on) => {
    const label = want === 'opus' ? 'Opus' : 'Haiku'
    const opts: Options = { cache: WARM_BIG, auto: { lastModel: current, history: [...history] }, pick, answer: `Compact, then ${label}` }
    const { seen, clock } = engine(on, opts)
    await $.prompt.submit({ text: 'go on with the plan', ...COMPOSER } as any)
    await clock.settle()
    expect(seen.submitted).toEqual(['go on with the plan'])
    opts.pick = { model: 'sonnet', effort: 'medium' }
    // A notification that waited for the compaction starts its turn first.
    await sentTurn($, 'CI passed', NOTIFICATION, 't1', current)
    expect(seen.steps[0].model).not.toBe(want)
    await $.turn.start({ text: 'go on with the plan', turnId: 't2' })
    await request($, { turnId: 't2', index: 0, model: current })
    expect(seen.steps[1]).toMatchObject({ model: want, effort: 'medium' })
  })
}

test('a prompt the person did not write never lowers the model, even over a small context', async ($, on) => {
  const { seen, auto } = engine(on, { cache: SMALL, auto: { lastModel: OPUS }, pick: HAIKU_PICK })
  await sentTurn($, 'CI passed', NOTIFICATION)
  await sentTurn($, 'CI passed on main', { kind: 'plugin', name: 'ci-watch' }, 't2')
  expect(seen.steps.map(s => [s.model, s.effort])).toEqual([[OPUS, 'low'], [OPUS, 'low']])
  expect(auto().history.at(-1)?.heldReason).toBe('only a prompt of yours lowers the model')
  // The person's own words, passed on by a mod, are theirs.
  await sentTurn($, 'list the TODOs', { kind: 'plugin', name: 'topics', asUser: true }, 't3')
  expect(seen.steps[2]).toMatchObject({ model: 'haiku' })
})

test('right after a compaction, the first turn moves up without a question', async ($, on) => {
  const { seen } = engine(on, { cache: WARM_BIG, auto: { lastModel: 'claude-haiku-5-5' }, pick: { model: 'opus', effort: 'high' } })
  await $.session.compact({ trigger: 'manual', messages: SUMMARY } as any)
  await $.prompt.submit({ text: 'design the cache layer', ...COMPOSER } as any)
  await $.turn.start({ text: 'design the cache layer', turnId: 't1' })
  await request($, { turnId: 't1', index: 0, model: 'claude-haiku-5-5' })
  expect(seen.questions).toEqual([])
  // Classified at its submit, with the same switches allowed: not asked twice.
  expect(seen.asks).toHaveLength(1)
  expect(seen.asks[0]).toContain('model switch now: allowed to a stronger model only')
  expect(seen.steps[0]).toMatchObject({ model: 'opus', effort: 'high' })
})

test('after five weaker picks, a prompt typed right after a compaction is not asked about', async ($, on) => {
  const { seen } = engine(on, { cache: WARM_BIG, auto: { lastModel: OPUS, history: WEAK(4) }, pick: HAIKU_PICK })
  await $.session.compact({ trigger: 'manual', messages: SUMMARY } as any)
  await mainTurn($, 'where is it?')
  expect(seen.questions).toEqual([])
  expect(seen.steps[0]).toMatchObject({ model: OPUS })
})

test('a first turn cut before its response does not let the next one lower the model', async ($, on) => {
  const { seen } = engine(on, { cache: WARM_BIG, auto: { lastModel: OPUS }, pick: HAIKU_PICK })
  await $.session.compact({ trigger: 'manual', messages: SUMMARY } as any)
  await mainTurn($, 'go on')
  await mainTurn($, 'where is it?', 't2')
  expect(seen.steps.map(s => s.model)).toEqual([OPUS, OPUS])
})

// ---- The model the agent asks for with a compaction ----

// The turn that resumes the work: the engine frames the prompt under the plugin's name.
const resumeTurn = async ($: any, model: string, turnId = 'r1') => {
  await $.prompt.submit({ text: 'Rename the thirty call sites.', origin: { kind: 'plugin', name: 'context-guard' }, wait: false } as any)
  await $.turn.start({ text: 'The context-guard plugin sent a message:\nRename the thirty call sites.\n\nAddress it.', turnId })
  await request($, { turnId, index: 0, model })
}

for (const [from, to] of [['opus', 'haiku'], ['haiku', 'opus']] as const) {
  test(`the turn that resumes the work runs on ${to}, which the agent asked for from ${from}, without a question`, async ($, on) => {
    const current = `claude-${from}-5-5`
    const { seen, auto } = engine(on, { cache: WARM_BIG, auto: { lastModel: current }, askedModel: { model: to, reason: 'what is left is of another size' }, pick: { model: 'sonnet', effort: 'medium' } })
    await $.session.compact({ trigger: 'plugin', messages: SUMMARY } as any)
    await resumeTurn($, current)
    expect(seen.questions).toEqual([])
    expect(seen.asks[0]).toContain(`model chosen by the agent: ${to}`)
    expect(seen.steps[0]).toMatchObject({ model: to, effort: 'medium' })
    expect(auto().history.at(-1)).toMatchObject({ wanted: 'sonnet', kept: to, source: 'agent', agentReason: 'what is left is of another size' })
    expect(auto().isLowered).toBe(to === 'haiku')
  })
}

test("after a move down the agent asked for, a notification stays there and the person's next prompt moves back up without a question", async ($, on) => {
  const opts: Options = { cache: WARM_BIG, auto: { lastModel: OPUS }, askedModel: { model: 'haiku', reason: 'renames' }, pick: { model: 'opus', effort: 'high' } }
  const { seen, auto, setCache, answered } = engine(on, opts)
  await $.session.compact({ trigger: 'plugin', messages: SUMMARY } as any)
  await resumeTurn($, OPUS)
  setCache({ tokens: 100_000, isWarm: true })
  answered('claude-haiku-5-5')
  await sentTurn($, 'CI failed', NOTIFICATION, 't2')
  expect(seen.steps[1]).toMatchObject({ model: 'claude-haiku-5-5' })
  await mainTurn($, 'now design the eviction', 't3')
  expect(seen.questions).toEqual([])
  expect(seen.steps[2]).toMatchObject({ model: 'opus', effort: 'high' })
  expect(auto().isLowered).toBe(false)
})

test('typed into the turn the agent moved down, a prompt that calls for more moves it back up', async ($, on) => {
  const opts: Options = { cache: COMPACTED, auto: { lastModel: OPUS, isCompacted: true }, askedModel: { model: 'haiku', reason: 'renames' }, pick: HAIKU_PICK }
  const { seen, setCache, answered } = engine(on, opts)
  await resumeTurn($, OPUS)
  setCache({ tokens: 100_000, isWarm: true })
  answered('claude-haiku-5-5')
  opts.pick = { model: 'opus', effort: 'high' }
  await $.prompt.submit({ text: 'and rethink the module layout', ...COMPOSER, turnId: 'r1' } as any)
  await request($, { turnId: 'r1', index: 1, model: OPUS })
  expect(seen.steps.map(s => s.model)).toEqual(['haiku', 'opus'])
})

// The work joins the turn of a prompt that waited for the compaction: context-guard says which at its start.
const SHARED = { turnId: 't1', work: 'Rename the thirty call sites.', asked: { model: 'haiku', reason: 'renames' } }

for (const [who, origin] of [['the person', COMPOSER.origin], ['another mod', { kind: 'plugin', name: 'ci-watch' }]] as const) {
  test(`a turn the resumed work shares with a prompt of ${who} runs on the model the agent asked for, its effort picked for both, and the next turn does not`, async ($, on) => {
    const opts: Options = { cache: COMPACTED, auto: { lastModel: OPUS, isCompacted: true }, sharedTurn: SHARED, pick: { model: 'sonnet', effort: 'medium' } }
    const { seen, auto } = engine(on, opts)
    await sentTurn($, 'what is left?', origin)
    expect(seen.questions).toEqual([])
    expect(seen.asks.at(-1)).toContain('model chosen by the agent: haiku')
    expect(seen.asks.at(-1)).toContain('<work_done_first_in_this_turn>\nRename the thirty call sites.')
    expect(seen.steps[0]).toMatchObject({ model: 'haiku', effort: 'medium' })
    expect(auto().history.at(-1)).toMatchObject({ kept: 'haiku', source: 'agent', agentReason: 'renames' })
    await sentTurn($, 'CI passed', NOTIFICATION, 't2')
    expect(seen.asks.at(-1)).not.toContain('chosen by the agent')
    expect(seen.asks.at(-1)).not.toContain('work_done_first_in_this_turn')
  })
}

test('a shared turn for which the agent asked for no model still has its pick made for the work too', async ($, on) => {
  const opts: Options = { cache: COMPACTED, auto: { lastModel: OPUS, isCompacted: true }, sharedTurn: { ...SHARED, asked: null }, pick: HAIKU_PICK }
  const { seen, auto } = engine(on, opts)
  await mainTurn($, 'what is left?')
  expect(seen.asks.at(-1)).toContain('Rename the thirty call sites.')
  expect(auto().applied?.source).not.toBe('agent')
})

test('an Orca brief that shares the turn is still read as one, and the model its coordinator named wins', async ($, on) => {
  const { seen, auto } = engine(on, { cache: COMPACTED, auto: { lastModel: 'claude-haiku-5-5', isCompacted: true }, sharedTurn: SHARED })
  await mainTurn($, orcaBrief('Rename the flag.', 'Configured model=opus'))
  expect(auto().pin).toBe('opus')
  expect(seen.steps[0]).toMatchObject({ model: 'opus' })
})

test('a long prompt does not hide the work from the classifier', async ($, on) => {
  const { seen } = engine(on, { cache: COMPACTED, auto: { lastModel: OPUS, isCompacted: true }, sharedTurn: SHARED })
  await mainTurn($, `what is this? ${'log '.repeat(3000)}`)
  expect(seen.asks.at(-1)).toContain('Rename the thirty call sites.')
})

test("a pin of the person wins over the agent's request in a shared turn", async ($, on) => {
  const { seen } = engine(on, { cache: COMPACTED, auto: { lastModel: OPUS, pin: 'opus', isCompacted: true }, sharedTurn: SHARED })
  await mainTurn($, 'what is left?')
  expect(seen.steps[0]).toMatchObject({ model: OPUS })
})

test("a pin of the person wins over the agent's request", async ($, on) => {
  const pinned = engine(on, { cache: COMPACTED, auto: { lastModel: OPUS, pin: 'opus', isCompacted: true }, askedModel: { model: 'haiku', reason: 'renames' } })
  await resumeTurn($, OPUS)
  expect(pinned.seen.steps[0]).toMatchObject({ model: OPUS })
  expect(pinned.auto().applied?.source).toBe('pin')
})

test('an excluded model the agent asks for moves to the nearest allowed one', async ($, on) => {
  const { seen } = engine(on, { cache: COMPACTED, auto: { lastModel: 'claude-haiku-5-5', isCompacted: true }, askedModel: { model: 'fable', reason: 'a long proof' } })
  await resumeTurn($, 'claude-haiku-5-5')
  expect(seen.steps[0]).toMatchObject({ model: 'opus' })
})

test("without context-guard, or when it asks for no model, the turn that resumes keeps the model; another mod's prompt never reads its request", async ($, on) => {
  const opts: Options = { cache: COMPACTED, auto: { lastModel: OPUS, isCompacted: true }, pick: HAIKU_PICK }
  const { seen } = engine(on, opts)
  await resumeTurn($, OPUS)
  opts.askedModel = null
  await resumeTurn($, OPUS, 'r2')
  opts.askedModel = { model: 'haiku', reason: 'renames' }
  await sentTurn($, 'CI passed', { kind: 'plugin', name: 'ci-watch' })
  expect(seen.steps.map(s => s.model)).toEqual([OPUS, OPUS, OPUS])
})

// ---- The main thread told its model ----

test('the main thread is told its model at the first turn, when it changes and after a compaction, never twice the same', async ($, on) => {
  const opts: Options = { cache: SMALL, pick: { model: 'opus', effort: 'high' } }
  const { seen } = engine(on, opts)
  await mainTurn($, 'design it')
  await request($, { turnId: 't1', index: 1 })
  expect(seen.told).toHaveLength(1)
  expect(seen.told[0]).toMatchObject({ step: 0 })
  expect(seen.told[0]!.text).toContain('This conversation runs on Opus 5.5, effort high.')
  opts.pick = HAIKU_PICK
  await mainTurn($, 'list the files', 't2')
  expect(seen.told.at(-1)!.text).toContain('This conversation runs on Haiku, effort low.')
  await $.session.compact({ trigger: 'manual', messages: SUMMARY } as any)
  await sentTurn($, 'CI passed', NOTIFICATION, 't3')
  expect(seen.told).toHaveLength(3)
})

test('a subagent is told nothing', async ($, on) => {
  const { seen } = engine(on, {})
  await subagent($, OPUS)
  expect(seen.told).toEqual([])
})

// ---- Subagents: picked by the classifier, else kept with what chose their model ----

// A subagent spawned from main on Opus, then its first request.
const subagent = async ($: any, model: string, more: object = {}) => {
  await $.agent.spawn({ prompt: 'Find every caller of drawBand', description: 'find callers', subagentType: 'Explore', model: 'opus', parentModel: 'claude-opus-5-5', fork: false, ...more } as any)
  await $.turn.start({ text: 'Find every caller of drawBand', turnId: 's1', agentId: 'a1' })
  await request($, { turnId: 's1', index: 0, model, agentId: 'a1' })
}

test('a subagent with no model or effort of its own runs on what the classifier picks for its brief, recorded with its reason', async ($, on) => {
  const { seen, auto } = engine(on, { pick: { model: 'haiku', effort: 'medium', reason: 'search' } })
  await subagent($, 'claude-opus-5-5')
  // The model the call named is the main thread's, taken off for the classifier's.
  expect(seen.spawns[0].model).toBeUndefined()
  expect(seen.asks[0]).toContain('Find every caller of drawBand')
  expect(seen.steps[0]).toMatchObject({ agentId: 'a1', model: 'haiku', effort: 'medium' })
  expect(auto().agents).toEqual([{ id: 'a1', description: 'find callers', subagentType: 'Explore', model: 'haiku', effort: 'medium', source: 'classifier', reason: 'search', at: NOW }])
})

test('a subagent keeps the model and effort its definition sets, and says so', async ($, on) => {
  const { seen, auto } = engine(on, { pick: { model: 'sonnet', effort: 'low', reason: 'search' }, agent: { model: 'claude-haiku-5-5', effort: 'high' } })
  await subagent($, 'claude-haiku-5-5')
  expect(seen.steps[0]).toMatchObject({ agentId: 'a1', model: 'claude-haiku-5-5', effort: 'high' })
  expect(auto().agents[0]).toMatchObject({ model: 'claude-haiku-5-5', effort: 'high', source: 'definition', reason: "its definition's own; its effort its definition's" })
})

test("a subagent the classifier gives no pick for runs on the call's model, and says so", async ($, on) => {
  const { seen, auto } = engine(on, { pick: null })
  await subagent($, 'claude-opus-5-5')
  expect(seen.steps[0]).toMatchObject({ model: 'opus' })
  expect(auto().agents[0]).toMatchObject({ source: 'call', reason: "the call's: the classifier gave no pick" })
})

// The engine may start the subagent, and send its first request, before the spawn answers.
test('a subagent whose first request comes before the spawn answers keeps its record, and what it ran on', async ($, on) => {
  const { seen, auto } = engine(on, { pick: { model: 'haiku', effort: 'medium', reason: 'search' }, stepsBeforeSpawnAnswers: $ })
  await $.agent.spawn({ prompt: 'Find every caller of drawBand', description: 'find callers', subagentType: 'Explore', model: 'opus', parentModel: 'claude-opus-5-5', fork: false } as any)
  expect(seen.steps[0]).toMatchObject({ agentId: 'a1', model: 'haiku', effort: 'medium' })
  expect(auto().agents).toEqual([{ id: 'a1', description: 'find callers', subagentType: 'Explore', model: 'haiku', effort: 'medium', source: 'classifier', reason: 'search', at: NOW }])
})

test("a workflow's agent whose first request comes first is recorded as the workflow's, with what it ran on", async ($, on) => {
  const { auto } = engine(on, { spawned: 'claude-sonnet-5-5', stepsBeforeSpawnAnswers: $ })
  await $.agent.spawn({ prompt: 'Review the diff', description: 'review', subagentType: 'general-purpose', model: 'sonnet', parentModel: 'claude-opus-5-5', fork: false, workflow: { runId: 'wf_1', agentIndex: 1 } } as any)
  expect(auto().agents).toEqual([{ id: 'a1', description: 'review', subagentType: 'general-purpose', model: 'claude-sonnet-5-5', effort: 'high', source: 'workflow', reason: 'chosen by the workflow', at: NOW }])
})

test("a workflow's agent keeps what its author chose: no classifier, recorded as the workflow's", async ($, on) => {
  const { seen, auto } = engine(on, { spawned: 'claude-sonnet-5-5' })
  await subagent($, 'claude-sonnet-5-5', { model: 'sonnet', workflow: { runId: 'wf_1', agentIndex: 1 } })
  expect(seen.asks).toHaveLength(0)
  expect(seen.spawns[0].model).toBe('sonnet')
  expect(seen.steps[0]).toMatchObject({ model: 'claude-sonnet-5-5', effort: 'high' })
  expect(auto().agents).toEqual([{ id: 'a1', description: 'find callers', subagentType: 'Explore', model: 'claude-sonnet-5-5', effort: 'high', source: 'workflow', reason: 'chosen by the workflow', at: NOW }])
})

test('a teammate keeps the model its call named, and a resumed run keeps its record', async ($, on) => {
  const { seen, auto } = engine(on, {})
  await subagent($, 'claude-opus-5-5', { isTeammate: true })
  expect(seen.asks).toHaveLength(0)
  expect(auto().agents[0]).toMatchObject({ source: 'call', reason: "the call's" })
  await $.agent.spawn({ prompt: 'go on', description: 'later', subagentType: 'Explore', parentModel: 'claude-opus-5-5', fork: false, resume: { agentId: 'a1' } } as any)
  expect(seen.asks).toHaveLength(0)
  expect(auto().agents).toHaveLength(1)
  expect(auto().agents[0]).toMatchObject({ description: 'find callers', source: 'call' })
})

// ---- The noun, the command, the conversation, the band row ----

// Another mod, which asks for another pick through the noun.
const caller: Plugin = {
  name: 'caller',
  register: on => {
    on('command.run', { command: 'ask-again' }, async $ => ({ text: String(await $.autoModel.askAgain()) }))
  },
}

test('$.autoModel.askAgain() has the classifier read the last prompt again, in place of its decision', { plugins: [caller] }, async ($, on) => {
  const opts: Options = { cache: SMALL }
  const { seen, auto } = engine(on, opts)
  expect((await $.command.run({ command: 'ask-again', args: '' } as any)).text).toBe('false')
  await mainTurn($, 'where is parsePrefix defined?')
  opts.pick = OPUS_PICK
  expect((await $.command.run({ command: 'ask-again', args: '' } as any)).text).toBe('true')
  expect(seen.asks).toHaveLength(2)
  expect(seen.asks[1]).toContain('where is parsePrefix defined?')
  expect(auto().history.map(d => d.wanted)).toEqual(['opus'])
  // The turn's next request goes out with it.
  await request($, { turnId: 't1', index: 1 })
  expect(seen.steps[1]).toMatchObject({ model: 'opus', effort: 'high' })
})

test('an unknown model typed in /config is refused with the valid names', async ($, on) => {
  engine(on, {})
  on('config.set', (_: any, e: any) => ({ value: e.value }))
  const r = await $.config.set({ key: 'auto-model.excludedModels', value: ['fable', 'gpt'] } as any)
  expect(r.deny).toContain('Valid names: haiku, sonnet, opus, fable.')
})

test('/auto-model pins a model, auto unpins it, why says why, and alone it prints the state', async ($, on) => {
  const { auto } = engine(on, { cache: SMALL })
  const pinned = await $.command.run({ command: 'auto-model', args: 'sonnet' } as any)
  expect(pinned.text).toContain('pinned to Sonnet')
  expect(auto().pin).toBe('sonnet')
  await $.command.run({ command: 'auto-model', args: 'auto' } as any)
  expect(auto().pin).toBeNull()
  const why = await $.command.run({ command: 'auto-model', args: 'why' } as any)
  expect(why.text).toContain('Excluded: fable')
  expect(auto().isWhyOpen).toBe(true)
  await mainTurn($, 'where is parsePrefix defined?')
  const status = await $.command.run({ command: 'auto-model', args: '' } as any)
  expect(status.text).toContain('Main thread\nSonnet · low')
  expect(status.text).toContain('Latest decisions, oldest first\n  sonnet low (medium, auto): a lookup')
})

// The kit raises no swap (session.load), whose id only the engine answers: a start on another conversation enters it the same way.
test('another conversation starts over, the pin kept; a reload on the same keeps it', async ($, on) => {
  const { auto, setSession } = engine(on, { auto: { pin: 'opus', history: [past(0)], lastAnswer: 'done' } })
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true } as any)
  expect(auto().history).toHaveLength(1)
  setSession('s2')
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true } as any)
  expect(auto()).toMatchObject({ session: 's2', pin: 'opus', history: [], lastAnswer: '' })
})

const band = {
  plugin: 'auto-model',
  component: 'AbovePrompt',
  surface: 'terminal',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 30, bodyColumns: 120, scroll: { offset: 0, bodyRows: 30 }, view: {} },
} as any

test('the band row shows the pill with its source mark, and a click opens why', async ($, on) => {
  const { auto } = engine(on, { cache: SMALL, auto: { pin: 'sonnet' } })
  await mainTurn($, 'where is parsePrefix defined?')
  const b = await $.ui.mount(band)
  expect((await b.find({ type: 'Button', key: 'auto-model-why' } as any))?.text).toContain('Sonnet · low')
  expect(JSON.stringify(await b.drawn())).toContain('⚑ pinned')
  await b.press({ key: 'auto-model-why' } as any)
  expect(auto().isWhyOpen).toBe(true)
  await b.unmount()
  const open = await $.ui.mount(band)
  expect(JSON.stringify(await open.drawn())).toContain('Why this model')
  await open.press({ key: 'why-close' } as any)
  expect(auto().isWhyOpen).toBe(false)
  await open.unmount()
})

test("with a subagent's transcript open, the row is that subagent's: its model, effort and why", async ($, on) => {
  engine(on, { pick: { model: 'haiku', effort: 'medium', reason: 'search across files' }, auto: { isWhyOpen: true } })
  await subagent($, 'claude-opus-5-5')
  const b = await $.ui.mount({ ...band, props: { ...band.props, view: { agentId: 'a1' } } })
  expect((await b.find({ type: 'Button', key: 'auto-model-why' } as any))?.text).toContain('Haiku · medium')
  expect(JSON.stringify(await b.drawn())).toContain('search across files')
  await b.unmount()
})
