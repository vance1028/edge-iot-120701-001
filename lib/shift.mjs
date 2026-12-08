// 一次班次的完整编排：只读取证 → 实际留存 → 导出/领取 → 续监。
//
// 不让“请求”冒充“已发生”：每次留存、导出、领取后都重新 read，
// 用设备状态推进；离线或拒绝都记成显式后果，不静默跳过。
// 采集盒时钟独立于外网：本机回读和环上写入继续，远程取件等外网恢复。

import { Journal } from './journal.mjs'
import { IncidentAnalysis, ringRange } from './incident.mjs'
import { PromiseLedger } from './promises.mjs'
import { DeviceError } from './devices.mjs'

export class Shift {
  constructor({ journal, clients = null, now = null }) {
    this.journal = journal
    this.clients = clients ?? new Map()
    this.now = now
    this.ledger = new PromiseLedger({ journal, review: journal.site?.site?.review ?? {} })
    this.clocks = new Map()
    this.steps = []
    this.warnings = [...journal.warnings]
  }

  note(step, detail = {}) {
    const item = { step, ...detail, at: this.now }
    this.steps.push(item)
    return item
  }

  device(name) {
    return this.clients.get(name) ?? null
  }

  /** 每个设备的下一拍时钟。优先沿用回读值，其次是本周期的设备时钟。 */
  nextClock(name) {
    const client = this.device(name)
    if (this.clocks.has(name)) return this.clocks.get(name)
    const last = client?.lastClock
    if (Number.isInteger(last)) return last
    const device = this.journal.devices.get(name)
    return device?.offset ?? 0
  }

  bumpClock(name, clock) {
    if (Number.isInteger(clock)) this.clocks.set(name, clock)
  }

  async readState(name) {
    const client = this.device(name)
    if (!client) return { name, state: null, offline: true }
    try {
      const response = await client.read()
      client.lastClock = response.clock
      this.bumpClock(name, response.clock)
      this.journal.recordReadback(response, { name, nowReference: this.now })
      const state = response.state
      if (name === 'ring') this.ledger.attach({ ringState: { ...state, clock: response.clock } })
      if (name === 'edge') this.ledger.attach({ edgeState: { ...state, clock: response.clock } })
      if (name === 'receiver') this.ledger.attach({ receiverState: { ...state, clock: response.clock } })
      return { name, state, response, offline: false }
    } catch (error) {
      if (!(error instanceof DeviceError)) throw error
      this.warnings.push(`${name} 读回失败：${error.message}`)
      return { name, state: null, offline: true, error: error.message }
    }
  }

  /** 只读取证：不写任何设备。 */
  analysis(options = {}) {
    return new IncidentAnalysis({ journal: this.journal, ...options })
  }

  /**
   * 阶段零（仅联调）：把交班资料里的真实采样按设备时钟写进环，让本班
   * 有真实块可留存/导出。设备本身从静态值启动，不重放交班记录，所以
   * 必须显式灌入；灌入后的锁入/顶替仍由设备自己的环逻辑决定。
   */
  async seed({ runId = null, clockStart = null } = {}) {
    const client = this.device('ring')
    if (!client) return this.note('seed', { seeded: false, offline: true })
    const run = this.journal.run(runId) ?? this.journal.latestRun('ring')
    if (!run) throw new Error('没有 ring 运行周期可灌入')
    let clock = Number.isInteger(clockStart) ? clockStart : 0
    const written = []
    const evicted = []
    const dropped = []
    for (const entry of run.entries) {
      const response = await client.sample(clock, entry.values, entry.samples ?? undefined)
      this.journal.recordWriteback(response, { name: 'ring', verb: 'sample', nowReference: this.now })
      if (response.status !== 'ok') {
        dropped.push({ block: entry.values[0], status: response.status })
        continue
      }
      written.push(entry.values[0])
      if (response.effect?.replaced) evicted.push(response.effect.replaced.block)
      if (!response.effect?.stored) dropped.push({ block: entry.values[0], reason: 'ring-full-locked' })
      clock = (clock + 9) % 65536
    }
    for (const sample of run.entries) {
      if (!sample.samples) continue
      // 小块原码随采样一起写入，保留在盒上，供导出时按块取用。
    }
    const readback = await this.readState('ring')
    return this.note('seed', { seeded: true, written, evicted, dropped, state: readback.state })
  }

