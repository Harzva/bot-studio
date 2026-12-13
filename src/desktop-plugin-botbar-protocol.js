'use strict';
const object = properties => ({type: 'object', properties, additionalProperties: false});
const text = maxLength => ({type: 'string', maxLength});
const inputs = {
  status: object({}), show: object({}), hide: object({}),
  configure: object({name: {...text(40), minLength: 1}, motion: {type: 'boolean'}})
};
const status = {...object({visible: {type: 'boolean'}, name: text(40), motion: {type: 'boolean'},
  edge: {type: 'string', enum: ['top', 'right', 'bottom', 'left']}, botCount: {type: 'integer', minimum: 0, maximum: 1_000_000}}),
  required: ['visible', 'name', 'motion', 'edge', 'botCount']};
const outputs = Object.fromEntries(Object.keys(inputs).map(key => [key, status]));
const capabilities = {status: 'botbar.read', show: 'botbar.display', hide: 'botbar.display', configure: 'botbar.configure'};
function manifest(version = '0.1.0') {
  const contribution = (method, title) => ({id: 'botbar.' + method, title, method,
    input: inputs[method], capabilities: [capabilities[method]]});
  return {schema: 'openbot.desktop-plugin/1', id: 'botbar', name: 'BotBar', version, hostApi: '^1.1.0',
    platforms: ['darwin'], architectures: ['arm64', 'x64'], minimumOS: {},
    runtime: {kind: 'node-process', node: '>=22 <26', nativeAddons: false}, entry: 'worker.cjs', dataVersion: 1,
    capabilities: ['botbar.read', 'botbar.display', 'botbar.configure'],
    contributions: {tools: [], actions: [contribution('show', 'Show BotBar'), contribution('hide', 'Hide BotBar')],
      settings: [contribution('configure', 'BotBar settings')], panels: [contribution('status', 'BotBar status')]}, nativeHelpers: []};
}
module.exports = {inputs, outputs, capabilities, manifest};
