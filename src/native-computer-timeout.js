'use strict';
// Whole native CLI turn budget, including model and approval waiting. This
// does not extend CUA observations, permissions, leases or action deadlines.
function nativeComputerTimeoutMs(backend, requested) {
  if (backend !== 'cua') return Number(requested) || 180000;
  const value = Number(requested);
  return Number.isFinite(value) && value > 0 ? Math.min(600000, Math.max(1000, Math.floor(value))) : 600000;
}
module.exports = { nativeComputerTimeoutMs };
