// The band row: the model and effort as a pill (`▐Opus 5.5 · high▌`), with
// where each comes from: a pinned model behind a full flag (`⚑ pinned`), a
// model named by a `#` prefix for one prompt behind a hollow one (`⚐`); the
// effort is always the classifier's (`auto`, after the pill). A star before
// it spins while the classifier picks (spinner.tsx). A click on the pill
// opens the reason above it. With a subagent's transcript open, the pill and
// the reason are that subagent's.

import type { AutoModelAgent, AutoModelState } from '../types'
import { AGENT_REASONS, modelLabel } from './rules'
import type { WhyReport, WhyRow } from './rules'

// A surface with no Client draws a still star.
type Elements = { Box: any; Text: any; Button: any; Client?: any }

// The pill's colors: a dark ground under light text, its ends half blocks of it.
const PILL = '#3e4451'
const PILL_INK = '#e6e6e6'
const DIM = '#7f848e'
const INK_LIGHT = '#e6e6e6'
const GREY = '#5c6370'
const YELLOW = '#e5c07b'
const FRAME = '#8b929e'
// The accent of Claude Code's own dot before a heading.
const BULLET = '#e5935a'

/** What the pill shows: the source mark, the model, the effort and whether the classifier chose. */
export type Badge = { mark: string; model: string; effort: string; auto: string }

/** The main thread's pill: what its requests go out with, else the model it last answered on. */
export const badgeText = (a: AutoModelState): Badge => {
  const model = a.applied ? modelLabel(a.applied.model) : a.lastModel ? modelLabel(a.lastModel) : '?'
  const effort = a.applied?.effort
  const source = a.applied?.source ?? (a.pin ? 'pin' : 'auto')
  const mark = source === 'pin' ? '⚑ pinned' : source === 'once' ? '⚐' : ''
  return { mark, model, effort: effort ? ` · ${effort}` : '', auto: a.applied || a.pick ? 'auto' : '' }
}

/** A subagent's pill: what its requests go out with, `auto` where the classifier picked its model. */
export const agentBadge = (agent: AutoModelAgent | undefined): Badge => ({
  mark: '',
  model: agent?.model ? modelLabel(agent.model) : '?',
  effort: agent?.effort ? ` · ${agent.effort}` : '',
  auto: agent?.source === 'classifier' ? 'auto' : '',
})

/** The reason for a subagent in view: the classifier's sentence, or what chose its model in its place. */
export const agentWhy = (agent: AutoModelAgent | undefined): WhyReport => ({
  model: agent?.model ? modelLabel(agent.model) : null,
  effort: agent?.effort ?? null,
  picked: null,
  reason: agent ? agent.reason : `No record of this agent: a run started before this mod loaded keeps what it had (${AGENT_REASONS.resumed})`,
  guide: null,
  rows: [],
})

export const drawBadge = ({ Box, Text, Button, Client }: Elements, t: Badge, isPicking: boolean, onPress: () => void) => (
  <Box flexDirection="row" flexShrink={0}>
    {Client ? <Client key="auto-model-picking" module="./spinner.tsx" props={{ isPicking }} width={1} height={1} /> : <Text color={GREY}>✻</Text>}
    <Text> </Text>
    {t.mark && <Text color={YELLOW}>{`${t.mark} `}</Text>}
    {/* The Button inverts its label under the pointer, which whitens the body but would turn half-block ends into a grey band and a gap: the ends stay outside it, in its hover group, and light up in the same ink. */}
    <Text color={PILL} hover={{ scope: 'pill', color: PILL_INK }}>▐</Text>
    <Button key="auto-model-why" plain hover={{ scope: 'pill' }} onPress={onPress}>
      <Text backgroundColor={PILL} color={PILL_INK}>
        <Text bold>{t.model}</Text>
        {t.effort}
      </Text>
    </Button>
    <Text color={PILL} hover={{ scope: 'pill', color: PILL_INK }}>▌</Text>
    {t.auto && <Text color={GREY}>{` ${t.auto}`}</Text>}
  </Box>
)

/** A heading as the transcript draws one: an orange dot, the title in bold. */
const heading = ({ Text }: Elements, label: string) => (
  <Text>
    <Text color={BULLET}>● </Text>
    <Text bold color={INK_LIGHT}>
      {label}
    </Text>
  </Text>
)

// The rows qualify the pick: the ones that changed it stay in ink, the
// exclusions and the classifier's cost are set back, dimmed.
const ASIDE: WhyRow['label'][] = ['Excluded', 'Classifier']

/** One row of the reason: its label, then its value wrapped under it. */
const reasonRow = (els: Elements, key: string, row: WhyRow) => {
  const { Box, Text } = els
  const ink = ASIDE.includes(row.label) ? DIM : INK_LIGHT
  return (
    <Box key={key} flexDirection="row">
      <Box flexShrink={0} width={13}>
        <Text color={DIM}>{row.label}</Text>
      </Box>
      <Box flexGrow={1} flexShrink={1}>
        <Text color={ink} wrap="wrap">
          {row.value}
        </Text>
      </Box>
    </Box>
  )
}

/** The reason of the last pick: what runs, the pick it stands for if the cache kept another model, why, then the rows; its ✕ closes it. */
export const drawWhy = (els: Elements, report: WhyReport, cols: number, close: () => void) => {
  const { Box, Text, Button } = els
  return (
    <Box flexDirection="column" width={cols} marginBottom={1}>
      <Box flexDirection="column" borderStyle="round" borderColor={FRAME} paddingX={1}>
        <Box flexDirection="row" justifyContent="space-between">
          {heading(els, 'Why this model')}
          <Button key="why-close" plain onPress={close}>
            <Text color={DIM}>✕</Text>
          </Button>
        </Box>
        <Text> </Text>
        {report.model !== null && (
          <Box flexDirection="row">
            <Text>
              <Text color={PILL}>▐</Text>
              <Text backgroundColor={PILL} color={PILL_INK} bold>
                {` ${report.model} · ${report.effort ?? '?'} `}
              </Text>
              <Text color={PILL}>▌</Text>
            </Text>
          </Box>
        )}
        {report.picked !== null && (
          <Box flexDirection="row" paddingLeft={1}>
            <Text color={DIM} wrap="wrap">
              {report.picked}
            </Text>
          </Box>
        )}
        {report.reason !== '' && (
          <Box flexDirection="row" paddingLeft={1}>
            <Text color={INK_LIGHT} wrap="wrap">
              {report.reason}
              {report.guide !== null && <Text color={DIM}>{`  guide v${report.guide}`}</Text>}
            </Text>
          </Box>
        )}
        {report.rows.length > 0 && <Text> </Text>}
        {report.rows.map((row, i) => reasonRow(els, `why-${i}`, row))}
      </Box>
    </Box>
  )
}

/** The row: the reason while open, then the pill on the right. */
export const drawRow = (els: Elements, badge: Badge, isPicking: boolean, why: WhyReport | null, cols: number, act: { toggle: () => void; close: () => void }) => {
  const { Box } = els
  return (
    <Box flexDirection="column" width={cols}>
      {why && drawWhy(els, why, cols, act.close)}
      <Box flexDirection="row" justifyContent="flex-end" width={cols}>
        {drawBadge(els, badge, isPicking, act.toggle)}
      </Box>
    </Box>
  )
}
