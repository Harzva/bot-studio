'use strict';

// The signed release gates access to the host-owned n8n workbench.
function createPlugin() {
  return {
    async invoke() {
      throw Object.assign(new Error('Open n8n workflows from the desktop plugin card.'), {
        code: 'N8N_DESKTOP_WORKBENCH',
      });
    },
    async health() { return { ready: true }; },
  };
}

module.exports = { createPlugin };
