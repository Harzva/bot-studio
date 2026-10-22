'use strict';
const { providers } = require('./classifier-providers');
const { makeRequest, criteria, failure, hash, redact } = require('./jev-client');
const { fetchNetwork } = require('./network');
const CONTRACT = 'openbot-classifier/1';
function endpoint(value) {
  if (typeof value !== 'string' || value.length > 2048) throw failure('CLASSIFIER_ENDPOINT_INVALID');
  let url; try { url = new URL(value); } catch { throw failure('CLASSIFIER_ENDPOINT_INVALID'); }
  if (url.username || url.password || url.hash || url.search ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) throw failure('CLASSIFIER_ENDPOINT_INVALID');
  return url.href;
}
function validateProfile(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p) || Object.keys(p).some(k => !['id','name','provider','endpoint','model','instructions','threshold','apiKey'].includes(k)) ||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(p.id) || p.id === 'jev' || !providers.some(v => v.id === p.provider) ||
      typeof p.name !== 'string' || !p.name.trim() || p.name.length > 100 ||
      typeof p.model !== 'string' || !p.model.trim() || p.model.length > 200 ||
      typeof p.instructions !== 'string' || p.instructions.length > 4000 ||
      !Number.isFinite(p.threshold) || p.threshold < 0 || p.threshold > 1 ||
      typeof p.apiKey !== 'string' || p.apiKey.length > 512 || /\s/.test(p.apiKey)) throw failure('CLASSIFIER_INPUT_INVALID');
  endpoint(p.endpoint);
  if (p.provider === 'tierflow' && (p.endpoint !== 'https://tierflow.cn/tiersense/v1' || p.model !== 'TierSense')) throw failure('CLASSIFIER_INPUT_INVALID');
  return p;
}
function normalizeAnswers(answers, request, threshold) {
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) throw failure('JEV_RESPONSE_INVALID');
  const advice = {};
  for (const kind of Object.keys(request.questions)) {
    const a = answers[kind], keys = Object.keys(criteria[kind]);
    if (!a || !keys.includes(a.choice) || !Number.isFinite(a.confidence) || a.confidence < 0 || a.confidence > 1 ||
        !a.probabilities || Array.isArray(a.probabilities) || Object.keys(a.probabilities).length !== keys.length ||
        keys.some(k => !Number.isFinite(a.probabilities[k]) || a.probabilities[k] < 0 || a.probabilities[k] > 1) ||
        Math.abs(keys.reduce((s, k) => s + a.probabilities[k], 0) - 1) > 0.02 ||
        Math.abs(a.confidence - a.probabilities[a.choice]) > 0.02 ||
        keys.some(k => a.probabilities[k] > a.confidence + 0.000001)) throw failure('JEV_RESPONSE_INVALID');
    advice[kind] = { choice: a.choice, confidence: a.confidence, probabilities: { ...a.probabilities },
      recommendation: a.confidence >= threshold ? a.choice : 'review' };
  }
  if (advice.quality && !request.state.evidence) advice.quality.recommendation = 'unknown';
  return advice;
}
async function jsonRequest(profile, body, signal, fetchImpl) {
  const response = await fetchImpl(endpoint(profile.endpoint), { method: 'POST', redirect: 'error', credentials: 'omit', signal,
    headers: { 'Content-Type': 'application/json', ...(profile.apiKey ? { Authorization: 'Bearer ' + profile.apiKey } : {}) }, body: JSON.stringify(body) });
  if (!response.ok) { await response.body?.cancel(); throw Object.assign(failure('CLASSIFIER_HTTP_FAILED'), { status: response.status }); }
  // Bound untrusted bodies before parsing or retaining them.
  const reader = response.body?.getReader(); if (!reader) throw failure('JEV_RESPONSE_INVALID');
  let bytes = 0; const chunks = [];
  try { while (true) { const { value, done } = await reader.read(); if (done) break;
    bytes += value.byteLength; if (bytes > 256 * 1024) throw failure('JEV_RESPONSE_INVALID'); chunks.push(Buffer.from(value)); }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch { await reader.cancel().catch(() => {}); throw failure('JEV_RESPONSE_INVALID'); }
}
async function evaluateProfile(profile, input, features, signal, fetchImpl = fetchNetwork) {
  validateProfile(profile);
  const request = makeRequest(input, features), started = performance.now();
  const combined = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(profile.provider === 'tierflow' ? 30000 : 8000)]);
  const provider = providers.find(p => p.id === profile.provider);
  const body = { contract: CONTRACT, model: profile.model, state: request.state, questions: request.questions,
    instructions: redact(profile.instructions) };
  let answers, usage = null;
  if (provider.protocol === 'custom') {
    const result = await jsonRequest(profile, body, combined, fetchImpl);
    if (result.contract !== CONTRACT || result.model !== profile.model) throw failure('JEV_RESPONSE_INVALID');
    answers = result.answers;
  } else {
    const advice = {};
    const query = { model: 'TierSense', task: request.state.text, messages: [{ role: 'user', content: request.state.text }] };
    if (features.includes('routing')) {
      const result = await jsonRequest({ ...profile, endpoint: profile.endpoint + '/score' }, query, combined, fetchImpl);
      const keys = ['domain1','domain2','domain3','domain4','domain5'];
      if (!Number.isFinite(result.score) || result.score < 0 || result.score > 10 || !result.feature_scores ||
          keys.some(k => !Number.isFinite(result.feature_scores[k]) || result.feature_scores[k] < 0 || result.feature_scores[k] > 2)) throw failure('JEV_RESPONSE_INVALID');
      advice.routing = { recommendation: 'difficulty', score: result.score, featureScores: Object.fromEntries(keys.map(k => [k,result.feature_scores[k]])) };
    }
    if (features.includes('memory')) {
      const result = await jsonRequest({ ...profile, endpoint: profile.endpoint + '/memory/decide' }, query, combined, fetchImpl);
      if (result.confidence_type !== 'ensemble_agreement') throw failure('JEV_RESPONSE_INVALID');
      const decisions = {};
      for (const key of ['compression','recall']) {
        const d = result[key];
        if (!d || typeof d.predicted !== 'boolean' || !Number.isFinite(d.confidence) || d.confidence < 0 || d.confidence > 1) throw failure('JEV_RESPONSE_INVALID');
        decisions[key] = { predicted: d.predicted, confidence: d.confidence };
      }
      advice.memory = { recommendation: 'memory_decision', ...decisions, confidenceType: result.confidence_type };
    }
    return { contract: CONTRACT, classifierId: profile.id, classifierName: profile.name, provider: profile.provider,
      model: profile.model, mode: 'advisory', advice, usage: null, estimatedCostUsd: null,
      inputDigest: hash(query), latencyMs: Math.round(performance.now() - started) };
  }
  return { contract: CONTRACT, classifierId: profile.id, classifierName: profile.name, provider: profile.provider,
    model: profile.model, mode: 'advisory', advice: normalizeAnswers(answers, request, profile.threshold),
    usage, estimatedCostUsd: null, inputDigest: hash(request.state), latencyMs: Math.round(performance.now() - started) };
}
module.exports = { CONTRACT, endpoint, validateProfile, normalizeAnswers, evaluateProfile };