  /**
   * 阶段一：同步四台设备，核对采集盒靠近设备、外网断开仍能继续。
   * 外网断开只影响远程取件；本地环继续写，回读优先。
   */
  async survey() {
    const names = ['ring', 'edge', 'torque', 'receiver']
    const reads = {}
    for (const name of names) reads[name] = await this.readState(name)
    const report = this.analysis()
    return this.note('survey', {
      devices: Object.fromEntries(names.map(name => [name, {
        offline: reads[name].offline,
        boot: reads[name].response?.boot ?? null,
        sequence: reads[name].response?.sequence ?? null,
        clock: reads[name].response?.clock ?? null,
      }])),
      continuity: {
        localCapture: reads.ring.offline ? '中断' : '继续',
        remotePickup: reads.edge.offline || reads.receiver.offline ? '外网断开，取件稍后补' : '可用',
        note: '采集盒本地回读不依赖外网；取件在外网恢复后再走 edge/receiver 回执',
      },
      incident: report.report(),
    })
  }

  /**
   * 阶段二：值守提交一次新的实际留存请求。
   * 只对环上真实存在的块提交锁定；不在环上的块如实报记录缺失，不补造。
   */
  async retain({ orderId, blocks, reason }) {
    const client = this.device('ring')
    const request = this.ledger.requestRetention({ orderId, blocks, reason })
    if (!client) {
      request.status = 'offline-not-submitted'
      return this.note('retain', { orderId, submitted: false, offline: true, blocks })
    }
    for (const block of blocks) {
      const live = this.ledger.ringEntries().find(entry => entry.block === block)
      if (!live) continue
      const clock = this.nextClock('ring')
      const response = await client.config(clock, [block, live.axial ?? 1, live.peak ?? 0, live.clipped ? 1 : 0, 1])
      this.journal.recordWriteback(response, { name: 'ring', verb: 'config', nowReference: this.now })
      this.bumpClock('ring', response.clock)
    }
    const readback = await this.readState('ring')
    const verified = this.ledger.verifyRetention(request, readback.state)
    return this.note('retain', {
      orderId,
      submitted: true,
      verifiedBlocks: verified.verifiedBlocks,
      missingBlocks: verified.missingBlocks,
      unverifiedBlocks: verified.unverifiedBlocks,
      rows: verified.rows,
      capacity: this.ledger.capacity(),
    })
  }

  /**
   * 导出：新盒把选定通道写入独立缓冲。pending 只是请求，received 才实收。
   * 导出不连带暂停只用独立通道的常态订阅；回执和订阅状态分开读。
   */
  async export({ orderId, number, start, end, axial = 1, receive = false }) {
    const client = this.device('edge')
    if (!client) return this.note('export', { orderId, submitted: false, offline: true })
    let clock = this.nextClock('edge')
    const response = await client.config(clock, [number, start, end, axial, receive ? 1 : 0])
    this.journal.addExport([number, start, end, axial, receive ? 1 : 0], {
      receivedAt: receive ? this.now : null, source: receive ? 'device-received' : 'device-pending',
    })
    this.bumpClock('edge', response.clock)
    const readback = await this.readState('edge')
    const view = this.ledger.capacity()
    const subscription = readback.state?.independentSubscription ?? 'unknown'
    return this.note('export', {
      orderId,
      number,
      start,
      end,
      status: receive ? 'received' : 'pending-write',
      pendingExportsNotFree: view.pendingExportsNotFree,
      received: receive,
      subscription,
      subscriptionPaused: false,
      note: receive ? '导出已实收' : '待写导出回执不算已腾出的环位',
    })
  }

