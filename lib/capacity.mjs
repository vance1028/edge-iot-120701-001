// 环位容量与候选保护。
//
// 环上有 slots 个槽，新采样先找空槽，满后按“最早写入且未锁定”顶替。
// 锁住的块占用原环，不参与顶替；如果所有槽都被锁住，新采样实际丢掉。
// 因此：
//   - 保护区间里的块越多，可用于下一次报警的空槽越少；
//   - 还在待写状态（未 received）的导出回执不能算作已腾出环位；
//   - 只有回读确认 received 的导出，才把对应块视为已释放。

import { ringRange, ringOverlap } from './incident.mjs'

export function occupancyFromJournal(journal, runId = null) {
  const run = journal.run(runId) ?? journal.latestRun('ring')
  const slots = journal.site?.site?.ring?.slots ?? 8
  if (!run) return { runId: null, slots, entries: [], blocks: [], free: slots, occupied: 0 }
  const latest = new Map()
  for (const entry of run.entries) {
    const block = entry.values[0]
    const prior = latest.get(block)
    if (!prior || prior.reference < entry.reference) latest.set(block, entry)
  }
  const entries = [...latest.values()]
    .map(entry => ({
      block: entry.values[0],
      axial: entry.values[1],
      locked: Boolean(entry.values[4]),
      peak: entry.values[2],
      clipped: Boolean(entry.values[3]),
      reference: entry.reference,
      sequence: entry.sequence,
    }))
    .sort((a, b) => a.block - b.block)
  return {
    runId: run.id,
    slots,
    entries,
    blocks: entries.map(entry => entry.block),
    occupied: entries.length,
    free: Math.max(0, slots - entries.length),
  }
}

/** 把设备回读的 ring state 转成同一形状。 */
export function occupancyFromState(state, slots) {
  const entries = (state?.entries ?? []).filter(Boolean)
  return {
    runId: null,
    slots,
    entries,
    blocks: entries.map(entry => entry.block),
    occupied: entries.length,
    free: Math.max(0, slots - entries.length),
    dropped: state?.dropped ?? [],
    evicted: state?.evicted ?? [],
  }
}

/**
 * 计算两种保护方案的容量后果。
 * protected 只能包含环上实际存在的块；已经不在环上的候选块属于记录缺失，
 * 锁不回来，必须单列。
 */
export function planProtection({ journal, occupancy, pendingExports = [], receivedExports = [], review }) {
  const wrap = journal.site?.site?.wrap ?? 256
  const minimumLive = review.minimumLive ?? 4
  const slots = occupancy.slots ?? journal.site?.site?.ring?.slots ?? 8
  const candidates = (review.candidateBlocks ?? []).map(blocks => ({ from: blocks[0], to: blocks[blocks.length - 1] }))
  const union = [...new Set(candidates.flatMap(range => ringRange(range.from, range.to, wrap)))]
  const shared = candidates.length >= 2
    ? candidates.slice(1).reduce(
      (core, range) => ringOverlap({ from: core[0], to: core[core.length - 1] }, range, wrap),
      ringRange(candidates[0].from, candidates[0].to, wrap),
    )
    : ringRange(candidates[0]?.from ?? 0, candidates[0]?.to ?? 0, wrap)
  const onRing = new Set(occupancy.blocks)
  const present = blocks => blocks.filter(block => onRing.has(block))
  const missing = blocks => blocks.filter(block => !onRing.has(block))
  const pendingBlocks = new Set()
  for (const [start, end] of pendingExports) for (const block of ringRange(start, end, wrap)) pendingBlocks.add(block)
  const receivedBlocks = new Set()
  for (const [start, end] of receivedExports) for (const block of ringRange(start, end, wrap)) receivedBlocks.add(block)

  const evaluate = (blocks, label) => {
    const protectedNow = present(blocks)
    const missingNow = missing(blocks)
    const releasable = occupancy.blocks.filter(block => !protectedNow.includes(block))
    const releasablePending = releasable.filter(block => pendingBlocks.has(block) && !receivedBlocks.has(block))
    const releasableReceived = releasable.filter(block => receivedBlocks.has(block))
    // 未 received 的导出不腾环位；只有已 received 才把槽算成空。
    const freeNow = occupancy.free
    const freeAfterConfirmedRelease = freeNow + releasableReceived.length
    const freeIfPendingNeverArrives = freeNow
    return {
      label,
      protectedBlocks: protectedNow,
      missingBlocks: missingNow,
      releasable,
      releasablePending,
      releasableReceived,
      freeNow,
      freeAfterConfirmedRelease,
      freeIfPendingNeverArrives,
      nextAlarmWritableNow: freeNow >= minimumLive,
      nextAlarmWritableAfterRelease: freeAfterConfirmedRelease >= minimumLive,
      minimumLive,
      // 保护 4 个以上块、却只剩 1 个空槽时，下一段报警可能写不进环。
      warning: freeNow < minimumLive
        ? `保护 ${protectedNow.length} 块后仅剩 ${freeNow} 个空槽，低于最低活动槽 ${minimumLive}；待写回执不算腾位`
        : null,
    }
  }

  return {
    slots,
    occupied: occupancy.occupied,
    free: occupancy.free,
    candidates,
    union,
    shared,
    unionOnRing: present(union),
    unionMissing: missing(union),
    bothComplete: evaluate(union, 'both-full-candidates'),
    sharedOnly: evaluate(shared, 'shared-core'),
    pendingExportsNotFree: [...pendingBlocks].filter(block => !receivedBlocks.has(block) && onRing.has(block)),
    receivedExportsFree: [...receivedBlocks].filter(block => onRing.has(block)),
    acceptsSubset: Boolean(review.acceptsSubset),
  }
}

/** 推荐：至少要保留共用部分 + 下一段报警的最低活动槽。 */
export function recommend({ plan }) {
  const shared = plan.sharedOnly
  const both = plan.bothComplete
  if (shared.missingBlocks.length) {
    return {
      choice: 'none',
      reason: `共用部分 ${shared.missingBlocks.join(',')} 已不在环上，锁不回来；只能按实际留存的块再做留存`,
    }
  }
  if (both.nextAlarmWritableAfterRelease && both.missingBlocks.length === 0) {
    return {
      choice: 'both',
      reason: `两个完整候选都在环上，确认释放 ${both.releasableReceived.length} 块后剩 ${both.freeAfterConfirmedRelease} 个空槽，满足最低 ${both.minimumLive}`,
      caveat: both.releasablePending.length
        ? `仍有 ${both.releasablePending.length} 块导出待写，未实收前不算腾位`
        : null,
    }
  }
  if (both.missingBlocks.length) {
    return {
      choice: 'shared',
      reason: `两个完整候选无法都在环上：${both.missingBlocks.join(',')} 已被顶掉，属于记录缺失；只保护共用 ${shared.protectedBlocks.join(',')}，可交付局部事由`,
      caveat: '外圈爬升段（如更早的低幅块）会让诊断员失去完整前史',
    }
  }
  return {
    choice: 'shared',
    reason: `保护两个完整候选后仅剩 ${both.freeNow} 个空槽，低于最低活动槽 ${both.minimumLive}，下一段报警可能没有可写块`,
  }
}
