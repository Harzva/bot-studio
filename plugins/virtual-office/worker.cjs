'use strict';

exports.createPlugin = async () => ({
  async invoke() {
    throw new Error('Virtual Office has no worker commands');
  },
});
