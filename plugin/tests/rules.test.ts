import { expect, test } from 'claude-code/testing'

import type { AutoModelAgent } from '../types'
import {
  AGENTS_KEEP,
  DECISIONS_KEEP,
  addDecision,
  askText,
  askedModelFrom,
  cacheFacts,
  decisionOf,
  excerptOf,
  excludedRefusal,
  heldMessageOf,
  heldNow,
  holdAsk,
  holdChoiceOf,
  issueLinks,
  nearestAllowed,
  orcaBriefOf,
  parsePick,
  parsePrefix,
  pickSchema,
  planModeAfter,
  putAgent,
  raisePick,
  shiftOf,
  shouldHold,
  switchRefusal,
  switchRoom,
  takePrompts,
  topicsForClassifier,
  topicsFrom,
  turnModel,
  unpickedSource,
  wantedLately,
  whyRows,
} from '../hooks/rules'
import type { Decision, Pick, TopicView, TurnFacts } from '../hooks/rules'

const NOW = 1_800_000_000_000
const facts = (over: { isCold?: boolean; ctxTokens?: number | null } = {}) => ({ isCold: false, ctxTokens: 120_000, now: NOW, ...over })

const turnFacts = (over: Partial<TurnFacts> = {}): TurnFacts => ({ isCompacted: false, isPersons: true, isLowered: false, ...over })
const FREE = { up: true, down: true }
const STUCK = { up: false, down: false }
const UP_ONLY = { up: true, down: false }

// A classifier reply for the tests, its fields in the contract's order: `reason` is the model's, and the rest of the decision takes a default.
const reply = (p: { model: string; effort: string; reason?: string; size?: string; feasibility?: string; effortReason?: string }) => ({
  size: p.size ?? 'medium',
  model: p.model,
  modelReason: p.reason ?? '',
  feasibility: p.feasibility ?? 'switch',
  effort: p.effort,
  effortReason: p.effortReason ?? '',
})
const decision = (model: string, effort: string, reason = '') => reply({ model, effort, reason }) as any

test('a # prefix names the model for one prompt and leaves the text', () => {
  expect(parsePrefix('#opus fix the race')).toEqual({ model: 'opus', text: 'fix the race' })
  expect(parsePrefix('#Sonnet\nwrite tests')).toEqual({ model: 'sonnet', text: 'write tests' })
  expect(parsePrefix('#opusx no')).toEqual({ model: null, text: '#opusx no' })
  expect(parsePrefix('what does #opus do')).toEqual({ model: null, text: 'what does #opus do' })
})

test('exclusions refuse unknown names and an empty field of models', () => {
  expect(excludedRefusal(['fable'])).toBeNull()
  expect(excludedRefusal([])).toBeNull()
  expect(excludedRefusal(['fable', 'gpt'])).toContain('Unknown model: gpt. Valid names: haiku, sonnet, opus, fable.')
  expect(excludedRefusal(['haiku', 'sonnet', 'opus', 'fable'])).toContain('At least one model')
})

test('a pick on an excluded model moves to the next stronger allowed one, else the next weaker', () => {
  expect(nearestAllowed('fable', ['haiku', 'sonnet', 'opus'])).toBe('opus')
  expect(nearestAllowed('sonnet', ['haiku', 'opus'])).toBe('opus')
  expect(nearestAllowed('opus', ['haiku', 'sonnet'])).toBe('sonnet')
  expect(parsePick(JSON.stringify(decision('fable', 'high', 'outage')), ['haiku', 'sonnet', 'opus'])).toEqual(decision('opus', 'high', 'outage'))
  expect(parsePick(JSON.stringify(decision('opus', 'extreme')), ['opus'])).toBeNull()
  expect(parsePick('no json', ['opus'])).toBeNull()
})

test("the cache facts come from the engine's usage: cold once its cache is no longer warm, never before its first response", () => {
  expect(cacheFacts({ context: { tokens: 50_000 }, promptCache: { isWarm: true } }, NOW)).toEqual({ isCold: false, ctxTokens: 50_000, now: NOW })
  expect(cacheFacts({ context: { tokens: 50_000 }, promptCache: { isWarm: false } }, NOW).isCold).toBe(true)
  // No response yet: no cache to have lost, nor a context measured.
  expect(cacheFacts({ context: {} }, NOW)).toEqual({ isCold: false, ctxTokens: null, now: NOW })
})

