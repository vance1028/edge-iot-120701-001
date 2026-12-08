// 本地采集日志。设备时钟与序号都是 16 位且会回绕，boot 变化才是重启；
// 备用链路会转来同一采样，必须按运行周期内的记录身份合并，而不是按到达顺序。
//
// 每条记录的 reference 是本地标记秒：若交班资料自带 reference 就用它，
// 否则按 (clock - offset) mod 65536 还原。received 是网关秒，只用于判断
// 迟到和补传，不参与机械时间线。

import { readFile } from 'node:fs/promises'
import { witnessAxis } from './codes.mjs'
import { isCounter } from './validate.mjs'

const HALF = 32768
const FULL = 65536

export function wrapDelta(previous, current) {
  let delta = current - previous
  if (delta < -HALF) delta += FULL
  else if (delta > HALF) delta -= FULL
  return delta
}

export class Journal {
  constructor({ site, devices, warnings = [] }) {
    this.site = site
    this.devices = devices
    this.entries = []
    this.byIdentity = new Map()
    this.runs = new Map()
    this.lastSequence = new Map()
    this.lastClock = new Map()
    this.warnings = warnings
    this.raw = null
    this.exports = []
    // 设备只读回读（read）不能当采样：同一 sequence 会被 read 复用。
    // 回读只进这条独立状态轨，用于核对锁入/导出/实领，不参与采样时间线。
    this.readbacks = []
    this.writebacks = []
  }

  static async fromFiles({ inventory = 'data/site.json', workday = 'data/workday.json', samples = 'data/samples.json' } = {}) {
    const [siteText, workdayText, samplesText] = await Promise.all([
      readFile(inventory, 'utf8'), readFile(workday, 'utf8'), readFile(samples, 'utf8'),
    ])
    const siteJson = JSON.parse(siteText)
    const workdayJson = JSON.parse(workdayText)
    const samplesJson = JSON.parse(samplesText)
    return Journal.fromWorkday(siteJson, workdayJson, samplesJson)
  }

  static fromWorkday(site, workday, samples = null) {
    const devices = new Map(site.devices.map(device => [device.name, device]))
    const journal = new Journal({ site, devices })
    for (const event of workday.events) journal.ingest(event)
    if (samples) journal.attachRaw(samples)
    journal.finalize()
    return journal
  }

  attachRaw(samples) {
    const map = new Map()
    for (const block of samples.blocks) {
      const values = [...block.values]
      const squared = values.reduce((sum, value) => sum + value * value, 0)
      const mean = values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0
      const rms = Math.sqrt(squared / Math.max(values.length, 1))
      map.set(block.block, {
        block: block.block,
        channel: samples.channel,
        values,
        mean: Number(mean.toFixed(3)),
        rms: Number(rms.toFixed(3)),
        peak: values.length ? Math.max(...values) : 0,
      })
    }
    this.raw = map
    return map
  }

