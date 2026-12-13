'use strict';

// The worker contains no recording, filesystem, network or process authority.
// The host broker owns authorization, the selected recording, and publication.
const MESSAGES = new Set(['视频已保存','视频已保存，但未识别到语音字幕','已取消']);
exports.createPlugin = async () => ({
  async invoke(method, input, context) {
    if (method !== 'process') throw new Error('Unsupported OpenScreen command');
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !['mediaHandle','captions','annotation'].includes(k)) || typeof input.mediaHandle !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(input.mediaHandle) || typeof input.captions !== 'boolean' || typeof input.annotation !== 'string' || input.annotation.length > 200 || /[\x00-\x1f\x7f]/.test(input.annotation)) throw new Error('Invalid OpenScreen request');
    if (!context || typeof context.call !== 'function' || context.signal?.aborted) throw new Error('OpenScreen request cancelled or unavailable');
    const result = await context.call('openscreen.process', {mediaHandle:input.mediaHandle,captions:input.captions,annotation:input.annotation});
    if (context.signal?.aborted) throw new Error('OpenScreen request cancelled');
    if (!result || !/^[a-f0-9]{32}$/.test(result.id) || result.state !== 'running') throw new Error('Invalid OpenScreen job result');
    const safe = {id:result.id,state:result.state};
    return safe;
  },
  async close() {}
});
