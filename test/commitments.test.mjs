// 两份承诺共存：一次待查冲击的前史 + 后半班连续监测。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Journal } from '../lib/journal.mjs'
import { Shift } from '../lib/shift.mjs'
import { startDevices } from '../lib/devices.mjs'
import { PromiseLedger } from '../lib/promises.mjs'
import { planProtection, recommend, occupancyFromJournal } from '../lib/capacity.mjs'

async function seeded(t) {
  const journal = await Journal.fromFiles()
  const devices = await startDevices()
  const shift = new Shift({ journal, clients: devices.byName, now: 74 })
  await shift.seed()
  await shift.survey()
  t.after(() => devices.stop())
  return { journal, devices, shift }
}

test('留存前史与连续监测同时存在时，两份承诺各自给出实际剩余', async (t) => {
  const { shift } = await seeded(t)
  const retained = await shift.retain({ orderId: 'first', blocks: [247, 248, 250], reason: '待查冲击前史' })
  const monitor = await shift.continueMonitor({ orderId: 'live', from: 247, through: 253 })
  assert.deepEqual(retained.verifiedBlocks, [247, 248, 250])
  assert.ok(monitor.retained.continuousSpeed.length >= 1)
  assert.ok(monitor.retained.continuousPeaks.length >= 1)
  const summary = await shift.summary()
  assert.equal(summary.commitments.retain.orderId, 'first')
  assert.equal(summary.commitments.live.orderId, 'live')
  assert.equal(summary.commitments.retain.actualRemaining, '3 块已锁入')
})

test('原始波形缺口可接受，并给出不可复盘边界', async (t) => {
  const { shift, journal } = await seeded(t)
  // 人为移除一块“环上确有采样”的原码，模拟新盒常态订阅里的原码缺口。
  journal.raw.delete(253)
  const monitor = await shift.continueMonitor({ orderId: 'live', from: 247, through: 253 })
  assert.deepEqual(monitor.rawGap, [253])
  assert.deepEqual(monitor.rawGapBoundary, { from: 253, to: 253 })
  assert.ok(monitor.note.includes('不可复盘'))
  assert.ok(monitor.retained.continuousPeaks.some(entry => entry.block === 253), '峰值仍保留')
})

test('保护两个完整候选时，下一段报警的可写槽警告是实情', async () => {
  const journal = await Journal.fromFiles()
  const occupancy = occupancyFromJournal(journal)
  const plan = planProtection({ journal, occupancy, review: journal.site.site.review })
  // 8 槽实占 7：空 1。两个完整候选各 4 块，需 8 槽，且其中 3 块已不在环上。
  assert.equal(plan.slots, 8)
  assert.equal(plan.bothComplete.missingBlocks.length, 3)
  const advice = recommend({ plan })
  assert.equal(advice.choice, 'shared')
  assert.ok(advice.reason.includes('记录缺失'))
})

test('导出回执在途时占用出口时间，不能提前当成已腾位', async () => {
  const journal = await Journal.fromFiles()
  const ledger = new PromiseLedger({ journal, review: journal.site.site.review })
  ledger.attach({
    ringState: {
      slots: 8, occupied: 7, entries: occupancyFromJournal(journal).entries,
      lockRequests: [], writes: 0,
    },
    edgeState: { pending: [[247, 250]], received: [], independentSubscription: 'active' },
    receiverState: { jobs: [] },
  })
  const capacity = ledger.capacity()
  assert.deepEqual(capacity.pendingExportsNotFree.sort(), [247, 248, 250])
  assert.equal(capacity.pendingExportSeconds, 1.5)
  assert.ok(capacity.note.includes('待写回执不算腾位'))
})

test('只用独立通道的常态订阅：导出不连带暂停', async (t) => {
  const { shift } = await seeded(t)
  const exported = await shift.export({ orderId: 'scan', number: 19, start: 247, end: 250, axial: 1 })
  assert.equal(exported.subscriptionPaused, false)
  assert.equal(shift.ledger.edgeState.independentSubscription, 'active')
  // 但出口争用会体现在设备计数上，供核对。
  const edge = shift.ledger.edgeState
  assert.ok(edge.outlet.blockedNormalSends >= 1)
})

test('交付结果必须包含故障前后原始证据', async () => {
  const journal = await Journal.fromFiles()
  const shift = new Shift({ journal, now: 74 })
  const report = shift.analysis().report()
  assert.deepEqual(report.evidence.pre, [247, 248, 250])
  assert.ok(report.evidence.post.includes(255))
  assert.ok(report.evidence.post.includes(0))
  assert.equal(report.evidence.alarmBlock, 253)
  assert.equal(report.evidence.alarmPeak, 172)
  assert.equal(report.evidence.alarmClipped, true)
  assert.ok(report.evidence.continuousSpeed.some(entry => entry.rpm === 860))
  // 原码仍在、环上已缺的块必须单列：证据在，但不可再锁。
  assert.deepEqual(report.evidence.rawOnly.map(item => item.block).sort((a, b) => a - b), [249, 251, 252])
  assert.ok(report.evidence.rawOnly.every(item => item.reason.includes('不可再锁')))
})
