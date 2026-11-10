'use strict';

const { createAlgorithmLab, setActiveAlgorithmSwitchResolver } = require('./algorithm-lab');
const protocol = require('./desktop-plugin-algorithm-protocol');

const failure = message => Object.assign(new Error(message), { code: 'DESKTOP_PLUGIN_ALGORITHM_SCOPE' });

function formatStatus(raw) {
  return {
    version: raw.version,
    revision: raw.revision,
    switches: raw.switches,
    modules: raw.modules,
    hasBenchmark: Boolean(raw.lastBenchmark),
    allParityPassed: raw.lastBenchmark ? Boolean(raw.lastBenchmark.allParityPassed) : true
  };
}

function formatDagOutput(raw) {
  const blockedSet = new Set();
  for (const list of Object.values(raw.blockedByFailed || {})) {
    for (const id of list) blockedSet.add(id);
  }
  return {
    valid: raw.valid,
    preSorted: raw.preSorted,
    hasCycle: raw.hasCycle,
    duplicateIds: raw.duplicateIds.slice(0, 200),
    unknownDependencyCount: raw.unknownDependencies.length,
    topologicalOrder: raw.topologicalOrder.slice(0, 200),
    parallelLayers: raw.parallelLayers.slice(0, 200).map(layer => layer.slice(0, 200)),
    cycleTaskIds: raw.cycleTaskIds.slice(0, 200),
    cyclePath: raw.cyclePath.slice(0, 205),
    readyTaskIds: raw.readyTaskIds.slice(0, 200),
    blockedTaskIds: [...blockedSet].slice(0, 200)
  };
}

function formatHistoryOutput(raw) {
  return {
    strategy: raw.strategy,
    monotonic: raw.monotonic,
    startIndex: raw.startIndex,
    count: raw.count,
    firstId: raw.firstId || '',
    lastId: raw.lastId || ''
  };
}

function formatProvincesOutput(raw) {
  return {
    provinceCount: raw.provinceCount,
    provinces: raw.provinces.slice(0, 500).map(g => g.slice(0, 500)),
    redundantEdges: raw.redundantEdges.slice(0, 2000),
    lcaTaskId: raw.lcaTaskId || ''
  };
}

function createDesktopAlgorithmHost({ getService, resolveBot, home, lab: providedLab, assertOpen = () => {} } = {}) {
  const lab = providedLab || (home ? createAlgorithmLab({ home, assertOpen }) : null);
  if (!lab) return { broker: {}, lab: null, isEnabled: () => false, sync() {}, close() {} };

  function isPluginActive() {
    if (typeof getService !== 'function') return true;
    try {
      const svc = getService();
      if (!svc) return false;
      svc.binding('algorithm-lab');
      return true;
    } catch {
      return false;
    }
  }

  function checked(ctx) {
    ctx.assertCurrent();
    const botId = ctx.scope?.botId;
    if (ctx.pluginId !== 'algorithm-lab' || typeof botId !== 'string' || !botId.trim() || (typeof resolveBot === 'function' && !resolveBot(botId))) {
      throw failure('Algorithm Lab requires an existing local BOT and the algorithm-lab plugin identity');
    }
  }

  const broker = Object.fromEntries(Object.keys(protocol.inputs).map(operation => ['algorithm.' + operation, {
    capability: protocol.capabilities[operation],
    input: protocol.inputs[operation],
    output: protocol.outputs[operation],
    async invoke(input, ctx) {
      checked(ctx);
      let result;
      switch (operation) {
        case 'status':
          result = formatStatus(lab.status());
          break;
        case 'configure':
          result = formatStatus(lab.configure(input));
          break;
        case 'toggle':
          result = formatStatus(
            input.key === 'all'
              ? lab.setAll(input.enabled !== undefined ? Boolean(input.enabled) : true)
              : lab.toggle(input.key, input.enabled)
          );
          break;
        case 'benchmark':
          result = lab.benchmark(input);
          break;
        case 'analyze-dag':
          result = formatDagOutput(lab.analyzeDag(input));
          break;
        case 'locate-history':
          result = formatHistoryOutput(lab.locateHistory(input));
          break;
        case 'evaluate-context':
          result = lab.evaluateContext(input);
          break;
        case 'analyze-provinces':
          result = formatProvincesOutput(lab.analyzeProvinces(input));
          break;
        default:
          throw failure('Unsupported Algorithm Lab operation');
      }
      checked(ctx);
      return result;
    }
  }]));

  const host = {
    broker,
    lab,
    isPluginActive,
    isEnabled(key) {
      return isPluginActive() && lab.isEnabled(key);
    },
    sync() {
      setActiveAlgorithmSwitchResolver(key => host.isEnabled(key));
    },
    close() {
      if (!providedLab) lab.close();
    }
  };
  host.sync();
  return host;
}

module.exports = { createDesktopAlgorithmHost };
