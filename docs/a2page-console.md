# Pages in Bot Studio

Open a local personal Bot chat. In the right sidebar, choose **Sessions → Pages → New**, or enter `/page` followed by a request in the chat composer. Review the request in the page pane, then choose **Ask Bot to create**.

Bot Studio saves a validated page when the turn completes. Choose **Open page** on the reply card, or open the page from that Bot's page list. Use **Ask Bot to update** to revise the open page. The revision number advances and every card for that page opens its latest saved version.

Pages live in the local app profile and reopen after restart. Checkboxes in the displayed page are for preview. A failed request keeps the reply in chat and preserves the prior page. If the page has advanced since you opened it, reopen the current version before sending an update.

## Review a saved page

Open a page and choose **Review** beside its revision. Select a paragraph and choose **Save comment** to leave a note signed **You**. Paragraph numbers distinguish repeated text.

To request a second opinion, choose an eligible Bot under **Ask another Bot to review**. Check the Bot’s identity, page title, and revision, then choose **Confirm and send review**. The reviewer receives the selected revision’s title and reviewable text. **Review requests** shows the outcome and lets you cancel a pending review. Expand **Show unavailable Bots** to see why a Bot cannot review.

If the reviewer’s configuration changes after you select it, choose the reviewer again and confirm the request with its updated configuration.

Comments show the author, quoted paragraph, and original revision. The short identifier beside a Bot’s name distinguishes Bots that share a name. Expand **Historical comments** to read notes on earlier revisions.

Select current-revision comments and choose **Apply selected comments and update** to send them to the Bot that owns the page. Each update uses the comments selected for that request. A successful update creates the next revision of the same page and clears the selection. If a newer revision is already available, the pane keeps your selections visible and offers **Open latest revision** so you can review the changed page before updating again.

## Integration

The main process derives the page owner from the authorized Bot conversation. It accepts a final `a2page` fenced block with `{title, surface}` only for an explicit page turn that returned a completed, durable reply. A2Page validates the surface against its pinned component catalog. The Bot does not supply the page ID or revision. The local page store writes the revision and source-reply reference together.

Run `node --test test/bot-page-store.test.js` for persistence and concurrent updates. The packaged test in `test/a2page-native.e2e.cjs` uses an isolated profile and loopback model fixture to create and update a page, test failure and scope isolation, and reopen the latest revision from the original card after restarting the App.

Run `node test/a2page-review.e2e.cjs` with a local Playwright Chromium installation to exercise the review pane in Chinese and English at a narrow viewport. Set `CHROMIUM_EXECUTABLE` to use an existing Chromium executable. The fixture bundles the renderer in memory and uses a mock bridge.
