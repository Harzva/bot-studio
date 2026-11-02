'use strict';

// Only the trusted desktop window receives this port. Publishing requires a
// native confirmation of the exact persisted candidate, never a renderer flag.
function createWorkspaceExperienceOwner({ getService, assertOpen, confirmPublish }) {
  if (typeof confirmPublish !== 'function') throw new TypeError('A desktop sharing confirmation is required');
  const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
  return Object.freeze({
    async invoke(input) {
      assertOpen();
      const service = await getService();
      assertOpen();
      if (input?.action !== 'publish') return service.experience(input);
      const { candidates } = service.experience({ action: 'list', spaceId: input.spaceId, botId: input.botId });
      const candidate = candidates.find(item => item.id === input.candidateId);
      if (!candidate) fail('EXPERIENCE_NOT_FOUND', '当前实例没有此经验候选。');
      if (candidate.revision !== input.expectedRevision || candidate.digest !== input.expectedDigest) {
        fail('STALE_REVISION', '经验候选已变化，请重新读取并核对。');
      }
      if (candidate.status !== 'accepted') fail('EXPERIENCE_REVIEW_REQUIRED', '须先核对来源结果并完成人工验收。');
      const approved = await confirmPublish(structuredClone(candidate));
      assertOpen();
      if (approved !== true) return { ok: true, cancelled: true };
      // The service rechecks membership, source, candidate CAS, digest and class
      // revision after the asynchronous dialog, before persisting publish intent.
      return service.experience({ ...input, shareConfirmed: true });
    }
  });
}

module.exports = { createWorkspaceExperienceOwner };
