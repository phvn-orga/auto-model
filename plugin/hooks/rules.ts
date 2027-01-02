// Auto-model's rules, pure so the tests pin each one: which models and
// efforts exist, how a prompt's `#<model>` prefix and the person's
// exclusions read, when the main thread may change model, when a prompt is
// held and what the person is asked then, what the classifier is told and
// answers (a typed decision: size, model, feasibility, effort), the history
// kept of it, and what is kept of each subagent.

import type {
  AutoModelAgent,
  AutoModelAgentSource,
  AutoModelState,
  AutoModelDecision,
  AutoModelEffort,
  AutoModelFamily,
  AutoModelFeasibility,
  AutoModelPick,
  AutoModelSize,
  AutoModelSource,
} from '../types'

export type ModelName = AutoModelFamily
export type Effort = AutoModelEffort
export type WorkSize = AutoModelSize
export type Feasibility = AutoModelFeasibility
export type ModelSource = AutoModelSource
export type Pick = AutoModelPick
export type Decision = AutoModelDecision

export const MODELS: readonly ModelName[] = ['haiku', 'sonnet', 'opus', 'fable']
export const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max']
export const SIZES: readonly WorkSize[] = ['small', 'medium', 'large']
export const FEASIBILITIES: readonly Feasibility[] = ['switch', 'keep', 'new']

/** Past this much context, a model switch re-reads too much to pay for itself. */
export const SWITCH_CONTEXT_LIMIT = 80_000

/** How much of the previous answer the classifier reads, so that "ok go ahead" is understood. */
export const ANSWER_TAIL = 1500
/** How much of a prompt or a brief the classifier reads. */
export const PROMPT_HEAD = 6000
/** How many of the issues a prompt links are read for the classifier. */
export const ISSUES_READ = 3

export const isModel = (s: unknown): s is ModelName => typeof s === 'string' && (MODELS as readonly string[]).includes(s)
export const isEffort = (s: unknown): s is Effort => typeof s === 'string' && (EFFORTS as readonly string[]).includes(s)
export const isSize = (s: unknown): s is WorkSize => typeof s === 'string' && (SIZES as readonly string[]).includes(s)
export const isFeasibility = (s: unknown): s is Feasibility => typeof s === 'string' && (FEASIBILITIES as readonly string[]).includes(s)

/** The family of a model alias or id (`claude-opus-5-5` is `opus`); null for none of the four. */
export const familyOf = (model: string | null | undefined): ModelName | null =>
  (model && MODELS.find(m => model.toLowerCase().includes(m))) || null

/** `#opus fix it` names the model for this prompt alone: the model and the text without it. */
export const parsePrefix = (text: string): { model: ModelName | null; text: string } => {
  const m = /^\s*#(haiku|sonnet|opus|fable)\b[ \t]*\n?/i.exec(text)
  if (!m) return { model: null, text }
  return { model: m[1]!.toLowerCase() as ModelName, text: text.slice(m[0].length) }
}

/** The GitHub issues a text links: once each, the first ones only. */
export const issueLinks = (text: string): string[] => [...new Set(text.match(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+/g))].slice(0, ISSUES_READ)

// How Orca opens the brief it types into a worker's terminal: a line of its
// own, the engine's paste tag, then the instructions every worker gets, up to
// the line that starts the task. Orca recognises its briefs the same way
// (findOrcaDispatchPreambleStart). Held to the start, and a paste to the end
// too: a prompt that quotes a brief is not one.
const ORCA_BRIEF =
  /^(?:Please carry out this task from my Orca coordinator by following the brief I pasted below\.\s*)?(<pasted_content[^>]*>\s*)?(You are working inside Orca, a multi-agent IDE\.[\s\S]*?)\n=== TASK ===\r?\n([\s\S]*)$/
const PASTE_END = /<\/pasted_content[^<>]*>$/

/** The task an Orca coordinator delegates to this session; `model`: the one it named for the worker, null when it named none. */
export type OrcaBrief = { task: string; model: ModelName | null }

/** A prompt read as an Orca worker's brief; null for any other, one whose wording changed included. */
export const orcaBriefOf = (text: string): OrcaBrief | null => {
  const m = ORCA_BRIEF.exec(text.trim())
  if (!m) return null
  const [, paste, instructions = '', rest = ''] = m
  // Words typed after the paste are the person's, about the brief.
  if (paste && !PASTE_END.test(rest)) return null
  const task = (paste ? rest.replace(PASTE_END, '') : rest).trim()
  if (task === '') return null
  // A worker shown as a chat is told the model its chat opened on, whoever chose it: only a terminal's was named.
  const isChat = /^Your Orca session ID is: /m.test(instructions)
  return { task, model: isChat ? null : familyOf(/^Configured model=(\S+)/m.exec(instructions)?.[1]) }
}

/** An issue a prompt links, as `gh` reads it. */
export type LinkedIssue = { url: string; title: string; body: string }

/** The exclusions as stored (a list, or comma-separated text): the valid names, and those that are not. */
export const parseExcluded = (value: unknown): { valid: ModelName[]; invalid: string[] } => {
  const items = (Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [])
    .map(s => String(s).trim().toLowerCase())
    .filter(Boolean)
  return {
    valid: MODELS.filter(m => items.includes(m)),
    invalid: [...new Set(items.filter(s => !isModel(s)))],
  }
}

