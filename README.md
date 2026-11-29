# Project Keeper for ChatGPT

Review all loaded chats against your chosen rules, then delete only explicitly selected matches. Pinned chats and chats in Projects or custom GPTs are excluded by default.

**Version 1.6.0 removes the ten-chat deletion cap and typed confirmation.** Select any number of eligible chats, review the summary, and click **Delete selected chats** once. The extension processes your whole selection in order. Request spacing is reduced from ten seconds to one second, the extra pause between chats is removed, and there is no extension-imposed hourly request quota.

The complete-inventory scan from v1.5 remains: every loaded chat is classified, with no per-chat detail request during scanning and no unchecked backlog. Current details are checked for each selected chat before deletion.

## Your rules

| Setting | Default | Meaning |
| --- | --- | --- |
| Keep pinned chats | Checked | Pinned chats are excluded. Missing required pin evidence cannot establish eligibility. |
| Keep chats in Projects / custom GPTs | Checked | Indexed or associated chats are excluded. Missing required association evidence cannot establish eligibility. |
| Last active more than… | 30 days | Choices: 1, 2, 3, 4, 15, 30, 60, 90, 180, or 365 days. |
| Include archived chats | Off | Archived history is outside the scan unless enabled. |

The Project checkbox also covers custom GPT associations because the supported website metadata does not consistently distinguish them. Explicitly unchecking a keep rule allows that category to be considered under the remaining rules. Nothing is selected automatically.

Rules and the age cutoff are frozen into each review. Changing controls applies to a new scan; it cannot change the review or its confirmation. Search and the additional before-date filter only narrow displayed rows.

## What a completed scan means

1. The extension finishes the available Project and history lists, including pagination and conflict checks.
2. Every loaded chat is classified from the inventory metadata against the selected rules.
3. A final identity check succeeds.
4. The interface reports **Scan complete — all N loaded chats classified** and lists every eligible result.

A completed scan has zero Pending rows. It cannot stop at ten matches or at a deletion-reserve checkpoint and call itself complete. If inventory loading or final account verification pauses, the scan remains visibly incomplete and cannot authorize deletion.

History totals are advisory. If ChatGPT returns changing counts or overlapping pages, the review says that it covers the chats found and that some chats may be absent. Malformed pages, repeated pagination, and explicit missing-conversation signals stop the scan. “All loaded chats” does not assert that an undocumented website endpoint returned every chat in the account.

## Understanding the results

| Result | Meaning | Selectable? |
| --- | --- | --- |
| **Eligible** | The loaded history and Project data establish a match for the saved rules. Current details are checked before deletion. | Yes, including all eligible chats in one selection. |
| **Excluded** | A rule excludes the chat, such as a pin, Project association, recent activity, or archived scope. | No. |
| **Couldn’t classify** | Required list information is missing, invalid, or conflicting. The row explains why eligibility could not be established. | No. |

Eligible is a review classification, not a claim that a separate conversation-detail request has already happened. The extension fetches current details only for chats selected for deletion. A selected chat is kept if those details no longer match the rules or cannot be verified. Missing pin or Project evidence is never silently changed to unpinned or outside a Project while its exclusion is enabled.

## Update an installed copy

1. Stop any running cleanup and close old Project Keeper review tabs.
2. Extract the new ZIP.
3. Copy the **contents** of its `chatgpt-project-keeper` folder into the folder originally loaded, replacing the old files. Avoid an extra nested folder.
4. Open `chrome://extensions`, find Project Keeper, and click **Reload**. Enable Developer mode if needed.
5. **Refresh the original ChatGPT tab**, then reopen the extension from its toolbar icon on that tab.
6. Verify **v1.6.0** in the review page. The page and injected controller must both be current.

Refreshing discards the previous tab’s in-memory review. Updating in place removes the obsolete local hourly budget. A cooldown previously recorded after an actual HTTP 429 is retained: old versions did not save enough information to separate the server's deadline from their own fallback. New 429 responses use the deadline rules below. This unpacked extension does not update through the Chrome Web Store.

If the old folder is unavailable, remove the old copy and use Load unpacked with the new folder. Keep only one copy enabled. Removing the extension does not delete chats, but it removes extension-owned settings and request history.

## First installation

1. Extract the ZIP and keep the `chatgpt-project-keeper` folder in a permanent location.
2. Open `chrome://extensions` in desktop Chrome and enable **Developer mode**.
3. Click **Load unpacked** and select the folder directly containing `manifest.json`.
4. Open a signed-in `https://chatgpt.com` tab in the intended account/workspace.
5. Click the Project Keeper toolbar icon while that ChatGPT tab is active.

