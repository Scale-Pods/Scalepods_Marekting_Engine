import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown, Clock } from 'lucide-react'
import { availableTimes, formatTime12h } from '../lib/scheduleTimes'

/** Portaled to document.body for the same reason Modal (ui.tsx) is: a positioned element inside
 *  this modal's own panel (backdrop-filter establishes a containing block) would otherwise be
 *  clipped to that panel's box instead of the viewport. Position + max-height are computed from
 *  the trigger's real bounding rect on open, so the list always fits in whichever direction
 *  (above/below) actually has room, scrolling internally rather than ever escaping the window —
 *  same positioning engine as the split HH/MM version, just one list instead of two. */
export default function ScheduleTimeSelect({ value, date, onChange }: { value: string; date: string; onChange: (value: string) => void }) {
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<{ left: number; width: number; top?: number; bottom?: number; maxHeight: number } | null>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  function openDropdown() {
    const rect = triggerRef.current?.getBoundingClientRect()
    if (!rect) return
    const GAP = 4
    const DESIRED = 280
    const spaceBelow = window.innerHeight - rect.bottom - GAP
    const spaceAbove = rect.top - GAP
    const openBelow = spaceBelow >= 160 || spaceBelow >= spaceAbove
    setPos(
      openBelow
        ? { left: rect.left, width: rect.width, top: rect.bottom + GAP, maxHeight: Math.max(120, Math.min(DESIRED, spaceBelow)) }
        : { left: rect.left, width: rect.width, bottom: window.innerHeight - rect.top + GAP, maxHeight: Math.max(120, Math.min(DESIRED, spaceAbove)) },
    )
    setOpen(true)
  }

  // Bring the currently-selected time into view (centered, like Buffer's own list) instead of
  // stranding the view at 12:00 AM every time this reopens.
  useEffect(() => {
    if (!open) return
    listRef.current?.querySelector('[data-selected="true"]')?.scrollIntoView({ block: 'center' })
  }, [open])

  // Closes on a scroll of the PAGE behind the dropdown (so it doesn't end up floating away from
  // its trigger) — deliberately NOT on a scroll inside the dropdown's own list. `capture: true`
  // on window means this fires for every scroll event in the document, including the list's own
  // internal overflow-y: auto; without the target check below, scrolling the list closed it
  // instead of scrolling it (confirmed live — the exact bug reported).
  useEffect(() => {
    if (!open) return
    const close = (e: Event) => {
      if (e.target instanceof Node && listRef.current?.contains(e.target)) return
      setOpen(false)
    }
    window.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    return () => {
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', close)
    }
  }, [open])

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => (open ? setOpen(false) : openDropdown())}
        className="flex items-center gap-2 rounded-lg px-3 py-1.5 text-xs font-medium"
        style={{
          border: `1px solid ${value ? 'var(--accent-green)' : 'var(--border-subtle)'}`,
          background: value ? 'rgba(177, 217, 151, 0.08)' : 'var(--fill-tertiary)',
          color: value ? 'var(--accent-green)' : 'var(--text-secondary)',
        }}
      >
        <Clock size={13} />
        {value ? formatTime12h(value) : 'Pick a time'}
        <ChevronDown size={12} className="text-muted" />
      </button>
      {open && pos && createPortal(
        <>
          <div className="fixed inset-0 z-50" onClick={() => setOpen(false)} />
          <div
            ref={listRef}
            className="fixed z-50 rounded-lg overflow-y-auto py-1"
            style={{
              left: pos.left, minWidth: Math.max(pos.width, 140), top: pos.top, bottom: pos.bottom, maxHeight: pos.maxHeight,
              // A real opaque surface, not --fill-secondary (only 10% white/6% black tint —
              // meant for a subtle highlight sitting ON TOP of an already-solid background, not
              // as a standalone floating panel's own fill). Confirmed live: with fill-secondary
              // the page content behind it (the red validation line, in this case) showed clean
              // through the list, reading as "transparent, not looking good". --bg-card is this
              // codebase's own established solid token for exactly this — see the native
              // <select> `option` background rule a few lines up in index.css.
              background: 'var(--bg-card)', border: '1px solid var(--border-subtle)',
              boxShadow: '0 8px 24px rgba(0,0,0,0.45)',
            }}
          >
            {availableTimes(date).length === 0 && (
              <div className="px-3 py-2 text-xs text-muted">No time slots left on this date — pick a later day.</div>
            )}
            {availableTimes(date).map((t) => (
              <button
                key={t}
                type="button"
                data-selected={t === value}
                onClick={() => { onChange(t); setOpen(false) }}
                className="block w-full text-left px-3 py-1.5 text-xs"
                style={{
                  background: t === value ? 'var(--accent-green)' : 'transparent',
                  color: t === value ? 'var(--bg-primary)' : 'var(--text-primary)',
                  fontWeight: t === value ? 600 : 400,
                }}
              >
                {formatTime12h(t)}
              </button>
            ))}
          </div>
        </>,
        document.body,
      )}
    </>
  )
}
