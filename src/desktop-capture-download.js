'use strict';

const { Readable } = require('node:stream');
const transportError = message => Object.assign(new Error(message), { code: 'CAPTURE_PLUGIN_DOWNLOAD' });
function responseHeaders(values = {}) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(values)) for (const item of Array.isArray(value) ? value : [value]) if (item !== undefined) headers.append(key, String(item));
  return headers;
}

// Chromium networking applies the system proxy. Return each redirect to the
// manager, which validates the next URL before issuing another independent GET.
function createElectronCaptureFetch(net) {
  return function fetchCapture(input, { signal, redirect = 'manual' } = {}) {
    return new Promise((resolve, reject) => {
      let request, response, reader, bodyController, settled = false, terminal = false, ended = false, intentionalAbort = false, requestFinished = false, requestClosed = false;
      const abortReason = () => signal?.reason || Object.assign(new Error('Download aborted'), { name: 'AbortError' });
      const removeSignal = () => signal?.removeEventListener('abort', onSignal);
      function cleanup() {
        removeSignal();
        if (request) for (const [event, listener] of [['finish', onFinish], ['redirect', onRedirect], ['response', onResponse], ['error', onError], ['close', onClose]]) request.removeListener(event, listener);
        if (response) for (const [event, listener] of [['end', onEnd], ['close', onResponseClose], ['aborted', onResponseAborted]]) response.removeListener(event, listener);
      }
      function abortRequest() { intentionalAbort = true; try { request?.abort(); } catch (_) {} if (requestClosed) cleanup(); }
      function stop(error) {
        if (terminal) return;
        terminal = true; removeSignal();
        if (!settled) { settled = true; reject(error); }
        else if (bodyController) { try { bodyController.error(error); } catch (_) {} }
        // toWeb owns the response's error listener and propagates destruction.
        if (response && !response.destroyed) response.destroy(error);
        abortRequest();
      }
      function onSignal() { stop(abortReason()); }
      function onError(error) { if (!intentionalAbort) stop(error); }
      function onEnd() { ended = true; terminal = true; removeSignal(); if (requestClosed) cleanup(); }
      function onFinish() { requestFinished = true; }
      function onResponseClose() { if (!ended && !terminal) stop(transportError('Plugin response closed before completion')); }
      function onResponseAborted() { if (!terminal) stop(transportError('Plugin response aborted before completion')); }
      function onClose() {
        requestClosed = true;
        if (terminal) { cleanup(); return; }
        // Electron's writable request emits finish -> close BEFORE redirect or
        // response (observed on the shipped Electron). That closes only sending;
        // the response Readable's end/error/close determines body completeness.
        // Keep header/error handlers and the manager's AbortSignal until then.
        if (requestFinished) return;
        if (ended || response?.readableEnded) onEnd();
        else stop(transportError('Plugin connection closed before completion'));
        cleanup();
      }
      function onRedirect(status, _method, url, headers) {
        if (terminal) return;
        try {
          const h = responseHeaders(headers); h.set('location', url);
          const result = new Response(null, { status, headers: h });
          settled = true; terminal = true; removeSignal();
          // Never call followRedirect. Abort explicitly before returning control.
          abortRequest(); resolve(result);
        } catch (error) { stop(error); }
      }
      function onResponse(incoming) {
        if (terminal) { incoming.destroy(); return; }
        response = incoming;
        try {
          response.once('end', onEnd); response.once('close', onResponseClose); response.once('aborted', onResponseAborted);
          reader = Readable.toWeb(response).getReader();
          const body = new ReadableStream({
            start(controller) { bodyController = controller; },
            async pull(controller) {
              try { const chunk = await reader.read(); if (chunk.done) controller.close(); else controller.enqueue(chunk.value); }
              catch (error) { stop(error); }
            },
            cancel(reason) {
              terminal = true; removeSignal(); abortRequest();
              return reader.cancel(reason).catch(() => {});
            }
          });
          const result = new Response(body, { status: incoming.statusCode, headers: responseHeaders(incoming.headers) });
          settled = true; resolve(result);
        } catch (error) { stop(error); }
      }
      try {
        if (signal?.aborted) { reject(abortReason()); return; }
        const url = new URL(String(input));
        if (url.protocol !== 'https:' || url.username || url.password || redirect !== 'manual') throw transportError('Capture downloads require manual HTTPS requests without credentials');
        request = net.request({ url: url.href, method: 'GET', redirect: 'manual', credentials: 'omit', useSessionCookies: false, cache: 'no-store', referrerPolicy: 'no-referrer' });
        request.on('finish', onFinish); request.on('redirect', onRedirect); request.on('response', onResponse); request.on('error', onError); request.on('close', onClose);
        signal?.addEventListener('abort', onSignal, { once: true });
        if (signal?.aborted) onSignal(); else request.end();
      } catch (error) { stop(error); if (!request) cleanup(); }
    });
  };
}
function fetchDesktopCapture(input, init) {
  if (process.versions.electron) return createElectronCaptureFetch(require('electron').net)(input, init);
  return globalThis.fetch(input, { ...init, credentials: 'omit' });
}
module.exports = { fetchDesktopCapture, createElectronCaptureFetch };