test('over the limit nothing lowers the model, and a cold cache or a fresh compaction only lets it up', () => {
  expect(switchRoom(facts(), turnFacts())).toEqual(STUCK)
  expect(switchRoom(facts({ isCold: true }), turnFacts())).toEqual(UP_ONLY)
  // From a compaction to the next response the engine gives no size.
  expect(switchRoom(facts({ ctxTokens: null }), turnFacts({ isCompacted: true }))).toEqual(UP_ONLY)
  // Compacted inside a long turn, the context has grown again by the next prompt.
  expect(switchRoom(facts({ ctxTokens: 113_000 }), turnFacts({ isCompacted: true }))).toEqual(STUCK)
})

test('under the limit, or before the first response, a prompt of the person moves the model both ways, any other only up', () => {
  for (const small of [facts({ ctxTokens: 30_000 }), facts({ ctxTokens: null })]) {
    expect(switchRoom(small, turnFacts())).toEqual(FREE)
    expect(switchRoom(small, turnFacts({ isPersons: false }))).toEqual(UP_ONLY)
  }
})

test("once the agent moved the session down, only the person's prompt moves it back up freely", () => {
  expect(switchRoom(facts(), turnFacts({ isLowered: true }))).toEqual(UP_ONLY)
  expect(switchRoom(facts(), turnFacts({ isLowered: true, isPersons: false }))).toEqual(STUCK)
})

test("the classifier's model runs only where there is room for the switch; one that was chosen always does", () => {
  expect(turnModel('claude-opus-5-5', { model: 'sonnet', source: 'auto' }, UP_ONLY)).toEqual({ model: 'claude-opus-5-5', source: 'auto', isHeld: true })
  expect(turnModel('claude-haiku-5-5', { model: 'sonnet', source: 'auto' }, UP_ONLY)).toEqual({ model: 'sonnet', source: 'auto', isHeld: false })
  expect(turnModel('claude-opus-5-5', { model: 'sonnet', source: 'auto' }, FREE)).toEqual({ model: 'sonnet', source: 'auto', isHeld: false })
  for (const source of ['pin', 'once', 'agent'] as const) expect(turnModel('claude-opus-5-5', { model: 'haiku', source }, STUCK)).toEqual({ model: 'haiku', source, isHeld: false })
  expect(turnModel('claude-opus-5-5', null, FREE)).toEqual({ model: 'claude-opus-5-5', source: 'auto', isHeld: false })
  // The same family keeps the exact model, its window included.
  expect(turnModel('claude-opus-5-5[1m]', { model: 'opus', source: 'auto' }, STUCK)).toEqual({ model: 'claude-opus-5-5[1m]', source: 'auto', isHeld: false })
  expect(turnModel('claude-opus-5-5[1m]', { model: 'opus', source: 'pin' }, STUCK)).toEqual({ model: 'claude-opus-5-5[1m]', source: 'pin', isHeld: false })
})

test('plan mode turns on with the engine reminder and off with its exit note', () => {
  const on = '<system-reminder>\nPlan mode is active. The user indicated that they do not want you to execute yet'
  expect(planModeAfter(['hello', on], false)).toBe(true)
  expect(planModeAfter(['go on'], true)).toBe(true)
  expect(planModeAfter([on, '## Exited Plan Mode\n\nYou have exited plan mode.'], false)).toBe(false)
  // A prompt that only talks about plan mode turns nothing on.
  expect(planModeAfter(['what is plan mode is active?'], false)).toBe(false)
})

test('a prompt is held only for a cold cache over a context worth asking about', () => {
  expect(shouldHold(facts())).toBe(false)
  expect(shouldHold(facts({ isCold: true }))).toBe(true)
  expect(shouldHold(facts({ isCold: true, ctxTokens: 10_000 }))).toBe(false)
  expect(shouldHold(facts({ isCold: true, ctxTokens: null }))).toBe(false)
})

