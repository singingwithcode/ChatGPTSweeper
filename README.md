# Project Keeper for ChatGPT

Review chats against the rules you choose, then delete only explicitly selected matches. Pinned chats and chats in Projects or custom GPTs are excluded by default.

**Version 1.4.0 makes checked chats usable before every candidate has been checked.** After loading the complete inventory, the scanner opens a review when ten additional chats qualify, or sooner when it needs to preserve request allowance for deletion. Remaining candidates stay **Pending**. You can delete a reviewed batch, review other already checked chats, or explicitly check more candidates without restarting the inventory.

## Your rules

| Setting | Default | Meaning |
| --- | --- | --- |
| Keep pinned chats | Checked | Pinned chats are excluded. If pin status cannot be verified, the chat cannot be selected. |
| Keep chats in Projects / custom GPTs | Checked | Project-indexed and Project/GPT-associated chats are excluded. Unknown association data cannot count as non-Project. |
| Last active more than… | 30 days | Choices: 1, 2, 3, 4, 15, 30, 60, 90, 180, or 365 days. |
| Include archived chats | Off | Archived history is outside the scan unless enabled. |

The Project checkbox covers custom GPT associations too because the supported website metadata does not consistently distinguish those associations.

Unchecking a keep rule allows that category to be considered under the remaining rules. It does not select anything or delete anything. The review and deletion confirmation display the actual frozen choices. Changes to controls apply to a **new scan**; they cannot alter an existing review or its confirmation.

Search and the additional before-date filter narrow the displayed selection. They never override the scanned rules.

## Understanding the results

| Result | Meaning | Can be selected? |
| --- | --- | --- |
| **Eligible** | The checked data matches all selected rules. | Yes, with explicit confirmation. |
| **Excluded** | A selected rule excludes the chat, such as a pin, Project association, recent activity, or archived scope. The row explains why. | No. |
| **Pending** | An individual check has not finished yet. The scan can continue from this queue. | No. |
| **Couldn't check** | Required metadata is missing, inconsistent, or unavailable. The row explains which check failed. | No. |

The ordinary outcome is Eligible or Excluded. Pending is unfinished work; Couldn't check is an error condition, not an additional user preference. Unknown pin or Project status is never silently treated as unpinned or outside a Project while those exclusions are enabled.

Known recent activity now gives an age exclusion even when unrelated pin/Project metadata is missing. Harmless title changes and equivalent validated ID aliases no longer create history conflicts. An optional null creation date no longer invalidates an otherwise valid last-activity timestamp; an actual last-activity timestamp is still required.

## Update an installed copy

If normal ChatGPT messaging is restricted, first stop Project Keeper, disable it at `chrome://extensions`, and refresh or close the original ChatGPT tab. Keep it disabled while normal account use is affected. Installing an update cannot remove an existing account restriction.

1. Stop any running cleanup and close old Project Keeper review tabs.
2. Extract the new ZIP.
3. Copy the **contents** of its `chatgpt-project-keeper` folder into the folder you originally loaded, replacing the old files. Avoid an extra nested folder.
4. Open `chrome://extensions`, find Project Keeper, and click its circular-arrow **Reload** button. Enable Developer mode if needed.
5. **Refresh the original ChatGPT tab**, then reopen Project Keeper from the extension icon on that tab.
6. Verify **v1.4.0**. The review page and injected controller must both be current.

Updating in place preserves the saved request budget and cooldown. Merely refreshing ChatGPT does not install new files. This unpacked extension does not update through the Chrome Web Store.

If the old installation folder is unavailable, remove the old copy and use Load unpacked with the new folder. Keep only one copy enabled. Removing the extension does not delete chats, but it also removes extension-owned settings and request-limit history.

## First installation

1. Extract the ZIP and keep the `chatgpt-project-keeper` folder in a permanent location.
2. Open `chrome://extensions` in desktop Chrome and enable **Developer mode**.
3. Click **Load unpacked** and select the folder directly containing `manifest.json`.
4. Open a signed-in `https://chatgpt.com` tab in the intended account/workspace.
5. Click the Project Keeper toolbar icon while that ChatGPT tab is active.

