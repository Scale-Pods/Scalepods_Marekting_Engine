import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Eye, X, ChevronLeft, ChevronRight, CheckCircle2, Clock, Loader2, XCircle, Pencil, Ban, Check, ExternalLink, Send, Play, Trash2, FileText, MessageCircle, CalendarClock } from 'lucide-react'
import { PlatformBadge } from './mediaUi'
import { Badge, Button } from './ui'
import { useToast, toastMessage } from './Toast'
import { cancelScheduledPost, editScheduledPost, isStuckPublishing, rescheduleScheduledPost, saveLinkedinAccount, saveCommentAutomation, triggerPublish, type ScheduledPost } from '../lib/publishing'
import { PUBLISHING_ENABLED, deleteContentItem, linkedinAccountName, isConnectedLinkedinAccount, LINKEDIN_ACCOUNTS, type CommentAutomation, type ContentItem, type ContentSlide } from '../lib/content'
import { renderPdfPages } from '../lib/pdfPreview'
import { relativeTime } from '../lib/time'
import AssetUploader from './AssetUploader'
import EditLivePostModal from './editLivePost'
import ScheduleTimeSelect from './ScheduleTimeSelect'
import { availableTimes, localDateString } from '../lib/scheduleTimes'
import { useAuth } from '../lib/auth'
import { isAdminRole } from '../lib/team'
import { editBlockReason } from '../lib/postEdits'

// Shared building blocks for every "grid of posts -> click through to a native-looking
// preview" surface in the app (Publishing's Ready to publish / Recent activity, Content
// Factory, Creative Review). One visual language, one interaction model, assembled
// per-page with page-specific footer actions/body content.

// Per-type badge tint — ScalePods' own accent tokens rotated across the generic types, plus
// LinkedIn's real brand blue for the one type actually tied to that platform (already used
// this same way in mediaUi.tsx's PlatformBadge — not a new invented color).
export const CONTENT_TYPE_COLOR: Record<string, string> = {
  static_image: 'var(--accent-green)',
  carousel: 'var(--accent-blue)',
  social_caption: 'var(--accent-orange)',
  linkedin_article: '#0A66C2',
  story: 'var(--accent-green)',
  ugc_video: 'var(--accent-orange)',
  motion_graphics: 'var(--accent-blue)',
  product_video: 'var(--accent-green)',
  linkedin_pdf: '#0A66C2',
}

export function typeColor(type: string) {
  return CONTENT_TYPE_COLOR[type] ?? 'var(--fill-tertiary)'
}

// Shared status styling for anything backed by a scheduled_posts row — Publishing's "Recent
// activity" and Calendar's post chips both need the exact same label/tone/icon per status, so
// it lives here once rather than drifting between two copies.
export const STATUS_META: Record<string, { label: string; tone: 'green' | 'blue' | 'orange'; icon: typeof CheckCircle2 }> = {
  published: { label: 'Published', tone: 'green', icon: CheckCircle2 },
  scheduled: { label: 'Scheduled', tone: 'blue', icon: Clock },
  publishing: { label: 'Publishing…', tone: 'blue', icon: Loader2 },
  // Not a real scheduled_posts.status value — postStatusMeta() below substitutes this in place
  // of 'publishing' once isStuckPublishing() says a row has been "in flight" too long.
  stuck: { label: 'Stuck', tone: 'orange', icon: XCircle },
  pending: { label: 'Pending', tone: 'blue', icon: Loader2 },
  failed: { label: 'Failed', tone: 'orange', icon: XCircle },
}

/** STATUS_META keyed by the row's real status, except a 'publishing' row past isStuckPublishing()
 *  reads as 'stuck' instead — everywhere a tile or the preview modal picks its badge/icon. */
export function postStatusMeta(post: Pick<ScheduledPost, 'status' | 'scheduled_time' | 'created_at'>) {
  const key = isStuckPublishing(post) ? 'stuck' : post.status
  return STATUS_META[key] ?? STATUS_META.pending
}

export function ContentTypeChip({ type }: { type: string }) {
  return (
    <span
      className="text-[10px] font-semibold px-2 py-0.5 rounded-full text-white capitalize"
      style={{ background: typeColor(type) }}
    >
      {type.replace(/_/g, ' ')}
    </span>
  )
}

/** Which LinkedIn account a post goes out as. Renders nothing for other platforms. */
export function LinkedInAccountChip({ platform, account }: { platform: string; account?: string }) {
  const name = linkedinAccountName(platform, account)
  if (!name) return null
  return (
    <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded-full text-white" style={{ background: '#0A66C2' }}>
      {name}
    </span>
  )
}

/** "3h ago" corner badge for a grid tile — the full absolute date/time is still one hover away
 *  via the title tooltip, same pattern AI Studio's job-detail view already used before this. */
export function TimeBadge({ time }: { time: string }) {
  return (
    <span
      className="text-[10px] font-medium px-1.5 py-0.5 rounded text-white tabular-nums"
      style={{ background: 'rgba(0,0,0,0.55)' }}
      title={new Date(time).toLocaleString()}
    >
      {relativeTime(time)}
    </span>
  )
}