/** Why an exclusion list cannot be stored, or null when it can. */
export const excludedRefusal = (value: unknown): string | null => {
  const { valid, invalid } = parseExcluded(value)
  if (invalid.length > 0) return `Unknown model${invalid.length > 1 ? 's' : ''}: ${invalid.join(', ')}. Valid names: ${MODELS.join(', ')}.`
  if (valid.length === MODELS.length) return 'At least one model must stay open to the classifier.'
  return null
}

/** The models the classifier may pick. */
export const allowedModels = (excluded: readonly ModelName[]): ModelName[] => {
  const open = MODELS.filter(m => !excluded.includes(m))
  return open.length > 0 ? open : [...MODELS]
}

/** A pick on an excluded model moves to the next stronger allowed one, else the next weaker. */
export const nearestAllowed = (model: ModelName, allowed: readonly ModelName[]): ModelName => {
  if (allowed.includes(model)) return model
  const at = MODELS.indexOf(model)
  return (
    MODELS.slice(at + 1).find(m => allowed.includes(m)) ??
    [...MODELS.slice(0, at)].reverse().find(m => allowed.includes(m)) ??
    model
  )
}

/** What the session knows of its main thread's prompt cache, from the engine's usage figures. */
export type CacheFacts = {
  /** The cache has expired, or the last response cached nothing; false before the first response, which has none to lose. */
  isCold: boolean
  /** Tokens of context the last response was answered over, which the next request carries again. */
  ctxTokens: number | null
  now: number
}

/** The engine's usage figures (`$.session.usage()`) as the rules read them. */
export const cacheFacts = (
  usage: { context: { tokens?: number }; promptCache?: { isWarm: boolean } },
  now: number,
): CacheFacts => ({
  isCold: usage.promptCache !== undefined && !usage.promptCache.isWarm,
  ctxTokens: usage.context.tokens ?? null,
  now,
})

/** What decides, beside the cache, whether the main thread may change model for a turn. */
export type TurnFacts = {
  /** A compaction happened and no turn has picked a model since. */
  isCompacted: boolean
  /** The turn answers words of the person, not a notification or another mod's prompt. */
  isPersons: boolean
  /** The agent moved the session down for the work it resumed. */
  isLowered: boolean
}

/** Which ways the classifier's pick may move the main thread's model. */
export type SwitchRoom = { up: boolean; down: boolean }

// The engine gives no size from a conversation's start to its first response,
// nor from a compaction to the next one: nothing to re-read in the first case,
// an unknown size in the second.
const isSmall = (c: CacheFacts, isCompacted: boolean) => (c.ctxTokens === null ? !isCompacted : c.ctxTokens < SWITCH_CONTEXT_LIMIT)

/**
 * Whether the main thread may change model now: each model has its own cache,
 * so a switch writes the whole context again. Down, only over a small context
 * and for the person's own prompt: past that, nobody knows what they still
 * have in mind for the session, so the model stays until someone asks. Up,
 * also with the cache cold, right after a compaction, or for the person's
 * prompt once the agent moved the session down.
 */
export const switchRoom = (c: CacheFacts, t: TurnFacts): SwitchRoom => {
  const isCheap = isSmall(c, t.isCompacted)
  // A size given since the compaction means the context has grown again.
  const isJustCompacted = t.isCompacted && c.ctxTokens === null
  return { up: isCheap || isJustCompacted || c.isCold || (t.isPersons && t.isLowered), down: isCheap && t.isPersons }
}

const thousands = (tokens: number) => `${Math.round(tokens / 1000)}k`

/** Why the model the classifier wanted does not run, in the words shown to the person: for a switch switchRoom refuses. */
export const switchRefusal = (c: CacheFacts, t: TurnFacts): string =>
  isSmall(c, t.isCompacted)
    ? 'only a prompt of yours lowers the model'
    : c.ctxTokens === null
      ? 'a compaction does not lower the model'
      : `${thousands(c.ctxTokens)} tokens in context, over the ${thousands(SWITCH_CONTEXT_LIMIT)} a switch allows`

/**
 * The main thread's model for a turn. A pin, a prefix or the agent's request
 * was chosen and always applies; the classifier's applies when there is room
 * for the switch, else the model that runs stays.
 */
export const turnModel = (
  current: string,
  wanted: { model: ModelName; source: ModelSource } | null,
  room: SwitchRoom,
): { model: string; source: ModelSource; isHeld: boolean } => {
  if (wanted === null) return { model: current, source: 'auto', isHeld: false }
  // Same family: the exact model stays (`claude-opus-5-5[1m]` keeps its window).
  if (familyOf(current) === wanted.model) return { model: current, source: wanted.source, isHeld: false }
  const isFree = MODELS.indexOf(wanted.model) > tierOf(current) ? room.up : room.down
  if (wanted.source !== 'auto' || isFree) return { model: wanted.model, source: wanted.source, isHeld: false }
  return { model: current, source: 'auto', isHeld: true }
}

type Submitted = {
  command?: unknown
  isMeta?: true
  attachments?: readonly unknown[]
  turnId?: string
  wait?: boolean
  origin?: { kind: string; asUser?: boolean; name?: string; server?: string }
}

// The person's own gestures: Enter at the terminal, or a message through
// Remote Control, which a held prompt's question reaches as well.
const isPerson = (e: Submitted) => (e.origin?.kind === 'composer' || e.origin?.kind === 'bridge') && !e.command && !e.isMeta

/**
 * Whether the person wrote a submitted prompt: typed (a command too), sent
 * from their phone or by the program they run the session from, or passed on
 * by a mod as their own words. Not a notification, a schedule, another
 * session, nor a mod speaking for itself.
 */
