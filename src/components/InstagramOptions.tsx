import { useEffect, useRef, useState } from 'react'
import { BadgeCheck, MapPin, Trash2, UserPlus, AlertTriangle } from 'lucide-react'
import { fireWebhook } from '../lib/supabase'
import type { InstagramOptions as InstagramMetadata, InstagramTag } from '../lib/content'
import { Button, Spinner } from './ui'

/**
 * Instagram-only composer options: "Add AI Label" (Meta's `is_ai_generated`) and "Tag people"
 * (Meta's native photo tags, `user_tags`). Both map 1:1 onto parameters of Meta's
 * POST /{ig-user-id}/media — see docs/instagram-ai-label-and-tagging-plan.md for what was verified.
 *
 * Photo tags and caption @mentions are separate Instagram features. By default the tagged people are
 * also mentioned at the end of the caption (see lib/instagramMentions.ts); the box can be unticked.
 */

/** Meta allows up to 30 `user_tags` (tested: 31 is rejected). The Instagram app itself stops at 20,
 *  so we cap there — it also keeps the pins readable. */
export const MAX_TAGS = 20

export interface IgTag {
  username: string
  x: number
  y: number
}

/** What the composer keeps in state (and in the autosaved draft). Tags are keyed by the image URL
 *  they were placed on, so replacing/removing/re-ordering images can never leave a pin on the wrong
 *  picture: tags whose image is gone are simply not saved. */
export interface InstagramDraft {
  aiGenerated: boolean
  tagsByUrl: Record<string, IgTag[]>
  /** Reels support tagging by username only (Meta ignores positions on video). */
  reelUsers: string[]
  /** Also @mention the tagged people in the caption. Missing (older drafts) means yes. */
  mentionInCaption?: boolean
}

export const emptyInstagramDraft = (): InstagramDraft => ({ aiGenerated: false, tagsByUrl: {}, reelUsers: [] })

const USERNAME_RE = /^[a-z0-9._]{1,30}$/

export function normalizeUsername(raw: string): string {
  return raw.trim().replace(/^@/, '').toLowerCase()
}

/** Turns the composer state into what is stored in content_items.metadata.instagram — or null when
 *  nothing is set, so a normal post's metadata is untouched. Only the images actually being posted
 *  are considered (orphaned tags are dropped). */
export function toInstagramMetadata(
  draft: InstagramDraft,
  ctx: { mediaKind: 'image' | 'video' | 'pdf'; isCarousel: boolean; images: string[] },
): InstagramMetadata | null {
  const out: InstagramMetadata = {}
  if (draft.aiGenerated) out.ai_generated = true
  if (ctx.mediaKind === 'video') {
    if (draft.reelUsers.length) out.user_tags = draft.reelUsers.map((username) => ({ username }))
  } else if (ctx.mediaKind === 'image' && ctx.images.length) {
    if (ctx.isCarousel) {
      const slide: Record<string, InstagramTag[]> = {}
      ctx.images.forEach((url, i) => {
        const t = draft.tagsByUrl[url]
        if (t?.length) slide[String(i)] = t.map(({ username, x, y }) => ({ username, x, y }))
      })
      if (Object.keys(slide).length) out.slide_user_tags = slide
    } else {
      const t = draft.tagsByUrl[ctx.images[0]]
      if (t?.length) out.user_tags = t.map(({ username, x, y }) => ({ username, x, y }))
    }
  }
  return Object.keys(out).length ? out : null
}

/** Who to @mention in the caption: everyone tagged in what will actually be posted, unless the box
 *  is unticked. */
export function mentionUsernames(draft: InstagramDraft, ctx: { mediaKind: 'image' | 'video' | 'pdf'; isCarousel: boolean; images: string[] }): string[] {
  if (draft.mentionInCaption === false) return []
  const meta = toInstagramMetadata(draft, ctx)
  const tags = [...(meta?.user_tags ?? []), ...Object.values(meta?.slide_user_tags ?? {}).flat()]
  return [...new Set(tags.map((t) => t.username))]
}

