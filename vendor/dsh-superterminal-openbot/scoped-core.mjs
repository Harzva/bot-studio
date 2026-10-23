// OpenBot scoped local port of the MIT upstream NativeTerminals core.
// Exact sources and hashes: upstream/, provenance.json. No DSH agent/session is fabricated.
import { randomUUID } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { requests } from './upstream/remote.mjs'
import { CommandJournal } from './upstream/command-journal.mjs'
const OUTPUT_BYTES = 8 * 1024 * 1024
const READ_CHARS = 64 * 1024
export class ScopedTerminalCore {
  constructor(spawn) { this.spawn = spawn; this.owners = new Map(); this.stopped = false }
  current(owner) { if (this.stopped || owner.disposed) throw new Error('Terminal BOT scope is closed') }
  owned(owner) { this.current(owner); let state=this.owners.get(owner); if(!state) {state={entries:new Map(),opens:new Map()};this.owners.set(owner,state)} return state }
  entry(owner, id) {
    const entry = this.owned(owner).entries.get(id)
    if (!entry || entry.dismissed) throw new Error('当前会话没有这个终端')
    return entry
  }


  summary(entry) {
    return { id: entry.id, launcher: entry.launcher, pid: entry.remote ? null : entry.handle?.pid ?? null, state: entry.state,
      rows: entry.rows, cols: entry.cols, writer: entry.writer, exitCode: entry.exitCode ?? null,
      ...(entry.execution ? { execution: { ...entry.execution } } : {}) }
  }

  // Optional synchronous Host-only observation. No output, writer lease,
  // credentials, or input controls cross this interface.

  async open(owner, request, signal) {
    const input = requests.open.parse(request)
    signal?.throwIfAborted()
    const state = this.owned(owner)
    const payload = JSON.stringify([input.launcher, input.rows, input.cols, input.remote?.targetId ?? null, input.remote?.cwd ?? null])
    const previous = state.opens.get(input.requestId)
    if (previous) {
      if (previous.payload !== payload) throw new Error('创建请求标识已被使用')
      return previous.result
    }
    if (input.remote) throw new Error("Remote terminals are not supported")
    if ([...state.entries.values()].filter(item => !item.dismissed).length >= 12) throw new Error('同一会话最多打开 12 个终端')
    if (state.opens.size >= 256) throw new Error('本会话已达到终端创建次数上限，请新建会话')
    const entry = { guard: owner.openGuards.get(input.requestId), id: randomUUID(), launcher: input.launcher, rows: input.rows, cols: input.cols,
      writer: null, lease: null, sequence: 0, state: 'starting', settled: false,
      remoteRequest: input.remote,
      execution: input.remote ? { kind: 'ssh', label: input.remote.targetId, targetId: input.remote.targetId, cwd: input.remote.cwd }
        : { kind: 'local', label: '本机', cwd: owner.cwd },
      data: [], bytes: 0, baseOffset: 0, offset: 0, dismissed: false, controller: new AbortController() }
    state.entries.set(entry.id, entry) // Reserve before any await; sandbox changes must see pending allocation.
    const result = this.spawn(owner, entry, signal)
    state.opens.set(input.requestId, { launcher: input.launcher, payload, result })
    return result
  }


  append(entry, data) {
    if (!data) return
    // Character offsets cross JSON losslessly; retained memory is bounded in UTF-8 bytes.
    const bytes = Buffer.byteLength(data)
    entry.data.push({ start: entry.offset, text: data, bytes })
    entry.offset += data.length
    entry.bytes += bytes
    while ((entry.bytes > OUTPUT_BYTES || entry.data.length > 8192) && entry.data.length) {
      const removed = entry.data.shift()
      entry.bytes -= removed.bytes
      entry.baseOffset = removed.start + removed.text.length
    }
  }


  async consume(entry, handle = entry.handle) {
    const decoder = new StringDecoder('utf8')
    const receive = value => this.append(entry, entry.commands ? entry.commands.feed(value) : value)
    try {
      for await (const data of handle.output) receive(decoder.write(data))
      receive(decoder.end())
      if (entry.commands) this.append(entry, entry.commands.end())
    } catch {
      if (entry.remote) {
        void this.disconnectRemote(entry, handle).catch(() => { entry.state = 'cleanup-error' })
        return
      }
      if (entry.commands) this.append(entry, entry.commands.end())
      entry.state = 'error'
      // Start cleanup without awaiting our own consumer from within it.
      void this.settle(entry).catch(() => { entry.state = 'cleanup-error' })
    }
  }


  async settle(entry) {
    if (entry.cleanup) return entry.cleanup
    entry.lease = null
    entry.writer = null
    if (entry.state !== 'error') entry.state = 'closing'
    entry.cleanup = (async () => {
      if (entry.remote) {
        entry.closingRemote = true
        entry.controller.abort()
        await entry.reconnecting?.catch(() => {})
        const results = await Promise.allSettled([this.remoteExecution.close(entry), (async () => {
          await entry.handle?.terminate()
          await entry.consume
        })()])
        const rejected = results.find(result => result.status === 'rejected')
        if (rejected) throw rejected.reason
      } else {
        await entry.handle?.terminate()
        await entry.consume
        await entry.shellIntegration?.dispose()
      }
      entry.settled = true
      entry.state = entry.state === 'error' ? 'error' : 'exited'
    })()
    try { await entry.cleanup }
    catch (error) {
      entry.cleanup = undefined
      entry.state = 'cleanup-error'
      throw entry.remote ? remoteExecutionFailure(error) : error
    }
  }