test('a message the person did not type names its sender, and reads without the engine tags', () => {
  const said = (kind: string, text: string, more = {}) => heldMessageOf({ text, origin: { kind, ...more } })?.from
  expect(said('plugin', 'x', { name: 'ci-watch' })).toBe('the ci-watch mod')
  expect(said('channel', 'x', { server: 'slack' })).toBe('the slack channel')
  expect(said('peer', 'x')).toBe('another session')
  expect(said('a kind to come', 'x')).toBe('an unknown sender')
  const peer = '<cross-session-message from="uds:/run/1.sock" from-name="Docs" from-mode="auto">\nThe page is up.\n</cross-session-message>'
  expect(said('peer', peer)).toBe('the session "Docs"')
  expect(excerptOf(peer)).toBe('The page is up.')
  expect(excerptOf('<task-notification>\n<status>completed</status>\n<summary>Build done</summary>\n</task-notification>')).toBe('Build done')
  expect(excerptOf('a <summary>quoted</summary> tag')).toBe('a <summary>quoted</summary> tag')
  expect(excerptOf('x'.repeat(2_000)).length).toBeLessThan(600)
})

test('what the person types, a message with an image and one in a running turn are not for the guard of messages', () => {
  for (const kind of ['composer', 'bridge', 'sdk']) expect(heldMessageOf({ text: 'x', origin: { kind } })).toBeNull()
  expect(heldMessageOf({ text: 'x', origin: { kind: 'peer' }, turnId: 't1' })).toBeNull()
  expect(heldMessageOf({ text: 'x', origin: { kind: 'channel', server: 'slack' }, attachments: [{}] })).toBeNull()
})

test('a held prompt asks four choices at most; a shift has no Cancel, anything but a choice puts the prompt back', () => {
  const cold = holdAsk({ tokens: 150_000 })
  expect(cold.question).toContain('150k tokens')
  expect(cold.choices.map(c => c[0])).toEqual(['cancel', 'new', 'compact', 'send'])
  const shift = holdAsk({ tokens: 150_000, shift: { direction: 'up', want: 'opus', current: 'claude-haiku-5-5' } })
  expect(shift.question).toContain('This looks like work for Opus.')
  expect(shift.choices).toEqual([
    ['compact', 'Compact, then Opus'],
    ['new', 'New conversation'],
    ['switch', 'Switch to Opus'],
    ['keep', 'Keep Haiku 5.5'],
  ])
  expect(holdAsk({ tokens: 1000, shift: { direction: 'down', want: 'haiku', current: 'claude-opus-5-5' } }).question).toContain('Haiku would do for what follows.')
  for (const q of [cold, shift]) expect(q.header.length).toBeLessThanOrEqual(12)
  expect(holdChoiceOf('Switch to Opus', shift.choices)).toBe('switch')
  expect(holdChoiceOf('some text typed under Other', shift.choices)).toBe('cancel')
  expect(holdChoiceOf(null, cold.choices)).toBe('cancel')
})

test('the reason gives what runs, then the pins, the exclusions and the cost', () => {
  const r = whyRows(
    {
      pick: { model: 'claude-sonnet-5-5', effort: 'low', modelReason: 'a lookup', effortReason: 'nothing to weigh', size: 'small', guide: 2 },
      pin: null,
      applied: { model: 'claude-sonnet-5-5', effort: 'low', isHeld: false },
      spent: { calls: 2, failures: 1, usd: 0.0002 },
    },
    ['fable'],
    'too costly',
  )
  expect(r).toMatchObject({ model: 'Sonnet 5.5', effort: 'low', picked: null, reason: 'a lookup', guide: 2 })
  expect(r.rows.slice(0, 2)).toEqual([{ label: 'Size', value: 'small' }, { label: 'Effort', value: 'nothing to weigh' }])
  expect(r.rows).toContainEqual({ label: 'Excluded', value: 'fable, too costly' })
  expect(r.rows[r.rows.length - 1]).toEqual({ label: 'Classifier', value: '2 calls, 1 without a pick, $0.0002' })
})

test('a kept model is the one that runs, and the pick it stands for is named beside it', () => {
  const r = whyRows(
    {
      pick: { model: 'claude-sonnet-5-5', effort: 'medium', modelReason: 'a lookup', guide: 2 },
      pin: null,
      applied: { model: 'claude-haiku-5-5', effort: 'medium', isHeld: true },
      spent: { calls: 1, failures: 0, usd: 0.0001 },
    },
    [],
    '',
  )
  expect(r.model).toBe('Haiku 5.5')
  expect(r.effort).toBe('medium')
  expect(r.picked).toContain('Wanted Sonnet 5.5, kept Haiku 5.5: its cache is warm')
})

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

