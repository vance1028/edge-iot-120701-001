#!/usr/bin/env node
// 值守入口。只读诊断和实际留存分成两条路径：
//   node desk.mjs doctor            —— 只读：冲击前后证据、可解释/仅趋势、容量
//   node desk.mjs shift             —— 连四台设备做一次完整班次
//   node desk.mjs shift --plan      —— 只读规划，不写设备
//   node desk.mjs probe --name ring — 交互/单次设备请求
// 参数全部走显式选项；没有“自动替值守做决定”的默认写入。

import { parseArgs } from 'node:util'
import { readFile } from 'node:fs/promises'
import { Journal } from './lib/journal.mjs'
import { IncidentAnalysis } from './lib/incident.mjs'
import { planProtection, recommend, occupancyFromJournal } from './lib/capacity.mjs'
import { Shift } from './lib/shift.mjs'
import { startDevices } from './lib/devices.mjs'

function usage() {
  return `用法：
  desk.mjs doctor [--json] [--alarm <ref>] [--run <runId>]
  desk.mjs plan   [--json]
  desk.mjs shift  [--json] [--now <reference>] [--seed] [--retain <orderId:blocks>]...
                  [--pickup <orderId:number>] [--monitor <orderId:from-through>]
                  [--dry-run]
`
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    json: { type: 'boolean', default: false },
    alarm: { type: 'string' },
    run: { type: 'string' },
    now: { type: 'string' },
    retain: { type: 'string', multiple: true },
    pickup: { type: 'string', multiple: true },
    monitor: { type: 'string', multiple: true },
    plan: { type: 'boolean', default: false },
    seed: { type: 'boolean', default: false },
    'dry-run': { type: 'boolean', default: false },
    inventory: { type: 'string', default: 'data/site.json' },
    workday: { type: 'string', default: 'data/workday.json' },
    samples: { type: 'string', default: 'data/samples.json' },
  },
})

const command = positionals[0] ?? 'doctor'

async function journalFromFiles() {
  const [siteText, workdayText, samplesText] = await Promise.all([
    readFile(values.inventory, 'utf8'), readFile(values.workday, 'utf8'), readFile(values.samples, 'utf8'),
  ])
  return Journal.fromWorkday(JSON.parse(siteText), JSON.parse(workdayText), JSON.parse(samplesText))
}

function formatReport(report) {
  const lines = []
  const fmt = value => value === null || value === undefined ? '未知' : String(value)
  lines.push(`冲击 ${fmt(report.alarmBlock)} 号块 @${fmt(report.alarmReference)}s，峰值 ${fmt(report.alarmPeak)}`)
  lines.push(`换挡见证：${report.shiftWitness.reason}`)
  if (report.minimalAccepted) {
    lines.push(`可交付最小区间：${report.minimalAccepted.from}–${report.minimalAccepted.to}（${report.minimalAccepted.basis}）`)
  } else {
    lines.push('可交付最小区间：无（轴向或换挡见证不足）')
  }
  for (const [index, segment] of report.candidates.entries()) {
    lines.push(`候选 ${index + 1} ${segment.from}–${segment.to}：可解释 ${segment.explain.join(',') || '无'}；仅趋势 ${segment.trendOnly.join(',') || '无'}；缺失 ${segment.missing.join(',') || '无'}`)
  }
  lines.push(`共用部分 ${report.shared.from}–${report.shared.to}：可解释 ${report.shared.explain.join(',') || '无'}；仅趋势 ${report.shared.trendOnly.join(',') || '无'}`)
  lines.push(`原码缺口 ${report.evidence.rawGap.join(',') || '无'}；环上缺口 ${report.evidence.ringGap.join(',') || '无'}`)
  return lines.join('\n')
}

async function main() {
  if (command === 'doctor') {
    const journal = await journalFromFiles()
    const analysis = new IncidentAnalysis({
      journal,
      runId: values.run ?? null,
      alarmReference: values.alarm ? Number(values.alarm) : null,
    })
    const report = analysis.report()
    if (values.json) console.log(JSON.stringify({ report, warnings: journal.warnings }, null, 2))
    else console.log(formatReport(report))
    return
  }

  if (command === 'plan') {
    const journal = await journalFromFiles()
    const occupancy = occupancyFromJournal(journal, values.run ?? null)
    const plan = planProtection({ journal, occupancy, review: journal.site.site.review })
    const advice = recommend({ plan })
    const out = { occupancy, plan, advice }
    console.log(values.json ? JSON.stringify(out, null, 2) : `${advice.choice}: ${advice.reason}\n${JSON.stringify(plan.bothComplete, null, 1)}`)
    return
  }

  if (command === 'shift') {
    const journal = await journalFromFiles()
    if (values['dry-run']) {
      const report = new IncidentAnalysis({ journal }).report()
      const occupancy = occupancyFromJournal(journal)
      const plan = planProtection({ journal, occupancy, review: journal.site.site.review })
      const out = { report, plan, advice: recommend({ plan }), dryRun: true }
      console.log(values.json ? JSON.stringify(out, null, 2) : formatReport(report) + '\n' + recommend({ plan }).reason)
      return
    }
    const devices = await startDevices()
    try {
      const shift = new Shift({ journal, clients: devices.byName, now: values.now ? Number(values.now) : null })
      if (values.seed) await shift.seed()
      await shift.survey()
      for (const spec of values.retain ?? []) {
        const [orderId, blocks] = spec.split(':')
        await shift.retain({ orderId, blocks: blocks.split(',').map(Number), reason: '值守提交的待查冲击前史' })
      }
      for (const spec of values.pickup ?? []) {
        const [orderId, number] = spec.split(':')
        await shift.pickupImpact({ orderId, number: Number(number) })
      }
      for (const spec of values.monitor ?? []) {
        const [orderId, range] = spec.split(':')
        const [from, through] = range.split('-').map(Number)
        await shift.continueMonitor({ orderId, from, through })
      }
      const summary = await shift.summary()
      console.log(values.json ? JSON.stringify(summary, null, 2) : JSON.stringify(summary, null, 2))
    } finally {
      await devices.stop()
    }
    return
  }

  if (command === 'probe') {
    const [deviceName] = positionals.slice(1)
    const devices = await startDevices()
    try {
      const client = devices.byName.get(deviceName)
      if (!client) throw new Error('请指定台架登记中的设备')
      const response = await client.read()
      console.log(JSON.stringify(response, null, 2))
    } finally {
      await devices.stop()
    }
    return
  }

  console.error(usage())
  process.exitCode = 2
}

main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
