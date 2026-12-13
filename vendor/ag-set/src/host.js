import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  OPERATIONS,
  PROTOCOL_VERSION,
  compileValueSchema,
  copyJson,
  matchesSchema,
} from './protocol.js'
import { createMemoryProposalStore, targetKey } from './memory.js'

const messages = Object.freeze({
  INVALID_REQUEST: 'The request does not match this operation.',
  UNSUPPORTED_VERSION: 'The requested protocol version is not supported.',
  UNAVAILABLE: 'This setting or proposal is unavailable to the caller.',
  READ_ONLY: 'This setting is read-only.',
  INVALID_VALUE: 'The value does not match the setting schema.',
  REVISION_CONFLICT: 'The setting has changed. Read it before proposing again.',
  INVALID_STATE: 'The proposal cannot be decided in its current state.',
  BACKEND_UNAVAILABLE: 'The settings service could not complete the request.',
})

class RequestError extends Error {
  constructor(code) {
    super(messages[code])
    this.code = code
  }
}

function fail(code) {
  throw new RequestError(code)
}

function errorResponse(error) {
  const code = error instanceof RequestError ? error.code : 'BACKEND_UNAVAILABLE'
  return { protocolVersion: PROTOCOL_VERSION, ok: false, error: { code, message: messages[code] } }
}

function success(operation, result) {
  const envelope = { protocolVersion: PROTOCOL_VERSION, ok: true, result }
  if (!matchesSchema(operation + 'Response', envelope)) fail('BACKEND_UNAVAILABLE')
  return envelope
}

function registerTargets(targets) {
  const registry = new Map()
  for (const entry of targets) {
    const { title, adapter, settings } = entry
    if (!matchesSchema('target', entry.target) || !matchesSchema('title', title) ||
        !Array.isArray(settings) || !['read', 'commit', 'receipt'].every(method => typeof adapter?.[method] === 'function')) {
      throw new TypeError('Invalid application settings target or adapter')
    }

    const target = Object.freeze(copyJson(entry.target))
    const key = targetKey(target)
    if (registry.has(key)) throw new TypeError('Duplicate application settings target')
    const descriptors = new Map()

    for (const definition of settings) {
      const { secret = false, ...data } = definition
      if (typeof secret !== 'boolean' || !matchesSchema('descriptor', data) || descriptors.has(data.settingId)) {
        throw new TypeError('Invalid or duplicate setting descriptor')
      }
      const descriptor = copyJson(data)
      descriptors.set(descriptor.settingId, { descriptor, secret, validateValue: compileValueSchema(descriptor.valueSchema) })
    }
    registry.set(key, { target, title, descriptors, adapter })
  }
  return registry
}

