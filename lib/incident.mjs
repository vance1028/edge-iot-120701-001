// 环上区间与冲击诊断。
//
// 设备块号是环上的 16 位号（本例 wrap=256），不能当一维时间排序。
// 冲击前史是环上“从某块起连续向前”的区间；未锁块会被后续采样顶掉。
//
// 诊断分三级：
//   explain 原始波形 + 运行周期内轴向见证 + 未剪顶 + 换挡见证在窗口内
//           → 能解释轴承侧冲击
//   trend   只够看趋势（无原码、剪顶、只有径向见证、缺轴向见证、或边界未归因）
//   missing 环和原码都没有 → 记录缺失，不可复盘
// 相似波形只用于识别“另一段相似波形”，不并入同一次冲击。
//
// 换挡见证的两种强度：
//   boundary 扭矩计观察到换挡号变化，且与本段相距不超过 maxDelay 秒 → 可归因换挡
//   state    只有扭矩计的换挡状态观测（未见变化），同窗口内 → 只能作为“当时的
//            换挡状态”见证，不能据此把冲击归因于换挡
// 边界可能晚于振动先到，所以只按设备时钟比机械时间，到达迟到单独标注。

import { witnessAxis } from './codes.mjs'

export const ringSpan = (from, to, wrap = 256) => ((to - from + wrap) % wrap) + 1

export function ringRange(from, to, wrap = 256) {
  const blocks = []
  for (let step = 0; step < ringSpan(from, to, wrap); step += 1) blocks.push((from + step) % wrap)
  return blocks
}

export function ringIncludes(from, to, block, wrap = 256) {
  return ((block - from + wrap) % wrap) < ringSpan(from, to, wrap)
}

export function ringOverlap(left, right, wrap = 256) {
  return ringRange(left.from, left.to, wrap).filter(block => ringIncludes(right.from, right.to, block, wrap))
}

export function ringRelation(inner, outer, wrap = 256) {
  const inside = ringSpan(inner.from, inner.to, wrap)
  const shared = ringOverlap(inner, outer, wrap)
  if (!shared.length) return 'disjoint'
  if (shared.length === inside && shared.length === ringSpan(outer.from, outer.to, wrap)) return 'equal'
  return shared.length === inside ? 'contained' : 'partial'
}

function detrend(values) {
  const n = values.length
  if (!n) return []
  const xb = (n - 1) / 2
  const yb = values.reduce((sum, value) => sum + value, 0) / n
  let num = 0
  let den = 0
  for (let index = 0; index < n; index += 1) {
    num += (index - xb) * (values[index] - yb)
    den += (index - xb) ** 2
  }
  const slope = den ? num / den : 0
  return values.map((value, index) => value - (yb + slope * (index - xb)))
}

export function correlation(a, b) {
  const left = detrend(a)
  const right = detrend(b)
  const n = Math.min(left.length, right.length)
  if (!n) return 0
  const ma = left.reduce((sum, value) => sum + value, 0) / n
  const mb = right.reduce((sum, value) => sum + value, 0) / n
  let num = 0
  let da = 0
  let db = 0
  for (let index = 0; index < n; index += 1) {
    num += (left[index] - ma) * (right[index] - mb)
    da += (left[index] - ma) ** 2
    db += (right[index] - mb) ** 2
  }
  return da && db ? num / Math.sqrt(da * db) : 0
}

export class IncidentAnalysis {
  constructor({ journal, runId = null, alarmReference = null }) {
    this.journal = journal
    this.wrap = journal.site?.site?.wrap ?? 256
    this.run = journal.run(runId) ?? journal.latestRun('ring')
    if (!this.run) throw new Error('没有可用的 ring 运行周期')
    this.runId = this.run.id
    this.raw = journal.raw ?? new Map()
    this.review = journal.site?.site?.review ?? {}
    this.requestedAlarm = Number.isFinite(alarmReference) ? alarmReference : null
    this._alarm = undefined
    this._alarmEntry = undefined
  }

  /**
   * 冲击时刻：默认取环上最高峰值；剪顶块同样是提示，但会被标成不可解释。
   * 给了 alarmReference 时，取该时刻前后最近的环记录，按运维的报警标记算。
   */
  alarmReference() {
    if (this._alarm !== undefined) return this._alarm
    const peak = [...this.run.entries]
      .filter(entry => Number.isFinite(entry.values[2]))
      .sort((a, b) => b.values[2] - a.values[2] || a.reference - b.reference)[0] ?? null
    let entry = peak
    if (Number.isFinite(this.requestedAlarm)) {
      entry = [...this.run.entries]
        .filter(candidate => candidate.reference <= this.requestedAlarm)
        .sort((a, b) => b.reference - a.reference)[0] ?? peak
    }
    this._alarmEntry = entry
    this._alarm = entry ? entry.reference : null
    return this._alarm
  }

