'use strict';

// Chromium-only renderer fixtures use file: inputs. Let Chromium load those
// files directly, with caching still disabled. Protocol interception applies
// to web requests before dispatch. A failed hook must never allow a request.
async function denyRendererNetwork(page, attempts) {
  if (!Array.isArray(attempts)) throw new TypeError('Missing network evidence collector');
  const client = await page.context().newCDPSession(page);
  const fail = () => attempts.push('network interception unavailable');
  client.on('Fetch.requestPaused', event => {
    // Only retain the attempted destination. Never record query strings,
    // credentials, headers or request bodies in screenshots or test logs.
    let host = 'web request';
    try { host = new URL(event.request.url).hostname || host; } catch {}
    attempts.push(host);
    client.send('Fetch.failRequest', {requestId:event.requestId, errorReason:'BlockedByClient'}).catch(fail);
  });
  await client.send('Network.enable');
  await client.send('Network.setCacheDisabled', {cacheDisabled:true});
  await client.send('Fetch.enable', {patterns:['http://*','https://*'].map(urlPattern=>({urlPattern,requestStage:'Request'}))});
}
module.exports = {denyRendererNetwork};
