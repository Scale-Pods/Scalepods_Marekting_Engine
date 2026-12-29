import { supabase, fireWebhook } from './supabase'
import { pushNotification } from './notifications'

// Credit-safety master flags (CLAUDE.md / TRD §11). GENERATION_ENABLED gates the
// text/image FE triggers below. PUBLISHING_ENABLED gates publish webhooks (Step 7).
// Video engines (HeyGen, fal.ai) are NEVER wired to a trigger here — manual n8n only.
export const GENERATION_ENABLED = true
export const PUBLISHING_ENABLED = true
// Video Studio Phase 2 (docs/video-studio-prd.md §0/§8) — separate from GENERATION_ENABLED
// on purpose: this one gates a real per-click Veo spend (~$0.20-$3.20 a shot), not a few cents
// of GPT text. Enabled 2026-09-08 after GEMINI_API_KEY was set on the Railway worker and a real
// end-to-end generation was verified live (a 4s Veo 3.1 Lite clip at 720p, $0.20, correct
// output). The real spend controls are PER_VIDEO_CEILING_USD (a hard $5 cap that disables the
// button) plus a confirmation dialog stating the actual figure — not this flag, which is the
// master off-switch if video generation ever needs to be stopped outright.
export const VIDEO_GENERATION_ENABLED = true

export type ContentType =
  | 'static_image' | 'carousel' | 'ugc_video' | 'motion_graphics' | 'product_video'
  | 'blog' | 'social_caption' | 'linkedin_article' | 'website_content' | 'email' | 'story'
  /** A single PDF posted as a native LinkedIn Document post (swipeable page viewer) — LinkedIn's
   *  actual "PDF carousel" mechanism, and a different API/media type from `carousel` above (which
   *  is LinkedIn/Instagram's multi-*image* carousel). LinkedIn only. */
  | 'linkedin_pdf'

export type ContentStatus =
  | 'pending' | 'generating' | 'ready' | 'in_review' | 'approved' | 'revision'
  | 'failed' | 'published' | 'scheduled' | 'publishing'

/** Image Engine filter — must match exactly (credit safety: never video). */
export const IMAGE_CONTENT_TYPES: ContentType[] = ['static_image', 'carousel', 'social_caption']
export const VIDEO_CONTENT_TYPES: ContentType[] = ['ugc_video', 'motion_graphics', 'product_video']

/**
 * Platforms visible across Publishing/Calendar/etc. Facebook, YouTube, and X are
 * manual-composer-only: active here so a manually created post flows through Publishing/
 * Calendar like any other, but DELIBERATELY NOT in Content Text Engine's (n8n) generation
 * filter — AI content generation only ever targets Instagram/LinkedIn. YouTube specifically
 * only supports Shorts (a real vertical-video upload via the Data API's resumable upload flow)
 * — there's no photo/text post type for it, unlike Facebook. X publishes through Buffer (see
 * docs/x-twitter-buffer-vs-official-api-comparison.md) — Buffer's flat per-channel pricing
 * avoids the official X API's per-post metering entirely, and the channel + n8n credential were
 * already in place from the LinkedIn Buffer branch, so this was a same-day addition once decided.
 */
export const ACTIVE_PLATFORMS = ['instagram', 'linkedin', 'facebook', 'youtube', 'x'] as const

export function isActivePlatform(platform?: string | null): boolean {
  return (ACTIVE_PLATFORMS as readonly string[]).includes((platform || '').toLowerCase())
}

