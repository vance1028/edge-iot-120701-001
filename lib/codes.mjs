// 轴向码。设备表里的 witnessAxis 是“实际见证轴”的次序：
//   witnessAxis: ["axial", "radial"]  → 1=axial, 2=radial。
// 设备记录里的“轴向码”是采样时按运行周期标定后的见证号；未标定的 0 表示
// 该块没有轴向见证，不能拿来解释轴承侧冲击。
// 外部原始轴码（不是见证号的）才走 axisCalibration 的分段线性换算。

const AXES = ['axial', 'radial']

export function witnessAxis(code) {
  if (Number.isInteger(code) && code >= 1 && code <= AXES.length) return AXES[code - 1]
  return 'unknown'
}

export function isAxialWitness(code) {
  return witnessAxis(code) === 'axial'
}

/**
 * axisCalibration 形如 [[raw, witnessCode], ...]，把外部裸轴码换算成见证号。
 * 返回 witnessAxis 名称。没有定标点时按裸码直接解释。
 */
export function calibratedAxis(raw, calibration) {
  if (!Array.isArray(calibration) || calibration.length === 0) return witnessAxis(raw)
  const points = [...calibration].sort((a, b) => a[0] - b[0])
  if (raw <= points[0][0]) return witnessAxis(points[0][1])
  const last = points[points.length - 1]
  if (raw >= last[0]) return witnessAxis(last[1])
  for (let index = 1; index < points.length; index += 1) {
    const [leftRaw, leftCode] = points[index - 1]
    const [rightRaw, rightCode] = points[index]
    if (raw <= rightRaw) {
      const span = rightRaw - leftRaw
      const code = span === 0 ? leftCode : leftCode + (raw - leftRaw) / span * (rightCode - leftCode)
      return witnessAxis(Math.round(code))
    }
  }
  return witnessAxis(raw)
}
