(function (root) {
  'use strict';

  const ids = new Set(['superterminal', 'desktop-capture', 'virtual-office']);
  const descriptors = new Map();
  const loaded = new Map();
  const subscribers = new Set();

  function inspect(id, options) {
    if (!ids.has(id) || typeof root.grokbot?.desktopPluginRendererAssets !== 'function') {
      return Promise.resolve(null);
    }
    if (options && options.fresh === true) descriptors.delete(id);
    if (descriptors.has(id)) return descriptors.get(id);
    const request = Promise.resolve().then(() => root.grokbot.desktopPluginRendererAssets(id))
      .then(result => result?.ok === true ? result.bundle : null)
      .catch(() => null);
    descriptors.set(id, request);
    return request;
  }

  function attach(url, tag, id) {
    const asset = new URL(url);
    if (asset.protocol !== 'openbot-desktop-assets:' || asset.hostname !== id) {
      throw new Error('Unexpected desktop plugin asset origin');
    }
    const element = root.document.createElement(tag);
    element.dataset.desktopPluginAsset = id;
    if (tag === 'link') {
      element.rel = 'stylesheet';
      element.href = url;
    } else {
      element.src = url;
    }
    let settle;
    const ready = new Promise(resolve => {
      settle = resolve;
      element.addEventListener('load', () => resolve(true), { once: true });
      element.addEventListener('error', () => resolve(false), { once: true });
    });
    root.document.head.appendChild(element);
    return { ready, remove() { element.remove(); settle(false); } };
  }

  function removeStyles(instance) {
    if (!instance.styles) return;
    for (const link of instance.styles.links) link.remove();
    instance.styles = null;
  }

  function hasOtherScriptVersion(instance, bundle) {
    return !!instance && instance.digest !== bundle.releaseDigest &&
      (instance.scriptCount > 0 || !!instance.scripts);
  }

  async function load(id, options) {
    const descriptor = inspect(id, options);
    const bundle = await descriptor;
    if (!bundle || descriptors.get(id) !== descriptor) return false;
    let instance = loaded.get(id);
    // Use one script version per document so updates cannot duplicate listeners.
    if (hasOtherScriptVersion(instance, bundle)) return false;
    if (!instance || instance.digest !== bundle.releaseDigest) {
      if (instance) removeStyles(instance);
      instance = { digest: bundle.releaseDigest, scriptCount: 0, scripts: null, styles: null };
      loaded.set(id, instance);
    }
    try {
      if (instance.styles?.epoch !== bundle.epoch) {
        removeStyles(instance);
        const styles = { epoch: bundle.epoch, links: [] };
        instance.styles = styles;
        for (const url of bundle.styles) styles.links.push(attach(url, 'link', id));
        styles.ready = Promise.all(styles.links.map(style => style.ready)).then(results => results.every(Boolean));
      }
      const styles = instance.styles;
      if (!await styles.ready || instance.styles !== styles) {
        if (instance.styles === styles) removeStyles(instance);
        return false;
      }
      const previous = instance.scripts;
      if (previous && previous.styles !== styles) {
        await previous.promise.catch(() => false);
        if (instance.scripts === previous) instance.scripts = null;
      }
      if (instance.styles !== styles) return false;
      if (!instance.scripts) {
        const promise = (async () => {
          while (instance.scriptCount < bundle.scripts.length) {
            const active = await inspect(id);
            if (instance.styles !== styles || !active ||
                active.releaseDigest !== bundle.releaseDigest || active.epoch !== bundle.epoch) return false;
            const script = attach(bundle.scripts[instance.scriptCount], 'script', id);
            const executed = await script.ready;
            script.remove();
            if (!executed) return false;
            instance.scriptCount++;
          }
          return true;
        })();
        instance.scripts = { styles, promise };
      }
      const scripts = instance.scripts;
      const executed = await scripts.promise.catch(() => false);
      if (instance.scripts === scripts) instance.scripts = null;
      if (!executed) {
        if (instance.styles === styles) removeStyles(instance);
        return false;
      }
      const active = await inspect(id);
      return instance.styles === styles && !!active &&
        active.releaseDigest === bundle.releaseDigest && active.epoch === bundle.epoch;
    } catch (_) {
      if (instance.styles?.epoch === bundle.epoch) removeStyles(instance);
      return false;
    }
  }

  async function available(id) {
    const descriptor = inspect(id);
    const bundle = await descriptor;
    const instance = loaded.get(id);
    return descriptors.get(id) === descriptor && !!bundle && !hasOtherScriptVersion(instance, bundle);
  }

  if (typeof root.grokbot?.onDesktopPluginChanged === 'function') {
    root.grokbot.onDesktopPluginChanged(() => {
      descriptors.clear();
      for (const [id, instance] of loaded) {
        const request = inspect(id);
        void request.then(bundle => {
          if (descriptors.get(id) === request && (!bundle ||
              bundle.releaseDigest !== instance.digest || bundle.epoch !== instance.styles?.epoch)) {
            removeStyles(instance);
          }
        });
      }
      for (const subscriber of subscribers) void Promise.resolve().then(subscriber).catch(() => {});
    });
  }

  root.OpenBotDesktopPluginAssets = Object.freeze({
    available,
    load,
    invalidate(id) {
      if (id) descriptors.delete(id);
      else descriptors.clear();
    },
    async needsReopen(id) {
      const bundle = await inspect(id);
      return !!bundle && hasOtherScriptVersion(loaded.get(id), bundle);
    },
    subscribe(callback) {
      subscribers.add(callback);
      return () => subscribers.delete(callback);
    }
  });
})(window);
