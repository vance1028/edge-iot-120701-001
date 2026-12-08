// 设备客户端：旧端 TCP 换行 JSON，新端 HTTP POST /register。
// 每次请求只使用一个连接（或一次 fetch），便于独立观测和复位。

import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { connect } from 'node:net'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const PROBE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bench/probe.mjs')

export class DeviceError extends Error {
  constructor(message, { offline = false } = {}) {
    super(message)
    this.name = 'DeviceError'
    this.offline = offline
  }
}

export class DeviceClient {
  constructor({ name, wire, port, host = '127.0.0.1', timeout = 2300 }) {
    this.name = name
    this.wire = wire
    this.port = port
    this.host = host
    this.timeout = timeout
    this.id = 0
    this.lastError = null
  }

  nextId() {
    const id = this.id
    this.id = (this.id + 1) & 65535
    return id
  }

  async call(request) {
    const body = JSON.stringify({ id: this.nextId(), ...request })
    try {
      const response = this.wire === 'http' ? await this.#http(body) : await this.#tcp(body)
      this.lastError = null
      return response
    } catch (error) {
      this.lastError = error
      throw new DeviceError(`${this.name} 不可达：${error.message}`, {
        offline: error?.cause?.code === 'ECONNREFUSED' || error?.code === 'ECONNREFUSED',
      })
    }
  }

  async #http(body) {
    const response = await fetch(`http://${this.host}:${this.port}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      signal: AbortSignal.timeout(this.timeout),
    })
    if (response.status !== 200) throw new Error(`HTTP ${response.status}`)
    return response.json()
  }

  async #tcp(body) {
    const socket = connect(this.port, this.host)
    const signal = AbortSignal.timeout(this.timeout)
    const lines = createInterface({ input: socket })
    try {
      await once(socket, 'connect', { signal })
      const response = once(lines, 'line', { signal })
      socket.write(body + '\n')
      const [line] = await response
      return JSON.parse(line)
    } finally {
      lines.close()
      socket.destroy()
    }
  }

  read() { return this.call({ verb: 'read' }) }
  sample(clock, values, samples) { return this.call({ verb: 'sample', clock, values, samples }) }
  config(clock, values, samples) { return this.call({ verb: 'config', clock, values, samples }) }
  reset() { return this.call({ verb: 'reset' }) }
}

export function clientFor(device, port) {
  return new DeviceClient({ name: device.name, wire: device.wire, port })
}

/**
 * 为最后一轮联调在同一台机器上拉起全部设备进程。返回可用客户端，
 * 并在 stop() 中按启动顺序关停。
 */
export async function startDevices({ inventory = 'data/site.json', devices, timeout = 3000 } = {}) {
  const { readFile } = await import('node:fs/promises')
  const table = devices ?? JSON.parse(await readFile(inventory, 'utf8')).devices
  const started = []
  const stop = async () => {
    for (const item of started) {
      if (item.child.exitCode === null) {
        const exited = once(item.child, 'exit')
        item.child.kill()
        await exited
      }
    }
  }
  try {
    const clients = await Promise.all(table.map(async device => {
      const child = spawn(process.execPath, [PROBE, device.name, '0', inventory], {
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stderr = ''
      child.stderr.on('data', chunk => { stderr += chunk })
      const lines = createInterface({ input: child.stdout })
      const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(timeout) })
      const info = JSON.parse(line)
      if (info.name !== device.name || info.wire !== device.wire) {
        throw new Error(`${device.name} 启动信息与登记不符：${line}`)
      }
      started.push({ child, lines, stderr })
      const client = new DeviceClient({ name: device.name, wire: device.wire, port: info.port })
      client.child = child
      client.startInfo = info
      return client
    }))
    return { clients, byName: new Map(clients.map(client => [client.name, client])), stop }
  } catch (error) {
    await stop()
    throw error
  }
}