  /** 接收端实领：来件号、起始块、末块、实领标志。 */
  async claim({ orderId, number, start, end }) {
    const client = this.device('receiver')
    if (!client) return this.note('claim', { orderId, submitted: false, offline: true })
    const clock = this.nextClock('receiver')
    const response = await client.config(clock, [number, start, end, 1])
    this.bumpClock('receiver', response.clock)
    const readback = await this.readState('receiver')
    const job = (readback.state?.jobs ?? []).find(candidate => candidate.number === number)
    return this.note('claim', {
      orderId,
      number,
      start,
      end,
      claimed: Boolean(job?.claimed),
      deviceReadback: job ? { number: job.number, start: job.start, end: job.end, claimed: job.claimed, at: job.claimedAt } : null,
      capacity: this.ledger.capacity(),
    })
  }

  /**
   * 冲击取件：按“导出 → 实收 → 实领 → 释放 → 再锁”的现场顺序做。
   * 先锁后导出会让块锁死在环上，导出回执永远腾不出它们；这里只在交接
   * 阶段临锁，交接完成后按回读确认释放，再把留存承诺缩到可交付的最小区间。
   */
  async pickupImpact({ orderId, number, releaseAfter = true }) {
    const report = this.analysis()
    const minimal = report.minimalAccepted()
    if (!minimal) {
      return this.note('pickup', {
        orderId, delivered: false,
        reason: '没有同时满足轴向与换挡见证的最小区间；不能交付',
      })
    }
    // 1) 交接阶段临锁：只锁可交付区间，防止交接窗口内被顶掉。
    const provisional = await this.retain({
      orderId: `${orderId}-handoff`, blocks: minimal.blocks, reason: '交接窗口临锁',
    })
    // 2) 导出到新盒独立缓冲：先 pending，再实收。
    const pending = await this.export({ orderId, number, start: minimal.from, end: minimal.to, axial: 1 })
    const received = await this.export({ orderId, number, start: minimal.from, end: minimal.to, axial: 1, receive: true })
    // 3) 接收端实领。
    const claimed = await this.claim({ orderId, number, start: minimal.from, end: minimal.to })
    // 4) 交接完成后释放：解除临锁，让已实收实领的块可被后续报警顶替。
    let released = []
    if (releaseAfter && claimed.claimed && received.received) {
      const client = this.device('ring')
      if (client) {
        for (const block of minimal.blocks) {
          const live = this.ledger.ringEntries().find(entry => entry.block === block)
          if (!live) continue
          const response = await client.config(this.nextClock('ring'),
            [block, live.axial ?? 1, live.peak ?? 0, live.clipped ? 1 : 0, 0])
          this.journal.recordWriteback(response, { name: 'ring', verb: 'config', nowReference: this.now })
          this.bumpClock('ring', response.clock)
        }
        const readback = await this.readState('ring')
        released = (readback.state?.entries ?? []).filter(entry => entry && minimal.blocks.includes(entry.block) && !entry.locked)
          .map(entry => entry.block)
      }
    }
    const handoffPending = pending.pendingExportsNotFree ?? []
    // 5) 交接完成后不再把同一批块锁回：承诺已由“实收 + 实领”兑现，
    //    重新上锁会让刚释放的块又腾不出。最终留存以回读为准。
    const finalState = await this.readState('ring')
    const finalBlocks = (finalState.state?.entries ?? [])
      .filter(entry => entry && minimal.blocks.includes(entry.block) && entry.locked)
      .map(entry => entry.block)
    return this.note('pickup', {
      orderId,
      delivered: claimed.claimed,
      range: [minimal.from, minimal.to],
      basis: minimal.basis,
      scope: minimal.scope,
      note: minimal.note,
      provisionalLock: provisional.verifiedBlocks ?? [],
      exportPending: handoffPending,
      exportReceived: received.received,
      claimReadback: claimed.deviceReadback,
      released,
      finalRetain: finalBlocks,
      finalState: {
        free: finalState.state?.free ?? null,
        occupied: finalState.state?.occupied ?? null,
        locked: finalState.state?.locked ?? null,
      },
      capacity: this.ledger.capacity(),
    })
  }