There are no npm dependencies, API keys, subscriptions, build steps, or external servers. Desktop Chrome 120 or later is required.

## Scan and delete

1. Choose your rules and click **Scan chats**.
2. Wait for the complete inventory review. All matching loaded chats appear under Eligible; the scan does not stop after ten.
3. Select the eligible chats you want, or use **Select all visible** with your chosen filters. Click **Review deletion**, inspect the summary, then click **Delete selected chats**. There is no count cap and nothing to type.
4. The extension refreshes Project membership once at the start when required, then verifies identity, fetches current details, and reapplies the saved rules for each selected chat. It processes the whole selection sequentially until finished or stopped.
5. If you selected only part of the eligible list, choose **Review remaining chats** after completion to reopen the saved results. This refreshes identity without scanning the account lists again.
6. If a ready review expires after 30 minutes, use **Refresh review**, then select and confirm again.

Each refreshed review has a new identifier and clears the previous selection. The age cutoff and rules stay fixed for that inventory. Start a new scan when you want to reload the account lists or change rules.

Keep the original ChatGPT tab open while working. Closing or refreshing it discards the in-memory review. Closing the review page sends a best-effort cancellation. A scan never starts deletion automatically; one click on **Delete selected chats** authorizes processing the complete selection.

## Age means last activity

Age is measured from last activity, not just creation. One day is 24 hours. The cutoff is captured when the scan starts using the device clock; a chat exactly at the cutoff is excluded.

A valid creation timestamp can add protective evidence of recent activity, but creation alone cannot establish inactivity. Last-activity times support epoch seconds, epoch milliseconds, and ISO timestamps with explicit timezones. Invalid or ambiguous values do not establish eligibility.

## Deletion speed and server limits

Requests run sequentially, with at least one second between request permissions across the extension. There is no local hourly quota, artificial request-budget countdown, fixed ten-chat batch, or additional sleep between chats. A slower network response naturally adds to the duration; the extension does not run parallel deletions.

Each selected chat normally needs three requests: current session identity, current conversation metadata, and deletion. The imposed spacing therefore contributes about three seconds per chat in a longer run, compared with roughly thirty seconds in v1.5. Initial account and Project checks add setup time. This is a pacing comparison, not a measured completion-time promise. Session checks remain because switching between personal users may leave the workspace cookie unchanged.

The full scan uses account, Project-list, and history-list requests. It does **not** fetch the details of each conversation. There is no per-chat scan quota or deletion allowance to reserve.

**ChatGPT limited requests** means an actual HTTP 429 or its saved cooldown. For new 429 responses, a valid future `Retry-After` deadline is honored without adding an hour. If the response has no usable deadline, the extension saves a one-minute fallback pause. The fallback is a local delay before a manual retry, not a claim that ChatGPT resets its limit after one minute. A longer existing cooldown is preserved. These timestamps survive tab and extension reloads.

A scan paused before completion stays incomplete. Keep the original tab open and use **Resume scan** after the deadline to continue the same inventory operation. The countdown sends no website requests and never resumes automatically. An unfinished scan cannot provide a deletion approval.

When a completed review already exists, a request wait does not disable local selection or opening the confirmation summary. Sending a deletion or refreshing identity still requires the wait to end. After a long wait, refresh the review if it expired.

A failed, canceled, or uncertain deletion run requires a fresh scan before another deletion. Confirmed results remain visible. No submitted mutation is automatically retried.

