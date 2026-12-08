// 所有对外接口先经过这层校验，避免非法请求在台架上留下副作用。
// 返回 null 表示可接受，否则返回拒绝理由。

export const MAX_SAMPLES = 128
export const MAX_WIRE_BYTES = 8192

export function isCounter(value) {
  return Number.isInteger(value) && value >= 0 && value <= 65535
}

export function requestProblem(request, width) {
  if (request === null || typeof request !== 'object' || Array.isArray(request)) return '请求不是对象'
  const { id, verb } = request
  if (!isCounter(id)) return 'id 须为 0..65535 的整数'
  if (!['read', 'sample', 'config', 'reset'].includes(verb)) return 'verb 不受支持'
  if (verb === 'read' || verb === 'reset') return null
  if (!isCounter(request.clock)) return 'clock 须为 0..65535 的整数'
  if (!Array.isArray(request.values) || request.values.length !== width) return 'values 长度与设备不符'
  if (!request.values.every(Number.isFinite)) return 'values 须全部为有限数'
  if (request.samples !== undefined) {
    if (!Array.isArray(request.samples) || request.samples.length > MAX_SAMPLES) return 'samples 最多 128 个数'
    if (!request.samples.every(Number.isFinite)) return 'samples 须全部为有限数'
  }
  return null
}
