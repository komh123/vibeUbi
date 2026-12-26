// Suites own a glob and a runner. The files passed to the runner are resolved
// for this plan, including new files from the worktree. Never use a shell.
import { lstat, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { compileGlobs } from '../../kernel/src/index.mjs'

export function matchTestFiles(step) {
  if (!Array.isArray(step.testFiles) || !step.testFiles.length ||
      step.testFiles.some(p => typeof p !== 'string' || !p.trim()) ||
      step.expectsTests !== true || !Array.isArray(step.cmd) || !step.cmd.length) {
    throw Error(`${step.id}: testFiles requires globs, a runner command and expectsTests: true`)
  }
  return compileGlobs(step.testFiles)
}

export async function suiteFiles(root, files, step) {
  const match = matchTestFiles(step)
  const base = await realpath(root)
  const tests = []
  for (const name of files) {
    if (!match(name)) continue
    const path = join(base, name)
    // ls-files also lists unstaged deletions. Never run an old path or
    // silently execute a link to a test outside the frozen source set.
    const stat = await lstat(path).catch(e => { if (e.code !== 'ENOENT') throw e })
    if (!stat) continue
    if (!stat.isFile() || await realpath(path) !== path) throw Error(`${step.id}: invalid test file ${name}`)
    tests.push(name)
  }
  if (!tests.length) throw Error(`${step.id}: testFiles matched no runnable files`)
  return tests
}

export function withTestFiles(step, planned) {
  if (planned === undefined) return step
  return { ...step, cmd: [...step.cmd, ...planned.map(path => './' + path)] }
}