  /** 扭矩计的换挡变化，按运行周期时钟排序。 */
  get boundaries() {
    return this.journal.latestRun('torque')?.boundaries ?? []
  }

  /** 扭矩计的全部状态观测，按运行周期时钟排序。 */
  get torqueObservations() {
    return this.journal.latestRun('torque')?.entries ?? []
  }

  /**
   * 与给定机械时刻最相关的换挡见证。只按设备时钟比机械时间；
   * 另给 knowledge 窗口（截至 nowReference 的网关秒），用来区分
   * “边界当时已到”和“边界晚到/补传”，避免把事后才知道的换挡算成冲击当时已确认。
   */
  shiftWitness(reference = this.alarmReference(), { nowReference = null } = {}) {
    if (reference === null) return { available: false, kind: 'none', reason: '没有可用的冲击时刻' }
    const maxDelay = this.journal.site?.site?.shiftWitness?.maxDelay ?? Infinity
    const torqueDevice = this.journal.devices.get('torque')
    const knownBy = Number.isFinite(nowReference) ? nowReference : Infinity
    const byDistance = list => [...list]
      .map(item => ({ ...item, distance: Math.abs(item.reference - reference) }))
      .sort((a, b) => a.distance - b.distance)[0] ?? null
    const boundary = byDistance(this.boundaries)
    if (boundary && boundary.distance <= maxDelay) {
      const late = boundary.received - boundary.reference > (torqueDevice?.maxErrorSeconds ?? 0)
      const known = boundary.received <= knownBy
      return {
        available: true,
        kind: 'boundary',
        shift: boundary.shift,
        fromShift: boundary.fromShift,
        boundaryReference: boundary.reference,
        boundaryReceived: boundary.received,
        distanceSeconds: boundary.distance,
        maxDelay,
        withinWindow: true,
        arrivedLate: late,
        knownAtQuery: known,
        confirmed: true,
        // 边界在窗口内：冲击可以归因到加载台换挡，不再解释为轴承侧。
        cause: 'shift-boundary',
        reason: known
          ? '换挡号在窗口内发生变化，可把冲击归因到加载台换挡'
          : `换挡号在窗口内发生变化（${boundary.received} 秒才到达）；查询截至 ${knownBy} 秒时尚未见到该边界`,
      }
    }
    const state = byDistance(this.torqueObservations)
    if (state && state.distance <= maxDelay) {
      const late = state.received - state.reference > (torqueDevice?.maxErrorSeconds ?? 0)
      const known = state.received <= knownBy
      return {
        available: true,
        kind: 'state',
        shift: state.values[2],
        rpm: state.values[1],
        stateReference: state.reference,
        stateReceived: state.received,
        distanceSeconds: state.distance,
        maxDelay,
        withinWindow: true,
        arrivedLate: late,
        knownAtQuery: known,
        // 只有状态、没有变化：不能据此说冲击来自换挡，但仍可作“当时换挡状态”见证。
        confirmed: true,
        cause: 'bearing-or-unknown',
        reason: known
          ? '窗口内只有换挡状态观测、没有换挡号变化；不能归因换挡'
          : `窗口内只有换挡状态观测（${state.received} 秒才到达）；查询时尚未见到`,
      }
    }
    const next = this.boundaries
      .map(item => ({ ...item, distance: item.reference - reference, known: item.received <= knownBy }))
      .filter(item => item.distance > 0)
      .sort((a, b) => a.distance - b.distance)[0] ?? null
    return {
      available: false,
      kind: 'none',
      withinWindow: false,
      confirmed: false,
      cause: 'unknown',
      maxDelay,
      nextBoundary: next
        ? { reference: next.reference, secondsAfter: next.distance, shift: next.shift, receivedAt: next.received, knownAtQuery: next.known }
        : null,
      reason: next
        ? `扭矩边界尚未覆盖该时刻：最近边界在 ${next.reference}（晚 ${next.distance}s，超出窗口 ${maxDelay}s）`
        : '扭矩边界尚未回来，原环内两段都可能是目标前史',
    }
  }

  /** 冲击级别的换挡见证：决定“轴承侧 vs 换挡”的归因。 */
  witnessAtImpact(options = {}) {
    return this.shiftWitness(this.alarmReference(), options)
  }