/**
 * Which LinkedIn identity a post goes out as. Values here MUST match the string literals the
 * "LinkedIn Account Router" switch in the ScalePods · Publishing Engine n8n workflow checks
 * for ('hrishikesh' | 'adnan' | 'raunak') — the switch has no fallback branch, so any other
 * value (a stale 'founder2', a typo, etc.) makes the post silently vanish with no error and no
 * publish. Update both together.
 *
 * 'hrishikesh' was removed from this list on 2026-09-06 at the user's request, so it can no
 * longer be *picked*. Deliberately FE-only: the router branch and its LinkedIn credential are
 * both still live in n8n, which is what keeps the two already-published posts that carry that
 * value re-publishable. Two things follow from that, and both are real:
 *   1. n8n still DEFAULTS to this account when a post has no `linkedin_account` in its metadata
 *      (`meta.linkedin_account ? meta.linkedin_account : 'hrishikesh'` in its Build Context
 *      node). Anything that calls createManualItem with linkedinAccount: null — AI Studio's
 *      Send to Review does exactly that — therefore still publishes as Hrishikesh. Removing the
 *      option here does NOT stop that; changing the n8n default is a separate, deliberate edit.
 *   2. Re-adding it here alone is enough to bring the option back; no n8n change needed.
 *
 * "company_page" routes through Buffer as of 2026-09-11 (a 4th LinkedIn Account Router branch in
 * n8n), not native LinkedIn — Community Management API / w_organization_social approval is still
 * pending, so this is the interim path. It converges back into the shared LinkedIn Result node
 * with a Buffer-shaped platform_post_id (prefixed 'buffer:', not a real LinkedIn URN, so
 * Analytics Collector can't pull real engagement for these yet) and throws instead of publishing
 * for linkedin_pdf content (Buffer has no native Document/PDF post type). It's a no-op in
 * practice until the Buffer credential + real channelId are set on that branch in n8n.
 */
export const LINKEDIN_ACCOUNTS: { value: string; label: string }[] = [
  { value: 'adnan', label: "Adnan's LinkedIn Account" },
  { value: 'raunak', label: "Raunak's LinkedIn Account" },
  { value: 'company_page', label: 'ScalePods Page' },
]

/** Short name for tiles and preview headers, so two copies of one post on different accounts can be
 *  told apart. Null when the post isn't LinkedIn or carries no account. */
export function linkedinAccountName(platform: string, account: string | undefined): string | null {
  if (platform !== 'linkedin' || !account) return null
  if (account === 'company_page') return 'Page'
  return account.charAt(0).toUpperCase() + account.slice(1)
}

export interface ContentSlide {
  idx: number
  title: string
  caption: string
  url: string
}

export interface ContentItemMetadata {
  hashtags?: string[]
  cta?: string
  keywords?: string[]
  seo_notes?: string
  hook?: string
  pillar?: string
  slides?: ContentSlide[]
  branded?: boolean
  /** 24h "HH:mm", local to whoever composed the post — kept for display alongside
   *  scheduled_date (a DATE column with no time component). Not used for the actual firing:
   *  see scheduled_at, which is the unambiguous instant. */
  scheduled_time?: string
  /**
   * Absolute target instant as a UTC ISO string, computed in the browser where the composer's
   * timezone is actually known. n8n has no idea what timezone the user is in, so it must never
   * reconstruct this from scheduled_date + scheduled_time (doing so treated IST wall-clock as
   * UTC and scheduled posts 5.5h late). This is what the Publishing Engine schedules on.
   */
  scheduled_at?: string
  /** Which of LINKEDIN_ACCOUNTS this post goes out as — only meaningful when platform is
   *  linkedin. Read by the Publishing Engine (n8n) to pick the right credential/author URN. */
  linkedin_account?: string
  /** Set when this item was created alongside sibling items on other platforms from one composer
   *  save (cross-posting the same media to e.g. Instagram + LinkedIn at once) — shared by every
   *  item from that one save, purely for UI grouping ("posted together"). Doesn't affect
   *  publishing at all; each item still fans out through its own single-platform pipeline. */
  crosspost_group_id?: string
  /** Per-post comment-to-DM automation. When someone comments `keyword` on this post once it's
   *  live, the n8n Comment-to-DM workflow sends them a single Instagram private reply containing
   *  `message` (and `asset_url` if set). Looked up by matching the incoming comment webhook's
   *  media id against this item's scheduled_posts.platform_post_id, so it only takes effect after
   *  the post actually publishes and Instagram assigns it a real media id. */
  comment_automation?: CommentAutomation
  /** Instagram-only publishing options (AI label + native photo tags). Absent on every older post,
   *  which publishes exactly as before. Read by the n8n Publishing Engine at publish time, so it
   *  survives scheduling. */
  instagram?: InstagramOptions
  /** Set when this row represents a real Instagram post that was published outside Growth OS
   *  (tracked after the fact via Settings -> "Track an existing post", see instagramTracking.ts)
   *  rather than composed and published through this app. Purely a UI marker — the comment
   *  automation lookup itself doesn't care how the row got here. */
  external_post?: boolean
  /** The trend_signals.id this post was built from, when it came from a trend rather than the
   *  calendar — mirrors marketing_strategies.source_signal_id so the source can be credited in
   *  the UI. Written by the AI Studio (studio_jobs carries the same field). */
  source_signal_id?: string
  source_topic?: string
  source_platform?: string
}

