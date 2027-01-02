// The picker: for each prompt and each subagent, the cheapest model and
// effort that will do the job well, with one Haiku call reading a guide
// (guide.ts). The effort applies at every request, since changing it keeps
// the prompt cache; the main thread's model changes only when the switch is
// cheap, and goes down over a large context only when the person or the agent
// asks for it (rules.ts). A prompt that would wake an idle session on a cold
// cache is held while the person is asked what to do, whoever sends it, and so
// is one of theirs whose pick the warm cache would not let through, when the
// work changed size (shiftOf): the question goes through `$.ui.ask`, which a
// phone following the session answers too, and once answered the prompt goes
// on, back to the box (or is ignored, when they did not type it), or is sent
// again after the compaction or in the new conversation they chose. The
// classifier reads the topics mod's register when that mod is there. The turn
// that resumes the work after a compaction runs on the model the agent asked
// for, which context-guard publishes. The main thread is told which model it
// runs on. Each decision is a typed contract (rules.ts) and joins a bounded
// history in the mod's state, beside every subagent's model and effort and
// why, for whoever shows them.
//
// register.tsx wires the engine's events to the functions below.

import { atom, read, update } from 'claude-code'
import type { EngineInterface, PluginOptions } from 'claude-code'

import type { AutoModelAgent, AutoModelState } from '../types'
import { GUIDE, GUIDE_VERSION } from './guide'
import {
  AGENT_REASONS,
  addDecision,
  allowedModels,
  askedModelFrom,
  askText,
  cacheFacts,
  classifierCost,
  decisionOf,
  excludedRefusal,
  excerptOf,
  familyOf,
  heldMessageOf,
  heldText,
  holdAsk,
  holdChoiceOf,
  isMidTurnPrompt,
  isModel,
  isPersonPrompt,
  isResumePrompt,
  isTypedPrompt,
  isWrittenByPerson,
  issueLinks,
  messageTexts,
  modelLabel,
  orcaBriefOf,
  parseExcluded,
  parsePick,
  parsePrefix,
  pickSchema,
  planModeAfter,
  putAgent,
  QUEUE_GAP_MS,
  raisePick,
  sharedWorkFrom,
  shiftOf,
  shouldHold,
  stateText,
  switchRefusal,
  switchRoom,
  takePrompts,
  whyText,
  topicsForClassifier,
  tierOf,
  toldText,
  topicsFrom,
  turnModel,
  unpickedSource,
  wantedLately,
  whyRows,
} from './rules'
import type { Ask, AskedModel, CacheFacts, Effort, Held, HeldMessage, HoldChoice, LinkedIssue, ModelName, ModelSource, Pick, SharedWork, SwitchRoom, TopicView, TurnFacts, UnpickedSource } from './rules'

type $ = EngineInterface

// The topics mod's register and context-guard's request, read without
// depending on those mods: typed `unknown` here, so each is checked as it is
// read (topicsFrom, askedModelFrom).
declare module 'claude-code' {
  interface PluginState {
    topics: { register: unknown }
    'context-guard': { askedModel: unknown; sharedTurn: unknown }
  }
}

export const EMPTY: AutoModelState = {
  session: null,
  pin: null,
  once: null,
  pick: null,
  applied: null,
  lastModel: null,
  isWhyOpen: false,
  isPicking: false,
  isCompacted: false,
  isLowered: false,
  told: null,
  isPlanMode: false,
  lastAnswer: '',
  lastTurn: null,
  headRow: null,
  history: [],
  agents: [],
  declined: null,
  spent: { calls: 0, failures: 0, usd: 0 },
}

// Change the tag when AutoModelState's fields change: it declines what an
// earlier version stored, which outlives a reload.
export const SHAPE = 'auto-model-3'
const state = atom({ plugin: 'auto-model', key: 'picker' } as const, EMPTY, { shape: SHAPE })

/** The state, for the band row: the engine reads an atom only in the file declaring it. */
export function readState($: $) {
  return read($, state)
}

function write($: $, change: (value: AutoModelState) => AutoModelState) {
  return update($, state, change)
}

function patch($: $, change: Partial<AutoModelState>) {
  return write($, s => ({ ...s, ...change }))
}

export const CONFIG_KEY = 'auto-model.excludedModels'
const EDIT_TOOLS = ['Edit', 'Write', 'NotebookEdit']

// The /config rows, read at each load: a change there reloads the module.
let excluded: ModelName[] = ['fable']
let excludedReason = ''

// What lives only as long as the module: a reload lands between turns.
let turnText = ''
// A prompt typed while a turn runs: the engine delivers it into that turn,
// with no turn.start, so the turn's next request picks again for it.
let midTurnText: string | null = null
let turnCounts = { edits: 0, tools: 0 }
// A subagent as its spawn named it, by its brief until its first turn or the
// spawn's answer gives its id, whichever comes first; then its record and,
// for one the classifier reads, what its requests go out with, settled at its
// first. `picking`: the classifier's pick for its brief; null for an agent it
// does not classify (a workflow's, a teammate, a resumed run), whose `kept`
// says what chose its model when the spawn tells. `callModel`: the model the
// Agent call named, which runs when the classifier gives no pick. Twin briefs
// (one prompt, several agents) queue in spawn order.
type Brief = {
  picking: Promise<Pick | null> | null
  kept?: 'workflow' | 'resumed'
  description: string
  subagentType: string
  at: number
  parentModel: string
  isFork: boolean
  callModel?: string
}
const briefs = new Map<string, Brief[]>()
const agentBriefs = new Map<string, Brief>()
const agentSettings = new Map<string, Promise<{ model?: string; effort?: Effort }>>()
// The subagents whose first request was seen: what it went out with is in their record.
const stepped = new Set<string>()
// What the engine asks for the main thread on an ordinary turn (one a typed
// or sent prompt starts, no command). A request asking otherwise carries a
// skill's model or effort, or the engine's fallback model: it stands.
let base: { model: string; effort: unknown } | null = null
let isPlainTurn = false
let isPlainNext = false
// How many of the main thread's messages were read for plan mode.
let scanned = 0
// A typed prompt classified at its submit, to see whether to hold it: its
// turn takes the answer rather than asking again, unless what it was told
// changed since: plan mode, whose reminder only reaches the turn, or the
// switches allowed.
let early: { text: string; pick: Pick | null; isPlanMode: boolean; room: SwitchRoom } | null = null
// The prompts on their way to a turn: a turn's start gives its text alone, so
// each is found back by its own. Whether the person wrote it, and the model it
// comes with: theirs (a held prompt's answer) or the agent's (a compaction's
// request). A prompt typed over a running turn (`isMidTurn`) leaves once that
// turn took it.
type Coming = { text: string; isPersons: boolean; isMidTurn?: boolean; once?: ModelName; asked?: AskedModel | null }
let coming: Coming[] = []
const COMING_KEEP = 20
// Whether the running turn answers words of the person, and the model the agent asked for it.
let isPersons = false
let asked: AskedModel | null = null
// The work to resume that joined the running turn, which the classifier reads beside its prompt.
let turnWork: string | null = null
// Whether a person is at the prompt: in a session a program runs, nobody
// answers about a message the person did not type, so none is held.
let isAttended = false
type Typed = { text: string; origin: string | undefined }
type Batch = { typed: Typed | null; messages: HeldMessage[] }
// The held prompt while its question is open: one typed meanwhile joins it.
// The held messages while theirs is: one sent meanwhile joins them.
let asking: Typed | null = null
let askingMessages: HeldMessage[] | null = null
// What goes once the compaction or the new conversation the person chose is there: what comes before it joins.
let pending: Batch | null = null
// How often, and how many times, a session call refused for a turn in flight is made again.
const RETRY_MS = 250
const TRIES = 20
// When a message was last ignored: those that waited behind it are too (QUEUE_GAP_MS).
let ignoredAt: number | null = null
// What was held once the person answered, until its hook returns: a failure
// in between must not send it against their choice (promptFailed).
let answered: Batch | null = null
// What a pick asked again (askAgain) goes by, since it may land at any time.
// Whether a main turn runs; how many times a turn started or picked, to which
// a pick asked before gives way; the turn decisions and classifications in flight.
let isTurnRunning = false
let turnEpoch = 0
let deciding = 0
let picking = 0
// Whether the history's last decision was made for `turnText`: asked again, it is replaced rather than joined.
let hasDecision = false
// The model a pick asked again between two turns settled on: a turn with no prompt, which classifies nothing, runs on it.
let again: ModelName | null = null