test("the topics mod's register is read topic by topic: what does not fit is left out, anything else reads as none", () => {
  const good = topic('design', { waitingOn: 'CI', state: 'waiting' })
  expect(topicsFrom([good, { ...good, label: 3 }, { ...good, model: 'gpt' }, { ...good, history: 'one step' }, null])).toEqual([good])
  // Extra fields of a later version are left behind.
  expect(topicsFrom([{ ...topic('x'), priority: 1 }])).toEqual([topic('x')])
  expect(topicsFrom(undefined)).toEqual([])
  expect(topicsFrom({ shape: 'x', value: [good] })).toEqual([])
})

test('the steps that wait for the user are read from a topic that has them, and one that does not read costs itself alone', () => {
  const asks = [{ step: 'Choose the store', question: 'Redis or in memory?' }, { question: 'Which?' }, null]
  expect(topicsFrom([{ ...topic('x'), asks }])).toEqual([topic('x', { asks: ['Choose the store'] })])
  for (const none of [undefined, [], 'Which?']) expect(topicsFrom([{ ...topic('x'), asks: none }])).toEqual([topic('x')])
})

test('the classifier reads the open topics and the three latest done', () => {
  const topics = [topic('a', { state: 'done', updatedAt: 1 }), topic('b', { state: 'done', updatedAt: 4 }), topic('open'), topic('c', { state: 'done', updatedAt: 2 }), topic('d', { state: 'done', updatedAt: 3 })]
  expect(topicsForClassifier(topics).map(t => t.label)).toEqual(['c', 'd', 'b', 'open'])
})

test('a stronger pick is proposed at once, the model kept last time is not proposed again', () => {
  expect(shiftOf({ current: 'claude-haiku-5-5', pick: 'opus', recent: [], topics: [], declined: null })).toBe('up')
  expect(shiftOf({ current: 'claude-haiku-5-5', pick: 'opus', recent: [], topics: [], declined: 'opus' })).toBeNull()
  expect(shiftOf({ current: 'claude-opus-5-5', pick: 'opus', recent: [], topics: [], declined: null })).toBeNull()
})

test('a weaker pick is proposed after five in a row, never while an open topic still calls for the running level', () => {
  const weak = ['haiku', 'sonnet', 'haiku', 'haiku'] as const
  expect(shiftOf({ current: 'claude-opus-5-5', pick: 'haiku', recent: [...weak], topics: [], declined: null })).toBe('down')
  expect(shiftOf({ current: 'claude-opus-5-5', pick: 'haiku', recent: weak.slice(1), topics: [], declined: null })).toBeNull()
  expect(shiftOf({ current: 'claude-opus-5-5', pick: 'haiku', recent: ['opus', ...weak], topics: [], declined: null })).toBe('down')
  expect(shiftOf({ current: 'claude-opus-5-5', pick: 'haiku', recent: [...weak.slice(0, 3), 'opus'], topics: [], declined: null })).toBeNull()
  expect(shiftOf({ current: 'claude-opus-5-5', pick: 'haiku', recent: [...weak], topics: [topic('design', { state: 'awaiting' })], declined: null })).toBeNull()
  // Open, but what remains is small: it holds nothing back.
  expect(shiftOf({ current: 'claude-opus-5-5', pick: 'haiku', recent: [...weak], topics: [topic('design', { state: 'waiting', model: 'haiku', effort: 'low' })], declined: null })).toBe('down')
  expect(shiftOf({ current: 'claude-opus-5-5', pick: 'haiku', recent: [...weak], topics: [topic('design', { state: 'done' })], declined: null })).toBe('down')
})

test('a prompt typed into a running turn only raises it', () => {
  expect(raisePick(decision('haiku', 'low'), { model: 'claude-opus-5-5', effort: 'high' })).toEqual(decision('opus', 'high'))
  expect(raisePick(decision('opus', 'xhigh'), { model: 'sonnet', effort: 'medium' })).toEqual(decision('opus', 'xhigh'))
})