/** How many people are tagged across what will actually be posted (for the section summary). */
export function countTags(draft: InstagramDraft, ctx: { mediaKind: 'image' | 'video' | 'pdf'; isCarousel: boolean; images: string[] }): number {
  if (ctx.mediaKind === 'video') return draft.reelUsers.length
  const urls = ctx.isCarousel ? ctx.images : ctx.images.slice(0, 1)
  return urls.reduce((n, u) => n + (draft.tagsByUrl[u]?.length ?? 0), 0)
}

type Check = { status: 'checking' } | { status: 'verified'; name: string; picture: string } | { status: 'not_verifiable' | 'invalid_format' | 'error'; message: string }

/** Read-only lookup through the n8n "Instagram Username Check" workflow (Meta Business Discovery).
 *  Only public Business/Creator accounts can be confirmed; Meta's API cannot look up personal
 *  accounts at all, so "not verifiable" is a warning, never a block. */
async function verifyUsername(username: string): Promise<Check> {
  try {
    const res = await fireWebhook('sp-ig-verify-user', { username })
    const j = (await res.json()) as { ok: boolean; status: string; name?: string; picture?: string; message?: string }
    if (j.ok && j.status === 'verified') return { status: 'verified', name: j.name ?? '', picture: j.picture ?? '' }
    if (j.status === 'invalid_format') return { status: 'invalid_format', message: j.message ?? 'Not a valid Instagram username.' }
    return { status: 'not_verifiable', message: j.message ?? 'Could not be verified.' }
  } catch {
    return { status: 'error', message: 'Could not reach the checker right now. You can still add the tag.' }
  }
}

const clamp01 = (n: number) => Math.min(1, Math.max(0, n))
const round3 = (n: number) => Math.round(n * 1000) / 1000

function UsernameInput({
  onAdd,
  disabled,
  existing,
  placeholder,
}: {
  onAdd: (username: string, check: Check | null) => void
  disabled: boolean
  existing: string[]
  placeholder?: string
}) {
  const [value, setValue] = useState('')
  const [check, setCheck] = useState<Check | null>(null)
  const username = normalizeUsername(value)
  const formatOk = USERNAME_RE.test(username)
  const duplicate = existing.includes(username)

  useEffect(() => {
    setCheck(null)
  }, [username])

  async function onVerify() {
    if (!formatOk) return
    setCheck({ status: 'checking' })
    setCheck(await verifyUsername(username))
  }

  function add() {
    if (!formatOk || duplicate || disabled) return
    onAdd(username, check)
    setValue('')
    setCheck(null)
  }

  return (
    <div>
      <div className="flex items-center gap-2">
        <input
          className="input flex-1"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              add()
            }
          }}
          placeholder={placeholder ?? '@username'}
          aria-label="Instagram username to tag"
        />
        <Button type="button" variant="ghost" onClick={onVerify} disabled={!formatOk || check?.status === 'checking'} title="Checks that it is a public Business/Creator account">
          {check?.status === 'checking' ? <Spinner size={14} /> : 'Verify'}
        </Button>
        <Button type="button" onClick={add} disabled={!formatOk || duplicate || disabled}>
          <UserPlus size={14} /> Add
        </Button>
      </div>
      {value && !formatOk && <p className="text-xs mt-1.5" style={{ color: 'var(--accent-orange)' }}>Usernames are 1–30 letters, numbers, dots or underscores.</p>}
      {formatOk && duplicate && <p className="text-xs mt-1.5" style={{ color: 'var(--accent-orange)' }}>@{username} is already tagged here.</p>}
      {check && check.status === 'verified' && (
        <p className="text-xs mt-1.5 flex items-center gap-1.5 text-sage">
          <BadgeCheck size={13} /> Verified: {check.name || `@${username}`}
        </p>
      )}
      {check && (check.status === 'not_verifiable' || check.status === 'error' || check.status === 'invalid_format') && (
        <p className="text-xs mt-1.5 text-muted">{check.message}</p>
      )}
    </div>
  )
}