  async read(owner, request, signal) {
    const input = requests.read.parse(request)
    signal?.throwIfAborted()
    const entry = this.entry(owner, input.terminalId)
    const gap = input.offset < entry.baseOffset || input.offset > entry.offset
    let data = ''
    if (!gap) {
      for (const chunk of entry.data) {
        if (chunk.start + chunk.text.length <= input.offset) continue
        data += chunk.text.slice(Math.max(0, input.offset - chunk.start), Math.max(0, input.offset - chunk.start) + READ_CHARS - data.length)
        if (data.length >= READ_CHARS) break
      }
    }
    // Preserve Unicode scalar pairs across bounded reads.
    if (data.length && /[\uD800-\uDBFF]/.test(data.at(-1))) data = data.slice(0, -1)
    return { data, nextOffset: gap ? input.offset : input.offset + data.length, baseOffset: entry.baseOffset,
      gap, state: entry.state, exitCode: entry.exitCode ?? null }
  }


  async commands(owner, request, signal) {
    const input = requests.commands.parse(request)
    signal?.throwIfAborted()
    const entry = this.entry(owner, input.terminalId)
    const journal = entry.commands ?? new CommandJournal(null, entry.remoteRequest
      ? '远程终端保留原生画面，暂不记录远端命令块'
      : 'Agent 终端保留原生界面，仅普通 Shell 支持命令记录')
    const snapshot = journal.snapshot(input.lastN)
    const query = input.query?.trim().toLocaleLowerCase()
    const total = snapshot.records.length
    snapshot.records = snapshot.records.filter(record => (!input.status || record.status === input.status) &&
      (!query || (record.command + '\n' + record.output).toLocaleLowerCase().includes(query)))
    return { terminalId: entry.id, ...snapshot, total }
  }

  async rerun(owner, request, signal, guard) {
    const input = requests.rerun.parse(request)
    signal?.throwIfAborted()
    const entry = this.writable(owner, input)
    if (input.sequence !== entry.sequence) throw new Error('输入顺序不确定，已拒绝重复或过期重跑')
    if (entry.launcher !== 'shell' || entry.remote || entry.commands?.status !== 'ready' || entry.commands.active || entry.rerunning || !entry.commands.promptRevision || entry.inputAtPrompt === entry.commands.promptRevision) throw new Error('请等待本机 Shell 空闲后重跑')
    const record = entry.commands.records.find(item => item.id === input.commandId)
    if (!record || record.commandTruncated || !['succeeded', 'failed'].includes(record.status) || /[\x00-\x1f\x7f]/.test(record.command)) throw new Error('只有完整且已结束的单行命令可以重跑')
    // The transcript is data. Only this explicit, lease-fenced user/approved Bot action executes it.
    entry.rerunning = true
    try {
      const foreground = await entry.handle.inspectForeground()
      signal?.throwIfAborted()
      guard?.()
      this.writable(owner, input)
      if (input.sequence !== entry.sequence || entry.commands.active || entry.inputAtPrompt === entry.commands.promptRevision || foreground?.processGroupId !== entry.handle.pid ) throw new Error('Shell 状态已变化，请检查终端后重试')
      entry.sequence++ // Consume before the side effect. Unknown delivery is never replayed.
      entry.inputAtPrompt = entry.commands.promptRevision
      await entry.handle.write(record.command + '\r')
      return { nextSequence: entry.sequence }
    } finally { entry.rerunning = false }
  }

  async claim(owner, request, signal) {
    const input = requests.claim.parse(request)
    signal?.throwIfAborted()
    const entry = this.entry(owner, input.terminalId)
    if (!['running', 'cleanup-error', 'disconnected'].includes(entry.state) && !(entry.remote && entry.state === 'exited' && !entry.settled)) throw new Error('终端未在运行')
    if (entry.writer !== input.viewerId || !entry.lease) {
      entry.writer = input.viewerId
      entry.lease = randomUUID()
      entry.sequence = 0
    }
    return { lease: entry.lease, nextSequence: entry.sequence }
  }


  writable(owner, input) {
    const entry = this.entry(owner, input.terminalId)
    if (entry.state !== 'running') throw new Error('终端未在运行')
    if (!entry.lease || entry.lease !== input.lease) throw new Error('输入控制权已失效，请重新接管')
    return entry
  }


  async write(owner, request, signal) {
    const input = requests.write.parse(request)
    signal?.throwIfAborted()
    const entry = this.writable(owner, input)
    if (input.sequence !== entry.sequence) throw new Error('输入顺序不确定，已拒绝重复或过期按键，请重新接管')
    if (entry.rerunning) throw new Error('正在提交重跑，请等待结果')
    entry.inputAtPrompt = entry.commands?.promptRevision
    entry.sequence++ // Fence before write; an uncertain delivery is never automatically retried.
    await entry.handle.write(input.data)
    return { nextSequence: entry.sequence }
  }


  async resize(owner, request, signal) {
    const input = requests.resize.parse(request)
    signal?.throwIfAborted()
    const entry = this.writable(owner, input)
    await entry.handle.resize(input.rows, input.cols)
    entry.rows = input.rows
    entry.cols = input.cols
    return { rows: entry.rows, cols: entry.cols }
  }


  async close(owner, request, signal) {
    const input = requests.close.parse(request)
    signal?.throwIfAborted()
    const entry = this.entry(owner, input.terminalId)
    if (!entry.settled && !(entry.remote && entry.state === 'exited') && (!entry.lease || entry.lease !== input.lease)) throw new Error('输入控制权已失效，请重新接管')
    const results = await Promise.allSettled([this.settle(entry)])
    const rejected = results.find(result => result.status === 'rejected')
    if (rejected) throw rejected.reason
    entry.dismissed = true
    entry.data = []
    entry.bytes = 0
    this.owners.get(owner)?.entries.delete(entry.id)
    return { closed: true }
  }


}