/** One native Instagram photo tag (the "Tag people" feature — NOT a caption @mention). `x`/`y` are
 *  0-1 fractions from the image's left/top edge, as Meta's `user_tags` parameter expects. Reels
 *  only allow a username (no position), so x/y are absent there. */
export interface InstagramTag {
  username: string
  x?: number
  y?: number
}

/** Stored under content_items.metadata.instagram; mirrors the parameters of Meta's
 *  POST /{ig-user-id}/media: `is_ai_generated` (never on carousel slides — the engine only sends
 *  it on the carousel as a whole) and `user_tags` (single image / Reel, or per carousel slide). */
export interface InstagramOptions {
  /** Self-disclosure of AI-generated/altered media. Only ever written as `true`. */
  ai_generated?: boolean
  /** Single image (with x/y) or Reel (username only). */
  user_tags?: InstagramTag[]
  /** Carousel only: tags for each slide, keyed by slide index ("0", "1", …). */
  slide_user_tags?: Record<string, InstagramTag[]>
}

/** Instagram-only today. Meta's Private Replies rules constrain this hard: exactly ONE reply per
 *  comment, and only within 7 days of that comment — so the FIRST message (either `message`
 *  directly, or `follow_gate.follow_message` when the gate is on) is always a single fixed private
 *  reply, not a conversation. Everything after that (the follow-gate back-and-forth) happens over
 *  a normal Instagram DM thread once the private reply has opened it, not more private replies. */
export interface CommentAutomation {
  enabled: boolean
  /** Case-insensitive match against the comment text — tolerates a small typo (one missing/extra/
   *  wrong letter, e.g. "Ai Employe" still matches "Ai Employee") via edit-distance matching in
   *  the n8n workflow, not a strict substring check. Someone who took the effort to comment close
   *  to the right word still gets the DM. */
  keyword: string
  /** The DM body sent once someone's cleared the gate (or immediately, if there's no gate) — the
   *  actual "here's your link" message. */
  message: string
  /** Optional link/PDF/document appended to `message` — an uploaded file's public URL or any URL
   *  typed in directly. */
  asset_url?: string
  /** Require the commenter to follow the account before they get `message`/`asset_url`. Verified
   *  via Meta's Instagram Messaging User Profile API (`is_user_follow_business`) — only queryable
   *  once someone is in an active message thread with the account, which the follow-request DM
   *  itself opens. There's no way to check this before that first DM, and no way to check it for
   *  someone who never interacts with the DM at all — Meta doesn't expose follower checks outside
   *  an active messaging relationship. */
  follow_gate?: FollowGate
  /** Also post a public reply on the triggering comment itself, in addition to the private DM —
   *  acknowledges it for anyone else reading the comments, e.g. "Sent! Check your DMs". Sent as
   *  `@{commenter's username} {message}` — the workflow adds the @mention prefix automatically,
   *  don't duplicate it here. Uses instagram_business_manage_comments, already granted for the
   *  private-reply feature itself — confirmed via a real live reply, no extra Meta permission. */
  public_reply?: PublicReply
}

export interface FollowGate {
  enabled: boolean
  /** Sent as the private reply instead of `message` when the gate is on — asks them to follow,
   *  with a quick-reply button attached (see `button_text`). */
  follow_message: string
  /** Quick-reply button title, e.g. "I've followed". Tapping it is what triggers the real
   *  server-side follow check — the tap itself is never trusted as proof. */
  button_text: string
  /** Sent (with the same quick-reply button again, so they can retry) when the follow check comes
   *  back false. */
  not_following_message: string
}

