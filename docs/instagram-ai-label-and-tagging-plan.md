# Instagram: AI label + Tag People — implementation plan

Status: BUILT and tested on real posts, 2026-12-29. The plan below was written before the build; where it differs, the results here are current.

**What testing showed**
- AI label confirmed on a single image, a carousel (set on the parent only) and a Reel.
- Native tags work on a single image, on carousel slides and on Reels (username only). Reels are included; Stories are not.
- A private or unknown username makes Instagram reject the whole post. Nothing is published.
- Instagram accepts up to 30 tags per image; the composer caps at 20.
- A failed "Post now" stores the reason on the item (`content_items.error_message`); a failed scheduled post shows under "failed".
Scope: extend the existing composer and the existing n8n Publishing Engine. No new publishing tool.

---

## 1. How publishing works today (what we extend)

1. **Composer** — `src/components/CreatePostModal.tsx`. On save it creates one `content_items` row per
   selected platform (`createManualItem` in `src/lib/content.ts`). Platform-specific settings already live in
   that row's `metadata` JSON (`comment_automation`, `linkedin_account`, `facebook_video_kind`, `slides`, …).
   Cross-posts get separate rows, so an Instagram-only option only ever lands on the Instagram row.
2. **Trigger** — `triggerPublish(itemId, scheduleNow)` in `src/lib/publishing.ts` calls webhook `sp-publish`
   with only `{ itemId, scheduleNow }`. The 30-minute Publishing Scheduler does the same for due posts.
3. **Engine** — n8n `ScalePods · Publishing Engine` (`BT0liCZ4RbZDTBjY`). It **re-reads the content item at
   publish time** (`Fetch Item` → `Build Context`), so anything stored in `metadata` automatically survives
   scheduling and edits. Instagram nodes call `https://graph.facebook.com/v22.0/...` with the
   "ScalePods Marketing Engine" Facebook Graph credential (= **Facebook Login** path, Page token).
4. **Instagram container nodes today** (all `POST /{ig_user_id}/media`):
   - `IG Create Media` — single image (`image_url`, `caption`)
   - `IG Create Media (Video)` — Reel (`media_type: REELS`, `video_url`, `caption`, `share_to_feed`)
   - `IG Register Slide` — one call per carousel child (`image_url`, `is_carousel_item: true`)
   - `IG Create Carousel Parent` — `media_type: CAROUSEL`, `children`, `caption`
   - `IG Create Media (Story)` / `(Story Video)` — Stories
   - then wait/poll `status_code` → `IG Publish` (`media_publish`)

## 2. What Meta's official docs say (verified 2026-12-29)

Pages read: Instagram Platform content-publishing guide, the `IG User Media` reference
(`POST /{ig-user-id}/media`), Business Discovery reference + guide, Instagram Platform changelog,
Graph API changelog index. Anything not stated there is marked NOT DOCUMENTED, not assumed.

### AI label — `is_ai_generated`  ✅ officially supported
- Optional boolean on `POST /{ig-user-id}/media`: "self-disclosure of AI usage in the post".
- **Not allowed on carousel children** — docs: setting it there "will result in an error". Set on the carousel *container* only.
- Available on **both** Facebook Login and Instagram Login. Added in the changelog on **2026-06-22**, "applies to all versions" → works on our v22.0.
- No extra permission or account eligibility is stated. Readable back with `GET /{media-id}?fields=is_ai_generated`.
- **NOT DOCUMENTED:** behaviour on Stories (we will not offer it for Stories until tested).

### Tag people — `user_tags`  ✅ officially supported, with gaps
- Array of objects `{ username, x, y }`. `x`/`y` are floats **0.0–1.0** from the left/top edge.
  `x`/`y` are required for images, optional for Stories, and **only apply to images and Stories**.
- Supported on: single image, Reels (username only, no position), image/video Stories, and the image
  container used for carousel **children** (`is_carousel_item`). It is **not** in the carousel *parent* parameter list.
  Per-child tagging is the implied approach but not spelled out → we will prove it with a real test.
- Docs say "public usernames … for any public Instagram users". Business/Creator-only is NOT stated.
- **NOT DOCUMENTED:** maximum number of tags; what happens with an invalid or private username
  (error vs silently ignored); whether tagged people are notified; whether the person must allow tags.
- Caption `@mentions` are a separate feature (the docs say mentioned users are notified on publish; caption limit is 20 @ tags). We leave those alone.

### Finding people ⚠️ limitation
- **There is no official Instagram API to search or autocomplete usernames for tagging.** The composer
  cannot offer an "Instagram-style search box". We will not fake one.
- The closest official tool is **Business Discovery** (`GET /{ig_user_id}?fields=business_discovery.username(<name>)`).
  It only works for **Business/Creator** accounts, only with **Facebook Login** (our path — good), and needs
  `instagram_basic`, `instagram_manage_insights`, `pages_read_engagement`. It cannot confirm personal accounts.
- So the UI will be "type a username → optionally Verify". Verified = real public Business/Creator account
  (shows name + photo). Not verified ≠ wrong; the user may still add it, with a clear note.

### Other facts that matter
- Permissions for publishing (already working): Facebook Login `instagram_basic`, `instagram_content_publish`,
  `pages_read_engagement`. No extra permission is documented for either new parameter.