  world(block, { alarm = this.alarmReference(), nowReference = null } = {}) {
    const ring = this.journal.blockEntry(this.runId, block, this.wrap)
    const raw = this.raw.get(block) ?? null
    const exported = this.journal.exports.find(item => item.axial === 1 && ringIncludes(item.start, item.end, block, this.wrap)) ?? null
    const axis = witnessAxis(ring?.values?.[1])
    const displayedAxis = axis === 'unknown' && exported ? 'axial' : axis
    const clipped = Boolean(ring?.values?.[3])
    const locked = Boolean(ring?.values?.[4])
    const peak = ring?.values?.[2] ?? null
    const shift = this.shiftWitness(ring?.reference ?? alarm, { nowReference })
    const hasAxial = displayedAxis === 'axial'
    const explain = Boolean(raw) && hasAxial && !clipped && shift?.kind === 'boundary'
    const explainBearing = Boolean(raw) && hasAxial && !clipped && shift?.kind !== 'boundary'
    let status
    if (!ring && !raw) status = 'missing'
    else if (explain || explainBearing) status = 'explain'
    else status = 'trend'
    const reason = explain || explainBearing
      ? (explain ? '原始波形、轴向见证与换挡边界齐备，可解释冲击'
        : '原始波形与轴向见证齐备，窗口内无换挡边界，可解释轴承侧冲击')
      : !ring && !raw ? '环与原码都没有，记录缺失，不可复盘'
        : !raw ? '无原始波形，只够看趋势'
          : clipped ? '通道剪顶，波形饱和，只够看趋势'
            : !hasAxial ? '只有径向（非轴向）见证，只够看趋势'
              : '换挡见证不足，只够看趋势'
    return {
      block,
      status,
      explain,
      explainBearing,
      reason,
      axis: displayedAxis,
      axisSource: axis !== 'unknown' ? 'ring' : exported ? 'edge-export' : 'none',
      exported: exported ? { number: exported.number, start: exported.start, end: exported.end, received: exported.received } : null,
      clipped,
      locked,
      peak,
      rms: raw?.rms ?? null,
      rawPeak: raw?.peak ?? null,
      ringReference: ring?.reference ?? null,
      samples: raw?.values ?? null,
      witnesses: {
        ringRecord: Boolean(ring),
        rawWaveform: Boolean(raw),
        axial: hasAxial,
        shift,
      },
    }
  }

  get candidateRanges() {
    return (this.review.candidateBlocks ?? []).map(blocks => ({ from: blocks[0], to: blocks[blocks.length - 1] }))
  }

  get sharedRange() {
    const candidates = this.candidateRanges
    for (let index = 0; index < candidates.length; index += 1) {
      for (let other = index + 1; other < candidates.length; other += 1) {
        const shared = ringOverlap(candidates[index], candidates[other], this.wrap)
        if (shared.length) return { from: shared[0], to: shared[shared.length - 1], blocks: shared }
      }
    }
    return candidates[0] ?? null
  }

  get unionRange() {
    const blocks = new Set()
    for (const range of this.candidateRanges) {
      for (const block of ringRange(range.from, range.to, this.wrap)) blocks.add(block)
    }
    const sorted = [...blocks].sort((a, b) => a - b)
    return sorted.length ? { from: sorted[0], to: sorted[sorted.length - 1], blocks: sorted } : null
  }

  segment(from, to, options = {}) {
    const blocks = ringRange(from, to, this.wrap)
    const rows = blocks.map(block => this.world(block, options))
    const perBlock = this.run.profile?.secondsPerBlock
    return {
      runId: this.runId,
      from,
      to,
      blocks,
      rows,
      secondsPerBlock: perBlock ?? null,
      durationSeconds: perBlock === null || perBlock === undefined ? null : Number((blocks.length * perBlock).toFixed(2)),
      explain: rows.filter(row => row.status === 'explain').map(row => row.block),
      trendOnly: rows.filter(row => row.status === 'trend').map(row => row.block),
      missing: rows.filter(row => row.status === 'missing').map(row => row.block),
      clipped: rows.filter(row => row.clipped).map(row => row.block),
      locked: rows.filter(row => row.locked).map(row => row.block),
      axialWitness: rows.filter(row => row.witnesses.axial).map(row => row.block),
      radialWitness: rows.filter(row => row.axis === 'radial').map(row => row.block),
      shiftConfirmed: rows.filter(row => row.witnesses.shift?.confirmed).map(row => row.block),
      localCauseOnly: rows.filter(row => row.witnesses.shift?.kind === 'state').map(row => row.block),
    }
  }

  /**
   * 可交付诊断员的最小区间。约束：
   *   1) 区间落在两个候选的共用部分（“较短区间”）；
   *   2) 每块都有已确认相关的轴向见证（环或新盒导出均可）；
   *   3) 每块都有已确认的换挡见证（边界或状态），且落在 maxDelay 窗口内。
   * 满足时诊断员只能取得局部事由，不是完整爬升段。
   */
  minimalAccepted(options = {}) {
    const shared = this.sharedRange
    if (!shared) return null
    const accepted = shared.blocks
      .map(block => this.world(block, options))
      .filter(row => row.witnesses.axial && row.witnesses.shift?.confirmed)
    if (!accepted.length) return null
    const hasBoundary = accepted.some(row => row.witnesses.shift.kind === 'boundary')
    return {
      from: accepted[0].block,
      to: accepted[accepted.length - 1].block,
      blocks: accepted.map(row => row.block),
      basis: hasBoundary
        ? '已确认相关的轴向见证与换挡边界'
        : '已确认相关的轴向见证与换挡状态见证',
      scope: 'local-cause-only',
      note: hasBoundary
        ? '只保护共用部分：诊断员只能取得局部事由；更早的爬升段不在事由内'
        : '共用部分内只有换挡状态见证、没有换挡边界；可交付但只能算局部事由，不能归因换挡',
    }
  }