export interface PublicReply {
  enabled: boolean
  message: string
}

export interface ContentItem {
  id: string
  run_id: string
  profile_id: string
  strategy_id: string | null
  calendar_index: number | null
  content_type: ContentType
  status: ContentStatus
  platform: string
  scheduled_date: string | null
  title: string | null
  body: string | null
  media_url: string | null
  thumbnail_url: string | null
  metadata: ContentItemMetadata
  review_notes: string | null
  revision_count: number
  error_message: string | null
  approved_at: string | null
  /** Who a maker handed this piece to for review, who handed it over, and when — all null until
   *  someone uses "Send for review". Unset items are simply in the shared queue. */
  reviewer_id: string | null
  submitted_by: string | null
  sent_for_review_at: string | null
  created_at: string
  updated_at: string
}

export interface ContentRun {
  id: string
  profile_id: string
  strategy_id: string | null
  status: string
  total_items: number
  completed_items: number
  ai_summary: string | null
  created_at: string
  updated_at: string
}

export async function getLatestRun(profileId: string): Promise<ContentRun | null> {
  const { data, error } = await supabase
    .from('content_runs')
    .select('*')
    .eq('profile_id', profileId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) throw error
  return data as ContentRun | null
}

export async function listItemsForRun(runId: string): Promise<ContentItem[]> {
  const { data, error } = await supabase
    .from('content_items')
    .select('*')
    .eq('run_id', runId)
    .order('calendar_index', { ascending: true })
  if (error) throw error
  return data as ContentItem[]
}

/** Fires the Content Text Engine (M6). Auto-chains Image Engine -> Branding Overlay. */
export async function triggerContentGeneration(profileId: string): Promise<void> {
  if (!GENERATION_ENABLED) throw new Error('Content generation is disabled (GENERATION_ENABLED=false)')
  await fireWebhook('sp-content-text', { profileId })
}

/** Fires the Carousel Generator for one item (plans + generates 4 slides). */
export async function triggerCarousel(itemId: string): Promise<void> {
  if (!GENERATION_ENABLED) throw new Error('Content generation is disabled (GENERATION_ENABLED=false)')
  await fireWebhook('sp-carousel', { itemId })
}

/** Every item with a target date, any status — powers Calendar's month grid (planned, ready,
 *  approved, scheduled, published, everything). Publishing's own lists filter by status because
 *  they're each one stage of the pipeline; Calendar is a date view across the whole pipeline. */
export async function listCalendarItems(profileId: string): Promise<ContentItem[]> {
  const { data, error } = await supabase
    .from('content_items')
    .select('*')
    .eq('profile_id', profileId)
    .not('scheduled_date', 'is', null)
    .order('scheduled_date', { ascending: true })
  if (error) throw error
  return data as ContentItem[]
}

/** Items awaiting creative review (M8): ready for the first time, or sent back for revision. */
export async function listReviewItems(profileId: string): Promise<ContentItem[]> {
  const { data, error } = await supabase
    .from('content_items')
    .select('*')
    .eq('profile_id', profileId)
    .in('status', ['ready', 'revision'])
    .order('scheduled_date', { ascending: true })
  if (error) throw error
  return data as ContentItem[]
}

// --- hand-off to a specific reviewer ----------------------------------------

export interface ReviewApprover {
  id: string
  full_name: string
  email: string
  role: string
  avatar_url: string | null
}

export const REVIEW_APPROVERS_KEY = ['review', 'approvers'] as const

/** Everyone who can actually approve here (owner/admin, or review = full). A definer function
 *  rather than a table read: a maker can't see other people's permission rows. */
export async function listReviewApprovers(): Promise<ReviewApprover[]> {
  const { data, error } = await supabase.rpc('list_review_approvers')
  if (error) throw new Error(error.message)
  return (data ?? []) as ReviewApprover[]
}

