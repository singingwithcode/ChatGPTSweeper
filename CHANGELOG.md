# Changelog

## 1.6.0 — November 28, 2026

- Remove the ten-chat selection and deletion cap from the interface, controller, and engine. Process every explicitly selected eligible chat sequentially in one operation.
- Remove the typed DELETE N field and phrase protocol. A normal review summary and Delete selected chats button authorize the selection.
- Reduce shared request start spacing from ten seconds to one second and remove the extra 900 ms pause between chats. Retain fresh per-chat identity and metadata checks, the initial Project refresh, and sequential deletion.
- Remove the extension-imposed 120-request hourly quota and its countdown, capacity forecasts, and budget recovery paths. Migrate saved state by dropping the old local budget while preserving cooldowns recorded after actual HTTP 429 responses.
- For new HTTP 429 responses, honor the server's valid future Retry-After deadline without adding a one-hour minimum. Use a one-minute fallback only when no usable deadline exists. Keep explicit resume and never automatically retry a deletion.
- Preserve complete-inventory scanning, default pin/Project exclusions, all age choices, account binding, cancellation, and unknown-outcome handling.
- Add synthetic regression coverage for selecting and deleting all 167 eligible chats without typing, exceeding the old request quota, one-second pacing, saved-state migration, and server deadlines.

## 1.5.0 — November 28, 2026

- Remove the automatic ten-match scan stop and deletion-reserve scan checkpoints introduced in v1.4.0. A completed scan classifies every loaded chat and leaves no Pending backlog.
- Classify the complete history and Project inventories directly against the saved rules. Scanning no longer requests individual conversation details; all matching inventory rows appear under Eligible.
- Retain the full independent identity, Project, and conversation-detail checks immediately before each selected deletion. A history match cannot authorize a deletion without those fresh checks.
- Require complete lists, classification, and final identity verification before scanComplete and usable approval. An interrupted scan remains incomplete.
- Remove Check more and early-review controls. Keep Refresh review / Review remaining chats for the entire saved review, with ten selections per confirmed deletion batch only.
- Explain Eligible as a match in the loaded inventory, with current details rechecked before deletion. Missing or conflicting required evidence remains unselectable with a reason.
- Test the exact large-list regression: 167 matching inventory rows become 167 eligible rows in one scan, with zero per-chat detail GETs and no unchecked backlog; pinned and Project fixtures remain protected.

## 1.4.0 — November 28, 2026

- Open a ready review after ten additional eligible chats instead of requiring every candidate detail check to finish. Explicit continuations retain the complete queue and can reach every candidate.
- Check remaining request allowance before further details and preserve estimated capacity for fresh Project checks and deletion. Count the observed Project inventory requests to estimate that headroom.
- Forecast enough returning request slots for useful continuation and check capacity before refreshing scan identity, so a stale estimate does not consume a lone newly available slot.
- Add Refresh checked review / Review remaining checked chats as identity-only actions, separate from checking more Pending chats.
- Keep local selection and confirmation review available during a request wait. Actual deletion submission still requires an unexpired review and an ended wait.
- Show early review prominently in the pause panel and distinguish Project Keeper's own allowance from an actual ChatGPT request limit.
- Preserve checked rows and confirmed outcomes after a local budget denial before mutation submission. Discard the old approval and require a new explicit confirmation; submitted or uncertain mutations are never automatically retried.
- Keep the shared request cap, spacing, stored deadlines, defaults, classification rules, and fresh deletion checks. Add budget-accounting integration and UI workflow regressions using synthetic data only.

## 1.3.0 — November 28, 2026

- Remove the ten-candidate review cap. Process the entire candidate queue under the existing request guard, and distinguish Pending checks from metadata errors.
- Replace the ambiguous skipped/unverified presentation with Eligible, Excluded, Pending, and Couldn't check, with specific reasons.
- Add checked-by-default keep-pinned and keep-Project/custom-GPT rule controls. Freeze the actual selected rules into the review and confirmation; a new scan is required to change them.
- Add Review checked chats checkpoints after complete inventory collection and Continue checking from the saved queue. Completed checks are not repeatedly started over.
- Renew remaining reviews after healthy deletion batches without repeating the full inventory. Each deletion batch remains explicitly confirmed, capped at ten selections, and freshly checked.
- Classify conclusive recent activity as an age exclusion before unrelated unknown metadata. Treat optional empty creation timestamps as absent, while still requiring valid last activity.
- Ignore harmless title changes and equivalent validated ID aliases when comparing overlapping history; retain safety-relevant conflicts and sticky pin/Project evidence.
- Add local anonymous diagnostics with aggregate counts and allowlisted reasons, without account/chat identities or new website requests.
- Preserve saved request spacing, rolling budget, cooldowns, manual resume, strict identity/sender boundaries, and no automatic retry of deletions.
- Mark a deletion in flight only immediately before its request is submitted, so Stop can still cancel a deletion waiting for request permission.

