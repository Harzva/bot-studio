'use strict';

// Product defaults for an unconfigured installation. Existing connections and
// the low-level LLM transport retain their own compatibility defaults.
module.exports = Object.freeze({
  DEFAULT_API_BASE_URL: 'https://api.deepseek.com/v1',
  DEFAULT_API_MODEL: 'deepseek-flash'
});