function TagList({
  tags,
  onRemove,
  showPos,
  onSelect,
  selected,
}: {
  tags: { username: string; x?: number; y?: number; verified?: boolean }[]
  onRemove: (username: string) => void
  showPos: boolean
  onSelect?: (username: string) => void
  selected?: string | null
}) {
  if (!tags.length) return null
  return (
    <ul className="mt-2 space-y-1.5">
      {tags.map((t) => (
        <li
          key={t.username}
          className="flex items-center gap-2 text-sm px-2.5 py-1.5 rounded-lg"
          style={{
            background: selected === t.username ? 'var(--fill-secondary)' : 'var(--fill-tertiary)',
            border: '1px solid var(--border-subtle)',
          }}
        >
          <button type="button" className="flex-1 min-w-0 text-left truncate" onClick={() => onSelect?.(t.username)}>
            @{t.username}
            {showPos && t.x !== undefined && t.y !== undefined && (
              <span className="text-muted text-xs ml-2">
                {Math.round(t.x * 100)}% across, {Math.round(t.y * 100)}% down
              </span>
            )}
          </button>
          {t.verified && <BadgeCheck size={14} className="text-sage shrink-0" aria-label="Verified public account" />}
          <button type="button" onClick={() => onRemove(t.username)} className="text-muted hover:text-white shrink-0" aria-label={`Remove @${t.username}`}>
            <Trash2 size={14} />
          </button>
        </li>
      ))}
    </ul>
  )
}

/** The picture with draggable tag pins. Positions are stored as 0-1 fractions of the image box, which
 *  is exactly the unit Meta's `user_tags` x/y use. */
function TagCanvas({ url, tags, selected, onSelect, onMove }: {
  url: string
  tags: IgTag[]
  selected: string | null
  onSelect: (u: string | null) => void
  onMove: (username: string, x: number, y: number) => void
}) {
  const box = useRef<HTMLDivElement>(null)
  const dragging = useRef<string | null>(null)
  const [ratio, setRatio] = useState<number | null>(null)

  function pos(e: React.PointerEvent) {
    const r = box.current!.getBoundingClientRect()
    return { x: round3(clamp01((e.clientX - r.left) / r.width)), y: round3(clamp01((e.clientY - r.top) / r.height)) }
  }

  return (
    <div>
      <div
        ref={box}
        className="relative select-none rounded-lg overflow-hidden mx-auto"
        style={{ maxWidth: 360, touchAction: 'none', border: '1px solid var(--border-subtle)', cursor: selected ? 'crosshair' : 'default' }}
        onPointerMove={(e) => {
          if (dragging.current) {
            const p = pos(e)
            onMove(dragging.current, p.x, p.y)
          }
        }}
        onPointerUp={() => {
          dragging.current = null
        }}
        onPointerLeave={() => {
          dragging.current = null
        }}
        onClick={(e) => {
          // Clicking the picture moves the selected tag there (a drag also works).
          if (selected && !dragging.current) {
            const p = pos(e as unknown as React.PointerEvent)
            onMove(selected, p.x, p.y)
          }
        }}
      >
        <img
          src={url}
          alt="Post image to tag"
          className="block w-full h-auto pointer-events-none"
          draggable={false}
          onLoad={(e) => setRatio(e.currentTarget.naturalWidth / e.currentTarget.naturalHeight)}
        />
        {tags.map((t) => (
          <button
            key={t.username}
            type="button"
            onPointerDown={(e) => {
              e.stopPropagation()
              dragging.current = t.username
              onSelect(t.username)
              ;(e.currentTarget.parentElement as HTMLElement).setPointerCapture?.(e.pointerId)
            }}
            onClick={(e) => e.stopPropagation()}
            className="absolute flex flex-col items-center"
            style={{ left: `${t.x * 100}%`, top: `${t.y * 100}%`, transform: 'translate(-50%, -4px)', cursor: 'grab' }}
            aria-label={`Tag @${t.username}, drag to move`}
          >
            <span style={{ width: 0, height: 0, borderLeft: '6px solid transparent', borderRight: '6px solid transparent', borderBottom: `6px solid ${selected === t.username ? '#B1D997' : '#fff'}` }} />
            <span
              className="px-2 py-0.5 rounded-md text-xs whitespace-nowrap"
              style={{ background: selected === t.username ? '#B1D997' : 'rgba(0,0,0,0.78)', color: selected === t.username ? '#04070D' : '#fff' }}
            >
              {t.username}
            </span>
          </button>
        ))}
      </div>
      {ratio !== null && (ratio < 0.8 || ratio > 1.91) && (
        <p className="text-xs mt-2 flex items-start gap-1.5" style={{ color: 'var(--accent-orange)' }}>
          <AlertTriangle size={13} className="mt-0.5 shrink-0" /> This image is outside Instagram's allowed shape (4:5 to 1.91:1), so Instagram will crop it and tag positions may shift. Crop it first for exact placement.
        </p>
      )}
      <p className="text-muted text-xs mt-2 flex items-center gap-1.5">
        <MapPin size={12} /> Drag a tag, or select one and click the picture, to place it exactly where it should appear.
      </p>
    </div>
  )
}

