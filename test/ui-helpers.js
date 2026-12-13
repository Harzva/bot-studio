'use strict';

// Use the visible navigation paths: no forced clicks or DOM state mutation.
async function more(page, selector) {
  if (!await page.locator(selector).isVisible()) await page.locator('#btn-more').click();
  await page.locator(selector).click();
}

async function appAction(page, selector) {
  if (selector === '#btn-settings') {
    const settings = page.locator('#app-rail #btn-settings');
    if (!await settings.isVisible()) throw new Error('Missing visible app rail settings button');
    return settings.click();
  }
  if (!['#btn-cloud', '#btn-agents'].includes(selector)) {
    const control = page.locator(selector);
    if (!await control.isVisible()) throw new Error('Unknown application action: ' + selector);
    return control.click();
  }
  const trigger = page.locator('#app-rail #ob-sidebar-account-trigger');
  const menu = page.locator('#ob-sidebar-account-menu');
  await trigger.waitFor({ state: 'visible' });
  if (!await menu.isVisible()) await trigger.click();
  await menu.waitFor({ state: 'visible' });
  await menu.locator(selector).click();
}

async function revealInspector(page, selector) {
  if (!await page.locator('#cfg-name').isVisible()) await more(page, '#toggle-config');
  const insideAdvanced = await page.locator(selector).evaluate(element => !!element.closest('#inspector-advanced'));
  if (insideAdvanced && await page.locator('#inspector-advanced-toggle').getAttribute('aria-expanded') === 'false') {
    await page.locator('#inspector-advanced-toggle').click();
  }
  // The inspector also uses aria-controls drawers. Follow the visible
  // toggles, outermost first, just as someone reaching a nested field does.
  const drawers = await page.locator(selector).evaluate(element => {
    const result = [];
    for (let parent=element.parentElement;parent;parent=parent.parentElement) {
      if (parent.hidden && parent.hasAttribute('data-inspector-drawer')) result.unshift(parent.id);
    }
    return result;
  });
  for (const id of drawers) {
    const toggle = page.locator('#config-panel [data-inspector-toggle-for][aria-controls="'+id+'"]');
    if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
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