/** The main thread's prompt cache and context, as the engine measures them now. */
export async function readCacheFacts($: $): Promise<CacheFacts> {
  const [usage, now] = await Promise.all([$.session.usage(), $.clock.now()])
  return cacheFacts(usage, now)
}

// The topics mod's register; none when that mod is not there, or its value does not read.
async function readTopics($: $): Promise<TopicView[]> {
  try {
    return topicsFrom((await $.state.get({ plugin: 'topics', key: 'register' })).value)
  } catch {
    return []
  }
}

// The model the agent asked for with the compaction context-guard just ran; null when it asked for none, or that mod is not there.
async function readAsked($: $): Promise<AskedModel | null> {
  try {
    return askedModelFrom((await $.state.get({ plugin: 'context-guard', key: 'askedModel' })).value, allowedModels(excluded))
  } catch {
    return null
  }
}

// The work left before a compaction that joined this turn, which another prompt started; null for any other turn, or when context-guard is not there.
async function readShared($: $, turnId: string): Promise<SharedWork | null> {
  try {
    return sharedWorkFrom((await $.state.get({ plugin: 'context-guard', key: 'sharedTurn' })).value, turnId, allowedModels(excluded))
  } catch {
    return null
  }
}

// One Haiku call: the guide as a cached system prompt, the request as the
// user message, the reply held to a schema. Null when it gives no pick.
async function classify($: $, ask: Ask): Promise<Pick | null> {
  let r
  try {
    r = await $.model.complete({
      model: 'haiku',
      system: [{ text: GUIDE, cache: true }],
      prompt: askText(ask),
      schema: pickSchema(ask.allowed),
      // Room for thinking too: a model that cannot have it off thinks either way.
      maxTokens: 1024,
      effort: 'low',
      thinking: false,
      timeoutMs: 10_000,
    })
  } catch {
    await write($, s => ({ ...s, spent: { ...s.spent, calls: s.spent.calls + 1, failures: s.spent.failures + 1 } }))
    return null
  }
  const pick = r.isAnswered ? parsePick(r.text, ask.allowed) : null
  const usd = r.usage ? classifierCost(r.usage) : 0
  await write($, s => ({
    ...s,
    spent: { calls: s.spent.calls + 1, failures: s.spent.failures + (pick ? 0 : 1), usd: s.spent.usd + usd },
  }))
  return pick
}

// What the classifier reads for a main-thread prompt. `runningTurn`: what the
// turn the prompt was typed into did so far.
function promptAsk(
  s: AutoModelState,
  text: string,
  facts: CacheFacts,
  current: string,
  topics: readonly TopicView[],
  room: SwitchRoom,
  more: { runningTurn?: { edits: number; tools: number } | null; chosen?: Extract<Ask, { kind: 'prompt' }>['chosen']; work?: string | null } = {},
): Extract<Ask, { kind: 'prompt' }> {
  return {
    kind: 'prompt',
    text,
    work: more.work ?? null,
    previousAnswer: s.lastAnswer,
    currentModel: current,
    lastPick: s.pick,
    isPlanMode: s.isPlanMode,
    ctxTokens: facts.ctxTokens,
    isCacheCold: facts.isCold,
    room,
    chosen: more.chosen ?? null,
    lastTurn: s.lastTurn,
    runningTurn: more.runningTurn ?? null,
    topics: topicsForClassifier(topics),
    allowed: allowedModels(excluded),
  }
}

// The GitHub issues the prompt links, for the classifier alone: the prompt goes
// on as typed. One that cannot be read (no gh, signed out, no access, no
// network) is left out.
async function readIssues($: $, text: string): Promise<LinkedIssue[]> {
  const read = issueLinks(text).map(async url => {
    try {
      const r = await $.process.run(['gh', 'issue', 'view', url, '--json', 'title,body'], { timeoutMs: 5_000 })
      if (r.exitCode !== 0) return []
      const { title, body } = JSON.parse(r.stdout)
      return [{ url, title: String(title), body: String(body) }]
    } catch {
      return []
    }
  })
  return (await Promise.all(read)).flat()
}

// One classification with the band's spinner up, and only then.
async function classifyPrompt($: $, ask: Ask): Promise<Pick | null> {
  picking += 1
  await patch($, { isPicking: true })
  try {
    return await classify($, { ...ask, issues: await readIssues($, ask.text) })
  } finally {
    picking -= 1
    // A pick asked again may overlap a turn's: the spinner stays up for the last of them.
    if (picking === 0) await patch($, { isPicking: false }).catch(() => undefined)
  }
}

// Plan mode, from the messages added since the last turn: no event tells it
// (the engine's reminders reach no hook of a mod on an organization account,
// where a built-in plugin answers prompt.attachment before every installed
// one). A compaction or a rewind reads anew.
async function readPlanMode($: $, isOn: boolean): Promise<boolean> {
  const messages = await $.session.messages({ as: 'api' })
  if (!Array.isArray(messages)) return isOn
  const from = messages.length < scanned ? 0 : scanned
  scanned = messages.length
  return planModeAfter(messageTexts(messages.slice(from)), from === 0 ? false : isOn)
}

