// One flat list of every real half-hour mark the ScalePods · Publishing Scheduler actually polls
// at (every 30 min) — "12:00 AM".."11:30 PM", 48 entries. A native <input type="time"> (or a
// native <select>) can't be trusted for this: its `step` only constrains keyboard increments, not
// what its own popup lists (confirmed live: minutes still showed 00,01,02...), and on
// Windows/Chrome that popup is an OS-level window that isn't clipped to the browser at all
// (confirmed live via screenshot — it rendered through the address bar). ScheduleTimeSelect below
// is a single Buffer-style scrollable list (per the user's own reference, publish.buffer.com) —
// one clock-icon trigger showing the picked time, one dropdown, 12-hour labels for readability,
// values stored/compared as 24h "HH:MM" so the rest of the composer's date-math is untouched.
export const SCHEDULE_TIMES = Array.from({ length: 24 }, (_, h) => String(h).padStart(2, '0')).flatMap((h) => [`${h}:00`, `${h}:30`])

// A slot has to be at least this far ahead to be offered. The scheduler only wakes on :00/:30, and
// saving the post takes a few seconds, so a slot 1-2 minutes away could be missed until the next tick.
export const SCHEDULE_LEAD_MS = 5 * 60_000

/** Today as YYYY-MM-DD in the browser's own timezone (not UTC — `toISOString` would flip the
 *  date around midnight for anyone east of Greenwich, e.g. IST). */
export function localDateString(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** The half-hour marks still bookable on `date`: all 48 for a future day, only the ones past
 *  now + the lead time for today, none for a day already gone. */
export function availableTimes(date: string): string[] {
  if (!date) return SCHEDULE_TIMES
  const cutoff = Date.now() + SCHEDULE_LEAD_MS
  return SCHEDULE_TIMES.filter((t) => new Date(`${date}T${t}`).getTime() > cutoff)
}

export function formatTime12h(hhmm: string): string {
  const match = /^(\d{2}):(\d{2})$/.exec(hhmm)
  if (!match) return hhmm
  const h = Number(match[1])
  const period = h < 12 ? 'AM' : 'PM'
  const h12 = h % 12 === 0 ? 12 : h % 12
  return `${h12}:${match[2]} ${period}`
}
