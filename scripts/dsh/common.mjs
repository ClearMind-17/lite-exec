import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { parseArgs } from 'node:util'
import { resolve, join } from 'node:path'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { launch } from './host.mjs'
import { live, watch } from './resources.mjs'

export const sha = (input) => createHash('sha256').update(input).digest('hex')
export const stats = (values) => {
  const s = [...values].sort((a, b) => a - b)
  assert(s.length > 0 && s.every(Number.isFinite))
  return Object.fromEntries(
    [
      ['p50', 0.5],
      ['p95', 0.95],
      ['max', 1],
    ].map(([k, q]) => [k, +s[Math.ceil(s.length * q) - 1].toFixed(3)]),
  )
}
export function verifyIds(expected, ...lists) {
  assert.equal(new Set(expected).size, expected.length, 'ambiguous input IDs')
  for (const ids of lists) assert.deepEqual(ids, expected, 'order or ID mismatch')
}
export function verifyEnvelope(r, batches, canceled = false) {
  const ids = batches.flat().map((c) => c.id)
  verifyIds(
    ids,
    r.blocks.flat(),
    r.calls.map((c) => c.id),
    r.results.map((c) => c.id),
  )
  assert.deepEqual(
    r.blocks,
    batches.map((group) => group.map((c) => c.id)),
  )
  assert.deepEqual(
    r.calls.map((c) => c.name),
    batches.flat().map((c) => c.name),
  )
  for (const [i, v] of r.results.entries()) assert(r.calls[i].seq < v.seq)
  if (canceled) {
    assert.equal(r.end?.kind, 'aborted')
    assert(r.cancelMs > 0 && r.cancelMs < 5000)
    assert.deepEqual(r.modelIds, [[]])
  } else {
    assert.equal(r.end?.kind, 'completed', JSON.stringify(r.end))
    const prior = batches.map((_, n) =>
      batches
        .slice(0, n)
        .flat()
        .map((c) => c.id),
    )
    assert.deepEqual(r.modelIds, [...prior, ids])
    verifyIds(
      ids,
      r.rows.map((c) => c.id),
    )
    for (const [i, row] of r.rows.entries()) {
      assert.equal(row.error, r.results[i].error)
      assert.equal(row.text, r.results[i].text)
    }
  }
}
export function nestedPairs(r, parent) {
  const starts = r.nested.filter((t) => t.start),
    ends = r.nested.filter((t) => !t.start)
  verifyIds(starts.map((t) => t.id).sort(), ends.map((t) => t.id).sort())
  for (const s of starts) {
    const f = ends.find((t) => t.id === s.id)
    assert(s.seq < f.seq && s.parent === parent && f.parent === parent)
    assert.equal(s.name, f.name)
    assert.equal(s.path, f.path)
  }
  return { starts, ends }
}
export function interval(trace) {
  assert(trace.length > 0)
  const points = trace
    .flatMap((t) => [
      [t.start, 1],
      [t.end, -1],
    ])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1])
  let active = 0,
    peak = 0
  for (const [, d] of points) {
    active += d
    peak = Math.max(peak, active)
  }
  assert.equal(active, 0)
  const completed = [...trace].sort((a, b) => a.end - b.end)
  return {
    ms: points.at(-1)[0] - points[0][0],
    peak,
    firstMs: completed[0].end - points[0][0],
    order: completed.map((x) => x.id),
  }
}

export function options(extra = {}) {
  const string = { type: 'string' },
    multiple = { type: 'string', multiple: true }
  const { values: o } = parseArgs({
    options: {
      runtime: string,
      baseline: string,
      candidate: { ...string, default: resolve(import.meta.dirname, '../..') },
      out: string,
      gate: string,
      electron: string,
      flash: string,
      preset: multiple,
      rounds: { ...string, default: '20' },
      ...extra,
    },
  })
  o.rounds = Number(o.rounds)
  assert(o.runtime && o.out && Number.isInteger(o.rounds) && o.rounds > 0)
  return o
}
export function summary(rows, fields) {
  return {
    n: rows.length,
    ...Object.fromEntries(fields.map((k) => [k, stats(rows.map((x) => x[k]))])),
    rssMiB: stats(rows.map((x) => x.resources.peak.rssKiB / 1024)),
    fds: stats(rows.map((x) => x.resources.peak.fds)),
    maxChildren: Math.max(...rows.map((x) => x.resources.peak.children)),
    maxPending: Math.max(...rows.map((x) => x.resources.peak.pending)),
  }
}
// Every arm for a comparison owns a fresh child process. The PTC runtime
// belongs to one session and is released after the measured turn.
export async function group(o, plugins, settings, boots, fn) {
  const hosts = {},
    seen = new Set(),
    records = []
  try {
    for (const [arm, plugin] of Object.entries(plugins)) {
      const host = await launch({ ...o, ...settings, plugin })
      hosts[arm] = host
      const record = { arm, ...settings, version: host.version, info: host.info, bootMs: host.bootMs }
      records.push(record)
      boots.push(record)
    }
    async function measure(host, input) {
      const stop = watch(host, input.cwd)
      const start = performance.now()
      let r, resources
      try {
        r = await host.run(input)
      } finally {
        resources = stop()
      }
      for (const pid of resources.seen) seen.add(pid)
      delete resources.seen
      return {
        r,
        resources,
        start,
        base: {
          sessionId: r.sessionId,
          version: host.version,
          permission: r.permission,
          gate: r.gate,
          modelIds: r.modelIds,
          outerIds: r.results.map((t) => t.id),
          turnMs: r.elapsed,
          hostCpuMs: r.cpu,
          resources,
        },
      }
    }
    await fn(hosts, measure)
  } finally {
    const closed = await Promise.allSettled(Object.values(hosts).map((h) => h.close()))
    for (const [i, exit] of closed.entries()) {
      if (exit.status === 'rejected') throw exit.reason
      records[i].exit = exit.value
    }
    if (process.platform === 'linux') assert.deepEqual([...seen].filter(live), [])
  }
}
export async function recorder(o, name) {
  await mkdir(o.out, { recursive: true })
  const path = join(o.out, name + '.jsonl')
  await writeFile(path, '', { flag: 'wx' })
  const samples = [],
    boots = []
  return {
    boots,
    samples,
    async add(row) {
      await appendFile(path, JSON.stringify(row) + '\n')
      if (row.round >= 0) samples.push(row)
    },
    async finish(summary, metadata = {}) {
      assert(summary.every((s) => s.n === o.rounds))
      assert.equal(samples.length, summary.length * o.rounds)
      assert.equal(new Set(samples.map((s) => s.sessionId)).size, samples.length)
      await writeFile(
        join(o.out, name + '-summary.json'),
        JSON.stringify(
          {
            boots,
            summary,
            measured: samples.length,
            hostDisposalConfirmed: true,
            method:
              'Two warmups per group excluded. Nearest rank. New local session per turn. Deterministic adapter, no provider.',
            ...metadata,
          },
          null,
          2,
        ) + '\n',
        { flag: 'wx' },
      )
      console.log(name, samples.length, 'measured, all verified')
    },
  }
}