// Renders caption text with #hashtags picked out in accent-blue, the way every real platform
// styles them — small touch that makes the preview read as a native post rather than a form.
export function CaptionText({ text }: { text?: string | null }) {
  if (!text) return null
  const parts = text.split(/(#\w+)/g)
  return (
    <>
      {parts.map((part, i) =>
        part.startsWith('#') ? (
          <span key={i} style={{ color: 'var(--accent-blue)' }}>{part}</span>
        ) : (
          <span key={i}>{part}</span>
        ),
      )}
    </>
  )
}

// `img` is used for feed/story/carousel media, but Facebook Video and YouTube Shorts items
// point it at a video file — an <img> can't decode that (renders as a broken-image icon), so
// detect the file extension and render a muted <video> thumbnail instead when it's one.
const VIDEO_EXT_RE = /\.(mp4|mov|webm|m4v|avi|mkv)(\?|$)/i
function isVideoUrl(url: string) {
  return VIDEO_EXT_RE.test(url)
}
// LinkedIn PDF Document posts point `media_url` at the raw .pdf, same problem as video above —
// an <img> can't render it either, so show a plain file icon instead of a broken image.
const PDF_EXT_RE = /\.pdf(\?|$)/i
function isPdfUrl(url: string) {
  return PDF_EXT_RE.test(url)
}
function PdfPlaceholder({ compact }: { compact?: boolean }) {
  return (
    <div
      className={compact ? 'w-full h-full flex flex-col items-center justify-center gap-1.5 text-secondary' : 'flex flex-col items-center justify-center gap-2 text-white/70 py-16'}
      style={compact ? { background: 'var(--fill-tertiary)' } : undefined}
    >
      <FileText size={compact ? 22 : 32} />
      <span className={compact ? 'text-[10px] font-medium' : 'text-xs font-medium'}>PDF document</span>
    </div>
  )
}

// Renders just the PDF's first page client-side (same pdfPreview.ts pipeline the composer uses
// for its full "How it'll look" preview) so a LinkedIn Document post shows its actual cover page
// everywhere it's thumbnailed — grid tiles, "View post" — instead of a generic file icon. Falls
// straight back to the plain placeholder while loading or if rendering fails; posting itself
// never depends on this, it's presentation-only.
function PdfCoverThumb({ url, compact }: { url: string; compact?: boolean }) {
  const [cover, setCover] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let cancelled = false
    setCover(null)
    setFailed(false)
    renderPdfPages(url, 1)
      .then((pages) => { if (!cancelled) (pages[0] ? setCover(pages[0]) : setFailed(true)) })
      .catch(() => { if (!cancelled) setFailed(true) })
    return () => { cancelled = true }
  }, [url])

  if (!cover || failed) return <PdfPlaceholder compact={compact} />
  return (
    <img
      src={cover}
      alt=""
      className={compact ? 'w-full h-full object-cover' : 'max-h-[45vh] md:max-h-[85vh] w-full object-contain'}
      style={compact ? undefined : { background: 'var(--fill-tertiary)' }}
    />
  )
}

// Square Instagram-grid-style tile — thumbnail-first, minimal chrome. Platform badge sits
// top-left; callers can add a status/type chip top-right and a selection control bottom-left.
// `busyNote` replaces the image entirely (e.g. "Generating image…") and suppresses the
// click-through hover state, since there's nothing to preview yet.
export function PostTile({
  img, placeholder, platform, topRight, bottomLeft, bottomRight, busyNote, onClick,
}: {
  img: string | null
  placeholder?: ReactNode
  platform: string
  topRight?: ReactNode
  bottomLeft?: ReactNode
  bottomRight?: ReactNode
  busyNote?: ReactNode
  onClick: () => void
}) {
  const isVideo = Boolean(img && isVideoUrl(img))
  const isPdf = Boolean(img && isPdfUrl(img))
  return (
    <div className="relative aspect-square rounded-lg overflow-hidden group" style={{ background: 'var(--fill-tertiary)' }}>
      <button onClick={onClick} className="absolute inset-0 w-full h-full text-left" disabled={Boolean(busyNote)}>
        {img && isPdf ? (
          <PdfCoverThumb url={img} compact />
        ) : img && isVideo ? (
          <>
            <video src={img} muted playsInline preload="metadata" className="w-full h-full object-cover transition-transform duration-200 group-hover:scale-105" />
            <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
              <span className="h-8 w-8 rounded-full flex items-center justify-center" style={{ background: 'rgba(0,0,0,0.5)' }}>
                <Play size={14} className="text-white" fill="currentColor" />
              </span>
            </div>
          </>
        ) : img ? (
          <img src={img} alt="" className="w-full h-full object-cover transition-transform duration-200 group-hover:scale-105" />
        ) : busyNote ? (
          <div className="w-full h-full flex flex-col items-center justify-center gap-2">{busyNote}</div>
        ) : (
          <div className="w-full h-full flex items-center justify-center p-3 text-center text-xs text-secondary line-clamp-4">
            {placeholder}
          </div>
        )}
        {!busyNote && (
          <div className="absolute inset-0 bg-black/0 group-hover:bg-black/50 transition-colors flex items-center justify-center">
            <span className="opacity-0 group-hover:opacity-100 transition-opacity text-white text-xs font-semibold flex items-center gap-1.5">
              <Eye size={14} /> View post
            </span>
          </div>
        )}
      </button>
      <div className="absolute top-1.5 left-1.5 pointer-events-none"><PlatformBadge platform={platform} size="sm" /></div>
      {topRight && <div className="absolute top-1.5 right-1.5 pointer-events-none">{topRight}</div>}
      {bottomLeft && <div className="absolute bottom-1.5 left-1.5">{bottomLeft}</div>}
      {bottomRight && <div className="absolute bottom-1.5 right-1.5 pointer-events-none">{bottomRight}</div>}
    </div>
  )
}