- Graph **v22.0 stays valid until 2027-05-20** (latest is v27.0). Not blocking, but plan an engine-wide version bump before then.
- Instagram crops images to allowed ratios (4:5 – 1.91:1; carousel children follow the first image's ratio).
  Tag coordinates must be placed on the image **as it will be published**.
- Containers expire after 24h; 100 API posts / 24h (the docs also contain a stray "50" in the carousel
  section — irrelevant to us at our volume).

## 3. Design (minimal disruption)

### Data — no database migration
Stored in the existing `content_items.metadata` JSON, in its own Instagram-only namespace:

```json
"instagram": {
  "ai_generated": true,
  "user_tags": [ { "username": "someone", "x": 0.42, "y": 0.61 } ],
  "slide_user_tags": { "0": [ { "username": "a", "x": 0.3, "y": 0.4 } ], "2": [ ... ] }
}
```
- Missing key = today's behaviour (AI label off, no tags) → **old and already-scheduled posts are untouched.**
- Written only on the Instagram row (same rule `commentAutomation` follows). Other platforms never see it.
- Because the engine re-reads the row at publish time, **scheduled posts keep the settings until they go out.**
- No change to `scheduled_posts`, auth, tokens, or any other platform's branch.

### Frontend (React)
| File | Change |
|---|---|
| `src/lib/content.ts` | Add `InstagramOptions` type to `ContentItemMetadata`; `createManualItem` writes `metadata.instagram` only when set |
| `src/components/CreatePostModal.tsx` | New "Instagram options" block (visible when Instagram is selected, not for PDF): **Add AI label** toggle with the requested description; **Tag people** section. New state + included in the saved composer draft + passed into `createManualItem` for the Instagram row only |
| `src/components/InstagramTagEditor.tsx` (new, small) | Image with draggable pins (normalized 0–1 coordinates), list of tagged users with Remove, "Verify" per username. Carousel: pick the slide, tag per slide |
| `src/components/postPreview.tsx` / `mediaUi.tsx` | Read-only badges "AI label" and "N people tagged" in the post preview/recent activity |
| `src/pages/UserManual.tsx` | Update `/manual` (standing rule) |

Rules built into the UI:
- AI label toggle: shown for feed image, carousel and Reel. **Hidden for Stories** (undocumented). Default **off**.
- Tagging: shown for image and carousel slides. Reels = username-only tags (no pin) — offered only if you approve (see Questions). Stories excluded in v1.
- Tags are cleared/flagged if the image is replaced or re-cropped after tagging (positions would be wrong).
- Tag cap in the UI: starts conservative (proposed 10) because Meta does not document a maximum; raised/lowered after our tests.
- Clear on-screen note: "Tags are not caption @mentions" and "Instagram does not let us search usernames — type the exact handle."

### Backend (n8n only)
1. **Publishing Engine → `Build Context`**: read `meta.instagram` and output `igAiGenerated` (boolean) and `igUserTags` / `igSlideTags`.
2. **Container nodes** (JSON bodies built so a key is **omitted** when empty — default requests stay byte-for-byte the same as today):
   - `IG Create Media` (image): + `is_ai_generated` (only if true), + `user_tags`
   - `IG Create Media (Video)` (Reel): + `is_ai_generated` (only if true), + `user_tags` (username-only) if approved
   - `IG Register Slide` (carousel child): + `user_tags` for that slide, **never** `is_ai_generated`
   - `IG Create Carousel Parent`: + `is_ai_generated` (only if true), no `user_tags`
   - Story nodes: unchanged
3. `IG Split Slides` passes each slide's tags through to `IG Register Slide`.
4. **Failure handling:** if Instagram rejects a container because of tags or the AI label, the post is marked failed
   with Meta's message (not "Bad request"). Default = **fail loudly; never silently drop tags** (your decision, see Questions).
5. **New small workflow** `sp-ig-verify-user` (read-only Business Discovery lookup using the existing Meta credential) so the
   browser can verify a username without ever holding a token. Not a publishing tool.
6. No changes to Facebook, LinkedIn, X, YouTube branches, schedulers, or token handling.

## 4. Build order
1. Re-check the exact `user_tags` request shape with Meta using **container-only** calls (create container, never publish;
   unpublished containers expire in 24h and are never visible). Answers: max tags, invalid/private username behaviour, per-child tagging on carousels, Reel tags.
2. n8n: `Build Context` + container bodies (draft, validate, publish only after step 1 passes).
3. `sp-ig-verify-user` workflow + test.
4. Frontend: types → composer options → tag editor → previews → manual.
5. Typecheck/build, then tests below, then commit/push (Vercel auto-deploys).

## 5. Test plan (maps to your 8 scenarios)
| # | Scenario | How |
|---|---|---|
| 1 | Normal post, no AI label | Existing path; confirm request body has **no** new keys (regression) |
| 2 | AI label on | Real post; verify with `GET /{media}?fields=is_ai_generated` and in the app |
| 3 | Image + 1 tag | Container-only first, then 1 real post |
| 4 | Image + several tags | Container-only (also finds the max / invalid-user behaviour) |
| 5 | Carousel + AI label + tagging | Real test post (proves per-child tags + parent-only AI label) |
| 6 | Scheduled + AI label | Schedule 10 min ahead; check the row still has the flag at publish time |
| 7 | Scheduled + tags | Same |
| 8 | Failures | Invalid username, private account, AI flag on a child (must never be sent), Instagram rejection → readable error |
Plus regression: Facebook/LinkedIn/X/YouTube posts, a previously scheduled IG post, a cross-post.

Instagram's API cannot delete posts, so any real test post has to be deleted by hand in the Instagram app.

## 6. Risks / open items
- Max tags, invalid-username behaviour and tag notifications are undocumented → proven in step 4.1, not assumed.
- Per-child carousel tagging is "implied" by the docs → proven by test 5.
- Meta's `is_ai_generated` is new (June 2026): if a rejection appears on some media type we will report the limitation rather than work around it.
- Business Discovery needs `instagram_manage_insights` on the existing token — to be confirmed with a read-only call before the Verify button is promised.