export function createAgSetHost({
  targets,
  authorize,
  proposals = createMemoryProposalStore(),
  proposalTtlMs = 300_000,
  now = Date.now,
}) {
  if (!Array.isArray(targets) || typeof authorize !== 'function' || typeof now !== 'function' ||
      !Number.isSafeInteger(proposalTtlMs) || proposalTtlMs <= 0 ||
      !['insert', 'get', 'transition'].every(method => typeof proposals?.[method] === 'function')) {
    throw new TypeError('Invalid AG Set host options')
  }
  const registry = registerTargets(targets)

  function permitted(principalId, action, entry, settingId, requesterId) {
    try {
      return authorize({ principalId, action, target: entry.target, settingId, requesterId }) === true
    } catch {
      return false
    }
  }

  function access(principalId, target, settingId, action = 'read') {
    const entry = registry.get(targetKey(target))
    const setting = entry?.descriptors.get(settingId)
    if (!setting || setting.secret || !permitted(principalId, 'read', entry, settingId)) fail('UNAVAILABLE')
    if (action === 'write') {
      if (!setting.descriptor.writable) fail('READ_ONLY')
      if (!permitted(principalId, 'write', entry, settingId)) fail('UNAVAILABLE')
    }
    return { entry, setting }
  }

  function catalog(principalId, { target }) {
    const candidates = target ? [registry.get(targetKey(target))].filter(Boolean) : registry.values()
    const targets = []
    for (const entry of candidates) {
      const settings = []
      for (const [settingId, setting] of entry.descriptors) {
        if (setting.secret || !permitted(principalId, 'read', entry, settingId)) continue
        const descriptor = copyJson(setting.descriptor)
        descriptor.writable &&= permitted(principalId, 'write', entry, settingId)
        settings.push(descriptor)
      }
      if (settings.length > 0) targets.push({ target: entry.target, title: entry.title, settings })
    }
    return { targets }
  }

  async function readSnapshot(principalId, target, settingId, action) {
    const { entry, setting } = access(principalId, target, settingId, action)
    const snapshot = await entry.adapter.read({ target, settingId })
    access(principalId, target, settingId, action)
    if (!matchesSchema('snapshot', snapshot) || !setting.validateValue(snapshot.value)) fail('BACKEND_UNAVAILABLE')
    return copyJson(snapshot)
  }

  async function read(principalId, { target, settingId }) {
    return { target, settingId, snapshot: await readSnapshot(principalId, target, settingId, 'read') }
  }

  function proposalPreview({ proposalId, state, target, settingId, before, value, expiresAt }) {
    return copyJson({ proposalId, state, target, settingId, before, proposedValue: value, expiresAt })
  }

  async function propose(principalId, { target, settingId, expectedRevision, value }) {
    const { setting } = access(principalId, target, settingId, 'write')
    if (!setting.validateValue(value)) fail('INVALID_VALUE')
    const before = await readSnapshot(principalId, target, settingId, 'write')
    if (before.revision !== expectedRevision) fail('REVISION_CONFLICT')

    const proposalId = randomUUID()
    const expiresAt = now() + proposalTtlMs
    const state = setting.descriptor.confirmation === 'required' ? 'awaiting_confirmation' : 'ready'
    const record = { proposalId, principalId, target, settingId, expectedRevision, before, value, expiresAt, state }
    await proposals.insert(record)
    access(principalId, target, settingId, 'write')
    return proposalPreview(record)
  }

  async function ownedProposal(principalId, proposalId, action) {
    const proposal = await proposals.get(proposalId)
    if (!proposal || proposal.principalId !== principalId) fail('UNAVAILABLE')
    access(principalId, proposal.target, proposal.settingId, action)
    return proposal
  }

  async function outcome(proposal) {
    const { proposalId, state, target, settingId, principalId } = proposal
    if (state !== 'applying') {
      const expired = state !== 'declined' && now() >= proposal.expiresAt
      return { proposalId, state: expired ? 'expired' : state }
    }

    const { entry, setting } = access(principalId, target, settingId)
    let receipt
    try {
      receipt = await entry.adapter.receipt({ target, settingId, proposalId })
    } catch {
      // A missing or unreachable receipt cannot establish the commit outcome.
    }
    access(principalId, target, settingId)

    if (!matchesSchema('adapterReceipt', receipt)) return { proposalId, state: 'unknown' }
    if (receipt.state === 'committed' && (
      receipt.snapshot.revision === proposal.expectedRevision ||
      !setting.validateValue(receipt.snapshot.value) ||
      !isDeepStrictEqual(receipt.snapshot.value, proposal.value)
    )) {
      return { proposalId, state: 'unknown' }
    }
    return { proposalId, ...copyJson(receipt) }
  }

  function admit(proposal, entry, setting) {
    if (now() >= proposal.expiresAt) return 'expired'
    const { principalId, settingId, approvedBy } = proposal
    const canWrite = permitted(principalId, 'read', entry, settingId) &&
      permitted(principalId, 'write', entry, settingId)
    const hasApproval = setting.descriptor.confirmation === 'none' ||
      (typeof approvedBy === 'string' && permitted(approvedBy, 'approve', entry, settingId, principalId))
    return canWrite && hasApproval ? 'allowed' : 'denied'
  }

  async function apply(principalId, { proposalId }) {
    const proposal = await ownedProposal(principalId, proposalId, 'read')
    if (proposal.state !== 'ready' || now() >= proposal.expiresAt) return outcome(proposal)

    access(principalId, proposal.target, proposal.settingId, 'write')
    if (!await proposals.transition(proposalId, 'ready', { state: 'applying' })) {
      return outcome(await ownedProposal(principalId, proposalId, 'read'))
    }
    const entry = registry.get(targetKey(proposal.target))
    const setting = entry.descriptors.get(proposal.settingId)
    try {
      await entry.adapter.commit({
        target: copyJson(proposal.target),
        settingId: proposal.settingId,
        expectedRevision: proposal.expectedRevision,
        value: copyJson(proposal.value),
        proposalId,
        admit: () => admit(proposal, entry, setting),
      })
    } catch {
      // The adapter may have committed before the call failed. Consult its receipt.
    }
    return outcome({ ...proposal, state: 'applying' })
  }

  async function status(principalId, { proposalId }) {
    return outcome(await ownedProposal(principalId, proposalId, 'read'))
  }

  const handlers = { catalog, read, propose, apply, status }

  function bind(principalId) {
    if (typeof principalId !== 'string' || principalId.length === 0) throw new TypeError('A trusted principal is required')
    return Object.freeze({
      async call(operation, input) {
        try {
          if (!OPERATIONS.includes(operation)) fail('INVALID_REQUEST')
          if (typeof input?.protocolVersion === 'string' && input.protocolVersion !== PROTOCOL_VERSION) {
            fail('UNSUPPORTED_VERSION')
          }
          if (!matchesSchema(operation + 'Request', input)) fail('INVALID_REQUEST')
          return success(operation, await handlers[operation](principalId, copyJson(input)))
        } catch (error) {
          return errorResponse(error)
        }
      },
    })
  }

  async function approvalCandidate(principalId, proposalId) {
    if (typeof principalId !== 'string' || !principalId || !matchesSchema('proposalId', proposalId)) {
      fail('INVALID_REQUEST')
    }
    const proposal = await proposals.get(proposalId)
    if (!proposal) fail('UNAVAILABLE')
    const { entry } = access(proposal.principalId, proposal.target, proposal.settingId, 'write')
    if (!permitted(principalId, 'approve', entry, proposal.settingId, proposal.principalId)) fail('UNAVAILABLE')
    if (proposal.state !== 'awaiting_confirmation') fail('INVALID_STATE')
    return proposal
  }

  async function review({ principalId, proposalId } = {}) {
    try {
      const proposal = await approvalCandidate(principalId, proposalId)
      if (now() >= proposal.expiresAt) fail('INVALID_STATE')
      return success('propose', proposalPreview(proposal))
    } catch (error) {
      return errorResponse(error)
    }
  }

  async function decide({ principalId, proposalId, approve } = {}) {
    try {
      if (typeof approve !== 'boolean') fail('INVALID_REQUEST')
      const proposal = await approvalCandidate(principalId, proposalId)
      if (now() >= proposal.expiresAt) return success('status', { proposalId, state: 'expired' })

      const update = approve ? { state: 'ready', approvedBy: principalId } : { state: 'declined' }
      if (!await proposals.transition(proposalId, 'awaiting_confirmation', update)) fail('INVALID_STATE')
      return success('status', { proposalId, state: update.state })
    } catch (error) {
      return errorResponse(error)
    }
  }

  return Object.freeze({ bind, review, decide })
}
