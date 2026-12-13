import { randomUUID } from 'node:crypto'
import { copyJson, matchesSchema } from './protocol.js'

export function targetKey({ appId, scope, targetId }) {
  return JSON.stringify([appId, scope, targetId ?? null])
}

function settingKey({ target, settingId }) {
  return JSON.stringify([targetKey(target), settingId])
}

export function createMemoryProposalStore() {
  const records = new Map()
  return {
    insert(record) {
      if (records.has(record.proposalId)) throw new Error('Duplicate proposal ID')
      records.set(record.proposalId, copyJson(record))
    },
    get(proposalId) {
      const record = records.get(proposalId)
      return record ? copyJson(record) : null
    },
    transition(proposalId, from, update) {
      const record = records.get(proposalId)
      if (record?.state !== from) return false
      records.set(proposalId, { ...record, ...copyJson(update) })
      return true
    },
  }
}

export function createMemoryAdapter(initialSettings) {
  const settings = new Map()
  const receipts = new Map()
  for (const item of initialSettings) {
    const { target, settingId, value, activation = 'effective', writeActivation = 'effective' } = item
    const snapshot = { value, revision: randomUUID(), activation }
    const key = settingKey(item)
    if (!matchesSchema('target', target) || !matchesSchema('settingId', settingId) ||
        !matchesSchema('snapshot', snapshot) ||
        !matchesSchema('snapshot', { ...snapshot, activation: writeActivation }) ||
        settings.has(key)) {
      throw new TypeError('Invalid or duplicate initial setting')
    }
    settings.set(key, { snapshot: copyJson(snapshot), writeActivation })
  }

  return {
    read(address) {
      const stored = settings.get(settingKey(address))
      return stored ? copyJson(stored.snapshot) : null
    },
    commit(args) {
      const key = settingKey(args)
      const receiptKey = JSON.stringify([key, args.proposalId])
      if (receipts.has(receiptKey)) return

      const verdict = args.admit()
      if (verdict !== 'allowed') {
        receipts.set(receiptKey, { state: verdict })
        return
      }
      const stored = settings.get(key)
      if (!stored || stored.snapshot.revision !== args.expectedRevision) {
        receipts.set(receiptKey, { state: 'conflict' })
        return
      }

      const snapshot = {
        value: copyJson(args.value),
        revision: randomUUID(),
        activation: stored.writeActivation,
      }
      // A synchronous turn makes the compare, write, and receipt indivisible here.
      settings.set(key, { ...stored, snapshot })
      receipts.set(receiptKey, { state: 'committed', snapshot })
    },
    receipt(address) {
      const key = JSON.stringify([settingKey(address), address.proposalId])
      const saved = receipts.get(key)
      return saved ? copyJson(saved) : null
    },
    activate(address) {
      const key = settingKey(address)
      const stored = settings.get(key)
      if (!stored) return false
      settings.set(key, { ...stored, snapshot: { ...stored.snapshot, activation: 'effective' } })
      return true
    },
  }
}