There are no npm dependencies, API keys, subscriptions, build steps, or external servers. The extension targets desktop Chrome 120 or later.

## Scan, review, and continue

1. Choose the keep rules, age, and archived scope.
2. Click **Scan chats**. It reads the complete available Project and history inventories, then checks possible candidates individually. Scanning never deletes chats.
3. The extension opens a ready review after finding **ten additional eligible chats**, reaching the end of the queue, or stopping to preserve deletion allowance. You can also choose **Review checked chats now** after inventory collection finishes. You do not need every individual check to finish before deleting checked chats.
4. Select up to **10 eligible chats per deletion batch**. This deletion-batch limit does not cap the number of eligible results or the number of candidates the scan can check.
5. Click **Review deletion**, inspect the account, frozen rules and cutoff, and type the exact phrase such as `DELETE 3`.
6. After a successful batch, use **Review remaining checked chats** if other eligible chats are already checked. This refreshes identity and the review without checking Pending chats. Each batch requires a new selection, confirmation, and fresh deletion checks.
7. Use **Check more chats** when you want to verify more Pending candidates. Each explicit continuation can add up to ten newly eligible chats. It keeps the saved queue and does not replay completed detail checks or the original inventory. This is a review checkpoint, not a permanent ten-candidate cap.
8. If a review is more than 30 minutes old, use **Refresh checked review**. This makes one identity request and creates a new review identifier; it does not check Pending chats or repeat the inventory. Select and confirm again after the refresh.

Each new or refreshed review gets a new identifier and clears the previous selection/confirmation. The age cutoff and keep rules stay fixed for that inventory. A canceled, failed, or uncertain deletion requires a fresh scan. One specific recoverable interruption is a local request-budget denial before a deletion is submitted: checked rows and confirmed results are retained, the old confirmation is discarded, and you can make a new selection after the wait. No deletion is queued or retried automatically.

Use **Stop** to abandon work. Use **Review checked chats now** when you want to retain a usable review and continue later in the same open tab. A waiting period does not disable local selection or opening the deletion summary after a ready review exists; the final deletion submission still requires available requests and a current review.

Keep the original ChatGPT tab and review page open to retain the queue. Closing or refreshing the original tab discards the in-memory inventory and scan progress. Closing the review sends a best-effort cancellation. Request-limit timestamps remain saved.

## Age means last activity

Age is measured from last activity, not just when a chat was created. One day is 24 hours; 15 days is 360 hours. The cutoff is captured once when a new scan starts, using the device clock. A chat exactly at the cutoff is excluded.

A valid creation timestamp can supply additional protective evidence of more recent activity, but creation alone cannot establish inactivity. Last-activity times support epoch seconds, epoch milliseconds, and ISO timestamps with explicit timezones. Ambiguous or invalid supplied values do not establish eligibility.

Before each selected deletion, current details are fetched and the same frozen age and keep rules are applied again. A chat that now violates a selected rule is kept with a specific reason.

## Request pacing and cooldowns

Every request passes through a shared extension request guard: session, account, history, Projects, individual details, and deletion requests. Requests are paced by at least ten seconds between permissions, with at most 120 requests in a rolling hour across the installation. These numbers are Project Keeper's own precautions, not a published ChatGPT quota. A request is not the same as a chat: verifying and deleting one chat uses several requests.

Before another detail check, the extension checks its remaining allowance locally. It estimates the requests needed for a deletion batch from the observed Project inventory size, one initial identity check, three requests per selected chat, and a review-refresh allowance. If checking more would consume that headroom, it opens a review of the checked chats instead. A larger fresh Project inventory can still use more requests than estimated; the shared request guard remains authoritative.

When more checking needs to wait, the extension forecasts when enough request slots return and checks the allowance locally before continuing. It does not spend a newly available request on identity just to discover that no useful checking can follow. Deletions or activity in another extension tab can change the forecast; checking that forecast itself sends no ChatGPT request.

