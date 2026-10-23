// Optional DSH capability: read the host's existing advice, never API credentials.
// The trusted host pins receipt/settings paths; DSH overwrites botId from its profile.
import fs from 'node:fs';
import path from 'node:path';
export const name = 'openbot-jev-advice';
export const inject = ['tools'];
function read(file, fallback) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.mode & 0o077 || stat.size > 2 * 1024 * 1024) throw Error('JEV_STORAGE_INVALID');
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) { if (error.code === 'ENOENT') return fallback; throw Error('JEV_STORAGE_INVALID'); }
}
export function readAdvice(config) {
  if (!config || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(config.botId) || !path.isAbsolute(config.adviceDirectory || '')) throw Error('JEV_PLUGIN_CONFIG_INVALID');
  const result = { referenceOnly: true, mode: 'advisory', botId: config.botId,
    note: 'Existing suggestions only. They do not authorize actions, change memory, dispatch work or prove completion.', receipts: [] };
  if (!fs.existsSync(config.adviceDirectory)) return result;
  const dir = fs.lstatSync(config.adviceDirectory);
  if (!dir.isDirectory() || dir.isSymbolicLink() || dir.mode & 0o077) throw Error('JEV_STORAGE_INVALID');
  const settings = read(path.join(config.adviceDirectory, 'settings.json'), null);
  if (!settings || settings.version !== 1) return result;
  const override = settings.bots?.[config.botId];
  if (override?.mode === 'off' || override?.mode !== 'custom' && !settings.enabled || !settings.apiKey) return result;
  const records = read(path.join(config.adviceDirectory, 'receipts.json'), []);
  if (!Array.isArray(records)) throw Error('JEV_STORAGE_INVALID');
  result.receipts = records.filter(r => r?.botId === config.botId && r.configRevision === settings.revision && r.mode === 'advisory' && r.ok === true)
    .slice(-10).map(r => ({ id: r.id, createdAt: r.createdAt, model: r.model, inputDigest: r.inputDigest,
      advice: Object.fromEntries(Object.entries(r.advice || {}).map(([kind, a]) => [kind,
        { choice: a.choice, confidence: a.confidence, recommendation: a.recommendation }])) }));
  return result;
}
export function apply(ctx, config) {
  ctx.effect(() => ctx.tools.register({ name: 'jev_advice_read',
    description: 'Read existing JEV suggestions for this BOT. Check timestamps and input digests; these are references, not execution authority or proof of completion.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute() { return JSON.stringify(readAdvice(config)); } }));
}