  /** 高相关但时间/锁档位置不同的波形。 */
  similarWaves(block, threshold = 0.85) {
    const target = this.raw.get(block)
    if (!target) return []
    return [...this.raw.values()]
      .filter(candidate => candidate.block !== block)
      .map(candidate => ({
        block: candidate.block,
        correlation: Number(correlation(target.values, candidate.values).toFixed(3)),
        sameIncident: false,
        verdict: '另一段相似波形，块号与时间不同，不能并入本次冲击',
      }))
      .filter(item => Math.abs(item.correlation) >= threshold)
      .sort((a, b) => Math.abs(b.correlation) - Math.abs(a.correlation))
  }

  /** 故障前后原始证据、原码缺口与不可复盘边界。 */
  evidence() {
    const alarm = this.alarmReference()
    const alarmBlock = this._alarmEntry?.values?.[0] ?? null
    const orderedRaw = this.run.profile?.unwrappedBlocks ?? []
    const blocks = orderedRaw.map(block => block % this.wrap)
    const index = blocks.indexOf(alarmBlock)
    const pre = index > 0 ? blocks.slice(Math.max(0, index - 6), index) : []
    const post = index >= 0 ? blocks.slice(index + 1) : []
    const rawGap = blocks.filter(block => !this.raw.has(block))
    const ringGap = blocks.filter(block => !this.journal.blockEntry(this.runId, block, this.wrap))
    // 原码表里还留着、但环上已经不存在的历史块：它们可解释本次冲击，
    // 却已不能被环锁定/导出，必须与“环上还在”的块分开报。
    const rawOnlyBlocks = [...this.raw.keys()]
      .filter(block => !this.journal.blockEntry(this.runId, block, this.wrap))
      .sort((a, b) => a - b)
    const torqueRun = this.journal.latestRun('torque')
    return {
      alarmReference: alarm,
      alarmBlock,
      alarmPeak: this._alarmEntry?.values?.[2] ?? null,
      alarmClipped: Boolean(this._alarmEntry?.values?.[3]),
      pre,
      post,
      preExplain: pre.filter(block => this.world(block, { alarm }).status === 'explain'),
      postExplain: post.filter(block => this.world(block, { alarm }).status === 'explain'),
      rawGap,
      ringGap,
      // 原码有、环上无：证据还在盒外原码表，但不能靠环再留。
      rawOnly: rawOnlyBlocks.map(block => ({
        block,
        reason: '环上已被顶替，原码表仍有；可解释但不可再锁',
        explain: this.world(block, { alarm }).status === 'explain',
      })),
      // 原码缺口的“不可复盘边界”：只影响波形复盘，不影响连续转速/峰值。
      irreviewable: rawGap.map(block => ({ block, reason: '原码缺失，仅峰值与趋势' })),
      continuousSpeed: torqueRun?.entries?.map(entry => ({
        reference: entry.reference,
        rpm: entry.values[1],
        shift: entry.values[2],
        quality: entry.values[3],
        received: entry.received,
      })) ?? [],
      continuousPeaks: this.run.entries.map(entry => ({
        block: entry.values[0],
        reference: entry.reference,
        peak: entry.values[2],
        clipped: Boolean(entry.values[3]),
      })),
      note: '原码缺口只影响波形复盘；连续转速与峰值仍在，趋势岗可按 rawGap 边界查询不可复盘段',
    }
  }

  report(options = {}) {
    const candidates = this.candidateRanges.map(range => this.segment(range.from, range.to, options))
    const shared = this.segment(this.sharedRange.from, this.sharedRange.to, options)
    return {
      runId: this.runId,
      alarmReference: this.alarmReference(),
      alarmBlock: this._alarmEntry?.values?.[0] ?? null,
      alarmPeak: this._alarmEntry?.values?.[2] ?? null,
      shiftWitness: this.witnessAtImpact(options),
      candidates,
      shared,
      union: this.unionRange,
      minimalAccepted: this.minimalAccepted(options),
      evidence: this.evidence(),
      profile: this.run.profile,
      similar: this.unionRange
        ? this.unionRange.blocks.flatMap(block => this.similarWaves(block).map(item => ({ ...item, from: block })))
        : [],
    }
  }
}