// Native post-detail layout — image full-bleed on one side, account/caption/actions panel on
// the other, prev/next between grid items and a floating close — modeled on how Instagram/
// LinkedIn themselves show a single post when you click into it from a grid. Portaled straight
// onto <body> (same reason as the shared Modal: avoids getting scoped by an ancestor's
// backdrop-filter, which would otherwise trap a position:fixed overlay inside a card/panel).
export function PostPreviewModal({
  img, platform, caption, hashtags, slides, headerExtra, body, footer, mediaFallback,
  initialSlideIndex, onClose, hasPrev, hasNext, onPrev, onNext,
}: {
  img: string | null
  platform: string
  caption?: string | null
  /** Rendered appended to the caption, styled the same blue as inline #tags — content_items
   *  keeps hashtags in metadata.hashtags rather than baked into body, so every caller that
   *  wants a real-looking caption needs to pass them in here rather than just `body`. */
  hashtags?: string[] | null
  /** When there's more than one, the media side becomes a swipeable carousel (prev/next +
   *  dots + a "2/6" counter) instead of a single static image — a carousel post previously
   *  only ever showed its cover slide here, with no way to see the rest before publishing. */
  slides?: ContentSlide[] | null
  headerExtra?: ReactNode
  body?: ReactNode
  footer?: ReactNode
  mediaFallback?: ReactNode
  /** Opens straight to this slide instead of always slide 1 — e.g. enlarging a specific page
   *  from a smaller inline carousel preview should land on that same page, not jump back to 1. */
  initialSlideIndex?: number
  onClose: () => void
  hasPrev?: boolean
  hasNext?: boolean
  onPrev?: () => void
  onNext?: () => void
}) {
  const [slideIndex, setSlideIndex] = useState(initialSlideIndex ?? 0)
  const hasSlides = Boolean(slides && slides.length > 1)

  // Land back on slide 1 whenever the underlying post actually changes (prev/next between
  // posts) — otherwise a post you view after browsing 4 slides into a previous carousel opens
  // already scrolled in. Compares against the last-seen `img` rather than a "have I run before"
  // boolean: React 18 Strict Mode double-invokes effects in dev (mount → cleanup → mount again,
  // same component instance), which would flip a boolean guard on the harmless second
  // invocation and wrongly reset `initialSlideIndex` back to 0 right after mount. A ref seeded
  // with the first render's `img` is naturally stable across that replay — it only ever fires
  // when `img` genuinely differs from what's stored.
  const lastImg = useRef(img)
  useEffect(() => {
    if (lastImg.current !== img) {
      setSlideIndex(0)
      lastImg.current = img
    }
  }, [img])

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose()
      else if (e.target instanceof HTMLElement && e.target.closest('input, textarea, select')) return
      else if (e.key === 'ArrowLeft' && hasPrev && onPrev) onPrev()
      else if (e.key === 'ArrowRight' && hasNext && onNext) onNext()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [hasPrev, hasNext, onClose, onPrev, onNext])

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-5"
      style={{ background: 'rgba(0,0,0,0.88)' }}
      onClick={onClose}
    >
      <button
        onClick={onClose}
        className="absolute top-5 right-5 h-10 w-10 rounded-full flex items-center justify-center text-white/80 hover:text-white transition-colors"
        style={{ background: 'rgba(255,255,255,0.1)' }}
        aria-label="Close"
      >
        <X size={20} />
      </button>
      {onPrev && hasPrev && (
        <button
          onClick={(e) => { e.stopPropagation(); onPrev() }}
          className="absolute left-5 top-1/2 -translate-y-1/2 h-10 w-10 rounded-full flex items-center justify-center text-white/80 hover:text-white transition-colors"
          style={{ background: 'rgba(255,255,255,0.1)' }}
          aria-label="Previous post"
        >
          <ChevronLeft size={22} />
        </button>
      )}
      {onNext && hasNext && (
        <button
          onClick={(e) => { e.stopPropagation(); onNext() }}
          className="absolute right-5 top-1/2 -translate-y-1/2 h-10 w-10 rounded-full flex items-center justify-center text-white/80 hover:text-white transition-colors"
          style={{ background: 'rgba(255,255,255,0.1)' }}
          aria-label="Next post"
        >
          <ChevronRight size={22} />
        </button>
      )}

      <div
        className="flex flex-col md:flex-row w-full max-w-4xl max-h-[85vh] rounded-xl overflow-hidden"
        style={{ background: 'var(--bg-card)', border: '1px solid var(--border-subtle)' }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Media side */}
        <div className="flex-1 min-w-0 flex items-center justify-center relative" style={{ background: '#000' }}>
          {hasSlides ? (
            <>
              <img src={slides![slideIndex].url} alt={slides![slideIndex].title || `Slide ${slideIndex + 1}`} className="max-h-[45vh] md:max-h-[85vh] w-full object-contain" />
              <button
                onClick={() => setSlideIndex((i) => (i - 1 + slides!.length) % slides!.length)}
                className="absolute left-3 top-1/2 -translate-y-1/2 h-8 w-8 rounded-full flex items-center justify-center text-white"
                style={{ background: 'rgba(0,0,0,0.55)' }}
                aria-label="Previous slide"
              >
                <ChevronLeft size={16} />
              </button>
              <button
                onClick={() => setSlideIndex((i) => (i + 1) % slides!.length)}
                className="absolute right-3 top-1/2 -translate-y-1/2 h-8 w-8 rounded-full flex items-center justify-center text-white"
                style={{ background: 'rgba(0,0,0,0.55)' }}
                aria-label="Next slide"
              >
                <ChevronRight size={16} />
              </button>
              <div className="absolute top-3 right-3 text-white text-[11px] font-semibold px-2 py-0.5 rounded-full" style={{ background: 'rgba(0,0,0,0.6)' }}>
                {slideIndex + 1}/{slides!.length}
              </div>
              <div className="absolute bottom-3 left-1/2 -translate-x-1/2 flex gap-1.5">
                {slides!.map((_, i) => (
                  <button
                    key={i}
                    onClick={() => setSlideIndex(i)}
                    className="h-1.5 rounded-full transition-all"
                    style={{ width: i === slideIndex ? 16 : 6, background: i === slideIndex ? 'var(--accent-green)' : 'rgba(255,255,255,0.5)' }}
                    aria-label={`Slide ${i + 1}`}
                  />
                ))}
              </div>
            </>
          ) : img && isPdfUrl(img) ? (
            // Only the cover (page 1) renders here — there's no per-page slide array for a
            // scheduled/ready item, just the raw PDF url — so "open full PDF" stays available
            // for anyone who wants every page, same as the raw-file link this replaced.
            <div className="relative w-full flex justify-center">
              <PdfCoverThumb url={img} />
              <a
                href={img}
                target="_blank"
                rel="noreferrer"
                className="absolute bottom-3 right-3 text-white text-[11px] font-semibold px-2.5 py-1 rounded-full flex items-center gap-1"
                style={{ background: 'rgba(0,0,0,0.6)' }}
              >
                <ExternalLink size={11} /> Open full PDF
              </a>
            </div>
          ) : img && isVideoUrl(img) ? (
            <video src={img} controls preload="metadata" className="max-h-[45vh] md:max-h-[85vh] w-full object-contain" />
          ) : img ? (
            <img src={img} alt="" className="max-h-[45vh] md:max-h-[85vh] w-full object-contain" />
          ) : (
            mediaFallback ?? <div className="text-white/60 text-sm p-10 text-center max-w-xs">No image</div>
          )}
        </div>

        {/* Account / caption / actions panel */}
        <div className="w-full md:w-[340px] shrink-0 flex flex-col min-h-0" style={{ borderTop: '1px solid var(--border-subtle)' }}>
          <div className="flex items-center gap-2.5 px-4 py-3.5 shrink-0" style={{ borderBottom: '1px solid var(--border-subtle)' }}>
            <div className="h-8 w-8 rounded-full shrink-0" style={{ background: 'var(--accent-green)' }} />
            <div className="text-sm font-semibold">scalepods</div>
            <div className="ml-auto flex items-center gap-1.5">
              <PlatformBadge platform={platform} size="sm" />
              {headerExtra}
            </div>
          </div>
          <div className="flex-1 overflow-y-auto px-4 py-3.5 max-h-[220px] md:max-h-none space-y-3">
            {(caption || (hashtags && hashtags.length > 0)) && (
              <p className="text-sm leading-relaxed whitespace-pre-wrap">
                <span className="font-semibold mr-1.5">scalepods</span>
                {caption && <CaptionText text={caption} />}
                {hashtags && hashtags.length > 0 && (
                  <>
                    {caption ? ' ' : null}
                    {hashtags.map((h, i) => (
                      <span key={i} style={{ color: 'var(--accent-blue)' }}>
                        #{h.replace(/^#/, '')}{i < hashtags.length - 1 ? ' ' : ''}
                      </span>
                    ))}
                  </>
                )}
              </p>
            )}
            {body}
          </div>
          {footer && (
            <div className="px-4 py-3.5 space-y-2.5 shrink-0" style={{ borderTop: '1px solid var(--border-subtle)' }}>
              {footer}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  )
}

