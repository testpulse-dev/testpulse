export function formatMs(ms: number): string {
  const sign = ms < 0 ? '-' : ''
  const abs = Math.abs(ms)
  if (abs < 1000) return `${sign}${abs}ms`
  if (abs < 59_950) return `${sign}${(abs / 1000).toFixed(1)}s`
  const totalSec = Math.round(abs / 1000)
  return `${sign}${Math.floor(totalSec / 60)}m${totalSec % 60}s`
}

export function computeHealthDelta(base: number | null, compare: number | null): number | null {
  return base !== null && compare !== null ? compare - base : null
}
