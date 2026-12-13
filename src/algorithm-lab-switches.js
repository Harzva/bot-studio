'use strict';

const V1_REQUIRED_SWITCH_KEYS = Object.freeze([
  'habblaudIndex',
  'taskMinSelect',
  'taskDependencyGraph',
  'historyTimeBisect',
  'contextKnapsack',
]);

const SWITCH_KEYS = Object.freeze([
  ...V1_REQUIRED_SWITCH_KEYS,
  'taskTopKPrune',
  'memoryTrieTopK',
  'slidingWindowRate',
  'intervalScheduleSweep',
  'unionFindCommunities',
  'ahoCorasickMatch',
  'lruResourceCache',
]);

module.exports = { V1_REQUIRED_SWITCH_KEYS, SWITCH_KEYS };