// Footer actions for a "Ready to publish" preview (an approved content_item with no
// scheduled_posts row yet) — Post now / Schedule, same real pipeline call Publishing has always
// used. Shared with Calendar so a not-yet-scheduled item sitting on a day cell can be scheduled
// right there instead of only from Publishing.
export function ReadyPreviewActions({ item, onDone }: { item: ContentItem; onDone: () => void }) {
  const [busy, setBusy] = useState<'now' | 'schedule' | 'delete' | null>(null)
  const toast = useToast()
  // Keyed by item so stepping to another draft never carries the choice over.
  const [picked, setPicked] = useState<{ itemId: string; account: string } | null>(null)
  const needsAccount = item.platform === 'linkedin' && !isConnectedLinkedinAccount(item.metadata?.linkedin_account)
  const account = picked?.itemId === item.id ? picked.account : ''
  const waitingForAccount = needsAccount && !account
  // Buffer (the ScalePods Page route) has no PDF post type.
  const accountChoices = LINKEDIN_ACCOUNTS.filter((a) => a.value !== 'company_page' || item.content_type !== 'linkedin_pdf')

  async function onPostNow() {
    // Call out an existing target date explicitly — "Post now" sits right next to Schedule and
    // publishing immediately silently throws that target away, which testing ran into.
    const at = item.metadata?.scheduled_at
    const pending = at && new Date(at).getTime() > Date.now()
      ? `\n\nThis post is scheduled for ${new Date(at).toLocaleString()} — posting now publishes it immediately instead and cancels that.`
      : ''
    const as = linkedinAccountName(item.platform, needsAccount ? account : item.metadata?.linkedin_account)
    if (!window.confirm(`Post "${item.title}" live to ${item.platform}${as ? ` (${as})` : ''} right now? This is public and cannot be undone.${pending}`)) return
    setBusy('now')
    try {
      if (needsAccount) await saveLinkedinAccount(item.id, account)
      await triggerPublish(item.id, true)
      toast.info('Publishing… this can take a few seconds.')
      onDone()
    } catch (err) {
      toast.error(toastMessage(err, 'Could not publish this post'))
    } finally {
      setBusy(null)
    }
  }

  async function onSchedule() {
    setBusy('schedule')
    try {
      if (needsAccount) await saveLinkedinAccount(item.id, account)
      await triggerPublish(item.id, false)
      toast.success('Scheduling… the post will appear under Scheduled shortly.')
      onDone()
    } catch (err) {
      toast.error(toastMessage(err, 'Could not schedule this post'))
    } finally {
      setBusy(null)
    }
  }

  // Deletes outright rather than reverting to an earlier status — unlike an already-scheduled
  // post (where Cancel means "stop it firing, keep the content"), there's nothing downstream
  // depending on this one yet, so "remove it from Ready to publish" and "delete it" are the
  // same action here.
  async function onDelete() {
    if (!window.confirm(`Delete "${item.title || 'this post'}"? This removes it permanently — it will no longer appear in Ready to publish.`)) return
    setBusy('delete')
    try {
      await deleteContentItem(item.id)
      toast.success('Post deleted')
      onDone()
    } catch (err) {
      toast.error(toastMessage(err, 'Could not delete this post'))
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="space-y-2 w-full">
      {/* Written by the publish failure handler when an Instagram "Post now" is rejected. */}
      {item.platform === 'instagram' && item.error_message?.startsWith('Publish failed:') && (
        <div className="text-terracotta text-xs">{item.error_message}</div>
      )}
      {needsAccount && (
        <select
          className="input !py-1.5 text-xs w-full"
          value={account}
          onChange={(e) => setPicked({ itemId: item.id, account: e.target.value })}
          aria-label="LinkedIn account to post as"
        >
          <option value="">Choose a LinkedIn account first</option>
          {accountChoices.map((a) => (
            <option key={a.value} value={a.value}>{a.label}</option>
          ))}
        </select>
      )}
      <div className="flex gap-2">
        <Button className="flex-1 justify-center !py-2 text-xs" loading={busy === 'now'} onClick={onPostNow} disabled={!PUBLISHING_ENABLED || waitingForAccount}>
          <Send size={13} /> Post now
        </Button>
        <Button variant="ghost" className="flex-1 justify-center !py-2 text-xs" loading={busy === 'schedule'} onClick={onSchedule} disabled={!PUBLISHING_ENABLED || waitingForAccount}>
          <Clock size={13} /> Schedule
        </Button>
      </div>
      <Button
        variant="ghost"
        className="w-full justify-center !py-2 text-xs"
        style={{ color: 'var(--accent-orange)' }}
        loading={busy === 'delete'}
        onClick={onDelete}
      >
        <Trash2 size={13} /> Delete post
      </Button>
    </div>
  )
}

// Comment-to-DM (+ optional follow-gate) editor for an already-scheduled/published post — the
// composer's own version of these fields (CreatePostModal.tsx) only ever runs once at creation
// time; this is the same set of fields, editable afterward, since a mistyped keyword or a
// stale/dead link shouldn't mean waiting for the next post. Draws its own Save/Cancel rather
// than using PostPreviewModal's separate `footer` slot, since it needs the whole "is this valid"
// check to gate one button right next to the fields it's validating.
function CommentAutomationEditor({
  contentItemId, profileId, initial, onSaved, onCancel,
}: {
  contentItemId: string
  profileId: string
  initial: CommentAutomation | null | undefined
  onSaved: () => void
  onCancel: () => void
}) {
  const toast = useToast()
  const [enabled, setEnabled] = useState(Boolean(initial?.enabled))
  const [keyword, setKeyword] = useState(initial?.keyword ?? '')
  const [message, setMessage] = useState(initial?.message ?? '')
  const [assetUrl, setAssetUrl] = useState(initial?.asset_url ?? '')
  const [gateEnabled, setGateEnabled] = useState(Boolean(initial?.follow_gate?.enabled))
  const [gateMessage, setGateMessage] = useState(
    initial?.follow_gate?.follow_message ?? "Hey! 👋 Follow our account first, then tap \"I've followed\" and I'll send you the link."
  )
  const [gateButtonText, setGateButtonText] = useState(initial?.follow_gate?.button_text ?? "I've followed")
  const [gateNotFollowing, setGateNotFollowing] = useState(
    initial?.follow_gate?.not_following_message ?? "It looks like you haven't followed yet. Please follow us and then tap the button again."
  )
  const [publicReplyEnabled, setPublicReplyEnabled] = useState(Boolean(initial?.public_reply?.enabled))
  const [publicReplyMessage, setPublicReplyMessage] = useState(initial?.public_reply?.message ?? 'Sent! ✅ Check your DMs 📩')
  const [saving, setSaving] = useState(false)

  const valid = !enabled || Boolean(
    keyword.trim() && message.trim()
    && (!gateEnabled || (gateMessage.trim() && gateButtonText.trim() && gateNotFollowing.trim()))
    && (!publicReplyEnabled || publicReplyMessage.trim())
  )

  async function onSave() {
    if (!valid) return
    setSaving(true)
    try {
      const automation: CommentAutomation | null = enabled
        ? {
            enabled: true,
            keyword: keyword.trim(),
            message: message.trim(),
            ...(assetUrl.trim() ? { asset_url: assetUrl.trim() } : {}),
            ...(gateEnabled
              ? { follow_gate: { enabled: true, follow_message: gateMessage.trim(), button_text: gateButtonText.trim(), not_following_message: gateNotFollowing.trim() } }
              : {}),
            ...(publicReplyEnabled ? { public_reply: { enabled: true, message: publicReplyMessage.trim() } } : {}),
          }
        : null
      await saveCommentAutomation(contentItemId, automation)
      toast.success('Comment automation saved')
      onSaved()
    } catch (err) {
      toast.error(toastMessage(err, 'Could not save comment automation'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="space-y-3 w-full">
      <label className="flex items-center gap-2 cursor-pointer">
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
        <span className="label !mb-0">Auto-DM people who comment a keyword</span>
      </label>
      {enabled && (
        <div className="p-3 rounded-lg space-y-3" style={{ background: 'var(--fill-tertiary)', border: '1px solid var(--border-subtle)' }}>
          <div>
            <label className="label">Trigger keyword</label>
            <input className="input mt-1.5" value={keyword} onChange={(e) => setKeyword(e.target.value)} placeholder="SALES" />
          </div>
          <div>
            <label className="label">DM to send{gateEnabled ? ' (after they follow)' : ''}</label>
            <textarea className="input mt-1.5" rows={3} value={message} onChange={(e) => setMessage(e.target.value)} />
          </div>
          <div>
            <label className="label">Link or file (optional)</label>
            <input className="input mt-1.5" value={assetUrl} onChange={(e) => setAssetUrl(e.target.value)} placeholder="https://scalepods.co/guide.pdf" />
            <div className="mt-2">
              <AssetUploader pathPrefix={`manual/${profileId}`} accept="application/pdf,image/*" label="Upload a file instead" onUploaded={(url) => setAssetUrl(url)} />
            </div>
          </div>
          <div className="pt-1" style={{ borderTop: '1px solid var(--border-subtle)' }}>
            <label className="flex items-center gap-2 cursor-pointer mt-3">
              <input type="checkbox" checked={gateEnabled} onChange={(e) => setGateEnabled(e.target.checked)} />
              <span className="label !mb-0">Require them to follow us before sending the link</span>
            </label>
            {gateEnabled && (
              <div className="mt-2 space-y-3">
                <div>
                  <label className="label">Follow request message</label>
                  <textarea className="input mt-1.5" rows={2} value={gateMessage} onChange={(e) => setGateMessage(e.target.value)} />
                </div>
                <div>
                  <label className="label">Button text</label>
                  <input className="input mt-1.5" value={gateButtonText} onChange={(e) => setGateButtonText(e.target.value)} />
                </div>
                <div>
                  <label className="label">If they haven't followed yet</label>
                  <textarea className="input mt-1.5" rows={2} value={gateNotFollowing} onChange={(e) => setGateNotFollowing(e.target.value)} />
                </div>
              </div>
            )}
          </div>

          <div className="pt-1" style={{ borderTop: '1px solid var(--border-subtle)' }}>
            <label className="flex items-center gap-2 cursor-pointer mt-3">
              <input type="checkbox" checked={publicReplyEnabled} onChange={(e) => setPublicReplyEnabled(e.target.checked)} />
              <span className="label !mb-0">Also reply on the comment publicly</span>
            </label>
            {publicReplyEnabled && (
              <div className="mt-2">
                <label className="label">Public reply</label>
                <textarea className="input mt-1.5" rows={2} value={publicReplyMessage} onChange={(e) => setPublicReplyMessage(e.target.value)} />
              </div>
            )}
          </div>

          {!valid && <p className="text-[var(--accent-orange)] text-xs">Fill in the required fields above, or switch this off.</p>}
        </div>
      )}
      <div className="flex gap-2">
        <Button className="flex-1 justify-center !py-2 text-xs" loading={saving} disabled={!valid} onClick={onSave}>
          <Check size={13} /> Save
        </Button>
        <Button variant="ghost" className="flex-1 justify-center !py-2 text-xs" disabled={saving} onClick={onCancel}>
          <X size={13} /> Cancel
        </Button>
      </div>
    </div>
  )
}

// Full preview + Edit/Cancel for a scheduled_posts-backed item — shared by Publishing's "Recent
// activity" and Calendar's post chips, so editing/cancelling a schedule behaves identically
// everywhere it can be reached from. Owns its own `editing` state, so it has to be a real
// component instantiated only while a post is selected — a plain helper function called
// conditionally would call useState conditionally too, breaking React's Rules of Hooks the
// moment the modal opens/closes.
export function ActivityPreviewModal({
  post, onClose, onChanged, hasPrev, hasNext, onPrev, onNext,
}: {
  post: ScheduledPost
  onClose: () => void
  onChanged: () => void
  hasPrev?: boolean
  hasNext?: boolean
  onPrev?: () => void
  onNext?: () => void
}) {
  const toast = useToast()
  const [editing, setEditing] = useState(false)
  const [editingAutomation, setEditingAutomation] = useState(false)
  const [editingLive, setEditingLive] = useState(false)
  // Admins and the owner only. Reads the previewed role too, so "View as" shows an editor's real screen.
  const { appUser, previewAs } = useAuth()
  const canEditLive = isAdminRole(previewAs?.role ?? appUser?.role)
  const liveBlockReason = editBlockReason(post)
  const [title, setTitle] = useState(post.title ?? '')
  const [body, setBody] = useState(post.caption ?? '')
  const [saving, setSaving] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  // Holds the id of the post being rescheduled, so stepping to another post leaves the mode.
  const [reschedulingId, setReschedulingId] = useState<string | null>(null)
  const [newDate, setNewDate] = useState('')
  const [newTime, setNewTime] = useState('')
  const [moving, setMoving] = useState(false)
  const rescheduling = reschedulingId === post.id && post.status === 'scheduled'

  function startReschedule() {
    const current = post.scheduled_time ? new Date(post.scheduled_time) : null
    const date = current && current.getTime() > Date.now() ? localDateString(current) : ''
    const time = current ? `${String(current.getHours()).padStart(2, '0')}:${String(current.getMinutes()).padStart(2, '0')}` : ''
    setNewDate(date)
    setNewTime(date && availableTimes(date).includes(time) ? time : '')
    setEditingAutomation(false)
    setReschedulingId(post.id)
  }

  async function onReschedule() {
    // Re-checked at save time: a slot can slip into the past while the picker is open.
    if (!newDate || !availableTimes(newDate).includes(newTime)) return toast.error('Pick a date and a time in the future.')
    const at = new Date(`${newDate}T${newTime}`)
    setMoving(true)
    try {
      await rescheduleScheduledPost(post, at, newDate, newTime)
      toast.success(`Rescheduled for ${at.toLocaleString()}`)
      setReschedulingId(null)
      onChanged()
    } catch (err) {
      toast.error(toastMessage(err, 'Could not reschedule this post'))
    } finally {
      setMoving(false)
    }
  }

  function startEdit() {
    setTitle(post.title ?? '')
    setBody(post.caption ?? '')
    setEditingAutomation(false)
    setEditing(true)
  }

  // Instagram only (Meta's comments webhook has no Story equivalent — matches the same
  // restriction the composer applies at creation time), and only when the source content_item
  // is still around to edit (a falsy check here, not `!== 'story'`, since undefined would
  // otherwise read as "not a story" and wrongly allow editing with no real data behind it).
  const canEditAutomation = post.platform === 'instagram' && Boolean(post.content_items) && post.content_items!.content_type !== 'story'

  async function onSave() {
    if (!body.trim()) return toast.error("Caption can't be empty.")
    setSaving(true)
    try {
      await editScheduledPost(post, { title: title.trim() || null, body: body.trim() })
      toast.success('Post updated')
      setEditing(false)
      onChanged()
    } catch (err) {
      toast.error(toastMessage(err, 'Could not save changes'))
    } finally {
      setSaving(false)
    }
  }

  async function onCancelSchedule() {
    if (!window.confirm('Cancel this scheduled post? It will move back to "Ready to publish" instead of firing automatically — nothing is deleted.')) return
    setCancelling(true)
    try {
      await cancelScheduledPost(post)
      toast.success('Schedule cancelled — back in Ready to publish')
      onChanged()
      onClose()
    } catch (err) {
      toast.error(toastMessage(err, 'Could not cancel this schedule'))
      setCancelling(false)
    }
  }

  const meta = postStatusMeta(post)
  const stuck = isStuckPublishing(post)

  return (
    <>
    <PostPreviewModal
      img={post.media_url}
      slides={post.content_items?.metadata?.slides}
      platform={post.platform}
      caption={editing || editingAutomation ? undefined : post.caption || post.title}
      headerExtra={
        <>
          <Badge tone={meta.tone}>{meta.label}</Badge>
          <LinkedInAccountChip platform={post.platform} account={post.content_items?.metadata?.linkedin_account} />
        </>
      }
      body={
        editingAutomation ? (
          <CommentAutomationEditor
            contentItemId={post.content_item_id}
            profileId={post.profile_id}
            initial={post.content_items?.metadata?.comment_automation}
            onSaved={() => { setEditingAutomation(false); onChanged() }}
            onCancel={() => setEditingAutomation(false)}
          />
        ) : editing ? (
          <div className="space-y-2.5 w-full">
            <input
              className="input !py-1.5 text-sm"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Title (optional)"
            />
            <textarea
              className="input text-sm"
              rows={5}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              placeholder="Caption — hashtags can go right in the text"
            />
          </div>
        ) : (
          <>
            <div className="text-muted text-xs">
              {post.published_at
                ? new Date(post.published_at).toLocaleString()
                : post.scheduled_time
                  ? new Date(post.scheduled_time).toLocaleString()
                  : ''}
            </div>
            {post.platform === 'instagram' && (() => {
              // Read-only reminder of the Instagram-only options set in the composer.
              const ig = post.content_items?.metadata?.instagram
              if (!ig) return null
              const tagged = (ig.user_tags?.length ?? 0) + Object.values(ig.slide_user_tags ?? {}).reduce((n, t) => n + t.length, 0)
              if (!ig.ai_generated && !tagged) return null
              return (
                <div className="flex items-center gap-1.5 flex-wrap">
                  {ig.ai_generated && <Badge tone="blue">AI label</Badge>}
                  {tagged > 0 && <Badge tone="grey">{tagged} {tagged === 1 ? 'person' : 'people'} tagged</Badge>}
                </div>
              )
            })()}
            {rescheduling && (
              <div className="space-y-2">
                <div className="label !mb-0">New date and time</div>
                <div className="flex items-center gap-2 flex-wrap">
                  <input
                    type="date"
                    className="input !w-auto !py-1.5 text-xs"
                    value={newDate}
                    min={localDateString()}
                    onChange={(e) => {
                      setNewDate(e.target.value)
                      if (!availableTimes(e.target.value).includes(newTime)) setNewTime('')
                    }}
                    aria-label="New publish date"
                  />
                  <ScheduleTimeSelect value={newTime} date={newDate} onChange={setNewTime} />
                </div>
                <p className="text-muted text-xs">Times are in your timezone ({Intl.DateTimeFormat().resolvedOptions().timeZone}).</p>
              </div>
            )}
            {post.error && <div className="text-terracotta text-xs">{post.error}</div>}
            {stuck && !post.error && (
              <div className="text-terracotta text-xs">
                This has been stuck "publishing" for a while with no result recorded — it likely
                didn't go out. Contact support before assuming it's live.
              </div>
            )}
          </>
        )
      }
      footer={
        editingAutomation ? undefined : editing ? (
          <div className="flex gap-2 w-full">
            <Button className="flex-1 justify-center !py-2 text-xs" loading={saving} onClick={onSave}>
              <Check size={13} /> Save
            </Button>
            <Button variant="ghost" className="flex-1 justify-center !py-2 text-xs" disabled={saving} onClick={() => setEditing(false)}>
              <X size={13} /> Discard
            </Button>
          </div>
        ) : (
          <div className="space-y-2 w-full">
            {rescheduling ? (
              <div className="flex gap-2 w-full">
                <Button className="flex-1 justify-center !py-2 text-xs" loading={moving} disabled={!newDate || !newTime} onClick={onReschedule}>
                  <Check size={13} /> Save new time
                </Button>
                <Button variant="ghost" className="flex-1 justify-center !py-2 text-xs" disabled={moving} onClick={() => setReschedulingId(null)}>
                  <X size={13} /> Back
                </Button>
              </div>
            ) : post.status === 'scheduled' ? (
              <>
              <Button className="w-full justify-center !py-2 text-xs" onClick={startReschedule}>
                <CalendarClock size={13} /> Reschedule
              </Button>
              <div className="flex gap-2 w-full">
                <Button variant="ghost" className="flex-1 justify-center !py-2 text-xs" onClick={startEdit}>
                  <Pencil size={13} /> Edit
                </Button>
                <Button
                  variant="ghost"
                  className="flex-1 justify-center !py-2 text-xs"
                  style={{ color: 'var(--accent-orange)' }}
                  loading={cancelling}
                  onClick={onCancelSchedule}
                >
                  <Ban size={13} /> Cancel schedule
                </Button>
              </div>
              </>
            ) : post.post_url ? (
              <a href={post.post_url} target="_blank" rel="noreferrer" className="btn-primary w-full !py-2 text-xs justify-center">
                View live <ExternalLink size={13} />
              </a>
            ) : null}
            {post.status === 'published' && canEditLive && (
              <div className="space-y-1">
                <Button
                  variant="ghost"
                  className="w-full justify-center !py-2 text-xs"
                  disabled={!!liveBlockReason}
                  title={liveBlockReason ?? undefined}
                  onClick={() => setEditingLive(true)}
                >
                  <Pencil size={13} /> Edit live post
                </Button>
                {liveBlockReason && <div className="text-muted text-[11px] leading-snug">{liveBlockReason}</div>}
              </div>
            )}
            {canEditAutomation && (
              <Button variant="ghost" className="w-full justify-center !py-2 text-xs" onClick={() => setEditingAutomation(true)}>
                <MessageCircle size={13} /> Edit comment automation
              </Button>
            )}
          </div>
        )
      }
      onClose={onClose}
      hasPrev={hasPrev}
      hasNext={hasNext}
      onPrev={onPrev}
      onNext={onNext}
    />
    {editingLive && (
      <EditLivePostModal post={post} onClose={() => setEditingLive(false)} onChanged={onChanged} />
    )}
    </>
  )
}
