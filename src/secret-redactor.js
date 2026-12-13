'use strict';

const { SECRET_PATTERNS, redactSecrets: canonicalRedactSecrets } = require('./protocol-sanitizer');

/**
 * Redact recognized secret literals from text via canonical protocol-sanitizer rules.
 * Preserves `{ text, hits }` return shape for all existing callers.
 */
function redactSecrets(value, options) {
  return canonicalRedactSecrets(value, options);
}

module.exports = { SECRET_PATTERNS, redactSecrets };