// At the first request of a main turn, or the next after a prompt typed
// during it (`isMidTurn`): the classifier's pick, then the model and effort
// the turn's requests go out with. A prompt typed into a running turn never
// lowers it.
// `isAgain`: the person asked for another pick (askAgain), so nothing known
// stands and the last prompt is read again. During a turn it is held to that
// turn (its model, its `#` prefix, never lowered); between two turns it
// settles what a turn with no prompt runs on. It gives way to a turn that
// started or picked meanwhile, and without a pick it leaves everything as it is.
async function decideTurn($: $, sessionModel: string, facts: CacheFacts, isMidTurn = false, isAgain = false) {
  deciding += 1
  try {
    await decide($, sessionModel, facts, isMidTurn, isAgain)
  } finally {
    deciding -= 1
  }
}

async function decide($: $, sessionModel: string, facts: CacheFacts, isMidTurn: boolean, isAgain: boolean) {
  const epoch = turnEpoch
  const isPlanMode = await readPlanMode($, (await read($, state)).isPlanMode).catch(() => false)
  await patch($, { isPlanMode })
  const brief = orcaBriefOf(turnText)
  // The model the coordinator named for this worker holds as a pin does; the person's own pin wins.
  if (brief?.model && !isAgain) await write($, x => ({ ...x, pin: x.pin ?? brief.model }))
  const s = await read($, state)
  const isInTurn = isAgain && isTurnRunning
  // Asked again during a turn: the model its requests go out with, which `lastModel` only learns at the turn's first answer.
  const current = isInTurn && s.applied ? s.applied.model : (s.lastModel ?? sessionModel)
  const turn: TurnFacts = { isCompacted: s.isCompacted, isPersons, isLowered: s.isLowered }
  const room = switchRoom(facts, turn)
  // Classified at its submit: the same prompt, unchanged since, with the same
  // switches allowed. Otherwise (a `once`, or a compaction or a cold cache
  // since) it is asked again for the model that will run, unless the person
  // kept the running model over that pick.
  const isSame = early !== null && early.isPlanMode === isPlanMode && turnText.includes(early.text)
  const isKeptPick = early?.pick != null && early.pick.model === s.declined
  const isSameRoom = early?.room.up === room.up && early.room.down === room.down
  const known = !isAgain && !isMidTurn && isSame && !s.once && (isSameRoom || isKeptPick) ? early : null
  if (!isAgain) early = null
  // A turn with no prompt continues the last one: nothing to classify, and the model asked again since is the one it runs on.
  const resumed = !isAgain && turnText.trim() === '' ? again : null
  if (!isAgain) again = null
  let raw: Pick | null = known ? known.pick : null
  // The person's own choice of model, which the turn runs on: the effort is
  // picked for it. Asked again during a turn, its `#` prefix still holds,
  // though the turn's first request took it off the state.
  const once = s.once ?? (isInTurn && s.applied?.source === 'once' ? familyOf(s.applied.model) : null)
  // The agent's, asked for with a compaction, holds for the turn that resumes the work.
  const chosen: { model: ModelName; source: ModelSource } | null = once
    ? { model: once, source: 'once' }
    : s.pin
      ? { model: s.pin, source: 'pin' }
      : asked
        ? { model: asked.model, source: 'agent' }
        : null
  if (!known && (turnText.trim() !== '' || !s.applied)) {
    const by = chosen && ({ model: chosen.model, by: chosen.source === 'agent' ? 'agent' : 'user' } as const)
    // A worker may already be on a model it cannot leave: the effort is then picked for that one.
    const isBound = by !== null || !room.up || !room.down
    const ask: Ask = brief
      ? {
          kind: 'subagent',
          text: brief.task,
          description: 'task from an Orca coordinator',
          subagentType: 'general-purpose',
          isFork: false,
          ...(isBound ? { session: { currentModel: current, room, chosen: by } } : {}),
          allowed: allowedModels(excluded),
        }
      : promptAsk(s, turnText, facts, current, await readTopics($), room, { runningTurn: isMidTurn || isInTurn ? turnCounts : null, chosen: by, work: turnWork })
    raw = await classifyPrompt($, ask)
  }
  if (isAgain && !raw) {
    if (epoch === turnEpoch) $.ui.toast('auto-model: the classifier gave no pick, the model and effort stay as they are')
    return
  }
  const running = s.applied ?? { model: current, effort: null }
  const raised = raw && (isMidTurn || isInTurn) ? raisePick(raw, running) : raw
  // The person kept the running model over this very pick: it stands even if the cache went cold meanwhile.
  const isKept = known !== null && raw !== null && raw.model === s.declined
  const wanted: { model: ModelName; source: ModelSource } | null =
    chosen ?? (raised && !isKept ? { model: raised.model, source: 'auto' } : resumed ? { model: resumed, source: 'auto' } : null)
  const m = turnModel(current, wanted, room)
  // The decision as it stands once the turn's model is known: its feasibility, and why another model than the one wanted runs.
  const made = raised ? decisionOf({ at: facts.now, pick: raised, turn: m, refusal: switchRefusal(facts, turn), tokens: facts.ctxTokens, agentReason: asked?.reason, isBrief: brief !== null }) : null
  const pick = made?.pick ?? null
  // A turn started or picked while the classifier read the prompt again: its own decision stands.
  if (isAgain && epoch !== turnEpoch) return
  const isMoved = familyOf(m.model) !== familyOf(current)
  // The turn may have ended while the classifier read: what it decided then waits for a turn with no prompt.
  if (isAgain) again = !isTurnRunning && m.source === 'auto' && isMoved ? familyOf(m.model) : null
  // One decision per prompt: asked again, the prompt's own is replaced, so the downward streak counts prompts (shiftOf).
  const isReplacing = isAgain && hasDecision
  if (made) hasDecision = true
  await write($, x => ({
    ...x,
    // A compaction counts until a response gives a size: a turn cut before it leaves the size unknown.
    // Asked again, the next turn still finds the person's prefix; and the compaction too, unless this decision moved a running turn's model.
    ...(!isAgain ? { once: null, isCompacted: x.isCompacted && facts.ctxTokens === null } : isTurnRunning && isMoved ? { isCompacted: false } : {}),
    // What the turn calls for: a prompt typed into a running turn counts at that turn's level.
    ...(made ? { history: addDecision(x.history, made.decision, isReplacing) } : {}),
    // Down for the work the agent resumes, until the model moves again.
    ...(isMoved ? { isLowered: m.source === 'agent' && tierOf(m.model) < tierOf(current) } : {}),
    // The pick came back to the model that runs: a later move may be proposed again.
    ...(raw && familyOf(m.model) === raw.model ? { declined: null } : {}),
    pick: pick ? { ...pick, guide: GUIDE_VERSION } : x.pick,
    applied: { model: m.model, effort: pick?.effort ?? x.applied?.effort ?? null, source: m.source, isHeld: m.isHeld },
  }))
}

