import { supabase, fireWebhook } from './supabase'
import { PUBLISHING_ENABLED, updateContentItemText, type CommentAutomation, type ContentItem, type ContentType } from './content'

export interface ScheduledPost {
  id: string
  content_item_id: string
  profile_id: string
  platform: string
  caption: string | null
  media_url: string | null
  title: string | null
  platform_post_id: string | null
  post_url: string | null
  post_type: string | null
  status: string
  scheduled_time: string | null
  published_at: string | null
  error: string | null
  retry_count: number
  ai_best_time: unknown
  created_at: string
  /** Joined from the source content_item (PostgREST embed via content_item_id) purely so
   *  Publishing's "Recent activity" preview can show the full carousel and the current comment
   *  automation — this row's own columns above (media_url/caption/title) stay the source of
   *  truth for what was actually published, this is read-only extra context. Null if the source
   *  content_item was since deleted. */
  content_items?: { content_type: ContentType; metadata: ContentItem['metadata'] } | null
}

export async function listApprovedItems(profileId: string): Promise<ContentItem[]> {
  const { data, error } = await supabase
    .from('content_items')
    .select('*')
    .eq('profile_id', profileId)
    .eq('status', 'approved')
    // Most-recently-approved first, matching every other "recent" grid in the app (AI Studio,
    // Video Studio, Recent activity below) — was scheduled_date ascending, which buried a post
    // approved five minutes ago under everything with an earlier target date.
    .order('created_at', { ascending: false })
  if (error) throw error
  return data as ContentItem[]
}

export async function listScheduledPosts(profileId: string): Promise<ScheduledPost[]> {
  const { data, error } = await supabase
    .from('scheduled_posts')
    .select('*, content_items(content_type, metadata)')
    .eq('profile_id', profileId)
    .order('created_at', { ascending: false })
    .limit(50)
  if (error) throw error
  return data as ScheduledPost[]
}

/**
 * Replaces a post's comment automation wholesale (keyword/message/asset_url/follow_gate) —
 * used by the "Edit comment automation" editor on an already-published or scheduled post, so a
 * mistyped keyword or a broken link doesn't mean waiting for the next post. Pass `null` to turn
 * automation off entirely (clears the key rather than leaving a disabled stub behind).
 */
export async function saveCommentAutomation(contentItemId: string, automation: CommentAutomation | null): Promise<void> {
  const { data: existing, error: fetchErr } = await supabase.from('content_items').select('metadata').eq('id', contentItemId).single()
  if (fetchErr) throw fetchErr
  const metadata = { ...(existing?.metadata ?? {}) }
  if (automation) {
    metadata.comment_automation = automation
  } else {
    delete metadata.comment_automation
  }
  const { error } = await supabase.from('content_items').update({ metadata }).eq('id', contentItemId)
  if (error) throw error
}

/**
 * A 'publishing' row is normally in flight for a few seconds. Past 10 minutes it's either a
 * genuine hung run (the Publishing Engine workflow was deactivated, or died somewhere the error
 * workflow itself couldn't reach) or, before 2026-09-28, the orphaned-row bug — the claimed row
 * was never touched again because the result got logged to a brand-new row instead. Shown as a
 * distinct "stuck" state instead of spinning forever, so it reads as "something needs a look",
 * not as an active in-progress post. Purely a display decision — never writes back to the row.
 */
export function isStuckPublishing(post: Pick<ScheduledPost, 'status' | 'scheduled_time' | 'created_at'>): boolean {
  if (post.status !== 'publishing') return false
  const since = post.scheduled_time ?? post.created_at
  if (!since) return false
  return Date.now() - new Date(since).getTime() > 10 * 60 * 1000
}

/**
 * Moves a still-waiting scheduled post to a new time. The scheduler picks posts by
 * scheduled_posts.scheduled_time, so that column is what actually moves it; the content item's own
 * date fields are kept in step so "Ready to publish" and Calendar agree if it is later cancelled.
 * Only a row that is still 'scheduled' is changed: once the scheduler has claimed it, it is too late.
 */