Request timestamps, budget deadlines, and cooldowns are persisted across tabs and reloads. A canceled request can still consume a reservation. Once the hourly budget is exhausted, the local pause lasts until the entire occupied request window clears.

An HTTP 429 records at least a one-hour cooldown, or longer if the server's valid `Retry-After` header requires it. These are local precautions, not published OpenAI allowances or a promised account reset time.

A **Project Keeper request allowance** pause means the extension's own budget was exhausted. It does not establish that ChatGPT returned a limit. A **ChatGPT request limit** means an HTTP 429 or a saved server-limit cooldown. The interface labels these separately. The countdown sends no ChatGPT requests, and elapsed time alone never restarts work.

If inventory collection is complete, choose **Review checked chats now** to open the checked results during either wait. You can select chats locally, but deletion submission and other website requests wait for the displayed deadline. After a long wait, use **Refresh checked review** if the review expired. Use **Resume checking** or **Check more chats** only when you want more candidates checked; those actions are not required to delete already checked chats. If inventory is incomplete, it must finish before any review becomes selectable.

Long pauses can outlast authentication. An expired session, changed account, or incompatible response stops work instead of bypassing verification.

A rate or budget limit during deletion stops the batch and invalidates approval. A local budget denial before submission preserves a review for a fresh selection and confirmation after the wait. A real server limit, failed request, or uncertain submitted mutation is not resumed. If ChatGPT itself reports a restriction, follow its guidance. If messaging remains restricted with the extension disabled, contact [OpenAI Support](https://help.openai.com/en/articles/6614161-how-can-i-contact-support).

The extension depends on undocumented website endpoints. Slower pacing reduces traffic but cannot guarantee ChatGPT accepts automated requests or that an existing restriction clears. Official guidance discusses automated or unusual traffic and activity-related restrictions:
- [ChatGPT error troubleshooting](https://help.openai.com/en/articles/7996703-troubleshooting-chatgpt-error-messages)
- [Activity-related restrictions](https://help.openai.com/en/articles/10471992-why-am-i-receiving-a-suspicious-activity-alert)

## Protection and confirmation

- Keep-pinned and keep-Project/GPT rules start checked. Only explicit false values in a valid frozen scan policy disable the corresponding rule.
- When pin protection is enabled, a positive pin indicator in either supported observation excludes the chat. Negative evidence still requires the recognized native pin fields; missing fields never count as unpinned.
- When Project protection is enabled, indexed membership or a recognized association excludes the chat. Both history and details must establish non-association before eligibility.
- Positive protection observed in overlapping history is retained. Safety-relevant conflicts remain errors; harmless titles and equivalent validated ID aliases do not.
- Complete inventories are required before a selectable review checkpoint. Changing totals are advisory; malformed pages, repeated pagination, and explicit missing-conversation signals still stop inventory collection.
- Each confirmed batch rechecks the account/workspace, Project protection, and current chat metadata before individual deletions.
- A review's deletion approval expires after 30 minutes. It is single-use, bound to its identifier, rules, account, and selected IDs. Continuing or renewing creates a new review and requires another explicit confirmation.
- The extension never uses a Delete all chats operation, cross-origin request route, parallel deletion worker, or automatic next batch.
- A browser operation lock prevents simultaneous runs across this extension's ChatGPT tabs.
- The metadata check and deletion request are separate operations. Do not pin, move, continue, or reorganize affected chats while a deletion batch runs. Stop first if you need to make changes.

Deletion is permanent. The review export is not a conversation backup and cannot restore chats. Saved memories, files, Project files, and Library items are not targeted by the extension.

## Diagnostics without another scan

**Copy diagnostics** uses the existing local review. It includes application/engine version, scan state, selected rule flags, aggregate counts, and allowlisted reason categories. It does not include account information, chat titles, IDs, URLs, contents, raw reasons, or raw activity messages, and it makes no ChatGPT request.

Use that summary to distinguish Pending work from a metadata compatibility problem. If a required response format is unsupported, the adapter needs evidence of the missing check; making unknown rows eligible would defeat the selected rule.

**Export review** is different: it is a user-requested local JSON export containing conversation titles/IDs, account labels, classifications, and outcomes. Treat it as private. Message bodies and access tokens are never exported.

## Privacy and permissions

Permissions are `activeTab`, `scripting`, and `storage`. Website access is granted only when the toolbar icon is clicked on ChatGPT. There are no persistent host permissions, always-on content scripts, analytics, advertisements, remote scripts, or third-party services.

The existing signed-in session is used locally. Credentials remain in isolated content-script memory. Only traffic timestamps and counters are saved in extension storage; chat metadata, review state, and queues remain in memory. The adapter extracts metadata from conversation responses and does not forward message bodies to the review page.

## Troubleshooting

| Problem | Action |
| --- | --- |
| Eligible chats but everything is disabled in an older version | v1.4.0 opens batch reviews automatically, separates local selection from network waits, and keeps a separate refresh action for already checked chats. |
| Many Pending chats | They can stay Pending while you delete checked eligible chats. Choose Check more chats only when you want more candidates verified. |
| Countdown says Project Keeper's allowance | This is the extension's local budget. Open Review checked chats now; select locally, then wait before sending deletions. Refresh checked review after a long wait if requested. |
| Checking stopped to preserve deletion allowance | Checked eligible chats can be deleted now if no separate request wait applies. More checking would spend the requests saved for deletion. |
| Review expired | Choose Refresh checked review. It refreshes identity without checking the Pending queue or repeating the inventory. |
| Many Couldn't check chats | Read the specific row reasons and use Copy diagnostics from the existing review. A new full scan may simply repeat an unsupported response. |
| Excluded as recent | The selected rule uses last activity, not creation date. |
| Pinned chat eligible | Check whether Keep pinned chats was unchecked in the frozen review policy. The checkbox for the next scan does not change an existing review. |
| Project or GPT chat eligible | Check the frozen Keep chats in Projects / custom GPTs choice. |
| Can't select more than ten | Ten is the limit per confirmed deletion batch. Use Review remaining checked chats after a successful batch, or Check more chats if you need more candidates. |
| Another operation is running | Finish or stop Project Keeper in the other ChatGPT tab. |
| Account/workspace mismatch | Open the intended workspace, refresh ChatGPT, and start a new scan. |
| Authentication expired during a long pause | Start a fresh scan after signing in; the old queue cannot bypass identity verification. |
| Deletion outcome uncertain | No retry is made. Inspect ChatGPT after the restriction clears and use a fresh scan. |
| ChatGPT reports a messaging restriction | Stop, disable the extension, refresh/close the original ChatGPT tab, and follow ChatGPT's own instructions. This is distinct from the extension's own allowance. |
| Chrome cannot find the manifest | Extract the ZIP and select the folder directly containing manifest.json. |

## Source, preview, and tests

Open `app.html?demo=1` as a local file for a synthetic preview. It cannot connect to an account or submit deletions.

All source and mock-only regression tests are included:

```text
manifest.json       Permissions and entry points
background.js       Toolbar entry and shared traffic-control service worker
content.js          Isolated controller, sender validation, and operation lock
app.html / app.css  Review interface
app.js              Rules, selection, queue controls, diagnostics, and preview
lib/safety.js       Classification, timestamps, metadata, and pagination policy
lib/traffic.js      Persistent pacing, request budget, and cooldown
lib/api.js          Restricted same-origin website adapter
lib/engine.js       Inventory, queue, review checkpoints, deletion, and stop
tests/              Local regression tests with synthetic conversations
```

Run with Node.js 20 or later:

```sh
cd chatgpt-project-keeper
npm test
```

Tests verify the extension's own behavior. This build has not been tested against a live authenticated account. A local Chrome launch was unavailable in the development runtime; UI checks use a DOM harness, not a completed real-browser deletion test.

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

Version 1.4.0 · Updated November 28, 2026.