/**
 * `$.autoModel.askAgain()`: the classifier reads the last prompt again with
 * the session as it stands (topics, context, what the turn did so far).
 * During a turn, that turn's next requests go out with what it decides, never
 * lowered; between two turns, a turn with no prompt does. The next prompt is
 * classified for itself, as ever. Whether it asked.
 */
export async function askAgain($: $): Promise<boolean> {
  const s = await read($, state)
  const model = s.lastModel ?? base?.model
  // A pick already on its way stands for this one.
  const isBusy = s.isPicking || deciding > 0
  // Nothing to read again before the first prompt, or after a reload, which forgets the prompt.
  if (isBusy || model === undefined || turnText.trim() === '') {
    if (!isBusy) $.ui.toast('auto-model: no prompt to pick for yet, the next one is classified as it comes')
    return false
  }
  await decideTurn($, model, await readCacheFacts($), false, true)
  return true
}

// A prompt goes on to its turn, which starts before `next` answers; dropped further down, it has none.
async function goOn(e: any, next: any, more: Partial<Coming> = {}) {
  isPlainNext = !e.command
  const entry: Coming = { text: e.text, isPersons: isWrittenByPerson(e), ...more }
  arrive(entry)
  const r = await next(e)
  if (r.drop !== undefined) leave(entry)
  return r
}

function arrive(entry: Coming) {
  if (entry.text.trim() !== '') coming = [...coming, entry].slice(-COMING_KEEP)
}

function leave(entry: Coming) {
  coming = coming.filter(c => c !== entry)
}

// The prompt the person typed, its `#<model>` prefix taken off.
async function withPrefix($: $, e: any, next: any) {
  const { model, text } = parsePrefix(e.text)
  if (!model || !text.trim()) return goOn(e, next)
  await patch($, { once: model })
  const r = await goOn({ ...e, text }, next)
  // Dropped further down: the prefix must not reach the next prompt.
  if (r.drop !== undefined) await patch($, { once: null })
  return r
}

// A held prompt that does not go: back in the box for the person to edit or
// send again. A phone cannot reach the terminal's box: the answer in the
// prompt's place says it was not sent, with its text.
async function backToBox($: $, text: string, origin: string | undefined, why: string) {
  if (origin === 'bridge') return { drop: `${why} The prompt was not sent: ${text.length > 500 ? `${text.slice(0, 500)}…` : text}` }
  await $.prompt.fill({ text }).catch(() => undefined)
  return { drop: `${why} The prompt is back in the box.` }
}

// What was held does not go: the person's own text goes back to them, and
// the reason holds each message they did not type, which is kept nowhere else.
async function giveBack($: $, { typed, messages }: Batch, why: string) {
  const back = typed ? (await backToBox($, typed.text, typed.origin, why)).drop : why
  return { drop: [back, ...messages.map(notSent)].join(' ') }
}

const notSent = (m: HeldMessage) => `Not sent, from ${m.from}: ${m.text}`

// The person's answer to a held prompt's question; null when they dismissed it.
async function ask($: $, { question, header, choices }: ReturnType<typeof holdAsk>): Promise<string | null> {
  try {
    return await $.ui.ask(question, { header, options: choices.map(([, label]) => label) })
  } catch {
    return null
  }
}

// A typed prompt held: the person is asked what to do with it, and the hook
// waits for the answer. Then it goes on, on the model they chose; or back to
// the box; or, after a compaction or in a new conversation, it is sent again
// once those ran. A prompt typed while the question is open joins it.
async function hold($: $, e: any, next: any, held: Held) {
  if (asking !== null) return join(asking, e.text)
  const waiting: Typed = { text: e.text, origin: e.origin?.kind }
  asking = waiting
  const q = holdAsk(held)
  const answer = await ask($, q)
  asking = null
  answered = { typed: waiting, messages: [] }
  const r = await afterAnswer($, e, next, held, holdChoiceOf(answer, q.choices), waiting)
  answered = null
  return r
}

// What the person chose for a held prompt, `typed` as it stands with what joined it.
async function afterAnswer($: $, e: any, next: any, held: Held, choice: HoldChoice, typed: Typed) {
  const { text } = typed
  // Back in the box, the prompt may be edited; joined, it is another prompt;
  // sent again after a compaction or in a new conversation, it is classified
  // at its turn with what that changed: each is classified again.
  if (text !== e.text || !['switch', 'keep', 'send'].includes(choice)) early = null
  if (choice === 'cancel') return backToBox($, text, typed.origin, 'auto-model:')
  if (choice === 'compact' || choice === 'new') {
    sendLater($, choice, { typed, messages: [] }, choice === 'compact' ? held.shift?.want : undefined)
    return { drop: choice === 'new' ? 'auto-model: a new conversation starts, then the prompt goes.' : 'auto-model: the conversation is compacted, then the prompt goes.' }
  }
  if (held.shift && choice === 'switch') await patch($, { once: held.shift.want })
  if (held.shift && choice === 'keep') await patch($, { declined: held.shift.want })
  const r = await withPrefix($, { ...e, text }, next)
  if (r.drop !== undefined) {
    early = null
    // Not sent: the model chosen for it must not reach another prompt.
    if (choice === 'switch') await patch($, { once: null })
  }
  return r
}

// A message the person did not type, held: it goes as it came, under its own
// sender, or after a compaction, or nowhere. Words they type in place of a
// choice are for the agent: the message goes, and they follow as theirs.
async function holdMessage($: $, e: any, next: any, message: HeldMessage, tokens: number) {
  const messages = [message]
  if (!message.isSentOnce) askingMessages = messages
  const q = holdAsk({ tokens, message })
  const answer = await ask($, q)
  if (askingMessages === messages) askingMessages = null
  const choice = q.choices.find(([, label]) => label === answer)?.[0]
  const words = choice === undefined && answer?.trim() ? answer : null
  answered = { typed: words === null ? null : { text: words, origin: 'composer' }, messages }
  const r = await afterMessageAnswer($, e, next, words === null ? (choice ?? 'ignore') : 'send', answered)
  answered = null
  return r
}

async function afterMessageAnswer($: $, e: any, next: any, choice: HoldChoice, batch: Batch) {
  if (choice === 'compact') {
    sendLater($, 'compact', batch)
    return { drop: 'auto-model: the conversation is compacted, then the message goes.' }
  }
  if (choice === 'ignore') {
    // One asked about by itself says nothing of those behind it.
    if (!batch.messages[0]?.isSentOnce) ignoredAt = await $.clock.now()
    return giveBack($, batch, 'auto-model: ignored.')
  }
  const r = await goOn(e, next)
  const rest = { typed: batch.typed, messages: batch.messages.slice(1) }
  // The engine refuses a prompt sent under this hook.
  if (rest.typed || rest.messages.length > 0) $.clock.after(0, () => void sendBatch($, rest).catch(() => undefined))
  return r
}

