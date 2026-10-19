'use strict';

// Use the visible navigation paths: no forced clicks or DOM state mutation.
async function more(page, selector) {
  if (!await page.locator(selector).isVisible()) await page.locator('#btn-more').click();
  await page.locator(selector).click();
}

async function appAction(page, selector) {
  if (await page.locator(selector).isVisible()) return page.locator(selector).click();
  const menu = { '#btn-settings': '#menu-app-settings', '#btn-cloud': '#menu-cloud', '#btn-agents': '#menu-agents' }[selector];
  if (!menu) throw new Error('Unknown application action: ' + selector);
  await more(page, menu);
}

async function revealInspector(page, selector) {
  if (!await page.locator('#cfg-name').isVisible()) await more(page, '#toggle-config');
  const insideAdvanced = await page.locator(selector).evaluate(element => !!element.closest('#inspector-advanced'));
  if (insideAdvanced && await page.locator('#inspector-advanced-toggle').getAttribute('aria-expanded') === 'false') {
    await page.locator('#inspector-advanced-toggle').click();
  }
  const sections = await page.locator(selector).evaluate(element => {
    const result = [];
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      if (parent.tagName === 'DETAILS' && !parent.open) result.unshift(parent.id);
    }
    return result;
  });
  for (const id of sections) await page.locator('#' + id + ' > summary').click();
  await page.locator(selector).waitFor({ state: 'visible' });
}

module.exports = { more, revealInspector, appAction };
