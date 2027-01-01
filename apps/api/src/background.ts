const pending = new Set<Promise<unknown>>()

/** Registers a detached task so graceful shutdown can await it before closing the DB pool. */
export function trackBackgroundTask<T>(task: Promise<T>): Promise<T> {
  const tracked = task.finally(() => {
    pending.delete(tracked)
  })
  // Prevent unhandledRejection on the tracking wrapper itself; callers handle `task`.
  tracked.catch(() => {})
  pending.add(tracked)
  return task
}

/** Waits up to `timeoutMs` for all tracked background tasks to settle. */
export async function drainBackgroundTasks(
  timeoutMs = 5_000
): Promise<{ settled: number; timedOut: boolean; remaining: number }> {
  if (pending.size === 0) return { settled: 0, timedOut: false, remaining: 0 }
  const snapshot = [...pending]
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = await Promise.race([
    Promise.allSettled(snapshot).then(() => false),
    new Promise<true>(resolve => {
      // Keep the timer ref'd until clearTimeout() runs so Node does not resolve the event loop early during drain.
      timer = setTimeout(() => resolve(true), timeoutMs)
    })
  ])
  if (timer) clearTimeout(timer)
  const remaining = pending.size
  return {
    settled: timedOut ? Math.max(0, snapshot.length - remaining) : snapshot.length,
    timedOut,
    remaining
  }
}