// The engine refuses a compaction or a swap from a prompt.submit hook, whose
// prompt it would run under: what is held leaves its hook, and is sent again
// once the session call ran, outside any hook.
function sendLater($: $, choice: 'compact' | 'new', batch: Batch, want?: ModelName) {
  // Another question's answer already started one: this joins it.
  if (pending) {
    if (batch.typed) joinPending(pending, { text: batch.typed.text, origin: batch.typed.origin })
    pending.messages.push(...batch.messages)
    return
  }
  pending = batch
  $.clock.after(0, () => void sendAfter($, choice, batch, want).catch(() => undefined))
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err))

// The engine refuses a compaction or a swap while it settles the message that
// waited behind the question, which joins the held one and is done at once.
async function betweenTurns($: $, call: () => Promise<{ skip?: string }>): Promise<{ skip?: string }> {
  for (let tries = 1; ; tries++) {
    const r = await call().catch(err => ({ skip: messageOf(err) }))
    if (r.skip === undefined || tries === TRIES || !/in flight/.test(r.skip)) return r
    await $.clock.sleep(RETRY_MS)
  }
}

// What was held, after the compaction or in the new conversation the person
// chose. When either fails, the typed prompt goes back to the box, or for a
// phone is said in a toast the phone does not show, which is all the mod has
// left there; a message they did not type is said in the transcript. `want`:
// the model they answered to compact for.
async function sendAfter($: $, choice: 'compact' | 'new', batch: Batch, want?: ModelName) {
  try {
    const r = await betweenTurns($, () => (choice === 'new' ? $.session.load({ messages: [] }) : $.session.compact()))
    if (r.skip !== undefined) throw new Error(r.skip)
    // This mod's own hook on that event is not raised by its own call.
    await (choice === 'new' ? enterConversation($) : markCompacted($))
  } catch (err) {
    const why = messageOf(err)
    if (batch.typed) await typedNotSent($, batch.typed, why)
    for (const m of batch.messages) $.ui.log(`${why}. ${notSent(m)}`)
    return
  } finally {
    pending = null
  }
  if (choice === 'compact') return sendBatch($, batch, { want, isCompacted: true })
  // A message that came meanwhile belongs to the conversation the person left.
  for (const m of batch.messages) $.ui.log(notSent(m))
  await sendBatch($, { ...batch, messages: [] })
}

// What was held and did not go from its own hook: the person's prompt, then
// the messages they did not type, in one prompt of this mod's.
async function sendBatch($: $, { typed, messages }: Batch, more: { want?: ModelName; isCompacted?: boolean } = {}) {
  if (typed) await sendTyped($, typed, more)
  if (messages.length === 0) return
  const why = await submit($, { text: heldText(messages), isPersons: false })
  if (why !== null) for (const m of messages) $.ui.log(`${why}. ${notSent(m)}`)
}

// A prompt of this mod's; why it did not go, or null. Its own hook does not
// hear it: what that hook would note is noted here.
async function submit($: $, entry: Coming, more: { asUser?: true; consent?: string } = {}): Promise<string | null> {
  arrive(entry)
  isPlainNext = true
  const why = await $.prompt.submit({ text: entry.text, ...more }).then(r => r.drop ?? null, messageOf)
  if (why !== null) leave(entry)
  return why
}

// The held prompt the person typed, in their words (`asUser`). The engine
// counts it as theirs (consent) only after an answer given in the terminal,
// within ten seconds of it, with no clear since: after a compaction answered
// there and done that fast. Otherwise (a new conversation, which is a clear;
// a longer compaction; an answer from a phone) it goes as this mod's prompt,
// in a turn of its own. The model goes with the prompt, not with the next
// turn: a prompt queued during the compaction starts its own first.
async function sendTyped($: $, held: Typed, { want, isCompacted }: { want?: ModelName; isCompacted?: boolean }) {
  const { model, text } = parsePrefix(held.text)
  const isPrefixed = model !== null && text.trim() !== ''
  const once = isPrefixed ? model : want
  const consent = isCompacted ? { consent: 'Chose to compact before the held prompt' } : {}
  const why = await submit($, { text: isPrefixed ? text : held.text, isPersons: true, ...(once ? { once } : {}) }, { asUser: true, ...consent })
  if (why !== null) await typedNotSent($, held, why)
}

async function typedNotSent($: $, { text, origin }: Typed, why: string) {
  $.ui.toast(`auto-model: the prompt was not sent (${why})`)
  if (origin !== 'bridge') await $.prompt.fill({ text }).catch(() => undefined)
}

/**
 * The `prompt.submit` hook failed (a throw, its budget). Once the person
 * answered a held prompt's question, the prompt goes back to the box rather
 * than through against their choice; before that, it goes on, as a broken
 * mod never blocks a prompt. One that already went on stays as it went.
 */
export async function promptFailed($: $, e: any, next: any) {
  const held = answered
  answered = null
  if (next.called || held === null) return next(e)
  $.ui.toast(`auto-model failed after your answer (${next.error?.message ?? next.error?.kind ?? 'unknown'})`)
  return giveBack($, held, 'auto-model failed after your answer.')
}

function join(typed: Typed, text: string) {
  typed.text = `${typed.text}\n\n${text}`
  // The joined prompt is classified again at its turn.
  early = null
  return { drop: 'auto-model: joined to the prompt waiting on its question.' }
}

// A prompt typed before the compaction or the new conversation is there goes with what waits for it.
function joinPending(batch: Batch, typed: Typed) {
  if (batch.typed) return join(batch.typed, typed.text)
  batch.typed = typed
  early = null
  return { drop: 'auto-model: the prompt goes once the conversation is compacted.' }
}

// A message the person did not type: held when it would wake the session on a
// cold cache. One that waited behind an ignored one is ignored with it.
async function messageSubmit($: $, e: any, next: any, message: HeldMessage) {
  const facts = await readCacheFacts($)
  if (!shouldHold(facts)) return goOn(e, next)
  // It cannot be sent again: said not sent, its sender knows it.
  if (pending && message.isSentOnce) return giveBack($, { typed: null, messages: [message] }, 'auto-model: the conversation is about to change.')
  const waiting = pending?.messages ?? askingMessages
  if (waiting && !message.isSentOnce) {
    waiting.push(message)
    return { drop: `auto-model: the message from ${message.from} waits with the one held before it.` }
  }
  if (!message.isSentOnce && ignoredAt !== null && facts.now - ignoredAt < QUEUE_GAP_MS) {
    ignoredAt = facts.now
    return giveBack($, { typed: null, messages: [message] }, 'auto-model: ignored with the one before it.')
  }
  return holdMessage($, e, next, message, facts.ctxTokens ?? 0)
}

