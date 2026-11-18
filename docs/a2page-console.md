# Pages in Bot Studio

Open a local personal Bot chat. In the right sidebar, choose **Sessions → Pages → New**, or enter `/page` followed by a request in the chat composer. Review the request in the page pane, then choose **Ask Bot to create**.

Bot Studio saves a validated page when the turn completes. Choose **Open page** on the reply card, or open the page from that Bot's page list. Use **Ask Bot to update** to revise the open page. The revision number advances and every card for that page opens its latest saved version.

Pages live in the local app profile and reopen after restart. Checkboxes in the displayed page are for preview. A failed request keeps the reply in chat and preserves the prior page. If the page has advanced since you opened it, reopen the current version before sending an update.

## Integration

The main process derives the page owner from the authorized Bot conversation. It accepts a final `a2page` fenced block with `{title, surface}` only for an explicit page turn that returned a completed, durable reply. A2Page validates the surface against its pinned component catalog. The Bot does not supply the page ID or revision. The local page store writes the revision and source-reply reference together.

Run `node --test test/bot-page-store.test.js` for persistence and concurrent updates. The packaged test in `test/a2page-native.e2e.cjs` uses an isolated profile and loopback model fixture to create and update a page, test failure and scope isolation, and reopen the latest revision from the original card after restarting the App.
