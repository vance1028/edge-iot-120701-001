import { createServer as createTcp } from 'node:net'
import { createServer as createHttp } from 'node:http'
import { createInterface } from 'node:readline'
import { readFile } from 'node:fs/promises'

const [name, port = '0', inventory = 'data/site.json'] = process.argv.slice(2)
const { devices } = JSON.parse(await readFile(inventory, 'utf8'))
const device = devices.find(candidate => candidate.name === name)
if (!device) throw new Error('请指定台架登记中的设备')

let boot = 1
let sequence = 0
let tick = device.offset
let payload = device.idle
let lastRetained = null
const counter = n => Number.isInteger(n) && n >= 0 && n <= 65535

function handle(raw) {
  let request
  try { request = JSON.parse(raw) } catch { request = {} }
  const { id, verb, clock, values, samples } = request ?? {}
  let status = 'ok'
  if (!counter(id)) {
    status = 'invalid-request'
  } else if (verb === 'reset') {
    boot = (boot + 1) & 65535
    sequence = 0
    tick = 0
    payload = device.idle
    lastRetained = null
  } else if (verb === 'config' || verb === 'sample') {
    if (verb === 'config' && !device.writable) {
      status = 'read-only'
    } else if (!Array.isArray(values) || values.length !== device.width || !values.every(Number.isFinite) ||
               !counter(clock) || (samples !== undefined &&
               (!Array.isArray(samples) || samples.length > 128 || !samples.every(Number.isFinite)))) {
      status = 'invalid-payload'
    } else {
      sequence = (sequence + 1) & 65535
      tick = clock
      payload = values
      lastRetained = samples ?? null
    }
  } else if (verb !== 'read') {
    status = 'invalid-operation'
  }
  return JSON.stringify({ id: counter(id) ? id : 0, name, status, boot, sequence, clock: tick,
    values: payload, samples: lastRetained })
}

const server = device.wire === 'http'
  ? createHttp(async (req, res) => {
    res.setHeader('Content-Type', 'application/json')
    if (req.method !== 'POST' || req.url !== '/register') {
      res.writeHead(404).end('{}')
      return
    }
    let input = ''
    for await (const bytes of req) {
      input += bytes
      if (input.length > 8192) {
        res.writeHead(413).end('{}')
        return
      }
    }
    res.end(handle(input))
  })
  : createTcp(socket => {
    socket.on('error', () => socket.destroy())
    const lines = createInterface({ input: socket, crlfDelay: Infinity })
    lines.on('line', line => {
      if (line.length > 8192) socket.destroy()
      else socket.write(handle(line) + '\n')
    })
  })

server.listen(Number(port), '127.0.0.1', () => {
  console.log(JSON.stringify({ name, wire: device.wire, port: server.address().port }))
})
