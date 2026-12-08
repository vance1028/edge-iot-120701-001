// 值守承诺与取件流程。
//
// 两份承诺同时存在：
//   retain  — 为一次待查冲击保留“前史”：锁住报警前的若干块；
//   live    — 后半班连续监测：保留连续转速与峰值，允许原始波形有缺口。
// 承诺不是文字，是环上实际锁住的块和接收端实际领到的来件。任何一步都以
// 设备回读为见证：
//   lock   → ring read 的 entries[].locked
//   export → edge read 的 exports[].received（pending 不算）
//   claim  → receiver read 的 jobs[].claimed
// 待写回执不算腾出环位；一个只用独立通道的常态订阅不随导出暂停。

import { ringRange } from './incident.mjs'

export class PromiseLedger {
  constructor({ journal, review, ringState = null, edgeState = null, receiverState = null }) {
    this.journal = journal
    this.wrap = journal.site?.site?.wrap ?? 256
    this.review = review
    this.ringState = ringState
    this.edgeState = edgeState
    this.receiverState = receiverState
    this.requests = []
    this.events = []
  }

  attach({ ringState, edgeState, receiverState }) {
    if (ringState !== undefined) this.ringState = ringState
    if (edgeState !== undefined) this.edgeState = edgeState
    if (receiverState !== undefined) this.receiverState = receiverState
    return this
  }

  ringEntries() {
    return (this.ringState?.entries ?? []).filter(Boolean)
  }

  lockedBlocks() {
    return this.ringEntries().filter(entry => entry.locked).map(entry => entry.block)
  }

  /** 已实际锁入的块；请求了但回读不锁的，只算请求。 */
  lockedVerified() {
    return {
      blocks: this.lockedBlocks(),
      requestedButNotLocked: (this.ringState?.lockRequests ?? []).filter(item => item.locked).map(item => item.block)
        .filter(block => !this.lockedBlocks().includes(block)),
    }
  }

  /** 环位：没有设备回读时不报容量，避免把空表误读成“8 槽全空”。 */
  capacity() {
    if (!this.ringState) {
      return {
        observed: false,
        slots: this.journal.site?.site?.ring?.slots ?? 8,
        freeNow: null,
        writableNextWrite: null,
        writableAfterClaim: null,
        nextAlarmWritable: null,
        safeHeadroom: null,
        minimumLive: this.review?.minimumLive ?? 4,
        independentSubscription: this.edgeState?.independentSubscription ?? 'unknown',
        note: '尚未回读环：容量未观测，不能把空表当成空环',
      }
    }
    const slots = this.ringState.slots ?? this.journal.site?.site?.ring?.slots ?? 8
    const entries = this.ringEntries()
    const locked = entries.filter(entry => entry.locked).length
    const occupied = entries.length
    const pending = this.edgeState?.pending ?? []
    const received = this.edgeState?.received ?? []
    const pendingBlocks = new Set(pending.flatMap(([start, end]) => ringRange(start, end, this.wrap)))
    const receivedBlocks = new Set(received.flatMap(([start, end]) => ringRange(start, end, this.wrap)))
    const occupiedBlocks = new Set(entries.map(entry => entry.block))
    const releasableNow = entries.filter(entry => !entry.locked).map(entry => entry.block)
    const releasablePending = releasableNow.filter(block => pendingBlocks.has(block) && !receivedBlocks.has(block))
    const pendingButOnRing = [...pendingBlocks].filter(block => occupiedBlocks.has(block))
    // 新盒实收只说明独立缓冲里有这份波形；它并不自动腾出环位。
    // 环位是否可再写，取决于环回读里该块是否“未锁定”——只有未锁块会被
    // 下一条采样顶替。已实收但仍在环上且锁住的块，必须先解锁才可能被顶替。
    const confirmedRelease = [...receivedBlocks].filter(block => occupiedBlocks.has(block))
    const claimedBlocks = new Set((this.receiverState?.jobs ?? [])
      .filter(job => job.claimed)
      .flatMap(job => ringRange(job.start, job.end, this.wrap)))
    const receivedAndClaimed = confirmedRelease.filter(block => claimedBlocks.has(block))
    // 真正能顶替的块 = 未锁 + 已实收 + 已实领。
    const evictable = receivedAndClaimed.filter(block => releasableNow.includes(block))
    // 已实收但仍锁住的块：不论是否实领，解不了锁就腾不出。
    const receivedStillLocked = confirmedRelease.filter(block => !releasableNow.includes(block))
    const freeNow = slots - occupied
    // 环的下一条采样只会顶替“未锁”块。所以“下一段报警能否写进环”取决于
    // 空槽 + 所有未锁块；导出/实领状态只决定被顶替时数据是否已安全，不改变可写性。
    const writableNextWrite = freeNow + releasableNow.length
    // 已可安全顶替的块 = 未锁 + 已实收 + 已实领（数据已离环）。
    const writableAfterClaim = freeNow + evictable.length
    // 需要先释放的块，按解锁后可顶替的顺序列出。
    const blockedByLock = receivedAndClaimed.filter(block => !releasableNow.includes(block))
    // 未锁但尚未实收实领的块：能写，但一写就丢数据。
    const writableButUnsafe = releasableNow.filter(block => !receivedAndClaimed.includes(block))
    // 保护期不足：按块字节与导出带宽，算出一块要占出口多少秒。回执晚于
    // 下一段报警到达时，导出窗口可能还没走完。
    const blockBytes = this.journal.site?.site?.ring?.blockBytes ?? 256
    const bytesPerSecond = this.journal.site?.site?.ring?.exportBytesPerSecond ?? 512
    const secondsPerBlock = bytesPerSecond ? blockBytes / bytesPerSecond : null
    const exportBlocksPending = [...pendingBlocks].filter(block => !receivedBlocks.has(block) && occupiedBlocks.has(block))
    const pendingExportSeconds = secondsPerBlock
      ? Number((exportBlocksPending.length * secondsPerBlock).toFixed(3))
      : null
    return {
      slots,
      occupied,
      locked,
      freeNow,
      pendingExportsNotFree: pendingButOnRing,
      confirmedButNotClaimed: confirmedRelease.filter(block => !claimedBlocks.has(block)),
      receivedStillLocked,
      // 兼容旧名：已实收且仍锁的块，不论是否实领都腾不出。
      receivedClaimedStillLocked: receivedStillLocked,
      // 需要先按策略解锁才能腾出的块：已实收、已实领、但仍锁。
      releasedByPolicy: blockedByLock,
      unlockedBlocks: releasableNow,
      evictableForNextWrite: evictable,
      writableButUnsafe,
      writableNextWrite,
      writableAfterClaim,
      minimumLive: this.review?.minimumLive ?? 4,
      nextAlarmWritable: writableNextWrite >= (this.review?.minimumLive ?? 4),
      safeHeadroom: writableAfterClaim >= (this.review?.minimumLive ?? 4),
      secondsPerBlock,
      pendingExportSeconds,
      independentSubscription: this.edgeState?.independentSubscription ?? 'unknown',
      note: blockedByLock.length
        ? `待写回执不算腾位；实收也只进独立缓冲。${blockedByLock.join(',')} 仍锁在环上，必须先解锁才可被下一段报警顶替`
        : '待写回执不算腾位；实收也只进独立缓冲。未锁块会被下一段报警顶替，写入前须先实收实领',
    }
  }

