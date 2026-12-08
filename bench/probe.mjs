import { createServer as createTcp } from 'node:net'
import { createServer as createHttp } from 'node:http'
import { createInterface } from 'node:readline'
import { readFile } from 'node:fs/promises'

const [name, port = '0', inventory = 'data/site.json'] = process.argv.slice(2)
const { devices, site = {} } = JSON.parse(await readFile(inventory, 'utf8'))
const device = devices.find(candidate => candidate.name === name)
if (!device) throw new Error('请指定台架登记中的设备')

const ringGeometry = site.ring ?? { slots: 8, blockBytes: 256, exportBytesPerSecond: 512 }
const wrap = site.wrap ?? 256

let boot = 1
let sequence = 0
let tick = device.offset
let payload = device.idle
let lastRetained = null

/**
 * 台架之外的“真实”状态。寄存器只有 values 一项，锁入/导出/释放
 * 都必须通过 read 回读这些状态来确认，不能由请求本身当作已落盘。
 */
const state = {
  kind: name,
  ring: null,
  edge: null,
  receiver: null,
  torque: null,
}

function resetState() {
  if (name === 'ring') {
    state.ring = {
      slots: Array.from({ length: ringGeometry.slots }, () => null),
      dropped: [],
      evicted: [],
      lockRequests: [],
      writes: 0,
    }
  } else if (name === 'edge') {
    state.edge = {
      exports: [],
      current: null,
      buffer: [],
      outlet: {
        blockBytes: ringGeometry.blockBytes,
        bytesPerSecond: ringGeometry.exportBytesPerSecond,
        normalSends: 0,
        blockedNormalSends: 0,
        deferredNormalSends: 0,
        independentSubscription: 'active',
      },
    }
  } else if (name === 'receiver') {
    state.receiver = { jobs: [] }
  } else if (name === 'torque') {
    state.torque = { boundaries: [], lastShift: null }
  }
}
resetState()

const counter = n => Number.isInteger(n) && n >= 0 && n <= 65535

function slotView(slot) {
  return slot ? { ...slot } : null
}

function ringSummary() {
  const ring = state.ring
  const occupied = ring.slots.filter(Boolean)
  return {
    slots: ringGeometry.slots,
    free: ring.slots.filter(slot => !slot).length,
    occupied: occupied.length,
    locked: occupied.filter(slot => slot.locked).map(slot => slot.block),
    blocks: occupied.map(slot => slot.block),
    entries: ring.slots.map(slotView),
    dropped: ring.dropped.slice(),
    evicted: ring.evicted.slice(),
    lockRequests: ring.lockRequests.slice(),
    writes: ring.writes,
  }
}

function edgeSummary() {
  const edge = state.edge
  const current = edge.current ? { ...edge.current } : null
  return {
    current,
    exports: edge.exports.map(item => ({ ...item })),
    bufferBlocks: edge.buffer.slice(),
    outlet: { ...edge.outlet },
    // 待写回执不是已腾出的环位：只有实际 received 才进入 received。
    pending: edge.exports.filter(item => !item.received).map(item => [item.start, item.end]),
    received: edge.exports.filter(item => item.received).map(item => [item.start, item.end]),
    // 独立通道订阅的状态与出口争用分开，便于核对“不被连带暂停”。
    independentSubscription: edge.outlet.independentSubscription,
  }
}

function receiverSummary() {
  return { jobs: state.receiver.jobs.map(item => ({ ...item })) }
}

function torqueSummary() {
  return {
    boundaries: state.torque.boundaries.slice(),
    lastShift: state.torque.lastShift,
  }
}

function applyRingSample(values) {
  const [block, axial, peak, clipped, locked] = values
  const ring = state.ring
  ring.writes += 1
  const existing = ring.slots.findIndex(slot => slot && slot.block === block)
  if (existing >= 0) {
    const slot = ring.slots[existing]
    slot.axial = axial
    slot.peak = peak
    slot.clipped = clipped
    if (locked) slot.locked = true
    slot.sequence = sequence
    return { stored: true, replaced: null }
  }
  const slot = { block, axial, peak, clipped, locked: Boolean(locked), sequence, placed: ring.writes }
  const free = ring.slots.findIndex(candidate => !candidate)
  if (free >= 0) {
    ring.slots[free] = slot
    return { stored: true, replaced: null }
  }
  // 锁住的块占用原环。只有未锁的槽可以顶替；全部锁住时新采样实际丢掉。
  const victim = ring.slots
    .map((candidate, index) => ({ candidate, index }))
    .filter(item => item.candidate && !item.candidate.locked)
    .sort((a, b) => a.candidate.placed - b.candidate.placed)[0]
  if (!victim) {
    ring.dropped.push({ block, sequence, reason: 'ring-full-locked' })
    return { stored: false, replaced: null }
  }
  ring.evicted.push({ ...victim.candidate })
  ring.slots[victim.index] = slot
  return { stored: true, replaced: { ...victim.candidate } }
}

function applyRingConfig(values) {
  const [block, , , , locked] = values
  const ring = state.ring
  const index = ring.slots.findIndex(slot => slot && slot.block === block)
  if (index >= 0) {
    // 寄存器写入只代表“请求”；实际锁入由回读的 slot.locked 见证。
    ring.slots[index].locked = Boolean(locked)
    ring.slots[index].sequence = sequence
    ring.lockRequests.push({ block, locked: Boolean(locked), sequence })
    return { applied: true, echoed: ring.slots[index].locked }
  }
  ring.lockRequests.push({ block, locked: Boolean(locked), sequence, applied: false })
  return { applied: false, echoed: null }
}