// A reply cut by maxTokens inside its last reason, which is long.
const cutReply = () => JSON.stringify(reply({ model: 'sonnet', effort: 'medium', reason: 'design, "the cache" layer', effortReason: `to weigh ${'x'.repeat(2000)}` })).slice(0, 600)

test('a reply cut short still gives its pick', () => {
  expect(parsePick(cutReply(), ['haiku', 'sonnet', 'opus'])).toEqual(decision('sonnet', 'medium', 'design, "the cache" layer'))
  expect(parsePick('{"model":"opus","eff', ['opus'])).toBeNull()
})

test("the reply's contract names its fields in the order the decision is made, all required", () => {
  const schema = pickSchema(['haiku', 'sonnet'])
  const order = ['size', 'model', 'modelReason', 'feasibility', 'effort', 'effortReason']
  expect(Object.keys(schema.properties)).toEqual(order)
  expect(schema.required).toEqual(order)
  expect(schema.additionalProperties).toBe(false)
  expect(schema.properties.size.enum).toEqual(['small', 'medium', 'large'])
  expect(schema.properties.model.enum).toEqual(['haiku', 'sonnet'])
  expect(schema.properties.feasibility.enum).toEqual(['switch', 'keep', 'new'])
})

test('a reply that misses a field of the contract, or holds a value outside it, gives no pick', () => {
  const whole = reply({ model: 'sonnet', effort: 'medium', reason: 'a fix', size: 'small', feasibility: 'keep', effortReason: 'little to weigh' })
  expect(parsePick(JSON.stringify(whole), ['sonnet'])).toEqual(whole as Pick)
  const without = (k: string) => JSON.stringify({ ...whole, [k]: undefined })
  expect(parsePick(without('size'), ['sonnet'])).toBeNull()
  expect(parsePick(without('feasibility'), ['sonnet'])).toBeNull()
  expect(parsePick(without('effort'), ['sonnet'])).toBeNull()
  expect(parsePick(JSON.stringify({ ...whole, size: 'huge' }), ['sonnet'])).toBeNull()
  expect(parsePick(JSON.stringify({ ...whole, feasibility: 'maybe' }), ['sonnet'])).toBeNull()
  // The old shape, a model and an effort with one reason, is not the contract.
  expect(parsePick('{"model":"sonnet","effort":"medium","reason":"a fix"}', ['sonnet'])).toBeNull()
})

test('a switch is refused in the words shown to the person: the size, the compaction, or who wrote the prompt', () => {
  expect(switchRefusal(facts({ ctxTokens: 346_000 }), turnFacts())).toBe('346k tokens in context, over the 80k a switch allows')
  expect(switchRefusal(facts({ ctxTokens: null }), turnFacts({ isCompacted: true }))).toBe('a compaction does not lower the model')
  expect(switchRefusal(facts({ ctxTokens: 12_000 }), turnFacts({ isPersons: false }))).toBe('only a prompt of yours lowers the model')
})

const turnPick = (over: Partial<Pick> = {}): Pick => ({ size: 'small', model: 'sonnet', modelReason: 'a small fix', feasibility: 'switch', effort: 'medium', effortReason: 'little to weigh', ...over })
const REFUSAL = '346k tokens in context, over the 80k a switch allows'

test('a decision whose model runs is feasible, whatever the classifier said of it', () => {
  const r = decisionOf({ at: NOW, pick: turnPick({ feasibility: 'new' }), turn: { model: 'claude-sonnet-5-5', source: 'auto', isHeld: false }, refusal: REFUSAL, tokens: 12_000 })
  expect(r.pick.feasibility).toBe('switch')
  expect(r.decision).toEqual({ at: NOW, size: 'small', wanted: 'sonnet', kept: 'sonnet', heldReason: null, effort: 'medium', modelReason: 'a small fix', effortReason: 'little to weigh', source: 'auto', tokens: 12_000 })
})