  /** 值守要求保留一次待查冲击的前史：提交新的实际留存请求并按回读核对。 */
  requestRetention({ orderId, blocks, reason = '待查冲击前史' }) {
    const request = {
      orderId,
      kind: 'retain',
      at: this.journal.entries.at(-1)?.reference ?? 0,
      blocks: [...blocks],
      reason,
      status: 'pending-device-readback',
      verified: null,
    }
    this.requests.push(request)
    return request
  }

  /** 连续监测约定：保留连续转速与峰值，可接受一段原始波形缺口。 */
  requestLiveMonitor({ orderId, from = null, through = null, desiredRawBlocks = null }) {
    const request = {
      orderId,
      kind: 'live',
      from,
      through,
      desiredRawBlocks,
      acceptsRawGap: true,
      status: 'pending-device-readback',
    }
    this.requests.push(request)
    return request
  }

  /** 用设备回读落实留存：请求块里哪些真的锁上了，哪些不在环上锁不回来。 */
  verifyRetention(request, ringState = this.ringState) {
    const entries = (ringState?.entries ?? []).filter(Boolean)
    const lockRequested = (ringState?.lockRequests ?? []).filter(item => item.locked).map(item => item.block)
    const rows = request.blocks.map(block => {
      const entry = entries.find(candidate => candidate.block === block)
      return {
        block,
        onRing: Boolean(entry),
        locked: Boolean(entry?.locked),
        requested: lockRequested.includes(block),
        // 不在环上的块是“记录缺失”，不能凭这次请求补锁。
        reason: entry ? (entry.locked ? '已实际锁入' : '在环上但未锁入') : '不在环上，记录缺失，锁不回来',
      }
    })
    const verified = {
      orderId: request.orderId,
      verifiedBlocks: rows.filter(row => row.locked).map(row => row.block),
      missingBlocks: rows.filter(row => !row.onRing).map(row => row.block),
      unverifiedBlocks: rows.filter(row => row.onRing && !row.locked).map(row => row.block),
      rows,
      deviceSequence: ringState?.writes ?? null,
    }
    request.verified = verified
    request.status = verified.verifiedBlocks.length ? 'verified' : 'not-retained'
    return verified
  }

  /** 续监：连续转速/峰值来自扭矩与环；原始波形缺口单列。 */
  verifyLiveMonitor({ rawAvailableBlocks, continuousSpeed = [], continuousPeaks = [], gap = [] }) {
    return {
      retained: {
        continuousSpeed,
        continuousPeaks,
      },
      rawGap: gap,
      irreviewableFrom: gap.length ? gap[0] : null,
      note: '趋势岗可在保留连续转速和峰值的前提下接受原始波形缺口；随后可按 rawGap 边界查询不可复盘段',
      acceptsRawGap: true,
    }
  }

  /** 在环上按“保留前 retainBefore 块”的请求块列表。 */
  blocksBefore(reference, retainBefore, runId = null) {
    const run = this.journal.run(runId) ?? this.journal.latestRun('ring')
    if (!run) return []
    const ordered = run.profile?.unwrappedBlocks ?? []
    const alarmBlock = run.entries.find(entry => entry.reference <= reference)?.values?.[0]
    if (alarmBlock === undefined) return []
    const index = ordered.map(block => block % this.wrap).indexOf(alarmBlock)
    if (index <= 0) return [alarmBlock]
    const from = Math.max(0, index - retainBefore)
    return ordered.slice(from, index + 1).map(block => block % this.wrap)
  }
}