/**
 * The maker's hand-off: names one reviewer for this piece and tells them. A piece that was sent
 * back goes back to 'ready' (the maker fixed it and is resubmitting); anything else keeps its
 * status. The reviewer gets a bell notification, plus an email unless they have turned that off.
 * The notification is fire-and-forget: failing to ping must never undo the hand-off itself.
 */
export async function sendForReview(
  item: Pick<ContentItem, 'id' | 'title' | 'profile_id' | 'status'>,
  reviewer: ReviewApprover,
  me: { id: string; full_name: string },
): Promise<void> {
  const patch: Record<string, unknown> = {
    reviewer_id: reviewer.id,
    submitted_by: me.id,
    sent_for_review_at: new Date().toISOString(),
  }
  if (item.status === 'revision') patch.status = 'ready'
  const { error } = await supabase.from('content_items').update(patch).eq('id', item.id)
  if (error) throw error
  const label = item.title || 'a post'
  await pushNotification({
    userId: reviewer.id,
    profileId: item.profile_id,
    type: 'review-requested',
    title: `Ready for your review: ${label}`,
    body: `${me.full_name} sent you "${label}" in Creative Review`,
    itemId: item.id,
    link: '/review',
  }).catch(() => {})
}

// --- attachments (files and live links the maker shares with the reviewer) ----

export interface ContentItemAttachment {
  id: string
  item_id: string
  author_id: string | null
  kind: 'file' | 'url'
  url: string
  file_name: string | null
  created_at: string
}

export async function listItemAttachments(itemId: string): Promise<ContentItemAttachment[]> {
  const { data, error } = await supabase
    .from('content_item_attachments').select('*').eq('item_id', itemId).order('created_at', { ascending: false })
  if (error) throw error
  return data as ContentItemAttachment[]
}

/** RLS requires `authorId` to be the caller — there is no attaching on someone else's behalf. */
export async function addItemAttachment(
  itemId: string, authorId: string, kind: 'file' | 'url', url: string, fileName: string | null = null,
): Promise<void> {
  const { error } = await supabase
    .from('content_item_attachments')
    .insert({ item_id: itemId, author_id: authorId, kind, url, file_name: fileName })
  if (error) throw error
}

export async function deleteItemAttachment(id: string): Promise<void> {
  const { error } = await supabase.from('content_item_attachments').delete().eq('id', id)
  if (error) throw error
}

export async function approveItem(id: string): Promise<void> {
  const { data, error } = await supabase
    .from('content_items')
    .update({ status: 'approved', approved_at: new Date().toISOString() })
    .eq('id', id)
    .select('profile_id,title')
    .single()
  if (error) throw error
  await fireWebhook('sp-notify', { type: 'approved', itemId: id }).catch(() => {})
  // In-app bell for the rest of the team. Fire-and-forget for the same reason the webhook is:
  // failing to record a notification must never fail the approval itself.
  await pushNotification({
    profileId: data?.profile_id,
    type: 'approved',
    title: 'Post approved',
    body: data?.title ?? null,
    itemId: id,
    link: '/publishing',
  }).catch(() => {})
}

export async function approveAllItems(ids: string[]): Promise<void> {
  const { data, error } = await supabase
    .from('content_items')
    .update({ status: 'approved', approved_at: new Date().toISOString() })
    .in('id', ids)
    .select('profile_id')
  if (error) throw error
  await pushNotification({
    profileId: data?.[0]?.profile_id,
    type: 'approved',
    title: `${ids.length} post${ids.length === 1 ? '' : 's'} approved`,
    body: 'Ready to publish.',
    link: '/publishing',
  }).catch(() => {})
}

export async function sendBackItem(id: string, notes: string): Promise<void> {
  const { data, error } = await supabase
    .from('content_items')
    .update({ status: 'revision', review_notes: notes })
    .eq('id', id)
    .select('profile_id,title')
    .single()
  if (error) throw error
  await fireWebhook('sp-notify', { type: 'revision', itemId: id }).catch(() => {})
  await pushNotification({
    profileId: data?.profile_id,
    type: 'revision',
    title: 'Post sent back for revision',
    body: notes || data?.title || null,
    itemId: id,
    link: '/review',
  }).catch(() => {})
}