/** `prompt.submit`. */
export async function promptSubmit($: $, e: any, next: any) {
  await noticeCompaction($).catch(() => undefined)
  if (isMidTurnPrompt(e)) {
    // Counted once it entered: a prompt a hook beneath drops never reaches the model.
    const r = await goOn(e, next, { isMidTurn: true })
    if (r.drop === undefined) midTurnText = midTurnText === null ? r.text : `${midTurnText}\n\n${r.text}`
    return r
  }
  // Nobody watches a worker's terminal either.
  const message = isAttended && !(await read($, state)).isWorker ? heldMessageOf(e) : null
  if (message) return messageSubmit($, e, next, message)
  if (!isPersonPrompt(e)) return goOn(e, next, isResumePrompt(e) ? { asked: await readAsked($) } : {})
  if (!isTypedPrompt(e)) {
    // Not classified at its submit: no earlier prompt's pick stands for it.
    early = null
    return withPrefix($, e, next)
  }
  // Never held, nor joined to a held prompt: nobody watches a worker's terminal to answer the question.
  if (orcaBriefOf(e.text)) {
    early = null
    await patch($, { isWorker: true })
    return goOn(e, next)
  }
  if (pending !== null) return joinPending(pending, { text: e.text, origin: e.origin?.kind })
  if (asking !== null) return join(asking, e.text)
  const facts = await readCacheFacts($)
  if (shouldHold(facts)) {
    early = null
    return hold($, e, next, { tokens: facts.ctxTokens ?? 0 })
  }
  const shift = await shiftFor($, await read($, state), e.text, facts)
  if (shift) return hold($, e, next, { tokens: facts.ctxTokens ?? 0, shift })
  const r = await withPrefix($, e, next)
  // Dropped further down: what its submit classified must not reach another prompt.
  if (r.drop !== undefined) early = null
  return r
}

// Classifies a typed prompt at its submit when its pick may be one the warm
// cache would not let through, and says whether to ask the person: never
// with a pin or a `#` prefix, which are the person's choice, nor when that
// switch is allowed, since the turn then takes the pick.
async function shiftFor($: $, s: AutoModelState, text: string, facts: CacheFacts): Promise<Held['shift'] | null> {
  early = null
  const current = s.lastModel
  if (s.pin || s.once || parsePrefix(text).model || !current) return null
  const room = switchRoom(facts, { isCompacted: s.isCompacted, isPersons: true, isLowered: s.isLowered })
  if (room.up && room.down) return null
  const topics = await readTopics($)
  const pick = await classifyPrompt($, promptAsk(s, text, facts, current, topics, room))
  early = { text, pick, isPlanMode: s.isPlanMode, room }
  if (!pick) return null
  const direction = shiftOf({ current, pick: pick.model, recent: wantedLately(s.history), topics, declined: s.declined })
  // Just compacted: nothing to compact again, nor a size to ask about.
  if (direction === 'down' && s.isCompacted && facts.ctxTokens === null) return null
  return direction && !room[direction] ? { direction, want: pick.model, current } : null
}

/** `turn.start`: a main turn's prompt and counts start over; a subagent's first turn takes its brief's pick. */
export async function turnStart($: $, e: { text: string; agentId?: string }) {
  if (e.agentId === undefined) {
    isTurnRunning = true
    turnEpoch += 1
    hasDecision = false
    turnText = e.text
    turnWork = null
    midTurnText = null
    turnCounts = { edits: 0, tools: 0 }
    isPlainTurn = isPlainNext
    isPlainNext = false
    // A turn with no prompt continues the last one, and what is known of it.
    if (e.text.trim() !== '') await takeComing($, e.text)
    return
  }
  if (agentBriefs.has(e.agentId)) return
  const brief = takeBrief(e.text)
  if (brief === undefined) return
  agentBriefs.set(e.agentId, brief)
  await bindAgent($, e.agentId, brief, null)
}

// The prompts this turn starts with, off the way: several may start one turn.
async function takeComing($: $, text: string) {
  const [mine, left] = takePrompts(coming, text)
  coming = left
  isPersons = mine.some(c => c.isPersons)
  asked = mine.find(c => c.asked)?.asked ?? null
  const once = mine.find(c => c.once)?.once
  if (once) await patch($, { once })
}

// The oldest brief spawned with this prompt, or the given one, off the queue.
function takeBrief(prompt: string, which?: Brief): Brief | undefined {
  const queue = briefs.get(prompt)
  if (!queue) return undefined
  const at = which === undefined ? 0 : queue.indexOf(which)
  const [brief] = at < 0 ? [] : queue.splice(at, 1)
  if (queue.length === 0) briefs.delete(prompt)
  return brief
}

// What a subagent's record says before its first request; `model`: what the
// engine resolved for it, null while the spawn has not answered.
function recordOf(id: string, b: Brief, model: string | null): AutoModelAgent {
  const base = { id, description: b.description, subagentType: b.subagentType, model, effort: null, at: b.at }
  if (b.picking !== null) return { ...base, source: 'classifier', reason: 'the classifier is reading its brief' }
  const source = b.kept ?? unpickedSource({ callModel: b.callModel, model, parentModel: b.parentModel, isFork: b.isFork })
  return { ...base, source, reason: AGENT_REASONS[source] }
}

// A subagent bound to its id: its record, made at the first of its first
// turn and the spawn's answer; at the answer, the model the engine resolved,
// unless its first request already said what it runs on. A resumed run
// already recorded keeps its record.
async function bindAgent($: $, id: string, b: Brief, model: string | null) {
  await write($, s => {
    const agent = s.agents.find(a => a.id === id)
    if (!agent) return { ...s, agents: putAgent(s.agents, recordOf(id, b, model)) }
    if (b.kept === 'resumed' || model === null || stepped.has(id)) return s
    const fresh = recordOf(id, b, model)
    return { ...s, agents: putAgent(s.agents, { ...agent, model, ...(b.picking === null ? { source: fresh.source, reason: fresh.reason } : {}) }) }
  })
}

// A subagent's record changed in place; nothing when it has none.
async function changeAgent($: $, id: string, change: Partial<AutoModelState['agents'][number]>) {
  await write($, s => {
    const agent = s.agents.find(a => a.id === id)
    return agent ? { ...s, agents: putAgent(s.agents, { ...agent, ...change }) } : s
  })
}

