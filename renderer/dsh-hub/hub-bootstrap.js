/* Minimal host for the upstream DSH client slots. Requests stay inside this origin. */
(function () {
  'use strict';

  const prefix = 'openbot-dsh-hub:';
  const params = new URLSearchParams(location.search);
  const language = params.get('lang') === 'zh' ? 'zh' : 'en';
  document.documentElement.lang = language === 'zh' ? 'zh-CN' : 'en';
  const send = (name, fields = {}) => {
    // The parent is a local file: URL. Only send presentation events; the
    // renderer separately verifies the message source and this frame's origin.
    window.parent.postMessage({ ...fields, type: prefix + name }, '*');
  };

  const runtime = window.OpenBotDshReact;
  const slots = new Map();
  const dictionaries = new Map();
  const effects = [];
  const close = () => send('close');
  let friendlyBotName = '';
  const FRIENDLY_ZH_OVERRIDES = {
    intro: '从 dsh.fish 挑选扩展技能、工具包与可视化工作台，安装后即可让 {profile} 直接调用。',
    'kind.workbench': 'Workbench',
    'market.title': '扩展插件市场 (dsh.fish)',
    'market.subtitle': '正在为 {profile} 挑选扩展能力，安装后立即可在对话或右侧「工作台」使用。',
    'market.browse.subtitle': '精选 Bundle、Profile、Skill、Agent 预设与 Workbench 可视化工作台。',
    'market.installed.subtitle': '已为 {profile} 启用的扩展组件。',
    'installed.empty': '还没有为 {profile} 安装扩展组件，可在「浏览」中一键安装。',
  };
  function formatProfileValue(val) {
    const raw = String(val ?? '');
    if (friendlyBotName) return language === 'zh' ? `「${friendlyBotName}」` : `"${friendlyBotName}"`;
    if (/^bot_[0-9a-f-]{12,}$/i.test(raw)) return language === 'zh' ? '当前 Bot' : 'current Bot';
    return raw;
  }
  window.addEventListener('message', (event) => {
    if (event.data?.type === prefix + 'context' && typeof event.data.botName === 'string' && event.data.botName.trim()) {
      friendlyBotName = event.data.botName.trim().slice(0, 60);
      document.querySelectorAll('p, span, div').forEach((node) => {
        if (node.childElementCount === 0 && /bot_[0-9a-f-]{12,}/i.test(node.textContent || '')) {
          node.textContent = node.textContent
            .replace(/浏览并安装\s*harness\s*构件，写入当前配置档\s*bot_[0-9a-f-]+。?/gi, `正在为「${friendlyBotName}」挑选扩展能力，安装后立即可在对话或右侧「工作台」使用。`)
            .replace(/bot_[0-9a-f-]{12,}/gi, `「${friendlyBotName}」`);
        }
      });
    }
  });
  const host = {
    effect(start) {
      const dispose = start();
      if (typeof dispose === 'function') effects.push(dispose);
    },
    locale: {
      register(namespace, entries) { dictionaries.set(namespace, entries); },
      bind(namespace) {
        const entries = dictionaries.get(namespace);
        return (key, values = {}) => {
          const override = language === 'zh' ? FRIENDLY_ZH_OVERRIDES[key] : undefined;
          const entry = override ?? entries?.[language]?.[key] ?? entries?.en?.[key] ?? key;
          return entry.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name) => (
            Object.hasOwn(values, name)
              ? (name === 'profile' ? formatProfileValue(values[name]) : String(values[name]))
              : match
          ));
        };
      }
    },
    slots: {
      inject(_name, register) { return register(); },
      register(slot, component) { slots.set(slot.name, { slot, component }); }
    },
    get(name) {
      return name === 'layout' ? { selectPanel: (panel) => { if (panel === null) close(); } } : undefined;
    }
  };

  let root;
  window.__ModuleLoader__ = Object.freeze({
    load({ id, factory }) {
      try {
        if (id !== '@dsh-fish/hub' || root || !runtime) throw new Error('Unexpected Hub client');
        const client = factory((name) => {
          if (name === 'react') return runtime.React;
          if (name === 'react/jsx-runtime') return runtime.jsxRuntime;
          throw new Error('Unsupported Hub dependency: ' + name);
        });
        client.apply(host);
        const { slot, component } = slots.get('main') || {};
        if (slot?.key !== client.PANEL_ID || typeof component !== 'function') throw new Error('Hub slot unavailable');

        const React = runtime.React;
        class MarketErrorBoundary extends React.Component {
          state = { failed: false };
          static getDerivedStateFromError() { return { failed: true }; }
          componentDidCatch() { send('error'); }
          render() { return this.state.failed ? null : this.props.children; }
        }
        const props = { t: host.locale.bind(slot.locale), ...slot.inject?.() };
        function Market() {
          React.useEffect(() => { send('ready'); }, []);
          return React.createElement(component, props);
        }
        root = runtime.createRoot(document.getElementById('hub-root'));
        root.render(React.createElement(MarketErrorBoundary, null, React.createElement(Market)));
      } catch (error) {
        console.error('dsh.fish client could not start', error);
        send('error');
      }
    }
  });

  // Upstream has its own Escape handler for artifact details. One Escape
  // closes that detail; only the next returns from the market to conversation.
  window.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || document.querySelector('.dshFish__modalOverlay')) return;
    event.preventDefault();
    close();
  }, true);

  // The frame cannot open popups or navigate its parent. Forward only actual
  // link activations, without granting the embedded page any preload methods.
  const openLink = (event) => {
    const anchor = event.target.closest?.('a[href]');
    if (!anchor || anchor.getAttribute('href').startsWith('#')) return;
    event.preventDefault();
    if (!event.isTrusted || (event.type === 'auxclick' && event.button !== 1)) return;
    let url;
    try { url = new URL(anchor.href); } catch { return; }
    if (url.protocol === 'https:' && !url.username && !url.password) send('external', { url: url.href });
  };
  document.addEventListener('click', openLink, true);
  document.addEventListener('auxclick', openLink, true);

  window.addEventListener('pagehide', () => {
    root?.unmount();
    for (const dispose of effects.reverse()) dispose();
  }, { once: true });
}());