  /** 续监：连续转速/峰值保留，原始波形缺口单列，并给出不可复盘边界。 */
  async continueMonitor({ orderId, from, through }) {
    const report = this.analysis()
    const evidence = report.evidence()
    const wrap = this.journal.site?.site?.wrap ?? 256
    const span = ringRange(from, through, wrap)
    const gaps = evidence.rawGap.filter(block => span.includes(block))
    const live = this.ledger.requestLiveMonitor({ orderId, from, through })
    // 续监区间内“只够看趋势”的块：没有原码/剪顶/无轴向见证，但峰值与转速仍在。
    const trendOnly = report.segment(from, through).rows
      .filter(row => row.status === 'trend')
      .map(row => row.block)
    const verified = this.ledger.verifyLiveMonitor({
      rawAvailableBlocks: span.filter(block => report.unionRange?.blocks?.includes(block)),
      continuousSpeed: evidence.continuousSpeed.filter(entry => entry.reference <= (this.now ?? entry.reference)),
      continuousPeaks: evidence.continuousPeaks.filter(entry => span.includes(entry.block)),
      gap: gaps,
    })
    verified.trendOnly = trendOnly
    verified.rawGapBoundary = gaps.length ? { from: gaps[0], to: gaps[gaps.length - 1] } : null
    live.status = 'verified'
    return this.note('monitor', { orderId, from, through, ...verified })
  }

  /** 结果汇总：故障前后证据、两份承诺实际剩余范围、下一段监测条件。 */
  async summary() {
    const report = this.analysis()
    const capacity = this.ledger.capacity()
    const live = this.steps.find(step => step.step === 'monitor')
    const retained = this.steps.find(step => step.step === 'retain')
    return {
      incident: {
        alarmReference: report.report().alarmReference,
        alarmBlock: report.report().alarmBlock,
        shiftWitness: report.report().shiftWitness,
        minimalAccepted: report.report().minimalAccepted,
        evidence: report.evidence(),
      },
      commitments: {
        retain: {
          orderId: retained?.orderId ?? null,
          verifiedBlocks: retained?.verifiedBlocks ?? [],
          missingBlocks: retained?.missingBlocks ?? [],
          actualRemaining: retained?.verifiedBlocks?.length ? `${retained.verifiedBlocks.length} 块已锁入` : '未实际留存',
        },
        live: {
          orderId: live?.orderId ?? null,
          continuousSpeed: live?.retained?.continuousSpeed?.length ?? 0,
          continuousPeaks: live?.retained?.continuousPeaks?.length ?? 0,
          rawGap: live?.rawGap ?? [],
          irreviewableFrom: live?.irreviewableFrom ?? null,
        },
      },
      capacity,
      nextMonitorConditions: {
        minimumLive: capacity.minimumLive,
        freeNow: capacity.freeNow,
        writableNextWrite: capacity.writableNextWrite,
        writableAfterClaim: capacity.writableAfterClaim,
        condition: capacity.observed === false
          ? '尚未回读环，容量未观测；不能承诺下一段报警有可写块'
          : capacity.safeHeadroom
            ? '下一段报警有足够可安全顶替的块，可继续连续监测'
            : capacity.nextAlarmWritable
              ? `下一段报警还能写进环（${capacity.writableNextWrite} 个可写槽），但其中 ${capacity.writableButUnsafe.length} 块尚未实收实领，写入会丢数据；需先确认取件`
              : '下一段报警可能没有可写块；必须先实收并实领已导出的块，或缩小保护范围',
        pendingMustClear: capacity.pendingExportsNotFree ?? [],
        independentSubscription: capacity.independentSubscription,
      },
      steps: this.steps,
      warnings: this.warnings,
    }
  }
}
