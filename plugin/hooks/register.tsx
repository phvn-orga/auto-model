// The mod's root: wires the engine's events to the picker (picker.ts), adds
// `$.autoModel` for whoever asks for another pick, answers `/auto-model`, and
// draws the band row (badge.tsx).

import type { AutoModel } from '../types'
import type { Register } from 'claude-code'

import { agentBadge, agentWhy, badgeText, drawRow } from './badge'
import {
  CONFIG_KEY,
  agentSpawn,
  askAgain,
  closeWhy,
  compacted,
  enterConversation,
  loaded,
  promptFailed,
  promptSubmit,
  readAttendance,
  readOptions,
  readState,
  runCommand,
  step,
  toggleWhy,
  turnComplete,
  turnStart,
  whyOf,
} from './picker'
import { excludedRefusal, parseExcluded } from './rules'

/** The noun as `engine.create` adds it: this mod's hooks answer its calls, so a call gets this only when they fail. */
const STUB: AutoModel = {
  askAgain: async () => false,
}

export const register: Register = (on, options) => {
  readOptions(options)

  on('engine.create', async (_, e, next) => ({ ...(await next(e)), autoModel: STUB }))
  on('autoModel.askAgain', async $ => ({ value: await askAgain($) }))

  on('session.start', async ($, e, next) => {
    readAttendance(e)
    await enterConversation($)
    await $.command.register({
      name: 'auto-model',
      description: 'Model picked per prompt: its state, pin one, back to auto, exclusions, or why the last pick',
      argumentHint: '[auto|haiku|sonnet|opus|fable|exclude|why]',
    }).catch(() => undefined)
    return next(e)
  })

  // A `/clear` or a resume: another conversation, which starts over. A rewind: the same one, shorter.
  on('session.load', async ($, e, next) => {
    const r = await next(e)
    if (r.skip === undefined) await loaded($).catch(() => undefined)
    return r
  })

  on('session.compact', async ($, e, next) => {
    const r = await next(e)
    await compacted($, e, r).catch(() => undefined)
    return r
  })

  on('prompt.submit', ($, e, next) => promptSubmit($, e, next)).catch(($, e, next) => promptFailed($, e, next))

  on('turn.start', async ($, e, next) => {
    await turnStart($, e).catch(() => undefined)
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    await turnComplete($, e).catch(() => undefined)
    return r
  })

  on('turn.step', async function* ($, e, next) {
    return yield* step($, e, next)
  })

  // A failure spawns the agent as asked, or as it already went.
  on('agent.spawn', ($, e, next) => agentSpawn($, e, next)).catch(($, e, next) => next(e))

  on('config.set', { key: CONFIG_KEY }, async ($, e, next) => {
    const refusal = excludedRefusal(e.value)
    if (refusal) return { deny: refusal }
    return next({ ...e, value: parseExcluded(e.value).valid })
  })

  on('command.run', { command: 'auto-model' }, async ($, e) => ({ text: await runCommand($, e.args), isTextDisplayOnly: true as const }))

  // The row: with a subagent's transcript open, that subagent's model and why.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const s = await readState($)
    const agentId = e.props.view?.agentId
    const agent = agentId === undefined ? undefined : s.agents.find(a => a.id === agentId)
    const badge = agentId === undefined ? badgeText(s) : agentBadge(agent)
    const why = !s.isWhyOpen ? null : agentId === undefined ? whyOf(s) : agentWhy(agent)
    return drawRow($.ui.resolve(e), badge, agentId === undefined && s.isPicking, why, e.props.bodyColumns, {
      toggle: () => void toggleWhy($),
      close: () => void closeWhy($),
    })
  })
}