export const isWrittenByPerson = (e: Submitted): boolean =>
  !e.isMeta && (['composer', 'bridge', 'sdk'].includes(e.origin?.kind ?? '') || (e.origin?.kind === 'plugin' && e.origin.asUser === true))

/**
 * The waiting prompts a turn's text starts from, as [taken, left]. Several may
 * start one turn, and the engine frames a mod's, so each is looked for on
 * lines of its own, the longest first, and one found inside another does not
 * count. When none is found, a hook rewrote the prompt: the oldest is taken.
 */
export const takePrompts = <P extends { text: string; isMidTurn?: boolean }>(waiting: readonly P[], turnText: string): [P[], P[]] => {
  let rest = `\n${turnText}\n`
  const taken: P[] = []
  for (const p of [...waiting].sort((a, b) => b.text.length - a.text.length)) {
    const at = rest.indexOf(`\n${p.text}\n`)
    if (at < 0) continue
    rest = `${rest.slice(0, at)}\n\0\n${rest.slice(at + p.text.length + 2)}`
    taken.push(p)
  }
  if (taken.length === 0) taken.push(...waiting.filter(p => !p.isMidTurn).slice(0, 1))
  return [taken, waiting.filter(p => !taken.includes(p))]
}

/** Whether a submitted prompt is the one context-guard resumes the work with, after the compaction the agent asked for. */
export const isResumePrompt = (e: Submitted): boolean => e.origin?.kind === 'plugin' && e.origin.name === 'context-guard'

/** Whether a submitted prompt is the person's own text, which a `#<model>` prefix may open. */
export const isPersonPrompt = (e: Submitted): boolean => isPerson(e) && e.turnId === undefined

/** Whether a submitted prompt is the person's own text typed while a turn runs, delivered into that turn: not one queued to wait for the next. */
export const isMidTurnPrompt = (e: Submitted): boolean => isPerson(e) && e.turnId !== undefined && !e.wait

/** Whether a submitted prompt is one the guard may hold and ask about: the person's, without an image. */
export const isTypedPrompt = (e: Submitted): boolean => isPersonPrompt(e) && !e.attachments?.length

/** A message the person did not type, as the guard holds it. */
export type HeldMessage = {
  /** Who sends it, in words. */
  from: string
  text: string
  /**
   * It goes now or not at all, and is asked about by itself: the person's own
   * words, whose mod counts them as refused once held back, or a command,
   * which may have run already.
   */
  isSentOnce?: true
}

const SENDERS: Record<string, string> = {
  'task-notification': 'a background task',
  'scheduled-trigger': 'a scheduled prompt',
  peer: 'another session',
  'peer-send-message': 'another session',
  'projects-relay': 'a relay',
  coordinator: 'the coordinating session',
  observer: 'an observer agent',
  'observer-activity': 'an observer agent',
  'auto-continuation': 'Claude Code',
  'slack-ping': 'Slack',
}

// How the engine hands over another session's message.
const PEER_MESSAGE = /^<cross-session-message(?:[^>]*? from-name="([^"]*)")?[^>]*>([\s\S]*)<\/cross-session-message>$/

const senderOf = (o: Submitted['origin'], text: string): string => {
  if (o?.kind === 'plugin') return `the ${o.name} mod`
  if (o?.kind === 'channel') return `the ${o.server} channel`
  const session = PEER_MESSAGE.exec(text.trim())?.[1]
  return session ? `the session "${session}"` : (SENDERS[o?.kind ?? ''] ?? 'an unknown sender')
}

/**
 * The message the guard may hold, when the person did not type it: whoever
 * sends it, one that starts a turn in an idle session, without an image. Null
 * for any other: what the person types has its own rules, one delivered into
 * a running turn finds the cache warm, and the person already agreed to the
 * work context-guard resumes.
 */
export const heldMessageOf = (e: Submitted & { text: string }): HeldMessage | null =>
  ['composer', 'bridge', 'sdk'].includes(e.origin?.kind ?? '') || e.turnId !== undefined || e.attachments?.length || isResumePrompt(e)
    ? null
    : {
        from: senderOf(e.origin, e.text),
        text: e.text,
        ...(e.origin?.asUser || e.command ? { isSentOnce: true as const } : {}),
      }

/** How much of a held message the person reads. */
const EXCERPT = 500

/** A held message as the person reads it, without the engine's tags: a task's notification by its summary, and a long text by its start. */
export const excerptOf = (text: string): string => {
  const said = (PEER_MESSAGE.exec(text.trim())?.[2] ?? /^<task-notification>[\s\S]*?<summary>([\s\S]*?)<\/summary>/.exec(text.trim())?.[1] ?? text).trim()
  return said.length > EXCERPT ? `${said.slice(0, EXCERPT)}…` : said
}

/** Held messages in one prompt of this mod's, each under its sender, which the model would not know otherwise. */
export const heldText = (messages: readonly HeldMessage[]): string =>
  ['Held until now because the prompt cache had expired.', ...messages.map(m => `From ${m.from}:\n\n${m.text}`)].join('\n\n')

/**
 * How soon after an ignored message another counts as having waited with it.
 * The engine hands over the waiting messages one at a time, each as the one
 * before it is settled, so they never meet while the question is open.
 */
export const QUEUE_GAP_MS = 1000

/** Whether a prompt is held for a cold cache: only when there is a context worth asking about. */
export const shouldHold = (c: CacheFacts): boolean => c.isCold && (c.ctxTokens ?? 0) >= SWITCH_CONTEXT_LIMIT