export async function rescheduleScheduledPost(post: ScheduledPost, at: Date, date: string, time: string): Promise<void> {
  const { data, error } = await supabase
    .from('scheduled_posts')
    .update({ scheduled_time: at.toISOString() })
    .eq('id', post.id)
    .eq('status', 'scheduled')
    .select('id')
  if (error) throw error
  if (!data?.length) throw new Error('This post is already being published, so it can no longer be rescheduled.')
  if (!post.content_item_id) return
  const { data: existing, error: fetchErr } = await supabase.from('content_items').select('metadata').eq('id', post.content_item_id).single()
  if (fetchErr) throw fetchErr
  const { error: itemErr } = await supabase
    .from('content_items')
    .update({ scheduled_date: date, metadata: { ...(existing?.metadata ?? {}), scheduled_at: at.toISOString(), scheduled_time: time } })
    .eq('id', post.content_item_id)
  if (itemErr) throw itemErr
}

/** Records which LinkedIn account a draft goes out as; the Publishing Engine reads it from here. */
export async function saveLinkedinAccount(contentItemId: string, account: string): Promise<void> {
  const { data: existing, error: fetchErr } = await supabase.from('content_items').select('metadata').eq('id', contentItemId).single()
  if (fetchErr) throw fetchErr
  const { error } = await supabase
    .from('content_items')
    .update({ metadata: { ...(existing?.metadata ?? {}), linkedin_account: account } })
    .eq('id', contentItemId)
  if (error) throw error
}

/** Fires the Publishing Engine (M9). scheduleNow=true posts immediately; false uses AI best-time scheduling. */
export async function triggerPublish(itemId: string, scheduleNow: boolean): Promise<void> {
  if (!PUBLISHING_ENABLED) throw new Error('Publishing is disabled (PUBLISHING_ENABLED=false)')
  await fireWebhook('sp-publish', { itemId, scheduleNow })
}

/**
 * Cancels a scheduled post: removes it from the scheduler's queue (deleting the row here is
 * what stops the Publishing Scheduler's "Fetch Due Posts" query from ever picking it up) and
 * returns the underlying content item to 'approved' so it lands back in "Ready to publish" —
 * cancelling means stop the automatic firing, not discard the post. Realtime (queries.ts) picks
 * up both changes immediately, no reload needed.
 */
export async function cancelScheduledPost(post: ScheduledPost): Promise<void> {
  const { error: delErr } = await supabase.from('scheduled_posts').delete().eq('id', post.id)
  if (delErr) throw delErr
  const { data: existing, error: fetchErr } = await supabase
    .from('content_items')
    .select('metadata')
    .eq('id', post.content_item_id)
    .single()
  if (fetchErr) throw fetchErr
  const metadata = { ...(existing?.metadata ?? {}) }
  delete metadata.scheduled_at
  const { error } = await supabase
    .from('content_items')
    .update({ status: 'approved', metadata })
    .eq('id', post.content_item_id)
  if (error) throw error
}

/**
 * Edits the text of an already-scheduled post. One free-text caption field (not a separate
 * hashtags input) — the post may already have hashtags typed inline in its body, and trying to
 * split those back out of existing text to re-populate a separate field is exactly the kind of
 * fragile text-parsing worth avoiding; a real caption editor just lets you edit the whole thing.
 * `metadata.hashtags` is cleared so the Publishing Engine's Build Context doesn't append the
 * OLD structured hashtags on top of whatever's now inline in body, duplicating them on the live
 * post. Updates the source content_item (what the Publishing Engine actually re-reads at the
 * real publish moment — an edit here reaches the live post even after scheduling) and this
 * row's own cached caption/title (what Publishing's own "Recent activity" preview displays), so
 * the two never drift apart.
 */
export async function editScheduledPost(
  post: ScheduledPost,
  patch: { title: string | null; body: string },
): Promise<void> {
  await updateContentItemText(post.content_item_id, { title: patch.title, body: patch.body, hashtags: [] })
  const { error } = await supabase
    .from('scheduled_posts')
    .update({ caption: patch.body, title: patch.title })
    .eq('id', post.id)
  if (error) throw error
}
