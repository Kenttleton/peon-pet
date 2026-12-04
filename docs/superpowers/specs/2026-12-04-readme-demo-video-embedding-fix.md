# README Demo Video Embedding Fix

**Status:** TODO — not started. Diagnosed and a path chosen below; implementation deferred.

**Date:** 2026-12-04

## Problem

`README.md`'s demo `<video>` tag points at a GitHub-attachment URL
(`https://github.com/user-attachments/assets/7fd9a2cb-...`). In the
GitHub-rendered README this shows GitHub's own video player chrome
(filename header, controls, mute/fullscreen icons) but the video never
loads — stuck at `0:00` with no frame, no duration.

## Investigation

- **The tag was initially missing `controls`.** Added it — GitHub's
  sanitizer strips `autoplay`/custom attributes but respects `controls`;
  without it there's no play button at all. This was a real bug but not
  the full story: after fixing it, the player chrome now appears but the
  video still doesn't load data.
- **The asset itself is not broken.** Followed the `user-attachments`
  URL's redirect chain to the signing S3 bucket and fetched the actual
  bytes: 6,397,524 bytes, valid `ISO Media, MP4 Base Media v1`, and
  **SHA-256 identical** to `docs/demo.mp4` (already committed to this
  repo, 24.55s, 952×720, 60fps H.264 + AAC audio — H.264 is GitHub's own
  recommended codec for cross-browser compatibility). So this isn't a
  corrupted or truncated upload.
- **GitHub's own docs** (`docs.github.com`, attaching-files page) confirm:
  10MB size limit on free plans (ours is 6.4MB, fine), supported formats
  `.mp4`/`.mov`/`.webm` (fine), and an explicit caveat: *"it's possible
  that a video you upload to one browser is not viewable on another
  browser."* This is a known flakiness in GitHub's attachment-video
  feature, not something fixable by editing the `<video>` tag's markup.
- **Why a relative path (`docs/demo.mp4`) can't fix this.** Checked the
  actual `content-security-policy` response header on a live
  GitHub-rendered repo page (not just the asset redirect) — same
  `media-src` directive both times:
  ```
  media-src github.com user-images.githubusercontent.com
  secured-user-images.githubusercontent.com
  private-user-images.githubusercontent.com
  github-production-user-asset-6210df.s3.amazonaws.com
  gist.github.com github.githubassets.com
  ```
  `raw.githubusercontent.com` — what a relative repo path resolves to —
  is not in that list. The browser blocks video/audio from it on
  github.com pages regardless of tag markup; this is a CSP restriction,
  not a markdown-sanitization one. Only content hosted on one of those
  specific GitHub-CDN domains can be a `<video src>`, and the only way to
  get arbitrary content onto one of those domains is GitHub's own
  attachment upload flow (drag-and-drop into an issue/PR/README editor).

## Options considered

1. **Re-attach via GitHub's web UI** (drag `docs/demo.mp4` into a
   PR/issue/README comment box to mint a fresh `user-attachments/assets`
   URL). Keeps it as a real video with real controls. Requires a manual
   browser action (not scriptable); the existing attachment may be
   orphaned/stale in some GitHub-internal way even though its raw bytes
   still resolve, so a fresh upload may or may not actually fix it —
   unverified until tried.
2. **Convert to a GIF, committed to the repo, referenced by relative
   path** (`docs/demo.gif`). The CSP's `img-src` directive has a
   `*.githubusercontent.com` wildcard, so a relative-path GIF *does*
   render — GitHub treats it as a plain image. This also matches the
   stated preference for a relative path (so a PR to the upstream repo
   carries a working copy with it, independent of any attachment URL
   tied to a particular fork/account). Tradeoffs: no audio, larger file
   size than the source mp4 for comparable visual quality, and loses
   native video controls (seek bar, pause) — becomes an always-looping
   autoplay image instead.

## Recommendation

Option 2 (GIF, relative path) — it's the only option that's both
self-contained (no dependency on GitHub's attachment lifecycle) and
satisfies the explicit preference for a relative path that survives a
PR to the upstream repo. Needs `ffmpeg` (not currently installed; was
installed and removed again during this investigation) to do the
mp4→gif conversion — a two-pass palette approach
(`palettegen`/`paletteuse`) at a reduced fps/width keeps file size
reasonable versus a naive conversion.

Revisit Option 1 only if the GIF's quality/size tradeoff turns out
unacceptable in practice.