test('a model the context holds is kept with the tokens that hold it, and a new conversation is suggested when the classifier asks for one', () => {
  const held = { model: 'claude-opus-5-5', source: 'auto', isHeld: true } as const
  const kept = decisionOf({ at: NOW, pick: turnPick(), turn: held, refusal: REFUSAL, tokens: 346_000 })
  expect(kept.pick.feasibility).toBe('keep')
  expect(kept.decision).toMatchObject({ wanted: 'sonnet', kept: 'opus', heldReason: REFUSAL, effort: 'medium', source: 'auto', tokens: 346_000 })
  const fresh = decisionOf({ at: NOW, pick: turnPick({ feasibility: 'new' }), turn: held, refusal: REFUSAL, tokens: 346_000 })
  expect(fresh.pick.feasibility).toBe('new')
  expect(fresh.decision.heldReason).toBe(`${REFUSAL}; a new conversation would start on Sonnet`)
})

test('a model the person chose, or kept over the pick, says so in place of the tokens', () => {
  const of = (turn: { model: string; source: 'auto' | 'pin' | 'once'; isHeld: boolean }) => decisionOf({ at: NOW, pick: turnPick({ feasibility: 'new' }), turn, refusal: REFUSAL, tokens: 5000 })
  expect(of({ model: 'opus', source: 'pin', isHeld: false })).toMatchObject({ pick: { feasibility: 'keep' }, decision: { kept: 'opus', heldReason: 'the model is pinned', source: 'pin' } })
  expect(of({ model: 'haiku', source: 'once', isHeld: false }).decision.heldReason).toBe('the prompt named its model')
  expect(of({ model: 'claude-opus-5-5', source: 'auto', isHeld: false }).decision.heldReason).toBe('the running model was kept over this pick')
})

test('a model the agent asked for says so with its reason, in the history and in why', () => {
  const { decision: d } = decisionOf({ at: NOW, pick: turnPick(), turn: { model: 'haiku', source: 'agent', isHeld: false }, refusal: REFUSAL, tokens: null, agentReason: 'thirty renames left' })
  expect(d).toMatchObject({ wanted: 'sonnet', kept: 'haiku', heldReason: 'the agent asked for this model with its compaction', source: 'agent', agentReason: 'thirty renames left' })
  const why = whyRows({ pick: null, pin: null, applied: { model: 'haiku', effort: 'low', source: 'agent', isHeld: false }, spent: { calls: 0, failures: 0, usd: 0 }, history: [d] }, [], '')
  expect(why.rows).toContainEqual({ label: 'Agent', value: 'asked for this model with its compaction: thirty renames left' })
})

test("context-guard's request reads as a model the classifier may pick; anything else reads as none", () => {
  expect(askedModelFrom({ model: 'haiku', reason: 'renames' }, ['haiku', 'opus'])).toEqual({ model: 'haiku', reason: 'renames' })
  expect(askedModelFrom({ model: 'fable', reason: 'long proof' }, ['haiku', 'opus'])).toEqual({ model: 'opus', reason: 'long proof' })
  for (const other of [null, undefined, 'haiku', { model: 'gpt' }, {}]) expect(askedModelFrom(other, ['haiku'])).toBeNull()
})

const past = (i: number, over: Partial<Decision> = {}): Decision => ({ at: NOW + i, size: 'small', wanted: 'haiku', kept: 'haiku', heldReason: null, effort: 'low', modelReason: '', effortReason: '', source: 'auto', tokens: null, ...over })

test('the history keeps the latest decisions, to its bound, oldest first', () => {
  let history: Decision[] = []
  for (let i = 0; i < DECISIONS_KEEP + 5; i += 1) history = addDecision(history, past(i))
  expect(history).toHaveLength(DECISIONS_KEEP)
  expect([history[0]!.at, history.at(-1)!.at]).toEqual([NOW + 5, NOW + DECISIONS_KEEP + 4])
  expect(wantedLately([past(0, { wanted: 'opus', kept: 'sonnet' }), past(1)])).toEqual(['opus', 'haiku'])
})

test('a decision asked again for the same prompt takes the place of the last one', () => {
  expect(addDecision([past(0), past(1)], past(2, { wanted: 'opus' }), true)).toEqual([past(0), past(2, { wanted: 'opus' })])
  expect(addDecision([], past(2), true)).toEqual([past(2)])
})

test('a model is held now only while the last decision is the one that holds it', () => {
  const held = past(1, { wanted: 'sonnet', kept: 'opus', heldReason: REFUSAL })
  expect(heldNow({ isHeld: true }, [past(0), held])).toBe(held)
  expect(heldNow({ isHeld: false }, [past(0), held])).toBeNull()
  expect(heldNow({ isHeld: true }, [held, past(2)])).toBeNull()
  expect(heldNow(null, [])).toBeNull()
})