function applyEdgeRegister(values) {
  const [number, start, end, axial, received] = values
  const edge = state.edge
  const blocks = start <= end
    ? (end - start + 1) % wrap || (start === end ? 1 : wrap)
    : (end + wrap - start + 1)
  const item = {
    number,
    start,
    end,
    axial,
    blocks,
    seconds: Number(((blocks * ringGeometry.blockBytes) / ringGeometry.exportBytesPerSecond).toFixed(3)),
    sequence,
    writtenAt: tick,
    received: Boolean(received),
    receivedAt: received ? tick : null,
  }
  // 同号重写视为对同一回执的更新；收到（received=1）才是实收，
  // 只写 pending 并不把块从环上腾出。
  const prior = edge.exports.find(candidate => candidate.number === number)
  if (prior) Object.assign(prior, item)
  else edge.exports.push(item)
  edge.current = prior ?? item
  if (received) {
    for (let offset = 0; offset < blocks; offset += 1) {
      const block = (start + offset) % wrap
      if (!edge.buffer.includes(block)) edge.buffer.push(block)
    }
  }
  const pending = edge.exports.filter(candidate => !candidate.received)
  // 导出与常态发送争用同一出口：待写回执在出口上占着导出带宽，期间常态
  // 发送只能排队，不能算已发。独立通道订阅走独立缓冲，不随之暂停。
  if (pending.length) edge.outlet.blockedNormalSends += 1
  else edge.outlet.normalSends += 1
  return { applied: true, received: item.received, seconds: item.seconds }
}

function applyReceiverRegister(values) {
  const [number, start, end, claimed] = values
  const receiver = state.receiver
  let job = receiver.jobs.find(candidate => candidate.number === number)
  if (!job) {
    job = { number, start, end, claimed: false, sequence }
    receiver.jobs.push(job)
  }
  job.start = start
  job.end = end
  job.sequence = sequence
  if (claimed) {
    job.claimed = true
    job.claimedAt = tick
  }
  return { applied: true, claimed: job.claimed }
}

function applyTorqueSample(values) {
  const shiftNumber = values[2]
  const torque = state.torque
  if (torque.lastShift !== shiftNumber) {
    torque.boundaries.push({ shift: shiftNumber, clock: tick, sequence })
    torque.lastShift = shiftNumber
  }
  return { boundary: torque.lastShift !== shiftNumber }
}

function handle(raw) {
  let request
  try { request = JSON.parse(raw) } catch { request = {} }
  const { id, verb, clock, values, samples } = request ?? {}
  let status = 'ok'
  let effect = null
  if (!counter(id)) {
    status = 'invalid-request'
  } else if (verb === 'reset') {
    boot = (boot + 1) & 65535
    sequence = 0
    tick = 0
    payload = device.idle
    lastRetained = null
    resetState()
  } else if (verb === 'config' || verb === 'sample') {
    if (verb === 'config' && !device.writable) {
      status = 'read-only'
    } else if (!Array.isArray(values) || values.length !== device.width || !values.every(Number.isFinite) ||
               !counter(clock) || (samples !== undefined &&
               (!Array.isArray(samples) || samples.length > 128 || !samples.every(Number.isFinite)))) {
      status = 'invalid-payload'
    } else {
      sequence = (sequence + 1) & 65535
      tick = clock
      payload = values
      lastRetained = samples ?? null
      if (name === 'ring') {
        effect = verb === 'sample' ? applyRingSample(values) : applyRingConfig(values)
        if (verb === 'sample' && !effect.stored) lastRetained = null
      } else if (name === 'edge') {
        effect = applyEdgeRegister(values)
      } else if (name === 'receiver') {
        effect = applyReceiverRegister(values)
      } else if (name === 'torque') {
        effect = applyTorqueSample(values)
      }
    }
  } else if (verb !== 'read') {
    status = 'invalid-operation'
  }
  return JSON.stringify({
    id: counter(id) ? id : 0,
    name,
    status,
    boot,
    sequence,
    clock: tick,
    values: payload,
    samples: lastRetained,
    state: state.kind === 'ring' ? ringSummary()
      : state.kind === 'edge' ? edgeSummary()
        : state.kind === 'receiver' ? receiverSummary()
          : state.kind === 'torque' ? torqueSummary() : null,
    effect,
  })
}

const server = device.wire === 'http'
  ? createHttp(async (req, res) => {
    res.setHeader('Content-Type', 'application/json')
    if (req.method !== 'POST' || req.url !== '/register') {
      res.writeHead(404).end('{}')
      return
    }
    let input = ''
    for await (const bytes of req) {
      input += bytes
      if (input.length > 8192) {
        res.writeHead(413).end('{}')
        return
      }
    }
    res.end(handle(input))
  })
  : createTcp(socket => {
    socket.on('error', () => socket.destroy())
    const lines = createInterface({ input: socket, crlfDelay: Infinity })
    lines.on('line', line => {
      if (line.length > 8192) socket.destroy()
      else socket.write(handle(line) + '\n')
    })
  })

server.listen(Number(port), '127.0.0.1', () => {
  console.log(JSON.stringify({ name, wire: device.wire, port: server.address().port, slots: ringGeometry.slots }))
})
