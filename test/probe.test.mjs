import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { createInterface } from 'node:readline'
import { test } from 'node:test'

const { devices } = JSON.parse(await readFile('data/site.json', 'utf8'))
const { events, orders } = JSON.parse(await readFile('data/workday.json', 'utf8'))
const { channel, blocks } = JSON.parse(await readFile('data/samples.json', 'utf8'))

test('班次和采样资料可按实际设备核对', () => {
  const ids = new Map(devices.map(device => [device.name, device.width]))
  const records = new Map()
  for (const event of events) {
    assert.equal(event.values.length, ids.get(event.device))
    assert.ok(event.received >= event.reference)
    const key = [event.device, event.boot, event.sequence].join('/')
    if (records.has(key)) assert.deepEqual(records.get(key), event.values)
    records.set(key, event.values)
  }
  assert.equal(new Set(orders.map(item => item.id)).size, orders.length)
  assert.ok(events.some(event => event.relay))
  assert.ok(ids.has(channel) && blocks.length >= 2 && blocks.every(block => block.values.length >= 4))
})

async function exchange(port, wire, request) {
  const body = JSON.stringify(request)
  const signal = AbortSignal.timeout(2300)
  if (wire === 'http') {
    const response = await fetch('http://127.0.0.1:' + port + '/register', { method: 'POST', body, signal })
    assert.equal(response.status, 200)
    return response.json()
  }
  const socket = connect(port, '127.0.0.1')
  const lines = createInterface({ input: socket })
  try {
    await once(socket, 'connect', { signal })
    const response = once(lines, 'line', { signal })
    socket.write(body.slice(0, 5))
    socket.write(body.slice(5) + '\n')
    return JSON.parse((await response)[0])
  } finally {
    lines.close()
    socket.destroy()
  }
}

for (const device of devices) {
  test(device.name + ' 独立启动后可读回、试写和复位', { timeout: 8000 }, async () => {
    const child = spawn(process.execPath, ['bench/probe.mjs', device.name, '0'], { stdio: ['ignore', 'pipe', 'inherit'] })
    const lines = createInterface({ input: child.stdout })
    try {
      const [started] = await once(lines, 'line', { signal: AbortSignal.timeout(2500) })
      const { port, wire } = JSON.parse(started)
      assert.equal(wire, device.wire)
      const send = (id, verb, more = {}) => exchange(port, wire, { id, verb, ...more })
      const observed = await send(1, 'sample', { clock: 65535, values: device.idle, samples: [0, -1, 12, 8] })
      assert.equal(observed.status, 'ok')
      assert.equal(observed.sequence, 1)
      const read = await send(2, 'read')
      assert.equal(read.clock, 65535)
      assert.deepEqual(read.samples, [0, -1, 12, 8])
      const configured = await send(3, 'config', { clock: 0, values: device.idle })
      assert.equal(configured.status, device.writable ? 'ok' : 'read-only')
      assert.equal(configured.sequence, device.writable ? 2 : 1)
      const reset = await send(4, 'reset')
      assert.equal(reset.boot, 2)
      assert.equal(reset.sequence, 0)
      assert.equal(reset.samples, null)
    } finally {
      lines.close()
      if (child.exitCode === null) {
        const stopped = once(child, 'exit')
        child.kill()
        await stopped
      }
    }
  })
}