## 1.2.0 — November 27, 2026

- Route every request through an extension-wide guard: at least 10 seconds apart, with a maximum of 120 requests in a rolling hour. Persist timestamps and cooldowns across tabs and reloads using the added storage permission.
- Honor HTTP 429 Retry-After headers and impose a local minimum one-hour cooldown. Do not imply that the extension's deadline is ChatGPT's account reset time.
- Pause read-only scans without discarding their current position. Require an explicit Resume scan action after the waiting period; no automatic retry or background resumption.
- Stop deletion batches on limits. Never resume a deletion approval or retry a submitted mutation automatically.
- Rule out recent, pinned, Project-associated, conflicting, and unverified history entries locally before any detail request.
- Limit each review to 10 candidate detail checks and each deletion batch to 10 selected chats. Keep additional candidates unverified for a later review.
- Replace the misleading instruction to wait a few minutes and restart with specific cooldown/account guidance. Document stopping, disabling, and refreshing the host ChatGPT tab if messaging is affected.
- Preserve every age option, default 30 days, pin and Project protection, frozen age cutoff, fresh deletion checks, and the previous history-pagination fixes.

## 1.1.2 — November 27, 2026

- Add 1-, 2-, 3-, 4-, and 15-day minimum inactivity options alongside 30, 60, 90, 180, and 365 days. Keep 30 days selected by default.
- Enforce each option in both the review interface and the deletion engine. A day is 24 hours, and chats exactly at the chosen cutoff remain protected.
- Retain mandatory pin and Project protection at every age, the fixed reviewed cutoff, and fresh checks before each individual deletion.
- Update the installed-version guard and instructions so older review tabs or injected controllers cannot silently use the new settings.
- Clarify that “Please review before continuing” is a generic error heading; its accompanying message identifies the problem.

## 1.1.1 — November 27, 2026

- Fix repeated “Your chat list changed during the scan” failures caused by requiring identical totals across history pages.
- Treat history totals as advisory, including numeric/null/missing values and increases/decreases. A count never proves scan completion.
- Continue offset pagination through short nonempty pages and finish on a valid empty page. Advance offsets by raw page length, including overlapping items.
- Deduplicate overlapping IDs. Preserve positive pin/Project evidence from every observation; keep conflicting entries instead of aborting the whole account scan.
- Merge normal/archive overlaps once, keeping conflicted chats. Keep the latest observed activity metadata.
- Permit one duplicate-only page, but stop on two consecutive nonempty pages with no new IDs to prevent endless pagination.
- Add a neutral coverage note when counts vary or pages overlap. Only reviewed and freshly verified IDs remain eligible for deletion.
- Keep all pin, Project, 30-day inactivity, account, confirmation, and uncertain-outcome protections.

## 1.1.0 — November 27, 2026

- Always preserve pinned conversations. Verify native pin fields in both history and individual chat details. A positive pin flag or timestamp overrides contradictory negative metadata.
- Treat missing or unfamiliar pin metadata as unverified; never assume missing means unpinned.
- Default to chats last active strictly more than 30 days ago. Add 60/90/180/365-day options. Creation date alone cannot establish eligibility.
- Freeze the cutoff when scanning and enforce it in the deletion engine. Recheck activity and pin state immediately before each deletion, along with Project protection.
- Keep chats that become pinned or receive recent activity after the review was created.
- Distinguish pinned and recently active chats in the Protected review. Include the policy and cutoff in confirmation and review exports.
- Display the release version and block scans/deletions if the review page and injected controller versions disagree.
- Include instructions for updating an unpacked installation in place, reloading the extension, and refreshing ChatGPT.
- Preserve v1.0 safeguards: complete inventory, single-use confirmation, account/workspace binding, cancellation, cross-tab coordination, and no retry of uncertain deletions.

## 1.0.0 — November 18, 2026

- Initial release: Project/GPT protection, read-only scan, review/selection, individual deletion, stop controls, and metadata export.
- This version did not include pinned-chat protection or an enforced minimum inactivity age. Its date filter only controlled which rows were shown.