  /**
   * 记录一条采样或回读。返回 {duplicate, conflict, runId, ...}。
   * 同一 (device, boot, sequence) 只能有一种数值；不同数值说明身份复用，
   * 必须显式报告冲突而不能静默覆盖。
   */
  ingest(record) {
    const device = this.devices.get(record.device)
    if (!device) throw new Error(`未登记设备 ${record.device}`)
    if (!Array.isArray(record.values) || record.values.length !== device.width) {
      throw new Error(`${record.device} 数值宽度与设备表不符`)
    }
    if (!record.values.every(Number.isFinite)) throw new Error(`${record.device} 含非有限数`)
    for (const field of ['boot', 'sequence', 'clock']) {
      if (!isCounter(record[field])) throw new Error(`${record.device} 的 ${field} 超出 16 位`)
    }
    const offset = device.offset ?? 0
    const reference = Number.isInteger(record.reference)
      ? record.reference
      : ((record.clock - offset) % FULL + FULL) % FULL
    const received = Number.isInteger(record.received) ? record.received : reference

    const identity = [record.device, record.boot, record.sequence].join('/')
    const existing = this.byIdentity.get(identity)
    if (existing) {
      const sameValues = JSON.stringify(existing.values) === JSON.stringify(record.values)
      if (!sameValues) {
        throw new Error(`记录 ${identity} 出现互相矛盾的数值：${JSON.stringify(existing.values)} ≠ ${JSON.stringify(record.values)}`)
      }
      existing.copies.push({ reference, received, relay: record.relay ?? null })
      if (record.relay) existing.relay = record.relay
      // 同一机械记录经由备用链路重复到达：只更新到达信息，不改机械时间。
      existing.received = Math.min(existing.received, received)
      return { duplicate: true, conflict: false, runId: existing.runId, identity }
    }

    const clockKey = `${record.device}/${record.boot}`
    const priorClock = this.lastClock.get(clockKey)
    let clockWrapped = false
    let clockRegression = false
    let clockDelta = 0
    if (priorClock !== undefined) {
      clockDelta = wrapDelta(priorClock, record.clock)
      clockWrapped = record.clock < priorClock && clockDelta > 0
      clockRegression = clockDelta < 0
      if (clockRegression) {
        this.warnings.push(`${record.device} 在 boot=${record.boot} 内时钟倒退且非回绕，可能已复位`)
      }
    }
    this.lastClock.set(clockKey, record.clock)

    const sequenceKey = clockKey
    const previousSequence = this.lastSequence.get(sequenceKey)
    let sequenceWrapped = false
    let sequenceGap = 0
    if (previousSequence !== undefined) {
      sequenceGap = wrapDelta(previousSequence, record.sequence)
      if (sequenceGap < 0) {
        this.warnings.push(`${record.device} 序号倒退且未回绕，记录可能被复位`)
      }
      sequenceWrapped = previousSequence === 65535 && record.sequence === 0
    }
    this.lastSequence.set(sequenceKey, record.sequence)

    const runId = `${record.device}#${record.boot}`
    if (!this.runs.has(runId)) {
      this.runs.set(runId, {
        id: runId,
        device: record.device,
        boot: record.boot,
        observations: [],
        startReference: reference,
        endReference: reference,
        startClock: record.clock,
        startSequence: record.sequence,
        reboots: 0,
      })
    }
    const run = this.runs.get(runId)
    run.observations.push(identity)
    run.startReference = Math.min(run.startReference, reference)
    run.endReference = Math.max(run.endReference, reference)
    run.startClock = Math.min(run.startClock, record.clock)
    run.startSequence = Math.min(run.startSequence, record.sequence)

    const latency = received - reference
    const maxError = device.maxErrorSeconds ?? 0
    const entry = {
      identity,
      device: record.device,
      boot: record.boot,
      sequence: record.sequence,
      clock: record.clock,
      reference,
      received,
      derivedReference: ((record.clock - offset) % FULL + FULL) % FULL,
      values: [...record.values],
      samples: Array.isArray(record.samples) ? [...record.samples] : null,
      relay: record.relay ?? null,
      copies: [],
      runId,
      clockWrapped,
      clockRegression,
      clockDelta,
      sequenceWrapped,
      sequenceGap,
      latency,
      lateDelivery: latency > maxError,
      order: this.entries.length,
    }
    if (entry.derivedReference !== reference) {
      this.warnings.push(`${record.device} ref=${reference} 与 clock 还原 ${entry.derivedReference} 不一致，以交班标记为准`)
    }
    this.entries.push(entry)
    this.byIdentity.set(identity, entry)
    return { duplicate: false, conflict: false, runId, entry, identity }
  }

  /**
   * 设备 read 回读只记状态轨，不并入采样日志：read 会复用当前 sequence，
   * 若当作采样会出现“同一记录不同数值”的假冲突。
   * reference 仍按 clock 还原，供核对“读到的是哪一段”。
   */
  recordReadback(response, { name = null, nowReference = null } = {}) {
    if (response?.status !== 'ok') return { skipped: true, reason: `status=${response?.status}` }
    const deviceName = name ?? response.name
    const device = this.devices.get(deviceName)
    if (!device) throw new Error(`未登记设备 ${deviceName}`)
    const offset = device.offset ?? 0
    const reference = ((response.clock - offset) % FULL + FULL) % FULL
    const item = {
      device: deviceName,
      boot: response.boot,
      sequence: response.sequence,
      clock: response.clock,
      reference,
      received: Number.isInteger(nowReference) ? nowReference : reference,
      values: Array.isArray(response.values) ? [...response.values] : null,
      state: response.state ?? null,
      samples: response.samples ?? null,
    }
    this.readbacks.push(item)
    return item
  }

  /**
   * config/sample 写入后的回显单独入写回轨。config 的 values 是寄存器值，
   * 不是一次真实采样，不能当采样记录参与环周期剖面。
   */
  recordWriteback(response, { name = null, verb = null, nowReference = null } = {}) {
    if (response?.status !== 'ok') return { skipped: true, reason: `status=${response?.status}` }
    const deviceName = name ?? response.name
    const device = this.devices.get(deviceName)
    if (!device) throw new Error(`未登记设备 ${deviceName}`)
    const offset = device.offset ?? 0
    const item = {
      device: deviceName,
      verb,
      id: response.id,
      boot: response.boot,
      sequence: response.sequence,
      clock: response.clock,
      reference: ((response.clock - offset) % FULL + FULL) % FULL,
      received: Number.isInteger(nowReference) ? nowReference : null,
      values: Array.isArray(response.values) ? [...response.values] : null,
      effect: response.effect ?? null,
      state: response.state ?? null,
    }
    this.writebacks.push(item)
    return item
  }