/** The texts of API messages, in order: a string content, or its text blocks. */
export const messageTexts = (messages: readonly unknown[]): string[] =>
  messages.flatMap(m => {
    const content = (m as { content?: unknown })?.content
    if (typeof content === 'string') return [content]
    if (!Array.isArray(content)) return []
    return content.flatMap(b => (b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string' ? [(b as { text: string }).text] : []))
  })

// The engine's reminder while plan mode is on (with every prompt at first,
// then now and then), and its note once plan mode has ended.
const PLAN_ON = /<system-reminder>\s*Plan mode is (still )?active/i
const PLAN_OFF = /exited plan mode/i

/** Whether plan mode is on after these texts, read in order from what was known. */
export const planModeAfter = (texts: readonly string[], isOn: boolean): boolean =>
  texts.reduce((on, t) => (PLAN_OFF.test(t) ? false : PLAN_ON.test(t) ? true : on), isOn)

/**
 * A topic of the conversation as the topics mod keeps it in its register
 * (`{ plugin: 'topics', key: 'register' }`), reduced to what this mod reads:
 * where it stands, what remains and what was done, and the level that
 * remaining work calls for, which falls as the work nears its end.
 */
export type TopicView = {
  label: string
  state: 'active' | 'awaiting' | 'waiting' | 'done'
  history: string[]
  next: string[]
  /** The steps that wait for the user, apart from `next`; absent without any, as before topics 0.2.0. */
  asks?: string[]
  model: ModelName
  effort: Effort
  waitingOn?: string
  updatedAt: number
}

const TOPIC_STATES: readonly TopicView['state'][] = ['active', 'awaiting', 'waiting', 'done']
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === 'string')

const askedSteps = (v: unknown): string[] =>
  (Array.isArray(v) ? v : []).flatMap(a => (typeof a?.step === 'string' ? [a.step] : []))

/** The topics mod's register as read off its state: each topic that fits, the others left out; none for anything else. */
export const topicsFrom = (value: unknown): TopicView[] => {
  if (!Array.isArray(value)) return []
  return value.flatMap(v => {
    const t = (v ?? {}) as Record<string, unknown>
    const state = TOPIC_STATES.find(s => s === t.state)
    const model = familyOf(typeof t.model === 'string' ? t.model : null)
    if (typeof t.label !== 'string' || !state || !model || !isEffort(t.effort) || !isStrings(t.history) || !isStrings(t.next) || typeof t.updatedAt !== 'number') return []
    const asks = askedSteps(t.asks)
    return [{ label: t.label, state, history: t.history, next: t.next, ...(asks.length ? { asks } : {}), model, effort: t.effort, ...(typeof t.waitingOn === 'string' ? { waitingOn: t.waitingOn } : {}), updatedAt: t.updatedAt }]
  })
}

/** The model the agent asked for with a compaction, and why, in its words. */
export type AskedModel = { model: ModelName; reason: string }

/** context-guard's request as read off its state (`{ plugin: 'context-guard', key: 'askedModel' }`), held to the allowed models; null without one, or for anything else. */
export const askedModelFrom = (value: unknown, allowed: readonly ModelName[]): AskedModel | null => {
  const v = (value ?? {}) as Record<string, unknown>
  if (!isModel(v.model)) return null
  return { model: nearestAllowed(v.model, allowed), reason: typeof v.reason === 'string' ? v.reason : '' }
}

/** The work to resume that joined a turn another prompt started, and the model the agent asked for it. */
export type SharedWork = { work: string; asked: AskedModel | null }

/** The work that joined this turn, as read off context-guard's state (`{ plugin: 'context-guard', key: 'sharedTurn' }`); null for another turn, or for anything else. */
export const sharedWorkFrom = (value: unknown, turnId: string, allowed: readonly ModelName[]): SharedWork | null => {
  const v = (value ?? {}) as Record<string, unknown>
  return v.turnId === turnId && typeof v.work === 'string' ? { work: v.work, asked: askedModelFrom(v.asked, allowed) } : null
}

export const isOpen = (t: { state: TopicView['state'] }) => t.state !== 'done'

/** How many done topics the classifier reads beside the open ones, the latest. */
export const DONE_READ = 3
/** How many consecutive weaker picks propose a cheaper model. */
export const DOWN_STREAK = 5

/** The rank of a model's family, weakest first; -1 for none of the four. */
export const tierOf = (model: string | null | undefined): number => {
  const f = familyOf(model)
  return f === null ? -1 : MODELS.indexOf(f)
}

/** The remaining work in one line, for the classifier: what waits for the user, then the session's own steps. */
export const remainingOf = (t: { next: readonly string[]; asks?: readonly string[] }) =>
  [...(t.asks ?? []).map(s => `${s} (waits for the user)`), ...t.next].join('; ') || 'not said'

/** What the classifier reads of the register: the latest done topics, then the open ones. */
export const topicsForClassifier = (topics: readonly TopicView[]): TopicView[] => {
  const done = topics.filter(t => !isOpen(t)).sort((a, b) => a.updatedAt - b.updatedAt).slice(-DONE_READ)
  return [...done, ...topics.filter(isOpen)]
}

/**
 * Whether a pick the warm cache would not let through is worth asking the
 * person about. Up: a stronger model. Down: the last DOWN_STREAK picks, this
 * one included, all weaker than the model that runs, with no open topic
 * whose remaining work calls for its level or above. The model the person
 * kept last time is not asked again. An open topic the main thread forgot to
 * close holds the downward proposal back for good. Without the topics mod,
 * the streak alone decides.
 */
export const shiftOf = (a: {
  current: string
  pick: ModelName
  recent: readonly ModelName[]
  topics: readonly TopicView[]
  declined: string | null
}): 'up' | 'down' | null => {
  const now = tierOf(a.current)
  const want = MODELS.indexOf(a.pick)
  if (now < 0 || want === now || a.pick === a.declined) return null
  if (want > now) return 'up'
  const streak = [...a.recent.slice(-(DOWN_STREAK - 1)), a.pick]
  if (streak.length < DOWN_STREAK || streak.some(m => MODELS.indexOf(m) >= now)) return null
  return a.topics.some(t => isOpen(t) && MODELS.indexOf(t.model) >= now) ? null : 'down'
}

/** A prompt typed during a running turn never lowers that turn: the higher model and effort of the two. */
export const raisePick = (pick: Pick, running: { model: string; effort: string | null }): Pick => {
  const model = tierOf(running.model) > MODELS.indexOf(pick.model) ? familyOf(running.model)! : pick.model
  const effort = isEffort(running.effort) && EFFORTS.indexOf(running.effort) > EFFORTS.indexOf(pick.effort) ? running.effort : pick.effort
  return { ...pick, model, effort }
}

/** What the classifier is told of the model that will run, so it picks the effort for it. */
export type SwitchFacts = {
  currentModel: string | null
  room: SwitchRoom
  /** The model the person or the agent chose (a pin, a `#` prefix, a compaction's request): the turn runs on it whatever the classifier names. */
  chosen: { model: ModelName; by: 'user' | 'agent' } | null
}

/** What the classifier reads beside the guide, as one user message. */
export type Ask =
  | (SwitchFacts & {
      kind: 'prompt'
      text: string
      /** The work left before a compaction, which the turn does before it handles the prompt; null for none. */
      work?: string | null
      previousAnswer: string
      lastPick: Pick | null
      isPlanMode: boolean
      ctxTokens: number | null
      isCacheCold: boolean
      lastTurn: { edits: number; tools: number } | null
      /** The turn still running when the prompt was typed, with what it did so far; null between turns. */
      runningTurn: { edits: number; tools: number } | null
      /** The topics mod's register, as topicsForClassifier gives it; empty without the mod. */
      topics: readonly TopicView[]
      /** The GitHub issues the prompt links, those that could be read. */
      issues?: readonly LinkedIssue[]
      allowed: readonly ModelName[]
    })
  | { kind: 'subagent'; text: string; description: string; subagentType: string; isFork: boolean; issues?: readonly LinkedIssue[]; session?: SwitchFacts; allowed: readonly ModelName[] }

const head = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n)}\n[... cut]`)
const attr = (s: string) => s.replace(/["<>\n]/g, ' ')

const switchText = (a: SwitchFacts): string => {
  if (a.room.up && a.room.down) return 'allowed'
  const stays = a.chosen ? '' : `: the turn runs on ${a.currentModel ?? 'the current model'}`
  return a.room.up
    ? `allowed to a stronger model only, a weaker one is not${stays}`
    : `not allowed, the context is over the ${thousands(SWITCH_CONTEXT_LIMIT)} tokens a switch allows${stays}`
}

const switchLines = (a: SwitchFacts): string[] => [
  `model switch now: ${switchText(a)}`,
  ...(a.chosen ? [`model chosen by the ${a.chosen.by}: ${a.chosen.model}, the turn runs on it whatever model you name`] : []),
]

export const askText = (a: Ask): string => {
  const issues = (a.issues ?? []).map(i =>
    [`<linked_issue url="${attr(i.url)}">`, head(`${i.title}\n\n${i.body}`, PROMPT_HEAD).replaceAll('</linked_issue>', '<\\/linked_issue>'), `</linked_issue>`].join('\n'),
  )
  if (a.kind === 'subagent') {
    return [
      `<request kind="subagent">`,
      `<brief description="${attr(a.description)}" type="${attr(a.subagentType)}"${a.isFork ? ' fork="true"' : ''}>`,
      head(a.text, PROMPT_HEAD),
      `</brief>`,
      ...issues,
      ...(a.session ? [`<session>`, `current model: ${a.session.currentModel ?? 'unknown'}`, ...switchLines(a.session), `</session>`] : []),
      `<allowed_models>${a.allowed.join(', ')}</allowed_models>`,
      `</request>`,
    ].join('\n')
  }
  const session = [
    `current model: ${a.currentModel ?? 'unknown'}`,
    `last pick: ${a.lastPick ? `${a.lastPick.model} ${a.lastPick.effort}` : 'none'}`,
    `plan mode: ${a.isPlanMode ? 'on' : 'off'}`,
    `context: ${a.ctxTokens === null ? 'unknown' : `${Math.round(a.ctxTokens / 1000)}k tokens`}`,
    `prompt cache: ${a.isCacheCold ? 'cold' : 'warm'}`,
    ...switchLines(a),
    `previous turn: ${a.lastTurn ? `${a.lastTurn.edits} file edits, ${a.lastTurn.tools} tool calls` : 'none'}`,
    ...(a.runningTurn ? [`typed during a running turn: yes, ${a.runningTurn.edits} file edits and ${a.runningTurn.tools} tool calls so far`] : []),
  ]
  const topics = a.topics.map(t =>
    [
      `- [${t.state}${t.waitingOn ? `: ${t.waitingOn}` : ''}] ${t.label}`,
      ...(isOpen(t) ? [`  remaining (${t.model} ${t.effort}): ${remainingOf(t)}`] : []),
      `  done: ${t.history.slice(-3).join('; ') || 'nothing yet'}`,
    ]
      .join('\n')
      .replaceAll('</topics>', '<\\/topics>'),
  )
  return [
    `<request kind="prompt">`,
    `<prompt>`,
    head(a.text, PROMPT_HEAD) || '(empty: a continuation)',
    `</prompt>`,
    ...(a.work ? [`<work_done_first_in_this_turn>`, head(a.work, PROMPT_HEAD), `</work_done_first_in_this_turn>`] : []),
    ...issues,
    `<previous_answer_tail>`,
    a.previousAnswer.slice(-ANSWER_TAIL) || '(none)',
    `</previous_answer_tail>`,
    `<topics>`,
    ...(topics.length ? topics : ['(none recorded)']),
    `</topics>`,
    `<session>`,
    ...session,
    `</session>`,
    `<allowed_models>${a.allowed.join(', ')}</allowed_models>`,
    `</request>`,
  ].join('\n')
}

/** The reply's shape, held by the provider's structured output where it can. Its fields come in the order the decision is made. */
export const pickSchema = (allowed: readonly ModelName[]) => ({
  type: 'object',
  properties: {
    size: { type: 'string', enum: [...SIZES] },
    model: { type: 'string', enum: [...allowed] },
    modelReason: { type: 'string' },
    feasibility: { type: 'string', enum: [...FEASIBILITIES] },
    effort: { type: 'string', enum: [...EFFORTS] },
    effortReason: { type: 'string' },
  },
  required: ['size', 'model', 'modelReason', 'feasibility', 'effort', 'effortReason'],
  additionalProperties: false,
})

const PICK_FIELDS = ['size', 'model', 'modelReason', 'feasibility', 'effort', 'effortReason'] as const
type RawPick = Partial<Record<(typeof PICK_FIELDS)[number], unknown>>

// The decision's own fields, read off a reply that did not parse: one
// maxTokens cut short still names the ones it reached, in the schema's order.
const leadingPick = (text: string): RawPick => {
  const field = (name: string) =>
    new RegExp(`^\\s*\\{\\s*(?:"[a-zA-Z]+"\\s*:\\s*"(?:[^"\\\\]|\\\\.)*"\\s*,\\s*)*?"${name}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`).exec(text)?.[1]?.replace(/\\(.)/g, '$1')
  return Object.fromEntries(PICK_FIELDS.map(name => [name, field(name)]))
}

const REASON_MAX = 300

/**
 * The classifier's reply as a decision held to the contract and to the
 * allowed models; null when a field of it does not read. A reply cut short
 * inside its last reason still gives the decision it holds.
 */
export const parsePick = (text: string, allowed: readonly ModelName[]): Pick | null => {
  let v: RawPick
  try {
    v = JSON.parse(/\{[\s\S]*\}/.exec(text)?.[0] ?? '')
  } catch {
    v = leadingPick(text)
  }
  if (!v || typeof v !== 'object') return null
  const model = typeof v.model === 'string' ? familyOf(v.model) : null
  if (!isSize(v.size) || !model || !isFeasibility(v.feasibility) || !isEffort(v.effort)) return null
  const reason = (r: unknown) => (typeof r === 'string' ? r.slice(0, REASON_MAX) : '')
  return {
    size: v.size,
    model: nearestAllowed(model, allowed),
    modelReason: reason(v.modelReason),
    feasibility: v.feasibility,
    effort: v.effort,
    effortReason: reason(v.effortReason),
  }
}

/** How many decisions the history keeps, the latest. */
export const DECISIONS_KEEP = 20

/**
 * What the classifier's reply becomes once the turn's model is settled: the
 * feasibility is the mod's to say, from the model that runs, and a model
 * other than the one wanted comes with its reason. `refusal`: what a held
 * switch is refused for (switchRefusal).
 */
export const decisionOf = (a: {
  at: number
  pick: Pick
  /** The turn's model, as turnModel gave it. */
  turn: { model: string; source: ModelSource; isHeld: boolean }
  refusal: string
  tokens: number | null
  /** Why the agent asked for the turn's model, when it did. */
  agentReason?: string
  /** The prompt was read as a delegated brief. */
  isBrief?: boolean
}): { pick: Pick; decision: Decision } => {
  const { pick, turn } = a
  const kept = familyOf(turn.model) ?? pick.model
  const isWanted = kept === pick.model
  const feasibility: Feasibility = isWanted ? 'switch' : turn.isHeld && pick.feasibility === 'new' ? 'new' : 'keep'
  const heldReason = isWanted
    ? null
    : turn.source === 'pin'
      ? 'the model is pinned'
      : turn.source === 'once'
        ? 'the prompt named its model'
        : turn.source === 'agent'
          ? 'the agent asked for this model with its compaction'
        : turn.isHeld
          ? `${a.refusal}${feasibility === 'new' ? `; a new conversation would start on ${modelLabel(pick.model)}` : ''}`
          : 'the running model was kept over this pick'
  return {
    pick: { ...pick, feasibility },
    decision: {
      at: a.at,
      size: pick.size,
      wanted: pick.model,
      kept,
      heldReason,
      effort: pick.effort,
      modelReason: pick.modelReason,
      effortReason: pick.effortReason,
      source: turn.source,
      ...(turn.source === 'agent' ? { agentReason: a.agentReason ?? '' } : {}),
      ...(a.isBrief ? { isBrief: true as const } : {}),
      tokens: a.tokens,
    },
  }
}

/** The history with one more decision, held to the latest DECISIONS_KEEP. `isReplacing`: it takes the place of the last one, made for the same prompt. */
export const addDecision = (history: readonly Decision[], d: Decision, isReplacing = false): Decision[] =>
  [...(isReplacing ? history.slice(0, -1) : history), d].slice(-DECISIONS_KEEP)

/** The models the classifier wanted lately, oldest first, for the downward proposal (shiftOf). */
export const wantedLately = (history: readonly Decision[]): ModelName[] => history.map(d => d.wanted)

/** What holds the main thread's model now: the last decision, while the context keeps a model the classifier did not want. */
export const heldNow = (applied: { isHeld: boolean } | null, history: readonly Decision[]): Decision | null => {
  const last = history.at(-1)
  return applied?.isHeld && last && last.heldReason !== null ? last : null
}

/** Haiku 5.5's list price up to 100K tokens of prompt, USD per million tokens. */
const HAIKU_PRICE = { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 }

export type Usage = { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number }

/** What one classifier call cost, at list price. */
export const classifierCost = (u: Usage): number =>
  (u.input_tokens * HAIKU_PRICE.input +
    u.output_tokens * HAIKU_PRICE.output +
    u.cache_creation_input_tokens * HAIKU_PRICE.cacheWrite +
    u.cache_read_input_tokens * HAIKU_PRICE.cacheRead) /
  1_000_000

/** A model as the band names it: `Opus 5.5` from an id, `Opus` from an alias. */
export const modelLabel = (model: string): string => {
  const m = /claude-([a-z]+)-(\d+)-(\d+)/.exec(model)
  const name = m?.[1] ?? model
  const cap = `${name[0]?.toUpperCase() ?? ''}${name.slice(1)}`
  return m ? `${cap} ${m[2]}.${m[3]}` : cap
}

/** A line of the reason below the pick: what it is about, and what it says. */
export type WhyRow = { label: 'Size' | 'Effort' | 'Agent' | 'Pinned' | 'Excluded' | 'Classifier'; value: string }

/**
 * The reason, as the band shows it: the model and effort that run (the header),
 * the model wanted when the context kept another, the reason of the model
 * picked, then the rows that qualify it: the size judged and the effort's reason first.
 */
export type WhyReport = {
  /** The model that runs, labelled as the band names it; null before any turn. */
  model: string | null
  effort: string | null
  /** `Wanted Sonnet 5.5, kept Haiku 5.5: …` when the context kept the model; null otherwise. */
  picked: string | null
  reason: string
  guide: number | null
  rows: WhyRow[]
}

/** The reason: what runs and why, the pin, the exclusions, the classifier's cost. */
export const whyRows = (
  s: {
    pick: { model: string; effort: string; modelReason: string; effortReason?: string; size?: string; guide: number } | null
    pin: string | null
    applied: { model: string; effort: string | null; source?: ModelSource; isHeld: boolean } | null
    spent: { calls: number; failures: number; usd: number }
    history?: readonly Decision[]
  },
  excluded: readonly string[],
  excludedReason: string,
): WhyReport => {
  const rows: WhyRow[] = []
  if (s.applied && s.pick?.size) rows.push({ label: 'Size', value: s.pick.size })
  if (s.applied && s.pick?.effortReason) rows.push({ label: 'Effort', value: s.pick.effortReason })
  const last = s.history?.at(-1)
  if (s.applied?.source === 'agent' && last?.source === 'agent') rows.push({ label: 'Agent', value: `asked for this model with its compaction: ${last.agentReason}` })
  if (s.pin) rows.push({ label: 'Pinned', value: `${modelLabel(s.pin)}, effort stays automatic, subagents stay classified` })
  if (excluded.length > 0) rows.push({ label: 'Excluded', value: `${excluded.join(', ')}${excludedReason ? `, ${excludedReason}` : ''}` })
  const { calls, failures, usd } = s.spent
  rows.push({ label: 'Classifier', value: `${calls} call${calls === 1 ? '' : 's'}${failures ? `, ${failures} without a pick` : ''}, $${usd.toFixed(4)}` })
  const running = s.applied
  const pick = s.pick
  if (!running) return { model: null, effort: null, picked: null, reason: 'No pick yet in this conversation', guide: null, rows }
  const picked =
    running.isHeld && pick
      ? `Wanted ${modelLabel(pick.model)}, kept ${modelLabel(running.model)}: ${heldNow(running, s.history ?? [])?.heldReason ?? 'its cache is warm, a switch would re-read the whole context'}`
      : null
  return {
    model: modelLabel(running.model),
    effort: running.effort ?? pick?.effort ?? null,
    picked,
    reason: pick?.modelReason ?? '',
    guide: pick?.guide ?? null,
    rows,
  }
}

/** The reason as lines of text, for `/auto-model why`. */
export const whyText = (r: WhyReport): string => {
  const lines = r.model ? [`${r.model} · ${r.effort}`] : []
  if (r.picked) lines.push(r.picked)
  if (r.reason) lines.push(r.model && r.guide !== null ? `${r.reason} (guide v${r.guide})` : r.reason)
  return [...lines, ...r.rows.map(x => `${x.label}: ${x.value}`)].join('\n')
}

/** How many decisions and subagents `/auto-model` lists, the latest. */
const LISTED = 5

/** What the main thread is told of the model it runs on. */
export const toldText = (model: string, effort: string | null): string =>
  `This conversation runs on ${modelLabel(model)}${effort === null ? '' : `, effort ${effort}`}. The effort is picked again for each prompt; another line like this one says when the model changes.`

/** The state as text, for `/auto-model` with no argument: what the main thread runs on and why, its latest decisions, the latest subagents. */
export const stateText = (s: AutoModelState, excluded: readonly string[], excludedReason: string): string => {
  const decisions = s.history.slice(-LISTED).map(d => `  ${d.wanted}${d.kept === d.wanted ? '' : `, kept ${d.kept}`} ${d.effort} (${d.size}, ${d.source}${d.isBrief ? ', delegated brief' : ''}): ${d.agentReason ?? d.modelReason}`)
  const agents = s.agents.slice(-LISTED).map(a => `  ${a.description} (${a.subagentType}): ${a.model ? modelLabel(a.model) : '?'}${a.effort ? ` · ${a.effort}` : ''}, ${a.source}: ${a.reason}`)
  return [
    `Main thread\n${whyText(whyRows(s, excluded, excludedReason))}`,
    ...(decisions.length ? [`Latest decisions, oldest first\n${decisions.join('\n')}`] : []),
    ...(agents.length ? [`Latest subagents, oldest first\n${agents.join('\n')}`] : []),
  ].join('\n\n')
}

/** What the person may answer about a held prompt; a dismissed question puts the prompt back in the box, or ignores a message they did not type. */
export type HoldChoice = 'cancel' | 'new' | 'compact' | 'send' | 'switch' | 'keep' | 'ignore'

/** A prompt held: the context it would re-read; with `shift`, the model the work calls for beside the one that runs on a warm cache; with `message`, one the person did not type. */
export type Held = { tokens: number; shift?: { direction: 'up' | 'down'; want: ModelName; current: string }; message?: HeldMessage }

/**
 * What the person is asked about a held prompt: the question, its chip, and
 * its choices with their labels, four at most (the dialog's own bound). A
 * shift has no Cancel: dismissing the question, or typing anything else,
 * puts the prompt back in the box, as Cancel does.
 */
export const holdAsk = (held: Held): { question: string; header: string; choices: [HoldChoice, string][] } => {
  const k = Math.round(held.tokens / 1000)
  const s = held.shift
  if (held.message) {
    return {
      question: `The prompt cache expired, and a message came from ${held.message.from}:\n\n${excerptOf(held.message.text)}\n\nSending it re-reads the whole context, ${k}k tokens. What should happen to it?`,
      header: 'Cold cache',
      choices: [
        ['send', 'Send'],
        ...(held.message.isSentOnce ? [] : ([['compact', 'Compact, then send']] as [HoldChoice, string][])),
        ['ignore', 'Ignore'],
      ],
    }
  }
  if (!s) {
    return {
      question: `The prompt cache expired: sending now re-reads the whole context, ${k}k tokens. What should happen to this prompt?`,
      header: 'Cold cache',
      choices: [
        ['cancel', 'Cancel'],
        ['new', 'New conversation'],
        ['compact', 'Compact'],
        ['send', 'Send anyway'],
      ],
    }
  }
  const want = modelLabel(s.want)
  const current = modelLabel(s.current)
  const why = `${current} runs on a warm cache; switching now re-reads the whole context, ${k}k tokens.`
  return {
    question: `${s.direction === 'up' ? `This looks like work for ${want}.` : `${want} would do for what follows.`} ${why} Which should run this prompt?`,
    header: 'Model',
    choices: [
      ['compact', `Compact, then ${want}`],
      // Classified again there, from the prompt alone: no model is promised.
      ['new', 'New conversation'],
      ['switch', `Switch to ${want}`],
      ['keep', `Keep ${current}`],
    ],
  }
}

/** The choice an answer names; anything else (text typed under Other) puts the prompt back. */
export const holdChoiceOf = (answer: string | null, choices: readonly [HoldChoice, string][]): HoldChoice =>
  choices.find(([, label]) => label === answer)?.[0] ?? 'cancel'

/** How many subagents the state keeps, the latest. */
export const AGENTS_KEEP = 30

/** Who chose a subagent's model when the classifier did not. */
export type UnpickedSource = Exclude<AutoModelAgentSource, 'classifier'>

/** Why a subagent runs on its model when the classifier did not pick it, in words. */
export const AGENT_REASONS: Record<UnpickedSource, string> = {
  workflow: 'chosen by the workflow',
  definition: "its definition's own",
  call: "the call's",
  parent: "its parent's",
  resumed: 'kept from its earlier run',
}

/**
 * Who chose the model of a subagent the classifier did not pick: the call
 * that named one, else its definition when it runs on another family than its
 * parent, else its parent's. A fork always runs on its parent's.
 */
export const unpickedSource = (a: { callModel?: string; model: string | null; parentModel: string; isFork: boolean }): 'call' | 'definition' | 'parent' =>
  a.isFork ? 'parent' : a.callModel !== undefined ? 'call' : a.model !== null && familyOf(a.model) !== familyOf(a.parentModel) ? 'definition' : 'parent'

/** The subagents with one more, or one changed in place (by its id), held to the latest AGENTS_KEEP. */
export const putAgent = (agents: readonly AutoModelAgent[], agent: AutoModelAgent): AutoModelAgent[] => {
  const at = agents.findIndex(a => a.id === agent.id)
  if (at >= 0) return agents.map((a, i) => (i === at ? agent : a))
  return [...agents, agent].slice(-AGENTS_KEEP)
}
