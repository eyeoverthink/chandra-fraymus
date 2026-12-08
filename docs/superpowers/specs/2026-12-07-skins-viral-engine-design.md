# Skins and the Viral Engine: design

*2026-12-07. The owner (Vaughn) chose the approach. This doc is for a builder to plan from.*

## 1. Intent: what this is and why

A free Chrome extension turns language models into **skins**: step-by-step mini-apps that run on a timeline, with
**judge gates** between steps and a signed record of every decision. The first skin, and the reason strangers will
install it, is the **Viral Engine**. It watches for trends **before they peak**, makes a hook, a caption and a
9:16 video for each trend that matters, judges them, and **auto-posts when the trend's viral score reaches the
owner's threshold**.

Why now: creators want to be first on a trend, and nobody ships "be first, safely" as a product. Google Opal, Gems,
GPTs and Claude Skills chain prompts, but none of them combines judge gates that actually stop bad output, a
portable format that runs on any model, and signed receipts. The owner wants to hold the format and real usage
numbers before larger players ship the same idea, and to be able to pitch it (including to Google) from strength.

## 2. Goals, non-goals, anti-goals

**Goals (MVP)**
1. The **`.skin` format** (v1): a timeline project file with inputs, beats, tracks, judges, failure routes and
   connectors. It is open and versioned, and the same file runs on Chandra or, in lite mode, inside the extension.
2. **Chandra runs the Viral Engine skin** around the clock: Watch → Score → Make → Judge → Post, as described
   below.
3. **The Chrome side panel is the cockpit:** the trend radar, the drafts with their scores, the post log with
   receipts, triggers, the threshold, per-platform switches and a kill switch. It can also install and edit skins.
4. **Auto-posting** to **YouTube Shorts, Bluesky and Instagram (business account)**, through official APIs only.
5. **Lite mode** for strangers without Chandra: the panel runs a skin's text steps on Chrome's built-in model
   (Prompt API / Gemini Nano) or the user's own free Gemini API key. It produces drafts only: no video, no
   auto-post.
6. Every passed judge produces a **signed keyframe**: an SVA-ER/1 receipt from `@eyeoverthink/sva-gate`, chained
   in Chandra's receipt chain.

