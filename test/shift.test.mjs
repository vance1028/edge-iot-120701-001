// 联调：四台设备真实启动、真实锁入/导出/实领，并按回读核对。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Journal } from '../lib/journal.mjs'
import { Shift } from '../lib/shift.mjs'
import { startDevices } from '../lib/devices.mjs'
import { PromiseLedger } from '../lib/promises.mjs'

async function seededShift(t) {
  const journal = await Journal.fromFiles()
  const devices = await startDevices()
  const shift = new Shift({ journal, clients: devices.byName, now: 74 })
  await shift.seed()
  t.after(() => devices.stop())
  return { journal, devices, shift }
}

test('外网断开时本地采集继续、取件延后', async (t) => {
  const { shift } = await seededShift(t)
  const survey = await shift.survey()
  assert.equal(survey.continuity.localCapture, '继续')
  assert.equal(survey.devices.ring.offline, false)
  assert.ok(survey.continuity.note.includes('不依赖外网'))
})

test('留存请求以设备回读为准，不在环上的块如实报缺失', async (t) => {
  const { shift } = await seededShift(t)
  await shift.survey()
  const retained = await shift.retain({ orderId: 'first', blocks: [247, 248, 250, 999], reason: '待查冲击前史' })
  // 999 不在环上：采样写不进（块号非法）或未锁，不能凭请求补造。
  assert.deepEqual(retained.verifiedBlocks, [247, 248, 250])
  assert.deepEqual(retained.missingBlocks, [999])
  assert.ok(retained.rows.find(row => row.block === 999).reason.includes('记录缺失'))
  // 回读确认，不是请求回显。
  assert.equal(retained.capacity.locked >= 3, true)
})

test('导出回执 pending 不算腾位；实收+实领+解临锁后才可被顶替', async (t) => {
  const { shift } = await seededShift(t)
  await shift.survey()
  await shift.retain({ orderId: 'handoff', blocks: [250], reason: '交接临锁' })
  const pending = await shift.export({ orderId: 'x', number: 20, start: 247, end: 250, axial: 1 })
  assert.equal(pending.status, 'pending-write')
  assert.ok(pending.pendingExportsNotFree.includes(247))
  assert.equal(pending.received, false)
  const capacity = shift.ledger.capacity()
  assert.equal(capacity.evictableForNextWrite.length, 0)

  const received = await shift.export({ orderId: 'x', number: 20, start: 247, end: 250, axial: 1, receive: true })
  assert.equal(received.received, true)
  // 实收只进独立缓冲；环上的块仍锁住/未实领，不可顶替。
  const afterReceive = shift.ledger.capacity()
  assert.equal(afterReceive.evictableForNextWrite.length, 0)
  assert.ok(afterReceive.receivedClaimedStillLocked.includes(250), '实收但未实领、且仍锁住的 250 腾不出')
})

test('只用独立通道的常态订阅不随导出暂停', async (t) => {
  const { shift } = await seededShift(t)
  await shift.survey()
  const exported = await shift.export({ orderId: 'x', number: 20, start: 247, end: 250, axial: 1 })
  assert.equal(exported.subscription, 'active')
  assert.equal(exported.subscriptionPaused, false)
})

test('同一班次完成冲击取件与续监，结果含实际剩余与下一段条件', async (t) => {
  const { shift } = await seededShift(t)
  await shift.survey()
  const pickup = await shift.pickupImpact({ orderId: 'second', number: 18 })
  assert.equal(pickup.delivered, true)
  assert.equal(pickup.exportReceived, true)
  assert.deepEqual(pickup.range, [250, 250])
  const monitor = await shift.continueMonitor({ orderId: 'live', from: 247, through: 253 })
  assert.ok(monitor.retained.continuousSpeed.length >= 1)
  assert.ok(monitor.retained.continuousPeaks.length >= 1)
  const summary = await shift.summary()
  assert.equal(summary.commitments.live.orderId, 'live')
  assert.ok(summary.nextMonitorConditions.condition.length > 0)
  assert.ok(Array.isArray(summary.warnings))
})

test('班次复位后重新回读：boot 变化是重启硬证据', async (t) => {
  const { shift, devices } = await seededShift(t)
  await shift.survey()
  const ring = devices.byName.get('ring')
  const before = await ring.read()
  const after = await ring.reset()
  assert.equal(after.boot, (before.boot + 1) & 65535)
  assert.equal(after.sequence, 0)
  assert.equal(after.state.occupied, 0)
  // 复位后再回读，日志里应出现新 boot 的周期而不是把旧序号续上。
  const read = await ring.read()
  shift.journal.recordReadback(read, { name: 'ring', nowReference: 74 })
  assert.equal(shift.journal.readbacks.at(-1).boot, after.boot)
})

test('承诺账本：接收端未实领的导出不能腾位', async (t) => {
  const { shift } = await seededShift(t)
  await shift.survey()
  await shift.export({ orderId: 'x', number: 20, start: 247, end: 250, axial: 1, receive: true })
  const capacity = shift.ledger.capacity()
  assert.equal(capacity.evictableForNextWrite.length, 0, '未实领')
  assert.ok(capacity.confirmedButNotClaimed.length >= 1)
})