  /**
   * 把设备观测并入日志（只用于 sample/config 产生的真实写入）。
   * 机械时刻按设备 clock 与本机已建的运行周期对应补出；received 记作现在。
   */
  ingestObservation(response, { name = null, nowReference = null, relay = null } = {}) {    if (response?.status !== 'ok') return { skipped: true, reason: `status=${response?.status}` }
    const deviceName = name ?? response.name
    const device = this.devices.get(deviceName)
    if (!device) throw new Error(`未登记设备 ${deviceName}`)
    const priorRun = [...this.runs.values()]
      .filter(run => run.device === deviceName && run.boot === response.boot)
      .sort((a, b) => a.startReference - b.startReference)[0]
    const offset = device.offset ?? 0
    let reference = ((response.clock - offset) % FULL + FULL) % FULL
    if (priorRun) {
      // 同一 boot 内选与上一段 reference 相差不超过半圈的对应；clock 回绕时借助
      // 已建周期起点把它接回同一条时间线，而不是另起一段。
      const anchor = priorRun.startReference
      const raw = response.clock
      const anchorClock = priorRun.startClock ?? raw
      let candidate = ((raw - anchorClock + HALF) % FULL + FULL) % FULL - HALF
      reference = anchor + candidate
      if (reference < 0) reference += FULL
    }
    const received = Number.isInteger(nowReference)
      ? Math.max(nowReference, reference)
      : reference
    return this.ingest({ ...response, device: deviceName, reference, received, relay })
  }

  /** 新盒（edge）登记一次导出。received=1 才代表实收，pending 不算腾位。 */
  addExport(values, { receivedAt = null, source = 'device' } = {}) {
    const [number, start, end, axial, received] = values
    const prior = this.exports.find(item => item.number === number)
    const item = {
      number,
      start,
      end,
      axial,
      received: Boolean(received),
      receivedAt: received ? receivedAt : null,
      source,
      blocks: ringRangeLocal(start, end, this.site?.site?.wrap ?? 256),
    }
    if (prior) Object.assign(prior, item)
    else this.exports.push(item)
    return prior ?? item
  }

  pendingExports() {
    return this.exports.filter(item => !item.received).map(item => [item.start, item.end])
  }

  receivedExports() {
    return this.exports.filter(item => item.received).map(item => [item.start, item.end])
  }

  hasExport(number, start, end) {
    return this.exports.some(item => item.received && item.number === number && item.start === start && item.end === end)
  }

  finalize() {
    this.entries.sort((a, b) => a.reference - b.reference || a.received - b.received || a.order - b.order)
    for (const entry of this.entries) {
      const run = this.runs.get(entry.runId)
      entry.position = run.observations.indexOf(entry.identity)
    }
    // 先把所有周期的记录归位，再算周期剖面；剖面会依赖同期的扭矩转速。
    for (const run of this.runs.values()) {
      const own = run.observations.map(identity => this.byIdentity.get(identity))
      own.sort((a, b) => a.reference - b.reference)
      run.entries = own
      run.endReference = Math.max(run.endReference, ...own.map(item => item.reference))
      run.startReference = Math.min(run.startReference, ...own.map(item => item.reference))
    }
    for (const run of this.runs.values()) {
      if (run.device === 'ring') this.#profile(run)
      else if (run.device === 'torque') this.#shifts(run)
      else run.profile = null
    }
    return this
  }

