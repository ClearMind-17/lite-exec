// Stress real spill directory rotation independently of speed measurements.
// No shell or user workspace: every writer owns a different synthetic slot.
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { join, dirname, relative, isAbsolute, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { parseArgs } from 'node:util'
import { openSpillFile } from '../../lib/spill.js'
import { createFileTools } from '../../lib/files.js'
import { slots } from './resources.mjs'

const {
  values: { out, rounds },
} = parseArgs({ options: { out: { type: 'string' }, rounds: { type: 'string', default: '12' } } })
assert(out && Number.isSafeInteger(+rounds) && +rounds > 0)
const root = await fs.mkdtemp(join(tmpdir(), 'lite-rotation-'))
function body(workspace, generation, index) {
  return (workspace + ' / ' + generation + ' / ' + index + ' 合成条目\n').repeat(1400)
}
async function stress(workspace) {
  const cwd = join(root, workspace)
  const dir = join(cwd, '.dsh-lite-exec', 'spill')
  await fs.mkdir(dir, { recursive: true })
  const guard = async (target) => {
    const sub = relative(cwd, target)
    assert(!isAbsolute(sub) && sub !== '..' && !sub.startsWith('..' + sep))
    return target
  }
  const publish = async (writers, generation) => {
    for (const [i, writer] of writers.entries()) {
      await writer.write(body(workspace, generation, i))
      await writer.commit()
    }
    assert.deepEqual(slots(cwd), { slots: 8, done: 8, claims: 0, pending: 0 })
    assert.equal((await fs.readdir(dir, { recursive: true })).length, 16)
    return writers.map((t) => t.path)
  }
  let previous = await publish(
    await Promise.all(Array.from({ length: 8 }, () => openSpillFile(dir, guard))),
    0,
  )
  const steps = []
  for (let pass = 1; pass <= +rounds; pass++) {
    const ready = Promise.withResolvers(),
      release = Promise.withResolvers()
    const controllers = previous.map(() => new AbortController())
    let opened = 0,
      closed = 0,
      started = 0
    const io = Object.create(fs)
    io.open = async (target, mode) => {
      assert(previous.includes(target) && mode === 'r')
      const f = await fs.open(target, mode)
      opened++
      return {
        async read(buffer, offset, length, position) {
          const piece = await f.read(buffer, offset, Math.min(length, 2048), position)
          if (!position) {
            if (++started === 8) ready.resolve()
            await release.promise
          }
          return piece
        },
        async close() {
          await f.close()
          closed++
        },
      }
    }
    const { read } = createFileTools({ fs: { promises: io }, authorize: guard })
    const readers = Promise.all(previous.map((path, i) => read({ path }, { signal: controllers[i].signal })))
    const timeout = setTimeout(
      () => ready.reject(new Error('not all readers reached the first chunk')),
      10000,
    )
    let writers = []
    try {
      await ready.promise
      const attempts = await Promise.allSettled(Array.from({ length: 16 }, () => openSpillFile(dir, guard)))
      writers = attempts.filter((t) => t.status === 'fulfilled').map((t) => t.value)
      const rejected = attempts.filter((t) => t.status === 'rejected').map((t) => t.reason)
      assert.equal(writers.length, 8)
      assert.equal(new Set(writers.map((t) => dirname(t.path))).size, 8)
      assert.equal(rejected.length, 8)
      assert(rejected.every((t) => t.spillReason === 'LIMIT'))
      assert.deepEqual(slots(cwd), { slots: 8, done: 0, claims: 0, pending: 8 })
      const next = await publish(writers, pass)
      writers = []
      assert(!next.some((path) => previous.includes(path)))
      for (const path of previous) await assert.rejects(fs.stat(path), { code: 'ENOENT' })
      const abort = [pass % 8, (pass + 4) % 8]
      for (const i of abort) controllers[i].abort(new Error('synthetic cancellation'))
      release.resolve()
      const values = await readers
      assert.equal(closed, opened)
      for (const [i, v] of values.entries()) {
        if (abort.includes(i)) assert(!v.ok && v.code === 'ABORTED' && !('content' in v))
        else
          assert(v.ok && !v.truncated && v.path === previous[i] && v.content === body(workspace, pass - 1, i))
        assert.equal(await fs.readFile(next[i], 'utf8'), body(workspace, pass, i))
      }
      steps.push({
        pass,
        opened,
        closed,
        aborted: abort.length,
        oldContent: 8 - abort.length,
        newContent: next.length,
        limited: rejected.length,
        after: slots(cwd),
      })
      previous = next
    } finally {
      clearTimeout(timeout)
      release.resolve()
      await Promise.allSettled([readers, ...writers.map((w) => w.discard())])
    }
  }
  return { workspace, steps }
}
try {
  const results = await Promise.allSettled(['workspace-A', 'workspace-B'].map(stress))
  for (const r of results) if (r.status === 'rejected') throw r.reason
  const report = {
    platform: process.platform,
    node: process.version,
    workspaces: results.map((r) => r.value),
  }
  await fs.writeFile(out, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
  console.log('rotation verified', report.workspaces.length, 'workspaces', rounds, 'rounds each')
} finally {
  await fs.rm(root, { recursive: true, force: true, maxRetries: 4 })
}