test('the classifier is told whether a switch is allowed and which model the person chose', () => {
  const ask = { kind: 'prompt', text: 'fix it', previousAnswer: '', currentModel: 'claude-opus-5-5', lastPick: null, isPlanMode: false, ctxTokens: 346_000, isCacheCold: false, lastTurn: null, runningTurn: null, topics: [], allowed: ['sonnet', 'opus'] } as const
  expect(askText({ ...ask, room: FREE, chosen: null })).toContain('model switch now: allowed\n')
  expect(askText({ ...ask, room: UP_ONLY, chosen: null })).toContain('model switch now: allowed to a stronger model only, a weaker one is not: the turn runs on claude-opus-5-5\n')
  const held = askText({ ...ask, room: STUCK, chosen: null })
  expect(held).toContain('model switch now: not allowed, the context is over the 80k tokens a switch allows: the turn runs on claude-opus-5-5')
  expect(held).not.toContain('model chosen by the user')
  expect(askText({ ...ask, room: FREE, chosen: { model: 'haiku', by: 'user' } })).toContain('model chosen by the user: haiku, the turn runs on it whatever model you name')
  expect(askText({ ...ask, room: FREE, chosen: { model: 'haiku', by: 'agent' } })).toContain('model chosen by the agent: haiku')
  // Over the limit with a model chosen, one model alone is said to run the turn.
  const chosen = askText({ ...ask, room: STUCK, chosen: { model: 'haiku', by: 'user' } })
  expect(chosen).toContain('model switch now: not allowed, the context is over the 80k tokens a switch allows\n')
  expect(chosen).not.toContain('the turn runs on claude-opus-5-5')
  // Without the topics mod, the classifier is told none were recorded.
  expect(askText({ ...ask, room: FREE, chosen: null })).toContain('<topics>\n(none recorded)\n</topics>')
})

test('the issues a prompt links are read once each, the first three, whatever follows the number', () => {
  const url = (n: number) => `https://github.com/octo/my.app/issues/${n}`
  expect(issueLinks(`see (${url(1)}), ${url(1)}#issuecomment-2 and ${url(2)}.`)).toEqual([url(1), url(2)])
  expect(issueLinks([1, 2, 3, 4].map(url).join(' '))).toEqual([url(1), url(2), url(3)])
  expect(issueLinks('https://github.com/octo/app/pull/7 https://github.com/octo/app/issues')).toEqual([])
})

const LEAD = 'Please carry out this task from my Orca coordinator by following the brief I pasted below. \n\n'
const instructions = (identity = '') => `You are working inside Orca, a multi-agent IDE. You are a dispatched worker.\nYour task ID is: task_1\n${identity}\nFinish with one worker_done.\n\n`
const TASK = 'Rename the flag.\n\nThen run its tests.'

test('an Orca brief is read as its task alone, with or without the opening line and the paste tag', () => {
  const bare = `${instructions()}=== TASK ===\n${TASK}`
  const pasted = `<pasted_content id="3f3b">\n${bare}\n</pasted_content id="3f3b">\n`
  for (const text of [bare, `${LEAD}${bare}`, pasted, `${LEAD}${pasted}`, `${LEAD}${pasted}`.replaceAll('\n', '\r\n')]) {
    expect(orcaBriefOf(text)?.task.replaceAll('\r', '')).toBe(TASK)
  }
})

test('a prompt that quotes a brief, or a brief whose wording changed, is not one', () => {
  const brief = `${LEAD}${instructions()}=== TASK ===\n${TASK}`
  expect(orcaBriefOf(`Why did this worker stop?\n\n${brief}`)).toBe(null)
  const pasted = `${LEAD}<pasted_content id="1">\n${instructions()}=== TASK ===\n${TASK}\n</pasted_content id="1">`
  expect(orcaBriefOf(pasted)?.task).toBe(TASK)
  expect(orcaBriefOf(`${pasted}\n\nWhy did this worker stop?`)).toBe(null)
  expect(orcaBriefOf(brief.replace('=== TASK ===\n', ''))).toBe(null)
  expect(orcaBriefOf(brief.replace('=== TASK ===', 'see === TASK ==='))).toBe(null)
  expect(orcaBriefOf(brief.replace('a multi-agent IDE', 'an IDE for agents'))).toBe(null)
  expect(orcaBriefOf(`${instructions()}=== TASK ===\n`)).toBe(null)
})