// At a subagent's first request: the classifier's pick, less what its
// definition fixed. Its record says the effort its definition (or the call)
// set; a model other than its parent's was its definition's, since the
// call's was taken off at spawn.
async function settleAgent($: $, agentId: string, brief: Brief, picking: Promise<Pick | null>): Promise<{ model?: string; effort?: Effort }> {
  const [pick, agents] = await Promise.all([picking, $.agent.list().catch(() => [])])
  const record = agents.find(a => a.id === agentId)
  if (!pick) {
    // No pick: the model the call named runs, as it would have without the classifier.
    const source = unpickedSource({ callModel: brief.callModel, model: record?.model ?? null, parentModel: brief.parentModel, isFork: brief.isFork })
    await changeAgent($, agentId, { source, reason: `${AGENT_REASONS[source]}: the classifier gave no pick` })
    return brief.callModel !== undefined ? { model: brief.callModel } : {}
  }
  const hasOwnModel = brief.isFork || (record?.model !== undefined && familyOf(record.model) !== familyOf(brief.parentModel))
  const hasOwnEffort = record?.effort !== undefined
  const effortWhy = hasOwnEffort ? "its effort its definition's" : `effort ${pick.effort}: ${pick.effortReason}`
  await changeAgent(
    $,
    agentId,
    hasOwnModel
      ? { source: brief.isFork ? 'parent' : 'definition', reason: `${AGENT_REASONS[brief.isFork ? 'parent' : 'definition']}; ${effortWhy}` }
      : { source: 'classifier', reason: pick.modelReason },
  )
  return { ...(hasOwnModel ? {} : { model: pick.model }), ...(hasOwnEffort ? {} : { effort: pick.effort }) }
}

/** `turn.complete`. */
export async function turnComplete($: $, e: { answer: string; agentId?: string }) {
  if (e.agentId !== undefined) return
  isTurnRunning = false
  // An interrupted turn often ends with nothing said: the answer before it stays the context.
  const answer = e.answer.trim() === '' ? {} : { lastAnswer: e.answer.slice(-1500) }
  await patch($, { ...answer, lastTurn: turnCounts, isPicking: false })
  await noticeCompaction($).catch(() => undefined)
}

/** Whether this request picks the model, so the cache's reading is needed: a main turn's first, or the next after a prompt typed during the turn. */
function picksAt(e: { agentId?: string; index: number }): boolean {
  return e.agentId === undefined && (e.index === 0 || midTurnText !== null)
}

// A compaction: the next turn may move to a stronger model cheaply, and what
// the main thread was told is gone. The head row is read anew at the next
// prompt or turn end, so the history does not take the same compaction again.
async function markCompacted($: $) {
  await patch($, { isCompacted: true, told: null, headRow: null })
}

/** `session.compact`, once it ran: one of the main conversation, and not a precompute, compacted it. */
export async function compacted($: $, e: { trigger: string; agentId?: string }, r: { skip?: string }) {
  if (e.agentId === undefined && e.trigger !== 'precompute' && r.skip === undefined) await markCompacted($)
}

/** `session.load`, once it ran: a rewind may have taken the line that told the model, under the same id. */
export async function loaded($: $) {
  await enterConversation($)
  await patch($, { told: null })
}

// The first of these rows the engine still reads on from. After a compaction
// it lists the older rows too and refuses each of them: the refused ones all
// come before the others, so a binary search finds where they end.
async function firstAnchor($: $, uuids: readonly string[]): Promise<string | null> {
  let low = 0
  let high = uuids.length
  while (low < high) {
    const mid = (low + high) >> 1
    if (Array.isArray(await $.session.messages({ after: uuids[mid]! }))) high = mid
    else low = mid + 1
  }
  return uuids[low] ?? null
}

// For an account where a built-in plugin withholds session.compact: the
// history. A compaction summarizes the conversation's oldest rows, so the
// engine refuses to read on from the first row it accepted until then; a
// rewind past it too. Another session id is another conversation (a
// /clear, a resume, a branch), which starts over instead. Read at each
// prompt and each main turn's end, so a compaction inside a long turn counts.
async function noticeCompaction($: $) {
  const id = await $.session.id()
  if ((await read($, state)).session !== id) await enterConversation($)
  const head = (await read($, state)).headRow
  const isGone = head !== null && !Array.isArray(await $.session.messages({ after: head }))
  if (head !== null && !isGone) return
  const rows = await $.session.messages({ last: 4096 })
  const first = Array.isArray(rows) ? await firstAnchor($, rows.flatMap(r => (r.uuid ? [r.uuid] : []))) : null
  await write($, s => (s.session === id ? { ...s, headRow: first, ...(isGone ? { isCompacted: true, told: null } : {}) } : s))
}

// The main thread told what it runs on, at its first turn, each time the model
// changes and again after a compaction. A row at the conversation's end, which
// keeps the prompt cache; it rides the next request, this one being built.
async function tellModel($: $, applied: { model: string; effort: string | null }) {
  const family = familyOf(applied.model)
  if (family === null || (await read($, state)).told === family) return
  const r = await $.session.append({ message: { type: 'user', content: [{ type: 'text', text: toldText(applied.model, applied.effort) }] } })
  if (r.deny === undefined) await patch($, { told: family })
}

/** `turn.step`: every model request. The main thread's first request of a turn picks; each request goes out with the turn's model and effort, a subagent's with its own. The stream passes unchanged. */
export async function* step($: $, e: any, next: any): AsyncGenerator<any, any> {
  if (e.agentId !== undefined) {
    const brief = agentBriefs.get(e.agentId)
    if (brief?.picking && !agentSettings.has(e.agentId)) agentSettings.set(e.agentId, settleAgent($, e.agentId, brief, brief.picking).catch(() => ({})))
    const settings = (await agentSettings.get(e.agentId)) ?? {}
    const sent = { ...e, ...settings }
    // What its first request goes out with is what it runs on, and for an
    // agent the classifier does not read, what chose it.
    if (!stepped.has(e.agentId)) {
      stepped.add(e.agentId)
      const fresh = brief && brief.picking === null && brief.kept !== 'resumed' ? recordOf(e.agentId, brief, sent.model) : null
      await changeAgent($, e.agentId, {
        model: sent.model,
        effort: sent.effort === undefined ? null : String(sent.effort),
        ...(fresh ? { source: fresh.source, reason: fresh.reason } : {}),
      }).catch(() => undefined)
    }
    return yield* next(sent)
  }
  if (e.index === 0 && isPlainTurn) base = { model: e.model, effort: e.effort }
  if (picksAt(e)) {
    try {
      const facts = await readCacheFacts($)
      // Typed before the turn's first request, it reaches the model with the turn's own prompt.
      if (midTurnText !== null) {
        // Joined to the turn's prompt: what its submit classified no longer stands.
        if (e.index === 0) early = null
        turnText = e.index === 0 && turnText.trim() !== '' ? `${turnText}\n\n${midTurnText}` : midTurnText
      }
      // context-guard says at the turn's start that the work to resume joined it: the pick is for both.
      const shared = e.index === 0 ? await readShared($, e.turnId) : null
      if (shared) {
        early = null
        asked = shared.asked
        turnWork = shared.work
      }
      const isMidTurn = midTurnText !== null && e.index > 0
      if (midTurnText !== null) {
        coming = coming.filter(c => !c.isMidTurn)
        isPersons = true
        // What the agent asked for was for the work it resumed: this prompt is the person's.
        if (isMidTurn) {
          asked = null
          turnWork = null
        }
      }
      midTurnText = null
      turnEpoch += 1
      await decideTurn($, base?.model ?? e.model, facts, isMidTurn)
    } catch {}
  }
  const a = (await read($, state)).applied
  // What a skill or the engine's fallback asked for stands.
  // Before any ordinary turn (a start, a reload), a command's turn is not told apart: it stands.
  const keepsModel = base === null ? !isPlainTurn : e.model !== base.model
  const keepsEffort = base === null ? !isPlainTurn : e.effort !== base.effort
  if (a && !keepsModel) await tellModel($, a).catch(() => undefined)
  const stream = next(a ? { ...e, ...(keepsModel ? {} : { model: a.model }), ...(a.effort && !keepsEffort ? { effort: a.effort } : {}) } : e)
  for await (const chunk of stream) yield chunk
  const r = await stream.result
  // What the turn did so far, for a prompt typed into it and for the next turn's pick.
  for (const use of r?.toolUses ?? []) {
    turnCounts.tools += 1
    if (EDIT_TOOLS.includes(use.name)) turnCounts.edits += 1
  }
  const answered = r?.usage?.model
  // A skill's or the fallback's model is not the one the main thread's cache is kept warm on.
  if (answered && !keepsModel) {
    await write($, s => ({
      ...s,
      lastModel: answered,
      applied: s.applied && familyOf(s.applied.model) === familyOf(answered) ? { ...s.applied, model: answered } : s.applied,
    }))
  }
  return r
}

