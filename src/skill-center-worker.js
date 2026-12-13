'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { listSkillsForBot } = require('./bot-skill-registry');
const { buildSkillCenterCatalog } = require('./skill-center');

const inputs = new Map(workerData.inputs);
const state = { shared: { skills: workerData.sharedSkills } };
buildSkillCenterCatalog({
  bots: workerData.bots,
  listBotSkills(botId, directoryCache) {
    const input = inputs.get(botId);
    if (!input) throw new Error('Bot skill scope unavailable');
    return listSkillsForBot({ ...input, state, directoryCache, includeCatalogVariants: true });
  },
}).then(catalog => parentPort.postMessage({ ok: true, catalog }),
  () => parentPort.postMessage({ ok: false }));