  #profile(run) {
    const wrap = this.site?.site?.wrap ?? 256
    // 先把块号按只向前绕环解包，再以本地 reference 秒做最小二乘。
    const unwrapped = []
    let prior = null
    for (const entry of run.entries) {
      const rawBlock = entry.values[0]
      if (!Number.isInteger(rawBlock)) continue
      let block = rawBlock
      if (prior !== null) while (block <= prior) block += wrap
      prior = block
      unwrapped.push({ block, raw: rawBlock, reference: entry.reference, clock: entry.clock })
    }
    let secondsPerBlock = null
    if (unwrapped.length >= 2) {
      const n = unwrapped.length
      const meanX = unwrapped.reduce((sum, item) => sum + item.block, 0) / n
      const meanY = unwrapped.reduce((sum, item) => sum + item.reference, 0) / n
      let num = 0
      let den = 0
      for (const item of unwrapped) {
        num += (item.block - meanX) * (item.reference - meanY)
        den += (item.block - meanX) ** 2
      }
      if (den > 0) secondsPerBlock = num / den
    }
    const intervals = []
    for (let index = 1; index < unwrapped.length; index += 1) {
      const blocks = unwrapped[index].block - unwrapped[index - 1].block
      const seconds = unwrapped[index].reference - unwrapped[index - 1].reference
      if (seconds > 0 && blocks > 0) intervals.push(seconds / blocks)
    }
    intervals.sort((a, b) => a - b)
    const median = intervals.length ? intervals[Math.floor(intervals.length / 2)] : null
    // 采样率、轴向标定、转速都随运行周期快照，供日后按当时的口径复盘。
    // 转速取同一运行周期内离周期起点最近的扭矩记录；若扭矩样本尚未到，
    // 取紧随其后的样本并留下偏差秒数，不把后来的转速倒填成“当时值”。
    const torqueRuns = [...this.runs.values()]
      .filter(candidate => candidate.device === 'torque')
    const torques = torqueRuns.flatMap(candidate => candidate.entries.map(entry => ({ entry, run: candidate })))
      .sort((a, b) => a.entry.reference - b.entry.reference)
    const speed = torques
      .map(item => ({ ...item, distance: Math.abs(item.entry.reference - run.startReference) }))
      .sort((a, b) => a.distance - b.distance)[0] ?? null
    run.profile = {
      blocks: unwrapped.map(item => item.raw),
      unwrappedBlocks: unwrapped.map(item => item.block),
      secondsPerBlock: secondsPerBlock === null ? null : Number(secondsPerBlock.toFixed(4)),
      perBlockSecondsMedian: median === null ? null : Number(median.toFixed(4)),
      blocksPerSecond: median === null || median === 0 ? null : Number((1 / median).toFixed(4)),
      calibration: this.site?.site?.shiftWitness?.axisCalibration ?? [],
      speedAtStart: speed?.entry?.values?.[1] ?? null,
      speedShift: speed?.entry?.values?.[2] ?? null,
      speedAtReference: speed?.entry?.reference ?? null,
      speedSkewSeconds: speed ? Number((speed.entry.reference - run.startReference).toFixed(3)) : null,
      speedRunId: speed?.run?.id ?? null,
      snapshotAtReference: run.startReference,
      snapshotBoot: run.boot,
    }
    run.unwrappedBlocks = unwrapped
  }

  #shifts(run) {
    // 换挡边界是扭矩计给出的见证；它可能晚于振动先到，所以先按设备时钟
    // 记在运行周期内，比对时再看 received 迟到。
    const boundaries = []
    let previousShift = null
    for (const entry of run.entries) {
      const shift = entry.values[2]
      if (previousShift !== null && shift !== previousShift) {
        boundaries.push({
          shift,
          fromShift: previousShift,
          reference: entry.reference,
          received: entry.received,
          clock: entry.clock,
          sequence: entry.sequence,
          quality: entry.values[3],
          entry,
        })
      }
      previousShift = shift
    }
    run.profile = { boundaries, shiftsObserved: run.entries.map(entry => entry.values[2]) }
    run.boundaries = boundaries
  }

  run(runId) { return this.runs.get(runId) ?? null }

  runsFor(device) {
    return [...this.runs.values()].filter(run => run.device === device)
      .sort((a, b) => a.startReference - b.startReference)
  }

  latestRun(device) {
    const runs = this.runsFor(device)
    return runs.length ? runs[runs.length - 1] : null
  }

  entryFor(runId, sequence) {
    return this.entries.find(entry => entry.runId === runId && entry.sequence === sequence) ?? null
  }

  /** 按块号取运行周期内的最近一条记录；块号回绕时只在同一周期内向前找。 */
  blockEntry(runId, block, wrap = this.site?.site?.wrap ?? 256) {
    const run = this.runs.get(runId)
    if (!run) return null
    let best = null
    for (const entry of run.entries) {
      const raw = entry.values[0]
      if (!Number.isInteger(raw)) continue
      const distance = (block - raw + wrap) % wrap
      if (!best || distance < best.distance) best = { entry, distance }
    }
    return best && best.distance === 0 ? best.entry : null
  }

  /** 运行周期内按块号的记录缺口。 */
  gaps(runId, from, to) {
    const wrap = this.site?.site?.wrap ?? 256
    const run = this.runs.get(runId)
    if (!run) return []
    const have = new Set(run.entries.map(entry => entry.values[0]))
    const missing = []
    const length = (to - from + wrap) % wrap
    for (let step = 0; step <= length; step += 1) {
      const block = (from + step) % wrap
      if (!have.has(block)) missing.push(block)
    }
    return missing
  }

  rawFor(block) {
    return this.raw?.get(block) ?? null
  }

  axisOf(entry) {
    return witnessAxis(entry?.values?.[1])
  }
}

function ringRangeLocal(from, to, wrap = 256) {
  const blocks = []
  const span = ((to - from + wrap) % wrap) + 1
  for (let step = 0; step < span; step += 1) blocks.push((from + step) % wrap)
  return blocks
}
