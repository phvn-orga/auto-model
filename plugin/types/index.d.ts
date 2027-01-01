// What auto-model publishes. Its noun, `$.autoModel`, has the classifier pick
// again for the last prompt. Its state, `{ plugin: 'auto-model', key: 'picker' }`,
// says what the main thread and each subagent run on and why: read by whoever
// shows it (the Orca companion), written by this mod alone. Self-contained,
// as a contract must be: no import.

/** A model family, weakest and cheapest first. */
export type AutoModelFamily = 'haiku' | 'sonnet' | 'opus' | 'fable'
export type AutoModelEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'
/** How big the work is, the first thing the classifier judges. */
export type AutoModelSize = 'small' | 'medium' | 'large'
/**
 * Whether the session can run on the model the work calls for. `switch`: it
 * can (it already does, or the switch is allowed). `keep`: it cannot, the
 * current model stays. `new`: it cannot, and the gap is worth a new
 * conversation, which starts on the model wanted.
 */
export type AutoModelFeasibility = 'switch' | 'keep' | 'new'
/**
 * Where the main thread's model comes from: the classifier, the person's pin,
 * the model the person named for one prompt (a `#` prefix, a held prompt's
 * answer), or the agent, which asked for it with a compaction.
 */
export type AutoModelSource = 'auto' | 'pin' | 'once' | 'agent'

/**
 * The classifier's decision, in the order it is made: the size of the work,
 * the model that size calls for and why, whether the session can switch to
 * it, then the effort for the model that runs, and why.
 */
export type AutoModelPick = {
  size: AutoModelSize
  model: AutoModelFamily
  modelReason: string
  feasibility: AutoModelFeasibility
  effort: AutoModelEffort
  effortReason: string
}

/** One decision of the classifier for the main thread, as the history keeps it. */
export type AutoModelDecision = {
  /** When it was made (ms). */
  at: number
  size: AutoModelSize
  /** The model the classifier wanted, and the family of the one the decision left running. */
  wanted: AutoModelFamily
  kept: AutoModelFamily
  /** Why `kept` is not `wanted`; null when they match. */
  heldReason: string | null
  /** The effort, picked for `kept`. */
  effort: AutoModelEffort
  modelReason: string
  effortReason: string
  /** Who chose `kept`. */
  source: AutoModelSource
  /** Why the agent asked for `kept`, in its words; present when `source` is `agent`. */
  agentReason?: string
  /** Present when the prompt was the brief of an Orca worker, classified as a subagent's. */
  isBrief?: true
  /** The tokens in context when it was made; null when unknown. */
  tokens: number | null
}

/**
 * Who chose a subagent's model: the classifier, the workflow script that
 * started it, its definition, the Agent call, its parent (a fork, or nothing
 * set), or its first run (a resumed one).
 */
export type AutoModelAgentSource = 'classifier' | 'workflow' | 'definition' | 'call' | 'parent' | 'resumed'

/** A subagent the session started: what it runs on and why. */
export type AutoModelAgent = {
  /** The engine's id, as `$.agent.list()` lists it. */
  id: string
  /** The Agent call's short description, and the agent type. */
  description: string
  subagentType: string
  /** What its requests go out with, once its first request settled it; the engine's resolved model until then, null effort. */
  model: string | null
  effort: string | null
  source: AutoModelAgentSource
  /** Why, in words: the classifier's reason, or what chose in its place. */
  reason: string
  /** When it was started (ms). */
  at: number
}

/** What auto-model keeps of the conversation: the person's choices, the classifier's decisions, what the main thread and the subagents run on. */
export type AutoModelState = {
  /** The conversation this state belongs to (`$.session.id()`); null before the first start. */
  session: string | null
  /** The model the person pinned for the session (`/auto-model <model>`), or the one an Orca coordinator named for this worker; the effort stays the classifier's. */
  pin: AutoModelFamily | null
  /** The model a `#<model>` prefix named, for the next main turn alone. */
  once: AutoModelFamily | null
  /** The classifier's last decision for the main thread, and the guide version that made it. */
  pick: (AutoModelPick & { guide: number }) | null
  /** What the main thread's requests go out with; null before the first. `isHeld`: the classifier wanted another model, the warm cache kept this one. */
  applied: { model: string; effort: string | null; source: AutoModelSource; isHeld: boolean } | null
  /** The model of the main thread's last request, whose cache is the warm one. */
  lastModel: string | null
  /** The band row shows the reason of the last pick, until the pill is clicked again. */
  isWhyOpen: boolean
  /** The classifier is choosing the main thread's model and effort now. */
  isPicking: boolean
  /** A compaction (or a rewind) happened and no turn has picked a model since. */
  isCompacted: boolean
  /** The agent moved the session to a weaker model for the work it resumed: the person's prompts may move it back up without a question. */
  isLowered: boolean
  /** The model family the main thread was last told it runs on; null when it was not told, or a compaction took that away. */
  told: AutoModelFamily | null
  isPlanMode: boolean
  /** The session received an Orca worker's brief: nobody watches its terminal. */
  isWorker?: true
  /** The end of the main thread's last answer, for the classifier. */
  lastAnswer: string
  /** What the main thread's last turn did. */
  lastTurn: { edits: number; tools: number } | null
  /** The main conversation's first row (its uuid) the engine reads on from: refused in the same conversation, it was compacted or rewound. */
  headRow: string | null
  /** The classifier's last main-thread decisions, oldest first, held to a bound. */
  history: AutoModelDecision[]
  /** The subagents started in this conversation, oldest first, held to a bound. */
  agents: AutoModelAgent[]
  /** The model the person chose not to switch to: not proposed again until the pick moves elsewhere. */
  declined: AutoModelFamily | null
  /** What the classifier cost in this conversation, at list price. */
  spent: { calls: number; failures: number; usd: number }
}

/** `$.autoModel`. */
export type AutoModel = {
  /**
   * The classifier reads the last prompt again, with the session as it
   * stands. During a turn, that turn's next requests go out with what it
   * decides, never lowered; between two turns, a turn with no prompt does.
   * Whether it asked: not while a pick is under way, nor before a first prompt.
   */
  askAgain(): Promise<boolean>
}

declare module 'claude-code' {
  interface EngineInterface {
    autoModel: AutoModel
  }
  interface PluginState {
    'auto-model': {
      picker: Shaped<AutoModelState>
    }
  }
}
