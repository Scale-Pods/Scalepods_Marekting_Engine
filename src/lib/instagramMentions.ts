/** Instagram counts at most 20 @mentions in a caption and rejects the post beyond that. */
export const MAX_CAPTION_MENTIONS = 20

/** Usernames already @mentioned in a caption. A trailing full stop belongs to the sentence, not the
 *  handle, and "name@domain.com" is an email address, not a mention. */
function mentionedIn(caption: string): string[] {
  return Array.from(caption.matchAll(/(?<![\w.])@([\w.]+)/g), (m) => m[1].replace(/\.+$/, '').toLowerCase())
}

/** Appends "@a @b" for the tagged people the caption doesn't already mention. These are ordinary
 *  caption mentions, in addition to (not instead of) the native photo tags. */
export function captionWithMentions(caption: string, usernames: string[]): string {
  const existing = mentionedIn(caption)
  const missing = [...new Set(usernames)]
    .filter((u) => !existing.includes(u))
    .slice(0, Math.max(0, MAX_CAPTION_MENTIONS - existing.length))
  if (!missing.length) return caption
  const line = missing.map((u) => `@${u}`).join(' ')
  return caption ? `${caption}\n\n${line}` : line
}