export function InstagramOptionsSection({
  value,
  onChange,
  mediaKind,
  isCarousel,
  images,
}: {
  value: InstagramDraft
  onChange: (next: InstagramDraft) => void
  mediaKind: 'image' | 'video' | 'pdf'
  isCarousel: boolean
  images: string[]
}) {
  const [slide, setSlide] = useState(0)
  const [selected, setSelected] = useState<string | null>(null)
  const [verified, setVerified] = useState<Record<string, boolean>>({})

  const slideIdx = Math.min(slide, Math.max(images.length - 1, 0))
  const currentUrl = mediaKind === 'image' && images.length ? (isCarousel ? images[slideIdx] : images[0]) : null
  const tags = currentUrl ? (value.tagsByUrl[currentUrl] ?? []) : []

  useEffect(() => {
    setSelected(null)
  }, [currentUrl])

  function setTags(url: string, next: IgTag[]) {
    const tagsByUrl = { ...value.tagsByUrl }
    if (next.length) tagsByUrl[url] = next
    else delete tagsByUrl[url]
    onChange({ ...value, tagsByUrl })
  }

  function addImageTag(username: string, check: Check | null) {
    if (!currentUrl || tags.length >= MAX_TAGS) return
    // New tags start near the centre, staggered a little so several don't stack on one spot.
    const n = tags.length
    const next = [...tags, { username, x: round3(clamp01(0.5 + ((n % 3) - 1) * 0.12)), y: round3(clamp01(0.5 + (Math.floor(n / 3) % 3 - 1) * 0.12)) }]
    setTags(currentUrl, next)
    setSelected(username)
    setVerified((v) => ({ ...v, [username]: check?.status === 'verified' }))
  }

  const canTagImage = mediaKind === 'image' && images.length > 0
  const total = countTags(value, { mediaKind, isCarousel, images })

  return (
    <div>
      <div className="label mb-2">Instagram options</div>
      <div className="p-3 rounded-lg space-y-4" style={{ background: 'var(--fill-tertiary)', border: '1px solid var(--border-subtle)' }}>
        {/* AI label — Meta's is_ai_generated. Off unless explicitly ticked. */}
        <div>
          <label className="flex items-start gap-2 cursor-pointer">
            <input type="checkbox" className="mt-1" checked={value.aiGenerated} onChange={(e) => onChange({ ...value, aiGenerated: e.target.checked })} />
            <span>
              <span className="label !mb-0">Add AI Label</span>
              <span className="block text-muted text-xs mt-0.5">Disclose when your content contains realistic AI-generated or altered media.</span>
            </span>
          </label>
        </div>

        {/* Native photo tagging — Meta's user_tags. Not caption @mentions. */}
        <div style={{ borderTop: '1px solid var(--border-subtle)' }} className="pt-3">
          <div className="flex items-center justify-between">
            <span className="label !mb-0">Tag people</span>
            <span className="text-muted text-xs">{total ? `${total} tagged` : 'None yet'}</span>
          </div>
          <p className="text-muted text-xs mt-0.5 mb-2">
            Native Instagram tags on the picture. Instagram can't search usernames for us, so type the exact handle (use Verify to confirm a public Business/Creator account).
          </p>

          {mediaKind === 'pdf' ? null : mediaKind === 'video' ? (
            <div>
              <UsernameInput
                disabled={value.reelUsers.length >= MAX_TAGS}
                existing={value.reelUsers}
                onAdd={(u, c) => {
                  onChange({ ...value, reelUsers: [...value.reelUsers, u] })
                  setVerified((v) => ({ ...v, [u]: c?.status === 'verified' }))
                }}
              />
              <p className="text-muted text-xs mt-1.5">Reels can tag people by username only. Instagram doesn't place a Reel tag on a position.</p>
              <TagList
                tags={value.reelUsers.map((username) => ({ username, verified: verified[username] }))}
                showPos={false}
                onRemove={(u) => onChange({ ...value, reelUsers: value.reelUsers.filter((x) => x !== u) })}
              />
            </div>
          ) : !canTagImage ? (
            <p className="text-muted text-xs">Add an image above to tag people on it.</p>
          ) : (
            <div className="space-y-3">
              {isCarousel && (
                <div>
                  <div className="text-muted text-xs mb-1.5">Choose the slide to tag (each slide is tagged separately):</div>
                  <div className="flex gap-2 flex-wrap">
                    {images.map((u, i) => {
                      const n = value.tagsByUrl[u]?.length ?? 0
                      return (
                        <button
                          key={`${u}-${i}`}
                          type="button"
                          onClick={() => setSlide(i)}
                          className="relative rounded-md overflow-hidden"
                          style={{ width: 52, height: 52, outline: i === slideIdx ? '2px solid #B1D997' : '1px solid var(--border-subtle)' }}
                          aria-label={`Slide ${i + 1}${n ? `, ${n} tagged` : ''}`}
                        >
                          <img src={u} alt="" className="w-full h-full object-cover" />
                          <span className="absolute bottom-0 inset-x-0 text-[10px] text-center" style={{ background: 'rgba(0,0,0,0.7)', color: '#fff' }}>
                            {i + 1}{n ? ` · ${n}` : ''}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                </div>
              )}
              <UsernameInput disabled={tags.length >= MAX_TAGS} existing={tags.map((t) => t.username)} onAdd={addImageTag} />
              {tags.length >= MAX_TAGS && <p className="text-xs" style={{ color: 'var(--accent-orange)' }}>Up to {MAX_TAGS} people can be tagged on one picture.</p>}
              {currentUrl && (
                <TagCanvas
                  url={currentUrl}
                  tags={tags}
                  selected={selected}
                  onSelect={setSelected}
                  onMove={(u, x, y) => setTags(currentUrl, tags.map((t) => (t.username === u ? { ...t, x, y } : t)))}
                />
              )}
              <TagList
                tags={tags.map((t) => ({ ...t, verified: verified[t.username] }))}
                showPos
                selected={selected}
                onSelect={setSelected}
                onRemove={(u) => {
                  if (currentUrl) setTags(currentUrl, tags.filter((t) => t.username !== u))
                  if (selected === u) setSelected(null)
                }}
              />
            </div>
          )}
          {total > 0 && (
            <label className="flex items-start gap-2 cursor-pointer mt-3">
              <input type="checkbox" className="mt-1" checked={value.mentionInCaption !== false} onChange={(e) => onChange({ ...value, mentionInCaption: e.target.checked })} />
              <span>
                <span className="label !mb-0">Also @mention them in the caption</span>
                <span className="block text-muted text-xs mt-0.5">Adds their @username to the end of the Instagram caption, unless it is already there.</span>
              </span>
            </label>
          )}
          <p className="text-muted text-xs mt-2">
            If Instagram can't find a tagged account (private, misspelled or unavailable) the post fails with a clear message — it is never published without your tags.
          </p>
        </div>
      </div>
    </div>
  )
}