**Non-goals (MVP)**
- A hosted multi-user service. That is approach C later; the engine code is written so it can move to the VPS.
- TikTok and X (TikTok needs app review; X's API is paid). The format and connectors leave room for them.
- A skin marketplace or store. Skins import and export as files and links only.
- Colab as a required part. It is an optional GPU rail (§6.4), built after the MVP proves itself.

**Anti-goals (failure even if it "works")**
- Automating or scraping `gemini.google.com`, X, TikTok or Instagram web pages. Only official APIs and open feeds
  are used.
- Posting on tragedy, health, elections or breaking crime, or posting anything a judge failed.
- Posting so fast that platforms flag the account as spam.
- Social login tokens leaving the owner's PC, or showing up in logs, receipts or model prompts.

## 3. Constraints

- **Chandra's posting policy changes.** `server/distribution/shared.js` is explicitly draft-only ("the person posts
  from their own window"). Auto-posting is a new capability behind its own approvals: per-platform OAuth connection
  done by the owner, a per-platform enable switch, and admin scope for every posting route.
- **The engine is always on, so it lives in Chandra** (Node 26, `server/`), not in the extension. MV3 service
  workers are suspended.
- **Security model already in place:**
  - token scopes (`server/mcp/auth.js`, with posting routes listed in `ADMIN_API_ROUTES`);
  - the loopback operator secret;
  - taint and approval rules (`server/fleet/tool-select.js`);
  - egress labels;
  - PHI/PII sealing (`server/privacy/`);
  - `safe-fetch.js` for every outbound fetch.

  All new code uses these and adds no parallel ones.
- **Media:** `server/media/commercial.js` (fit, three shapes, cut-downs, captions), `release.js`, the end-card
  overlap check, and loudness at −14 LUFS / ≤ −1 dBTP. The Make step reuses these.
- **Receipts:** `server/fleet/receipts.js` (sva-gate SVA-ER/1, chained, anchored). Keyframes are receipts of a new
  kind.
- **Models:** the Chandra model pool (`server/intelligence/model-pool.js`: qwen3:14b on home, local Ollama).
  The extension lite mode uses Chrome's built-in model or a user Gemini key.
- **Extension:** the existing `extension/` is MV3 (popup, content script, background WebSocket to Chandra, pairing
  key). The side panel is added to it (`chrome.sidePanel`).

## 4. Approaches considered

| Approach | What it is | Trade-off | Verdict |
|---|---|---|---|
| **A** | Chandra is the always-on engine; the extension is the cockpit; lite mode for strangers; Colab is an optional GPU rail | Full power needs the owner's PC on; strangers get lite until there is a hosted version | **Chosen by the owner** |
| B | Everything inside the extension | MV3 suspends background work, misses trends, can't render video, holds social tokens in the browser | Rejected: breaks "be first" |
| C | Hosted service on the VPS for strangers | Scales; but holds strangers' social tokens, server cost, earlier platform review | Later: A's engine is written to move here |

## 5. The `.skin` format (v1)

A skin is one JSON file (`*.skin.json`). The model it targets: **beats** across time, **tracks** for parallel
roles, **judge gates** that mint **keyframes**, and **takes** forked from the last keyframe on failure.

```jsonc
{
  "skin": "1",                                   // format version
  "id": "io.eyeoverthink.skin.viral-engine",
  "name": "Viral Engine", "version": "1.0.0", "author": "Vaughn Scott",
  "description": "Spot rising trends early, make hook+caption+9:16 video, judge, auto-post above threshold.",
  "inputs": {                                    // the form the cockpit renders; values are stored per install
    "niche":      { "type": "text", "required": true },
    "triggers":   { "type": "list", "item": { "kind": "keyword|account|competitor|subreddit|feed", "value": "text" } },
    "threshold":  { "type": "number", "min": 0, "max": 100, "default": 80 },
    "platforms":  { "type": "multi", "values": ["youtube_shorts", "bluesky", "instagram"], "default": [] },
    "voice":      { "type": "text", "default": "plain, upbeat, no clickbait" }
  },
  "tracks": [
    { "id": "radar",   "runtime": "chandra" },           // runtime ∈ chandra | browser | colab
    { "id": "compute", "runtime": "chandra", "fallback": "colab" },
    { "id": "judge",   "runtime": "chandra" },
    { "id": "publish", "runtime": "chandra" }
  ],
  "beats": [
    { "id": "watch", "track": "radar",   "step": { "use": "radar.scan", "every": "5m" },
      "output": { "schema": "candidate[]" } },
    { "id": "score", "track": "radar",   "step": { "use": "radar.score" }, "output": { "schema": "scored[]" } },
    { "id": "make",  "track": "compute", "step": { "use": "make.trendPack" },            // hook + caption + 9:16
      "output": { "schema": "pack" } },
    { "id": "judge", "track": "judge",
      "gates": [
        { "id": "real",      "kind": "rule",  "use": "judge.corroborated", "min": 2 },
        { "id": "safe",      "kind": "rule",  "use": "judge.blockedCategories" },
        { "id": "original",  "kind": "rule",  "use": "judge.novelty", "min": 0.6 },
        { "id": "on_voice",  "kind": "model", "rubric": "Matches {{inputs.voice}}; no clickbait claims; no facts beyond sources.", "min": 0.8 },
        { "id": "media",     "kind": "rule",  "use": "media.checks" }                  // length, loudness, end card
      ],
      "onFail": { "action": "fork_take", "from": "make", "maxTakes": 2, "inject": "gate.reasons" } },
    { "id": "post",  "track": "publish",
      "when": "score >= inputs.threshold && all_gates_passed && !category_blocked",
      "else": "draft",
      "step": { "use": "publish.post", "platforms": "{{inputs.platforms}}" },
      "limits": { "perPlatformPerDay": 3, "cooldown": "45m" } }
  ],
  "keyframes": { "receipt": "sva-er/1", "on": ["judge.pass", "post.done"] },
  "connectors": { "lite": ["chrome_prompt_api", "gemini_api_key"], "full": ["chandra"] },
  "lite": { "beats": ["score", "make", "judge"], "make": "text_only", "post": "never" }
}
```

Rules of the format:
- **`use` names a capability, not code.** A runtime (Chandra, or the lite runner in the panel) maps it to an
  implementation. Unknown capabilities make the skin refuse to run, with a named error.
- **Gates of `kind: rule` are deterministic and run before `kind: model`.** A model gate never overrides a failed
  rule gate.
- **`onFail.fork_take`** reruns from the named beat, with the failing gates' reasons injected, up to `maxTakes`.
  After that the item becomes a draft marked failed, with reasons.
- **A JSON Schema for v1** lives at `docs/skins/skin-v1.schema.json`. The runtime validates on install and refuses
  invalid files.
- **Skins are data, never code.** They cannot carry scripts. A skin from a link is shown in full and needs the
  owner's OK to install.

## 6. The Viral Engine on Chandra

### 6.1 Watch (radar.scan)
- **Sources, official or open only:**
  - Google Trends (daily and realtime trending searches, via its public endpoints, with a graceful fallback);
  - the Reddit API (rising and new posts in watched subreddits, with OAuth app credentials);
  - the YouTube Data API (search by recency for triggers, plus view velocity on new uploads);
  - the Bluesky firehose or app-view search (open);
  - Hacker News (Algolia API);
  - RSS and news feeds from the owner's list.
- **Every fetch goes through `safe-fetch.js`.** Results are labelled `network:'external'` and marked untrusted, so
  taint rules apply downstream.
- **The interval is 5 minutes by default.** Each source has its own rate limit and backoff. A source that fails is
  skipped and shown as down in the cockpit.
- **Storage:** a new table `radar_signals` holds `source, topic_key, title, url, metrics, seen_at`. Topics are
  normalized and clustered by key phrases (a deterministic n-gram cluster first; a model only to name the cluster).

### 6.2 Score (radar.score), 0–100, deterministic and explainable
Each component is stored, so the cockpit can show why a trend scored what it did:
- **Velocity:** the mentions or views slope over the last 30–60 min, compared with the topic's own baseline.
- **Acceleration:** whether the slope is rising.
- **Spread:** the number of independent sources carrying it.
- **Lead:** whether it is present on early-moving sources (Reddit, Bluesky, HN) and not yet saturated on YouTube.
- **Fit:** match to the niche and triggers.
- **Saturation (penalty):** how many creators have already posted on it.

The weights live in a config object with defaults. The builder tunes them on recorded data (§9).

### 6.3 Make (make.trendPack)
- **Hook:** 3 candidates, then the best is picked by the on-voice judge.
- **Caption:** written to each platform's limits (reuse `PLATFORMS` limits from `distribution/shared.js`).
- **The 9:16 video** uses `commercial.js` with a trend brief, in 15 s or 30 s, plus captions and the end card. Voice
  comes from the existing TTS (the engine order is the owner's setting).
- **Facts come only from the sources that triggered the trend.** The pack carries the source URLs.

### 6.3b Short-form style kit (the owner asked for this: winning short-video styling)
**Defaults** come from current short-form guidance. These are vendor-sourced priors, not proven numbers, and §6.3c
tests them:
- a **hook card on frame 1** (visual text, no logo intro);
- **karaoke captions** that animate word by word, with one highlighted word, in high contrast, placed in the safe
  zone;
- a **new visual beat every 3–5 s** (cut, punch-in zoom, new text or prop);
- a **loop ending** that leads back to the first frame;
- **15–20 s** trend cuts by default (a reported Shorts average view duration of about 16 s), with 30 s optional;
- built to **work on mute**.

The look is **kinetic text plus the flat vector style** (owner agreed), fully original, CPU-rendered.

A **safe-zone guard** (new check in the package checks) fails any frame with text or a face in a blocked band. The
default bands on 1080×1920 are: top 240 px, bottom 420 px, right 170 px, left 65 px. Sources disagree, so these are
configurable per platform and verified against the apps.

### 6.3c Style learning (measured on the owner's own account)
- **Variants:** each pack renders in one of 2–3 style variants, for example caption style, hook card type and cut
  pace. The variant is recorded with the post.
- **Analytics:** read back through official APIs (YouTube Analytics or Data API views and average view duration;
  Bluesky likes, reposts and replies; Instagram Insights). Stored per post. Readings at 1 h, 24 h and 72 h.
- **Choosing a winner:** a simple bandit. The winning variant per niche becomes the default, and losing variants
  still get about 10% exploration. The cockpit shows which style is winning and why.
- **Style scout:** reads **public metadata only** (no downloading anyone's video) of the top Shorts in the niche
  through the YouTube Data API: duration, title and hook phrasing patterns, posting hour. It feeds hook-writing
  examples and the posting-time choice. This falls inside the YouTube quota budget in §8b.

### 6.4 Compute rail: Colab (post-MVP, optional)
Heavy GPU clips (generated footage) can be sent to Colab when the owner enables it. Colab is never the
always-on engine, because runtimes disconnect when idle. **Gemini's claims about a hosted Colab MCP endpoint and the
Colab API must be verified against Google's docs before any work on this rail.**

### 6.5 Judge
- **real:** corroborated by at least 2 independent sources.
- **safe:** a blocked-categories classifier (tragedy, disaster, health/medical, elections/politics, breaking crime,
  minors). It uses rules plus the clinical guardrail's patterns; any hit is a draft only, never a post.
- **original:** novelty against the account's own recent posts and the top existing posts on the trend. Use
  sva-gate `novelWording` and `extractFactualTerms`, and refuse new facts that aren't in the sources.
- **on_voice:** a model rubric through the pool.
- **media:** the existing checks (exact length, −14 LUFS, ≤ −1 dBTP, end-card overlap).
- Each pass mints a **keyframe receipt**. Each failure records its reasons.

### 6.6 Post (publish.post)
- **Connectors:**
  - YouTube Data API `videos.insert` (Shorts: vertical, ≤ 60 s);
  - Bluesky AT Protocol (`com.atproto.repo.uploadBlob` + `createRecord` with a video embed, or a link card if video
    upload isn't available for the account);
  - the Instagram Graph API (Reels publishing, business account).
- **OAuth tokens** are stored with `key-store.js` (DPAPI, owner-only ACL). They are never in the DB in plain text,
  never in logs, receipts or prompts.
- **Auto-post only if** the score is at or above the threshold, every gate passed, the category isn't blocked, the
  platform is enabled, the daily cap isn't reached, the cooldown has passed, and the kill switch is off. **Otherwise
  it becomes a draft** (posted with one tap from the cockpit, through the same connector).
- **Every post mints a receipt** holding the trend, score components, gate verdicts, file hashes, platform, the
  returned post id and the time.
- **Undo:** the cockpit can delete a post through the API within the platform's rules. Deleting needs a confirm.
- **Routes:** `/api/skins/*` and `/api/viral/*`. Posting, connector and threshold changes are admin scope.

## 7. The cockpit (Chrome side panel)

- **Radar:** rising trends with score bars and their components, sources, and the time first seen.
- **Drafts:** each pack with its hook, caption and video player, the judge results, Post now, and Discard.
- **Posted:** a log with receipts (verify button), links, and undo.
- **Settings:**
  - triggers and niche;
  - the threshold slider;
  - a per-platform enable switch and connect;
  - daily caps and cooldown;
  - **the kill switch**, always visible.
- **Skins:** a list of installed skins, plus import (file or link: shows the full JSON and asks for OK), export, and
  a timeline view of the last run (beats, tracks, keyframes, takes).
- **Lite mode** shows when Chandra isn't reachable. It runs a skin's text beats on Chrome's Prompt API or a Gemini
  key the user enters, and stores everything in IndexedDB.
- The panel talks to Chandra over the extension's existing paired connection (the pairing key). Admin actions use
  the operator secret flow.

## 8. What's decided and what's left to the builder

**Decided by the owner:**
- approach A;
- the Viral Engine as the flagship skin;
- all three outputs (hook, caption, video);
- auto-post when the viral score reaches the threshold;
- YouTube Shorts, Bluesky and Instagram;
- the timeline model (beats, tracks, judge keyframes, fork takes);
- sva-gate as the trust layer;
- Colab as a rail, not the engine.

**Proposed in this doc, which the owner can correct:**
- blocked categories always go to drafts;
- daily caps of 3 per platform and a 45-minute cooldown;
- 2-source corroboration;
- a 5-minute radar interval;
- tokens held in `key-store.js`;
- lite mode as drafts only;
- skins as data only.

**Left to the builder:**
- the score weights (tune on recorded data);
- clustering details;
- the exact Bluesky video path;
- panel layout details within the sections above;
- the JSON Schema text.

## 8b. Builder-check answers (settled as design calls; the owner can correct them)

1. **The side panel never holds admin rights.**
   - The extension gets a **run-scope** paired token, stored in `chrome.storage.session` and minted when the owner
     pairs it from Chandra's UI. It can read the radar, drafts and log, discard drafts, and **press the kill
     switch**. The kill switch only reduces risk, so run scope is enough.
   - Admin actions open **Chandra's own page** in a tab, which is same-origin and therefore passes
     `localAdminWriteProblem`. Admin actions are: connect a platform, change the threshold, enable auto-post, and
     "Post now" on a draft.
   - No long-lived admin token ever lives in the browser.
2. **Render budget.** Packs are made only for trends scoring at least `threshold − 15` (the "make" score), at most
   3 per hour, in a queue. The flat renderer is CPU-only, so packs never take the GPU lock; heavy GPU clips (Colab
   rail) are post-MVP.
3. **YouTube quota.** The default is 10,000 units a day, a search costs 100 and an upload about 1,600. So YouTube is
   **not** polled every 5 minutes: it is checked only for the top 10 candidates every 30 minutes, about 4,800 units
   a day, which leaves room for 2–3 uploads. A quota increase is requested later.
   - The Lead and Saturation scores lean on the other sources between YouTube checks.
   - The 72-hour test reports YouTube-confirmed lead time separately.
4. **Lite mode trends.**
   - The panel reads open feeds directly (Hacker News Algolia, Bluesky public search, RSS), using extension host
     permissions, and accepts pasted topics or links.
   - Gates that can't run in lite mode are shown as "not run", never as passed.
   - "3 judged drafts in 60 s" counts only gates that ran.
5. **One outbox.** Auto-posts go through the existing `distribution_runs` outbox, with a new `mode: 'auto'` and
   the trend, score and receipt attached, so drafts and posts appear in one list. `/api/viral/*` holds radar data
   and settings only.

## 8c. Owner decisions from the builder check

- **Platform order:**
  - **Bluesky first** (open, no review needed).
  - **YouTube Shorts uploads as private** until Google's API audit passes. Apply for the audit now.
  - **Instagram after** the Meta app has `instagram_content_publish` and the business account is connected. Apply
    now.
  - Auto-post is enabled per platform only once that platform can post publicly.
- **Public video hosting for Instagram:** the owner's VPS (srv1944678). Chandra uploads the rendered file to a
  short-lived, unguessable URL there; the file is deleted after Instagram fetches it, or after 24 h.
- **Video look:** kinetic text plus the flat vector style, styled by the short-form kit (§6.3b) and tuned by style
  learning (§6.3c).

## 9. How we'll know it works

- **Format:** the schema validates the Viral Engine skin and 3 other sample skins. Invalid skins are refused with
  named errors, and a skin with an unknown capability refuses to run.
- **Radar:** a 72-hour recorded dry run (no posting) on the owner's niche. Report how many trends were caught before
  they peaked on YouTube, how much earlier (median minutes) than the first post by a top creator, and the false
  alarm rate.
- **Make and Judge:** 20 trends end to end, with drafts only. 100% of packs pass the media checks, 0 posts on blocked
  categories, and a hand-rated on-voice score.
- **Post:**
  - a sandbox or private-visibility test post on each platform (YouTube "private", a Bluesky test account,
    Instagram via the test app);
  - receipts verify;
  - the kill switch stops a queued post;
  - caps and cooldown hold under a burst.
- **Security:**
  - posting routes are admin;
  - tokens are never in logs, prompts or receipts (scan test);
  - all fetches go through safe-fetch;
  - taint applies to radar text.
- **Lite mode:** a stranger with no Chandra installs the extension, imports the skin, and gets 3 judged drafts in
  under 60 seconds on Chrome's built-in model.
