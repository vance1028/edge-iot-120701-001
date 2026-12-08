// 只读取证与容量规划：不启设备进程，直接核对交班资料与原码。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Journal } from '../lib/journal.mjs'
import { IncidentAnalysis } from '../lib/incident.mjs'
import { planProtection, recommend, occupancyFromJournal } from '../lib/capacity.mjs'
import { calibratedAxis, witnessAxis } from '../lib/codes.mjs'
import { requestProblem } from '../lib/validate.mjs'

const load = () => Journal.fromFiles()

test('交班资料：备用链路的同一采样合并，不重复计为两次冲击', async () => {
  const journal = await load()
  const torque = journal.entries.filter(entry => entry.device === 'torque')
  const first = torque.find(entry => entry.sequence === 1)
  assert.ok(first.copies.some(copy => copy.relay === 'backhaul'))
  // 补传的 received 更晚，但机械 reference 不变。
  assert.equal(first.reference, 13)
  assert.ok(first.copies.every(copy => copy.reference === 13))
})

test('重启、计数回绕与时钟回绕分开识别', async () => {
  const journal = await load()
  const ring = journal.latestRun('ring')
  const wrapped = ring.entries.filter(entry => entry.clockWrapped)
  assert.ok(wrapped.length >= 1, 'ring 在 boot 1 内 clock 从 65533 回绕到 5')
  assert.ok(ring.entries.every(entry => entry.boot === 1))
  // 回绕不算重启：同一 boot 只有一个运行周期。
  assert.equal(journal.runsFor('ring').length, 1)
  // 采样率、标定、转速随周期快照，不能拿当前值倒推。
  assert.equal(ring.profile.calibration.length, 2)
  assert.ok(Number.isFinite(ring.profile.speedAtStart))
})

test('换挡边界晚于振动：按设备时钟比对，迟到只标注不改变机械时间', async () => {
  const journal = await load()
  const analysis = new IncidentAnalysis({ journal, runId: 'ring#1' })
  const witness = analysis.witnessAtImpact()
  assert.equal(witness.kind, 'boundary')
  assert.equal(witness.withinWindow, true)
  assert.equal(witness.distanceSeconds, 18) // 报警 22s，边界 40s
  assert.ok(witness.arrivedLate === false)
})

test('边界未到时：共用部分仍可交付，但只能算局部事由', async () => {
  const journal = await load()
  const analysis = new IncidentAnalysis({ journal, runId: 'ring#1' })
  // 截至 20s 的知识窗口：40s 的边界尚未到达。
  const early = analysis.witnessAtImpact({ nowReference: 20 })
  assert.equal(early.knownAtQuery, false)
  assert.ok(early.reason.includes('尚未见到'))
})

test('哪些波形能解释轴承侧冲击，哪些只够看趋势', async () => {
  const journal = await load()
  const analysis = new IncidentAnalysis({ journal, runId: 'ring#1' })
  const report = analysis.report()
  // 250 有轴向见证和原码，能解释；248 只有径向见证，只能看趋势；
  // 253 剪顶，只能看趋势；249/251/252 无原码，只能看趋势。
  assert.deepEqual(report.candidates[0].explain, [247, 250])
  assert.ok(report.candidates[0].trendOnly.includes(248))
  assert.ok(report.candidates[1].trendOnly.includes(253))
  assert.ok(report.candidates[1].trendOnly.includes(251))
  assert.ok(report.candidates[1].trendOnly.includes(252))
  const row248 = report.candidates[0].rows.find(row => row.block === 248)
  assert.equal(row248.axis, 'radial')
  assert.equal(row248.status, 'trend')
  assert.ok(row248.reason.includes('径向'))
  const row253 = report.candidates[1].rows.find(row => row.block === 253)
  assert.equal(row253.clipped, true)
  assert.ok(row253.reason.includes('剪顶'))
})