/** Replaces an item's creative (upload / Canva / Figma / MediaEditor export). */
export async function replaceItemMedia(id: string, mediaUrl: string): Promise<void> {
  const { data: existing, error: fetchErr } = await supabase.from('content_items').select('metadata').eq('id', id).single()
  if (fetchErr) throw fetchErr
  const metadata = { ...(existing?.metadata ?? {}), branded: true }
  const { error } = await supabase.from('content_items').update({ media_url: mediaUrl, metadata }).eq('id', id)
  if (error) throw error
}

/**
 * Permanently removes an approved-but-not-yet-scheduled item — Publishing/Calendar's "Ready to
 * publish" Cancel/Delete action. There's no scheduled_posts row to worry about here (it hasn't
 * been scheduled yet); an already-scheduled post's Cancel goes through publishing.ts's
 * cancelScheduledPost instead, which reverts to 'approved' rather than deleting outright.
 */
export async function deleteContentItem(id: string): Promise<void> {
  const { error } = await supabase.from('content_items').delete().eq('id', id)
  if (error) throw error
}

/**
 * Direct manual edit of a content item's text (title/body/hashtags/CTA) — no AI involved, unlike
 * reviseWithAi below. Used by Publishing's "Edit" action on an already-scheduled post: the
 * Publishing Engine re-fetches this row fresh at actual publish time (Build Context), so an
 * edit made here reaches the real post even after scheduling. The caller (lib/publishing.ts's
 * editScheduledPost) is responsible for also updating scheduled_posts' own cached caption/title
 * so the Publishing UI doesn't show stale text in the meantime.
 */
export async function updateContentItemText(id: string, patch: {
  title?: string | null
  body?: string
  hashtags?: string[]
  cta?: string
}): Promise<ContentItem> {
  const { data: existing, error: fetchErr } = await supabase.from('content_items').select('metadata').eq('id', id).single()
  if (fetchErr) throw fetchErr
  const metadata = { ...(existing?.metadata ?? {}) }
  if (patch.hashtags !== undefined) metadata.hashtags = patch.hashtags
  if (patch.cta !== undefined) metadata.cta = patch.cta
  const { data, error } = await supabase
    .from('content_items')
    .update({
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.body !== undefined ? { body: patch.body } : {}),
      metadata,
    })
    .eq('id', id)
    .select()
    .single()
  if (error) throw error
  return data as ContentItem
}

/** Fires the Content Revision workflow (M8 "Revise with AI") — regenerates copy for one item. */
export async function reviseWithAi(itemId: string, notes: string): Promise<void> {
  if (!GENERATION_ENABLED) throw new Error('Content generation is disabled (GENERATION_ENABLED=false)')
  await fireWebhook('sp-content-revise', { itemId, notes })
}

/**
 * Hand-authored post from the "Create post" composer (Content Factory / Creative Review).
 * Inserted directly as `approved` — there's no AI draft to review, the user already finished
 * it in the composer — so it lands straight in Publishing's "Ready to publish" list and flows
 * through the exact same real Post now / Schedule pipeline as an AI-generated item.
 */