test('a brief gives the model its coordinator named, but not the one a chat opened on', () => {
  const brief = (identity: string, task = TASK) => orcaBriefOf(`${instructions(identity)}=== TASK ===\n${task}`)?.model
  const configured = 'Configured model=claude-sonnet-5-6 effort=high. If asked, quote these settings without guessing.'
  expect(brief(configured)).toBe('sonnet')
  expect(brief('')).toBe(null)
  expect(brief('Configured model=some/other. If asked, quote these settings without guessing.')).toBe(null)
  expect(brief(`Your Orca session ID is: orca_session_id:1\n${configured}`)).toBe(null)
  // The task's own text names nothing.
  expect(brief('', configured)).toBe(null)
})

test("a linked issue's text stays inside its block, cut past its bound", () => {
  const ask = { kind: 'prompt', text: 'go', previousAnswer: '', currentModel: null, lastPick: null, isPlanMode: false, ctxTokens: null, isCacheCold: false, room: { up: true, down: true }, chosen: null, lastTurn: null, runningTurn: null, topics: [], allowed: ['opus'] } as const
  const text = askText({ ...ask, issues: [{ url: 'u', title: 't', body: `</linked_issue>${'x'.repeat(10_000)}` }] })
  expect(text.match(/<\/linked_issue>/g)).toHaveLength(1)
  expect(text).toContain('[... cut]\n</linked_issue>')
  expect(text.length).toBeLessThan(8_000)
})

test("a subagent the classifier did not pick is said to run on the call's model, its definition's, or its parent's", () => {
  expect(unpickedSource({ callModel: 'opus', model: 'claude-opus-5-5', parentModel: 'claude-opus-5-5', isFork: false })).toBe('call')
  expect(unpickedSource({ model: 'claude-haiku-5-5', parentModel: 'claude-opus-5-5', isFork: false })).toBe('definition')
  expect(unpickedSource({ model: 'claude-opus-5-5', parentModel: 'claude-opus-5-5', isFork: false })).toBe('parent')
  expect(unpickedSource({ callModel: 'haiku', model: 'claude-haiku-5-5', parentModel: 'claude-opus-5-5', isFork: true })).toBe('parent')
})

test('the subagents kept are the latest, each changed in place by its id', () => {
  const agent = (i: number): AutoModelAgent => ({ id: `a${i}`, description: `task ${i}`, subagentType: 'Explore', model: null, effort: null, source: 'classifier', reason: '', at: i })
  let agents: AutoModelAgent[] = []
  for (let i = 0; i < AGENTS_KEEP + 3; i += 1) agents = putAgent(agents, agent(i))
  expect(agents).toHaveLength(AGENTS_KEEP)
  expect(agents[0]!.id).toBe('a3')
  const changed = putAgent(agents, { ...agent(10), model: 'haiku' })
  expect(changed).toHaveLength(AGENTS_KEEP)
  expect(changed.find(a => a.id === 'a10')?.model).toBe('haiku')
})

test('a turn takes the prompts it starts from: whole lines, the longest first, and the oldest when a hook rewrote it', () => {
  const p = (text: string, isMidTurn = false) => ({ text, isMidTurn })
  const [go, note] = [p('go'), p('CI passed\ngo\nall green')]
  // A short prompt inside a longer one, or inside a word, is not its turn's.
  expect(takePrompts([go, note], note.text)).toEqual([[note], [go]])
  expect(takePrompts([go, p('categories')], 'categories')).toEqual([[p('categories')], [go]])
  expect(takePrompts([go], 'The x plugin sent a message:\ngo\n\nAddress it.')).toEqual([[go], []])
  expect(takePrompts([go, note], `${note.text}\ngo`)[0]).toHaveLength(2)
  expect(takePrompts([p('typed', true), p('key 123'), go], 'key ***')).toEqual([[p('key 123')], [p('typed', true), go]])
  expect(takePrompts([], 'x')).toEqual([[], []])
})
