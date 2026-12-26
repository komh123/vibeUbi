import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { acceptanceWatchKey } from '../packages/ship/src/acceptance-sync.mjs'

// Reload project configuration (and its entire module graph) in a new process
// only when needed. Never start the next refresh until its predecessor exits.
export async function watch({ root, argv, base, interval }) {
  if (!Number.isSafeInteger(interval) || interval < 200) throw Error('--interval-ms must be an integer >= 200')
  const args = [process.argv[1], ...argv.filter(arg => arg !== '--watch')]
  const stop = new AbortController()
  let child, previous, failure, lastRefresh = 0
  const cancel = () => { stop.abort(); child?.kill('SIGTERM') }
  process.once('SIGTERM', cancel)
  process.once('SIGINT', cancel)
  try {
    while (!stop.signal.aborted) {
      try {
        const key = await acceptanceWatchKey({ root, base })
        const busy = argv[0] === 'checklist' && existsSync(join(root, '.vibeubi/delivery/lock.json'))
        if (busy) previous = undefined
        // Periodically include external configuration and dynamic claim sources.
        else if (!stop.signal.aborted && (previous !== key || Date.now() - lastRefresh > 60000)) {
          const result = await new Promise((resolve, reject) => {
            child = spawn(process.execPath, args, { stdio: 'inherit' })
            child.once('error', reject)
            child.once('exit', resolve)
          })
          child = null
          if (result === 0 || result === 1) { previous = key; lastRefresh = Date.now() }
        }
        failure = undefined
      } catch (error) {
        if (failure !== error.message) console.error('Refresh failed:', error.message)
        failure = error.message
        previous = undefined
      }
      await delay(interval, undefined, { signal: stop.signal }).catch(error => {
        if (error.name !== 'AbortError') throw error
      })
    }
  } finally {
    process.removeListener('SIGTERM', cancel)
    process.removeListener('SIGINT', cancel)
  }
}
