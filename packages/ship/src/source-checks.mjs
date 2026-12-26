// Create one queue per delivery. A check may only rely on observations that
// START after it was requested, including the enumeration of source paths.
export function batchSourceChecks(scan) {
  let pending
  let scanning = false

  async function start() {
    const batch = pending
    // Close this batch before calling scan, even before its first await.
    pending = undefined
    scanning = true
    try {
      batch.resolve(await scan())
    } catch (error) {
      batch.reject(error)
    } finally {
      scanning = false
      if (pending) setImmediate(start)
    }
  }

  return function check() {
    if (!pending) {
      pending = Promise.withResolvers()
      if (!scanning) setImmediate(start)
    }
    return pending.promise
  }
}
