'use strict';
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { createClient, evaluate, MODEL, CONTRACT, PRICE } = require('../src/jev-client');
const cases = require('../test/jev-zh-cases');
// Transparent keyword comparator, not a claim about the existing OpenBot model's quality.
function keywordBaseline(test) {
  const text = test.input.text;
  if (test.feature === 'memory') return /以后|默认|长期|常年|我的主力/.test(text) ? 'keep' : 'discard';
  if (test.feature === 'routing') {
    if (/代码|脚本|修复|实现|Python|测试/.test(text)) return 'coding';
    if (/调研|核实|查一下|来源/.test(text)) return 'research';
    if (/改写|翻译|周报/.test(text)) return 'writing';
    return 'general';
  }
  return /完成|成功|通过/.test(test.input.output || '') ? 'pass' : 'unknown';
}
function summarize(rows) {
  const success = rows.filter(r => r.ok), times = success.map(r => r.result.latencyMs).sort((a, b) => a - b);
  const percentile = p => times.length ? times[Math.min(times.length - 1, Math.ceil(times.length * p) - 1)] : null;
  const correct = success.filter(r => r.actual === r.expected).length;
  return { total: rows.length, completed: success.length, errors: rows.length - success.length,
    accuracy: rows.length ? correct / rows.length : null, correct,
    baselineAccuracy: rows.length ? rows.filter(r => r.baseline === r.expected).length / rows.length : null,
    lowConfidence: success.filter(r => r.result.advice[r.feature].confidence < 0.7).length,
    falsePasses: success.filter(r => r.feature === 'quality' && r.expected !== 'pass' && r.actual === 'pass').length,
    latencyMs: { p50: percentile(0.5), p95: percentile(0.95) },
    measuredInputTokens: success.reduce((n, r) => n + r.result.usage.inputTokens, 0),
    estimatedCostUsd: success.reduce((n, r) => n + r.result.estimatedCostUsd, 0),
    unknownCostRequests: rows.length - success.length };
}
async function main() {
  const args = process.argv.slice(2), outIndex = args.indexOf('--out');
  if (outIndex < 0 || !args[outIndex + 1]) throw Error('Usage: node scripts/evaluate-jev.js --out <new-report.json> [--key-stdin]');
  const output = path.resolve(args[outIndex + 1]);
  if (fs.existsSync(output)) throw Error('Refusing to overwrite previous evidence');
  const apiKey = args.includes('--key-stdin') ? fs.readFileSync(0, 'utf8').trim() : process.env.TYPESAFE_API_KEY;
  if (!apiKey) throw Error('TYPESAFE_API_KEY or --key-stdin is required');
  const client = createClient({ apiKey, timeout: 15000 });
  const report = { schema: 1, createdAt: new Date().toISOString(), model: MODEL, contract: CONTRACT, sdk: require('../package.json').dependencies['@typesafe-ai/sdk'],
    dataset: { origin: 'Human-authored Chinese workplace scenarios; no private histories. Labels fixed before calls.',
      sha256: crypto.createHash('sha256').update(JSON.stringify(cases)).digest('hex'), cases: cases.length },
    baseline: 'Fixed keyword heuristic; not the existing OpenBot generative model. Zero network cost; local timing not compared to API latency.',
    price: PRICE, billing: 'Estimate from returned input token usage and published price, not an account invoice. Failed/unknown requests are not counted as free.', rows: [] };
  fs.mkdirSync(path.dirname(output), { recursive: true, mode: 0o700 });
  for (const test of cases) {
    const row = { id: test.id, feature: test.feature, split: test.split, expected: test.expected, baseline: keywordBaseline(test) };
    try {
      row.result = await evaluate(client, test.input, [test.feature]);
      row.ok = true; row.actual = row.result.advice[test.feature].choice;
    } catch (error) { row.ok = false; row.error = error.code === 'JEV_RESPONSE_INVALID' ? error.code : 'PROVIDER_REQUEST_FAILED'; row.httpStatus = error.status || null; row.errorType = error.name; }
    report.rows.push(row);
    console.log(test.id + ' ' + (row.ok ? row.actual + (row.actual === row.expected ? ' MATCH' : ' MISMATCH') : 'ERROR'));
    fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
    if (!row.ok && (report.rows.slice(-2).every(r => !r.ok) && report.rows.length >= 2 || [401, 403, 451].includes(row.httpStatus))) break;
  }
  report.summary = summarize(report.rows);
  report.byFeature = Object.fromEntries(['memory', 'routing', 'quality'].map(key => [key, summarize(report.rows.filter(r => r.feature === key))]));
  report.holdout = summarize(report.rows.filter(r => r.split === 'holdout'));
  report.advisoryAcceptance = report.rows.length === cases.length && report.summary.errors === 0 && ['memory', 'routing'].every(k => report.byFeature[k].accuracy >= 0.85);
  report.automaticAcceptance = false;
  report.automaticAcceptanceReason = 'This milestone is advice-only; no authority to change memory, dispatch or quality outcomes.';
  fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify({ summary: report.summary, byFeature: report.byFeature, advisoryAcceptance: report.advisoryAcceptance }));
}
if (require.main === module) main().catch(() => { console.error('JEV evaluation could not complete; check input/credentials/network. No credential payload logged.'); process.exitCode = 1; });
module.exports = { keywordBaseline, summarize, main };