If normal ChatGPT messaging is restricted, stop Project Keeper, disable it at `chrome://extensions`, and refresh or close the original ChatGPT tab. Follow ChatGPT’s own instructions. If messaging remains restricted with the extension disabled, contact [OpenAI Support](https://help.openai.com/en/articles/6614161-how-can-i-contact-support). The extension uses undocumented website endpoints; pacing cannot guarantee that ChatGPT accepts automated requests.

## Protection and confirmation

- Pin and Project/GPT exclusions start checked. Only explicit false values in a valid frozen policy disable them.
- Unknown required list metadata cannot make a chat eligible. Positive pin/Project observations from overlapping history remain protective; conflicts cannot silently authorize deletion.
- Every selected deletion still requires a fresh same-ID detail response and full rule classification against the original history metadata. An inventory match alone cannot authorize a PATCH.
- Complete inventory, final account verification, a current review, and exact eligible selected IDs are required. The ordinary **Delete selected chats** button authorizes that selection; there is no typed phrase.
- Review approval is single-use and expires after 30 minutes before starting. A running selection does not stop or require reconfirmation when that timer passes.
- Selecting all eligible chats is supported. Only the explicitly selected IDs are submitted for deletion. A browser operation lock prevents simultaneous runs across the extension’s tabs.
- The detail check and deletion are separate requests. Do not pin, move, continue, or reorganize selected chats while deletion is running. Stop first if you need to make changes.

Deletion is permanent. A review export is not a conversation backup and cannot restore chats. The extension does not target saved memories, files, Project files, or Library items.

## Diagnostics and privacy

**Copy diagnostics** reads the local review only. It includes version, completion state, rule flags, aggregate counts, and allowlisted reason categories. It excludes account details, titles, IDs, URLs, message bodies, raw reasons, and raw activity messages, and makes no ChatGPT request.

**Export review** creates a private local JSON file containing account labels/email/IDs, chat titles/IDs, timestamps, classifications, and outcomes. Keep it out of a public source repository. Tokens and message bodies are never exported.

Permissions are `activeTab`, `scripting`, and `storage`. Website access is granted when you click the toolbar icon on ChatGPT. There are no persistent host permissions, always-on content scripts, analytics, advertisements, remote scripts, or third-party services. Session credentials and review data stay in isolated memory. Extension storage contains only traffic bookkeeping. The adapter extracts metadata from conversation responses; message bodies are not forwarded to the review page.

## Troubleshooting

| Problem | Action |
| --- | --- |
| Exactly ten Eligible and a “Not checked” backlog | That is an older scan workflow. Update files, reload the extension, refresh ChatGPT, verify v1.6.0, and run the complete scan. |
| Scan pauses before completion | Keep the original tab open and resume after the displayed wait. The extension must finish inventory/account verification before it can approve deletion. |
| Couldn’t classify | Read the specific missing/conflicting metadata reason. Copy diagnostics from the existing review; repeated scans may not resolve an unsupported response shape. |
| Can select only ten, or asked to type DELETE | Old code is still loaded. Update the extension files, reload it, refresh the original ChatGPT tab, close old reviews, and verify v1.6.0. |
| Countdown after updating | The old local hourly budget is removed. A previously saved HTTP 429 cooldown remains until its saved deadline. |
| Review expired | Choose Refresh review, then select and confirm again. |
| A selected chat was kept | Its fresh details no longer matched, could not be verified, or it entered a protected category. See its reason and Activity. |
| Wrong account or workspace | Open the intended workspace, refresh ChatGPT, and start a new scan. |
| Uncertain deletion outcome | No retry is made. Inspect ChatGPT and start a fresh scan before further deletion. |
| Chrome cannot find the manifest | Extract the ZIP and select the folder directly containing manifest.json. |

## Source, preview, and tests

Open `app.html?demo=1` locally for a synthetic preview. It cannot connect to an account or delete anything. Source and mocked regression tests are included. With Node.js 20 or later, run `npm test` from the extension folder.

Acceptance tests use a complete inventory with 167 matching rows plus pinned and Project fixtures. They require all 167 matches to be eligible after one scan, zero Pending, zero per-conversation scan GETs, selection and deletion of all 167 in one operation without a typed phrase, and fresh checks before each deletion. Virtual-clock integration runs exceed the old 120-request quota without a local-budget stop and check the new pacing. Tests also cover pagination, rules, actual server limits, saved-state migration, cancellation, and uncertain mutations. Live authenticated compatibility has not been verified.

## Technical references

- [OpenAI: Deleting and archiving chats](https://help.openai.com/en/articles/8809935-deleting-and-archiving-chats-in-chatgpt)
- [OpenAI: Projects in ChatGPT](https://help.openai.com/en/articles/10169521-projects-in-chatgpt)
- [Chrome: Load and reload an unpacked extension](https://developer.chrome.com/docs/extensions/get-started/tutorial/hello-world)
- [Chrome: activeTab permission](https://developer.chrome.com/docs/extensions/develop/concepts/activeTab)
- [Chrome: Content-script network requests](https://developer.chrome.com/docs/extensions/develop/concepts/network-requests)

Firsthand third-party implementation evidence used for undocumented endpoint shapes; these are not OpenAI API contracts:

- [ChatGPT Exporter website adapter](https://github.com/pionxzh/chatgpt-exporter/blob/master/src/api.ts)
- [Project response research](https://github.com/brianjlacy/export-chatgpt/blob/main/_docs/PROJECTS_FILES_RESEARCH.md)
- [ChatGPT History Manager](https://github.com/aykutkardas/ChatGPT-History-Manager)
- [Conversation-schema analysis](https://github.com/eamonma/chatgpt-etl/blob/main/spec.md)

Version 1.6.0 · Updated November 28, 2026.
