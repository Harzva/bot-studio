'use strict';
// Declaration only. Test-only immutable source; NO helper hashes, identity
// fixtures, source-tuple admission or production registry registration.
const profile = {
  schema: 1, id: 'native-appkit-messaging-fixture-v16', fixtureOnly: true, literalInsertion: 'ax-value-empty-v1',
  bundleId: 'online.harzva.openbot.semantic-messaging-fixture.v16', windowRole: 'main',
  nodes: [
    { key: 'root', identifier: 'root', role: 'AXWindow', parent: null },
    { key: 'account-region', identifier: 'account-region', role: 'AXToolbar', parent: 'root' },
    { key: 'account', identifier: 'account', role: 'AXStaticText', parent: 'account-region', textAttribute: 'AXValue', textKind: 'text' },
    { key: 'conversation-region', identifier: 'conversation-region', role: 'AXToolbar', parent: 'root', textAttribute: 'AXValue', textKind: 'value' },
    { key: 'conversation', identifier: 'conversation', role: 'AXStaticText', parent: 'conversation-region', textAttribute: 'AXValue', textKind: 'text' },
    { key: 'messages', identifier: 'messages', role: 'AXGroup', parent: 'root' },
    { key: 'composer', identifier: 'composer', role: 'AXTextArea', parent: 'root', textAttribute: 'AXValue', textKind: 'value' },
  ],
  account: { node: 'account', region: 'account-region' },
  conversation: { node: 'conversation', region: 'conversation-region', typeNode: 'conversation-region' },
  composer: 'composer',
  messages: { container: 'messages', bubble: { role: 'AXGroup', identifierPrefix: 'bubble:',
    text: { role: 'AXStaticText', identifierSuffix: '-text', attribute: 'AXValue' },
    ownership: { role: 'AXStaticText', identifierSuffix: '-ownership', attribute: 'AXValue', equals: 'outgoing' } } },
};
function freeze(value) { Object.values(value).forEach(item => { if (item && typeof item === 'object') freeze(item); }); return Object.freeze(value); }
module.exports = freeze(profile);
