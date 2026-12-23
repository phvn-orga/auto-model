// Surface module: one cell beside the model in the band, a star cycling in
// orange while the classifier is choosing the model, a still grey star
// otherwise. It turns on the
// surface's own frame clock, so only this cell redraws; it holds still where
// the viewer asked for less motion, and rests while the window is not seen.

import type { ClientModule } from 'claude-code'

export type Spinner = { isPicking: boolean }

const FRAMES = ['·', '✢', '✶', '✻', '✽', '✻', '✶', '✢']
const STILL = '✻'
const FRAME_MS = 120
// format.ts's ORANGE, kept here so the module draws from its own.
const ORANGE = '#e5935a'
const GREY = '#5c6370'

type Hold = { frame: number; isRunning: boolean }

const Spinner_: ClientModule<Spinner, Hold> = (props, surface) => {
  const { Text } = surface.elements
  let hold = surface.state
  if (hold === undefined) {
    // Mutated in place: the clock reads the latest.
    const h: Hold = { frame: 0, isRunning: false }
    surface.every(FRAME_MS, () => {
      if (!h.isRunning) return
      h.frame = (h.frame + 1) % FRAMES.length
      surface.setState(h)
    })
    surface.setState(h)
    hold = h
  }
  // Each change of the props, the focus or the motion setting calls this again.
  hold.isRunning = props.isPicking && surface.isWindowFocused && !surface.isMotionReduced
  if (!props.isPicking) return <Text color={GREY}>{STILL}</Text>
  return <Text color={ORANGE}>{surface.isMotionReduced ? STILL : FRAMES[hold.frame]}</Text>
}

export default Spinner_