/**
 * `agent.spawn`. The classifier reads the brief while the subagent starts;
 * its first request waits for the pick. A resumed run keeps what it had; a
 * teammate and a workflow's agent keep what their author chose. Each is
 * recorded with what chose its model.
 */
export async function agentSpawn($: $, e: any, next: any) {
  const isKept = e.resume !== undefined || e.isTeammate === true || e.workflow !== undefined
  const picking = isKept
    ? null
    : classify($, { kind: 'subagent', text: e.prompt, description: e.description, subagentType: e.subagentType, isFork: e.fork, allowed: allowedModels(excluded) }).catch(() => null)
  const brief: Brief = {
    picking,
    ...(e.resume ? { kept: 'resumed' as const } : e.workflow ? { kept: 'workflow' as const } : {}),
    description: e.description,
    subagentType: e.subagentType,
    at: await $.clock.now(),
    parentModel: e.parentModel,
    isFork: e.fork,
    ...(e.fork || e.model === undefined ? {} : { callModel: e.model }),
  }
  briefs.set(e.prompt, [...(briefs.get(e.prompt) ?? []), brief])
  try {
    // The model the call named is the main thread's choice, which the
    // classifier takes over; the definition's own stays. A fork always
    // inherits its parent's model, and its cache.
    const r = await next(picking === null || brief.callModel === undefined ? e : { ...e, model: undefined })
    if (r.agentId === undefined) return r
    // Bound by its id once the engine names it, unless its first turn was:
    // a prompt another hook rewrote still finds its brief. A resumed run
    // bound earlier keeps its first brief. A refused spawn leaves nothing behind.
    const bound = agentBriefs.get(r.agentId) ?? (takeBrief(e.prompt, brief) !== undefined ? brief : undefined)
    if (bound !== undefined) {
      agentBriefs.set(r.agentId, bound)
      await bindAgent($, r.agentId, bound, r.model ?? null).catch(() => undefined)
    }
    return r
  } finally {
    takeBrief(e.prompt, brief)
  }
}

/** A click on the pill: opens or closes the reason above it. */
export async function toggleWhy($: $) {
  await write($, s => ({ ...s, isWhyOpen: !s.isWhyOpen }))
}

/** A click on the reason's ✕. */
export async function closeWhy($: $) {
  await patch($, { isWhyOpen: false })
}

/** The reason of the main thread's last pick, as the band shows it. */
export const whyOf = (s: AutoModelState) => whyRows(s, excluded, excludedReason)

async function chooseExclusions($: $): Promise<string> {
  const answer = await $.ui.ask(`Which models may the classifier never pick? Excluded now: ${excluded.join(', ') || 'none'}.`, {
    header: 'Exclude',
    options: ['haiku', 'sonnet', 'opus', 'fable'],
    multiSelect: true,
  })
  const refusal = excludedRefusal(answer)
  if (refusal) return refusal
  const { valid } = parseExcluded(answer)
  const r = await $.config.set({ key: CONFIG_KEY, value: valid })
  if (r.deny !== undefined) return `Not saved: ${r.deny}`
  return `Excluded: ${valid.join(', ') || 'none'}. Its reason, shown by /auto-model why, is a row of /config.`
}

const USAGE = 'Usage: /auto-model [auto | haiku | sonnet | opus | fable | exclude | why]'

/** `/auto-model`: with no argument, the state; else pin a model, hand it back to the classifier, set the exclusions, or say why. */
export async function runCommand($: $, args: string): Promise<string> {
  const arg = args.trim().toLowerCase()
  if (arg === '') return stateText(await read($, state), excluded, excludedReason)
  if (arg === 'why') {
    await patch($, { isWhyOpen: true })
    return whyText(whyOf(await read($, state)))
  }
  if (arg === 'auto') {
    await patch($, { pin: null })
    return 'The classifier picks the model again.'
  }
  if (isModel(arg)) {
    await patch($, { pin: arg })
    return `Model pinned to ${modelLabel(arg)} for this session, from the next prompt. The effort stays automatic, subagents stay classified.`
  }
  if (arg === 'exclude') return chooseExclusions($)
  return USAGE
}

/** `session.start`: whether a person is at the prompt, told at each load. */
export function readAttendance(e: { isInteractive: boolean }) {
  isAttended = e.isInteractive
}

/** The options, as register received them. */
export function readOptions(options: PluginOptions) {
  excluded = parseExcluded(options.excludedModels ?? ['fable']).valid
  excludedReason = typeof options.excludedReason === 'string' ? options.excludedReason : ''
}

/**
 * At a start, a hot reload or a swap of the conversation (`/clear`, a
 * resume): the state is the conversation's, and another conversation starts
 * over from nothing but the person's pin. Never throws.
 */
export async function enterConversation($: $) {
  try {
    const id = await $.session.id()
    if ((await read($, state)).session === id) return
    agentBriefs.clear()
    agentSettings.clear()
    stepped.clear()
    early = null
    again = null
    asked = null
    turnWork = null
    turnText = ''
    scanned = 0
    base = null
    await write($, s => ({ ...EMPTY, pin: s.pin, session: id }))
  } catch {}
}