test('最小区间受限：共用部分只有 250，且轴向/换挡见证可确认', async () => {
  const journal = await load()
  const analysis = new IncidentAnalysis({ journal, runId: 'ring#1' })
  const report = analysis.report()
  assert.equal(report.minimalAccepted.from, 250)
  assert.equal(report.minimalAccepted.to, 250)
  assert.equal(report.minimalAccepted.scope, 'local-cause-only')
  assert.ok(report.minimalAccepted.note.includes('局部事由'))
})

test('相似波形识别为另一段，不并入本次冲击', async () => {
  const journal = await load()
  const analysis = new IncidentAnalysis({ journal, runId: 'ring#1' })
  const similar = analysis.similarWaves(250)
  assert.ok(similar.length >= 1)
  assert.ok(similar.every(item => item.sameIncident === false))
  assert.ok(similar.every(item => item.correlation <= -0.85 || item.correlation >= 0.85))
})

test('记录缺失：249/251/252 已不在环上，锁不回来', async () => {
  const journal = await load()
  const occupancy = occupancyFromJournal(journal)
  assert.ok(!occupancy.blocks.includes(249))
  assert.ok(!occupancy.blocks.includes(251))
  const plan = planProtection({ journal, occupancy, review: journal.site.site.review })
  assert.deepEqual(plan.bothComplete.missingBlocks.sort(), [249, 251, 252])
  const advice = recommend({ plan })
  assert.equal(advice.choice, 'shared')
})

test('待写导出回执不算已腾出环位', async () => {
  const journal = await load()
  const occupancy = occupancyFromJournal(journal)
  const plan = planProtection({
    journal, occupancy,
    review: journal.site.site.review,
    pendingExports: [[247, 250]],
    receivedExports: [],
  })
  assert.deepEqual(plan.pendingExportsNotFree.sort(), [247, 248, 250])
  assert.equal(plan.bothComplete.freeAfterConfirmedRelease, plan.bothComplete.freeNow)
  assert.equal(plan.bothComplete.nextAlarmWritableAfterRelease, false)
})

test('保护两个完整候选会挤掉下一段报警的可写块', async () => {
  const journal = await load()
  const occupancy = occupancyFromJournal(journal)
  const plan = planProtection({ journal, occupancy, review: journal.site.site.review })
  // 环 8 槽、实有 7 块、空 1；完整候选 4 块，低于最低活动槽 4。
  assert.equal(plan.bothComplete.freeNow, 1)
  assert.equal(plan.bothComplete.minimumLive, 4)
  assert.ok(plan.bothComplete.warning.includes('待写回执不算腾位'))
  // 只保护共用部分也只腾出 1 槽，仍不满足——所以必须配合实收实领。
  assert.equal(plan.sharedOnly.freeNow, 1)
})

test('轴向标定按运行周期换算，不是恒定 1:1', () => {
  assert.equal(witnessAxis(1), 'axial')
  assert.equal(witnessAxis(2), 'radial')
  assert.equal(witnessAxis(0), 'unknown')
  // 裸轴码 0→1、51→2 的分段线性：25.5 落在中间，取整到 1 或 2 之间。
  assert.equal(calibratedAxis(0, [[0, 1], [51, 2]]), 'axial')
  assert.equal(calibratedAxis(51, [[0, 1], [51, 2]]), 'radial')
  assert.equal(calibratedAxis(25, [[0, 1], [51, 2]]), 'axial')
})

test('请求校验拒绝非法字段且不产生副作用', () => {
  assert.equal(requestProblem({ id: 1, verb: 'read' }, 5), null)
  assert.ok(requestProblem({ id: -1, verb: 'read' }, 5))
  assert.ok(requestProblem({ id: 1, verb: 'sample', clock: 1, values: [1] }, 5))
  assert.ok(requestProblem({ id: 1, verb: 'sample', clock: 1, values: [1, 2, 3, 4, 5], samples: Array(129).fill(0) }, 5))
  assert.equal(requestProblem({ id: 1, verb: 'sample', clock: 1, values: [1, 2, 3, 4, 5] }, 5), null)
})