export async function createManualItem(input: {
  profileId: string
  platform: string
  contentType: 'static_image' | 'social_caption' | 'carousel' | 'story' | 'ugc_video' | 'linkedin_pdf' | 'motion_graphics' | 'product_video'
  title: string | null
  body: string
  mediaUrl: string | null
  /** Full slide set for a carousel post (LinkedIn multi-image gallery — see the Publishing
   *  Engine's carousel branch). Only written to metadata when there's more than one — a single
   *  slide is just `mediaUrl`, same as any other image post. */
  slides: ContentSlide[]
  hashtags: string[]
  cta: string
  scheduledDate: string | null
  scheduledTime: string | null
  scheduledAt: string | null
  linkedinAccount: string | null
  /** Facebook video only: 'reel' posts through /video_reels, 'video' through /videos. Written to
   *  metadata.facebook_video_kind; the Publishing Engine treats a missing value as 'reel'. */
  facebookVideoKind?: 'reel' | 'video' | null
  /** Set when this item was created alongside sibling items on other platforms from one composer
   *  save (cross-posting the same media to e.g. Instagram + LinkedIn at once) — lets the UI show
   *  "posted together" and group them, without changing how any single item publishes. Omitted
   *  entirely for a normal single-platform post. */
  crosspostGroupId?: string | null
  /** Per-post comment-to-DM automation (Instagram only). Only written when actually enabled, so a
   *  normal post's metadata looks exactly as it always has. */
  commentAutomation?: CommentAutomation | null
  /** Instagram-only AI label + photo tags. Only written when something is actually set, so a
   *  normal post's metadata looks exactly as it always has. */
  instagram?: InstagramOptions | null
  /** Override for callers that DO have a draft needing human review before it's publishable —
   *  currently AI Studio, whose GPT-written copy + generated image should land in Creative
   *  Review like any other AI draft, not skip straight to "approved." Defaults to 'approved'
   *  (the original composer behavior: the user already finished the post by hand, nothing to
   *  review). `approved_at` is only set when the status actually is 'approved'. */
  status?: 'ready' | 'approved'
}): Promise<ContentItem> {
  const status = input.status ?? 'approved'
  const { data, error } = await supabase
    .from('content_items')
    .insert({
      run_id: null,
      profile_id: input.profileId,
      strategy_id: null,
      calendar_index: null,
      content_type: input.contentType,
      status,
      approved_at: status === 'approved' ? new Date().toISOString() : null,
      platform: input.platform,
      scheduled_date: input.scheduledDate,
      title: input.title,
      body: input.body,
      media_url: input.mediaUrl,
      metadata: {
        hashtags: input.hashtags,
        ...(input.cta ? { cta: input.cta } : {}),
        ...(input.scheduledTime ? { scheduled_time: input.scheduledTime } : {}),
        ...(input.scheduledAt ? { scheduled_at: input.scheduledAt } : {}),
        ...(input.linkedinAccount ? { linkedin_account: input.linkedinAccount } : {}),
        ...(input.slides.length > 1 ? { slides: input.slides } : {}),
        ...(input.facebookVideoKind ? { facebook_video_kind: input.facebookVideoKind } : {}),
        ...(input.crosspostGroupId ? { crosspost_group_id: input.crosspostGroupId } : {}),
        ...(input.commentAutomation?.enabled ? { comment_automation: input.commentAutomation } : {}),
        ...(input.instagram && Object.keys(input.instagram).length ? { instagram: input.instagram } : {}),
      },
    })
    .select()
    .single()
  if (error) throw error
  return data as ContentItem
}

/** Every content item (composer-created or tracked-via-URL) with comment-to-DM currently
 *  enabled — powers the "Comment automations" list in Settings so there's one place to see
 *  and manage every keyword/post pair, not just the one you're actively composing. */
export async function listCommentAutomations(profileId: string): Promise<ContentItem[]> {
  const { data, error } = await supabase
    .from('content_items')
    .select('*')
    .eq('profile_id', profileId)
    .eq('platform', 'instagram')
    .eq('metadata->comment_automation->>enabled', 'true')
    .order('created_at', { ascending: false })
  if (error) throw error
  return data as ContentItem[]
}

/** Turns a post's comment automation on/off without touching its keyword/message/asset_url —
 *  used by the disable toggle in Settings' automations list. Re-enabling later keeps whatever
 *  was configured before. */
export async function setCommentAutomationEnabled(itemId: string, enabled: boolean): Promise<void> {
  const { data: existing, error: fetchErr } = await supabase.from('content_items').select('metadata').eq('id', itemId).single()
  if (fetchErr) throw fetchErr
  const metadata = { ...(existing?.metadata ?? {}) }
  if (!metadata.comment_automation) return
  metadata.comment_automation = { ...metadata.comment_automation, enabled }
  const { error } = await supabase.from('content_items').update({ metadata }).eq('id', itemId)
  if (error) throw error
}
