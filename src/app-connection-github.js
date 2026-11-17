'use strict';

const { createGithubProtocolClient } = require('./github-oauth-protocol');

function createGithubProvider(options = {}) {
  return createGithubProtocolClient(options, { allowLocalAccount: false });
}

module.exports = { createGithubProvider };
