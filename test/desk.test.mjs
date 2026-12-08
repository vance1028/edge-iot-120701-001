// 端到端：值守提交实际留存请求，读取设备真实锁入，取件与续监同班完成。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { test } from 'node:test'

function runDesk(args) {
  const child = spawn(process.execPath, ['desk.mjs', ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
  const out = []
  const err = []
  child.stdout.on('data', chunk => out.push(chunk))
  child.stderr.on('data', chunk => err.push(chunk))
  return { child, done: once(child, 'exit').then(([code]) => ({ code, text: out.join(''), stderr: err.join('') })) }
}

test('desk doctor 只读且能给出可解释/趋势分层', async () => {
  const { done } = runDesk(['doctor', '--json'])
  const { code, text } = await done
  assert.equal(code, 0)
  const payload = JSON.parse(text)
  assert.equal(payload.report.alarmBlock, 253)
  assert.deepEqual(payload.report.candidates[0].explain, [247, 250])
  assert.ok(payload.report.candidates[1].trendOnly.includes(253))
  assert.ok(payload.report.minimalAccepted.note.includes('局部事由'))
})

test('desk shift 一次班次：留存与取件的回读结果都落在输出里', async () => {
  const { done } = runDesk([
    'shift', '--json', '--seed', '--now', '74',
    '--retain', 'first:247,248,250', '--pickup', 'second:18',
    '--monitor', 'live:247-253',
  ])
  const { code, text, stderr } = await done
  assert.equal(code, 0, stderr)
  const payload = JSON.parse(text)
  const retain = payload.steps.find(step => step.step === 'retain')
  assert.deepEqual(retain.verifiedBlocks, [247, 248, 250])
  const pickup = payload.steps.find(step => step.step === 'pickup')
  assert.equal(pickup.delivered, true)
  assert.ok(pickup.exportReceived)
  assert.ok(pickup.claimed ?? pickup.delivered)
  const monitor = payload.steps.find(step => step.step === 'monitor')
  assert.ok(monitor.retained.continuousSpeed.length >= 1)
  assert.equal(payload.commitments.retain.actualRemaining, '3 块已锁入')
  // 待写回执不算腾位，下一段监测条件必须说明可写槽与未实收风险。
  assert.ok(payload.nextMonitorConditions.condition.length > 0)
})

test('desk shift 无 --seed 时不把请求当成已落盘', async () => {
  const { done } = runDesk(['shift', '--json', '--now', '74', '--retain', 'first:247,248,250'])
  const { code, text, stderr } = await done
  assert.equal(code, 0, stderr)
  const payload = JSON.parse(text)
  const retain = payload.steps.find(step => step.step === 'retain')
  // 设备静态启动，环是空的：请求提交了，但回读确认不到任何锁入。
  assert.deepEqual(retain.verifiedBlocks, [])
  assert.deepEqual(retain.missingBlocks, [247, 248, 250])
  assert.equal(payload.commitments.retain.actualRemaining, '未实际留存')
})
