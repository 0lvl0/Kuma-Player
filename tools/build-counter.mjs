import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// Keep the existing text files. Let the OS release SQLite's writer lock if
// Node is killed between writing the new number and publishing it.
export function updateCounter(file, choose) {
  const dir = dirname(file)
  mkdirSync(dir, { recursive: true })
  const lock = new DatabaseSync(join(dir, '.build-counters.sqlite'))
  try {
    lock.exec('PRAGMA busy_timeout = 15000; BEGIN IMMEDIATE')
    const current = existsSync(file) ? readFileSync(file, 'utf8').trim() : null
    const next = String(choose(current))
    // Only this writer owns .pending. Older tools may still own their .tmp.
    const pending = file + '.pending'
    rmSync(pending, { force: true })
    if (current !== next) {
      try {
        writeFileSync(pending, next + '\n', { flag: 'wx', flush: true })
        renameSync(pending, file)
      } finally {
        rmSync(pending, { force: true })
      }
    }
    return next
  } finally {
    lock.close()
  }
}
