/** The rules of dragging a chat row to the left (ui/SwipeDone.tsx draws it). */

/** how far a half-open row stays open: the width of its Done button */
export const OPEN = 92

/** Is this drag the row's (sideways, and to the left unless the row is open), not the list's? */
export function swipeTaken(dx: number, dy: number, open: boolean): boolean {
  if (Math.abs(dx) < 8 || Math.abs(dx) < Math.abs(dy) * 1.5) return false
  return open || dx < 0
}

/** Where the row goes when the finger lifts, from how far it was dragged (negative: left) and how fast (px per ms). */
export function swipeEnd(x: number, vx: number, width: number): 'done' | 'open' | 'closed' {
  if (vx > 0.3) return 'closed'
  if (x < -width * 0.5 || (vx < -1.2 && x < -OPEN * 0.6)) return 'done'
  return x < -OPEN * 0.45 ? 'open' : 'closed'
}
