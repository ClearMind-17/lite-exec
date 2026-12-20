// Exact 32-file, 4096-row synthetic audit used for the Windows comparison.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  group,
  interval,
  nestedPairs,
  options,
  recorder,
  sha,
  summary,
  verifyEnvelope,
  verifyIds,
} from './common.mjs'

const fields = ['cap', 'load', 'reserve', 'audit']
const golden = {
  sums: [98664, 78712, 14976, 4977],
  balances: [1406, -2, 510, 1150, -386, 1278, 254, 766],
  anomalies: ['M3/s77'],
  deficits: [1, 4],
  records: 4096,
  missing: 1,
}

async function corpus(cwd) {
  const values = new Map()
  for (let m = 0; m < 8; m++) {
    await mkdir(join(cwd, 'M' + m))
    for (const field of fields) {
      const data = Array.from({ length: 128 }, (_, slot) => {
        const cap = [80, 90, 75, 110, 95, 100, 85, 120][m] + (slot % 5)
        const load = [55, 79, 62, 82, 90, 66, 73, 100][m] + (slot % 3)
        const reserve = [15, 12, 10, 20, 9, 25, 11, 15][m]
        const audit = cap - load - reserve + Number(m === 3 && slot === 77)
        return ['REC', 'AUDIT', 'M' + m, field, { cap, load, reserve, audit }[field], 's' + slot].join('|')
      })
      const path = 'M' + m + '/' + field + '.txt'
      values.set(path, data)
      await writeFile(join(cwd, path), data.join('\n') + '\n')
    }
  }
  return { values, hash: sha(JSON.stringify([...values])) }
}
function plan(name) {
  const call = (path, id) => ({ name, id, args: name === 'read' ? { file_path: path } : { path } })
  return fields.map((field, b) => {
    const calls = Array.from({ length: 8 }, (_, m) =>
      call('M' + m + '/' + field + '.txt', 'b' + b + '-m' + m),
    )
    if (b === 1) calls.splice(3, 0, call('M3/missing-optional.txt', 'b1-missing'))
    return calls
  })
}
// The parent also checks every source line, independent of this compact PTC receipt.
function fingerprint(lines) {
  let h = 0
  for (const line of lines)
    for (let i = 0; i < line.length; i++) h = (Math.imul(h, 31) + line.charCodeAt(i)) >>> 0
  return [lines.length, h]
}
function ptc(batches) {
  const code = [
    fingerprint.toString(),
    'const receipts=[];',
    'for(const batch of ' + JSON.stringify(batches) + '){',
    ' receipts.push(...await Promise.all(batch.map(async ({name,id,args})=>{',
    '  try {const r=await tools[name](args); if(r.ok===false)return [id,r.code];',
    '    const lines=name==="read"?r.lines.map(l=>l.text):r.content.trimEnd().split("\\n");',
    '    return [id,...fingerprint(lines)]',
    '  }catch{return [id,"host-error"]}',
    ' })));',
    '}',
    'console.log(JSON.stringify(receipts))',
  ].join('\n')
  return [
    [
      {
        id: 'audit',
        name: 'run_code',
        args: { description: 'Read independent groups of synthetic records', code },
      },
    ],
  ]
}
function audit(r, fixture, batches, isPtc) {
  const calls = batches.flat()
  const receipts = [],
    matrix = Array.from({ length: 8 }, () => [])
  const trace = r.trace.filter((c) => c.name !== 'run_code')
  const { starts, ends } = nestedPairs(r, 'audit')
  const settled = isPtc ? ends : r.results
  if (isPtc) {
    assert.equal(r.rows[0].error, false, r.rows[0].text.slice(0, 400))
    verifyIds(
      trace.map((t) => t.id),
      starts.map((t) => t.id),
    )
    assert.equal(r.trace[0].result.value.sandbox?.mode, r.permission)
  } else
    verifyIds(
      calls.map((c) => c.id),
      trace.map((t) => t.id),
    )
  assert.equal(trace.length, calls.length)
  const logs = new Map(settled.map((x) => [x.id, x]))
  let missing = 0,
    records = 0
  for (const [i, call] of calls.entries()) {
    const path = call.args.path ?? call.args.file_path
    const t = trace[i],
      log = logs.get(t.id)
    assert.equal(t.name, call.name)
    assert.equal(t.path, path)
    if (isPtc) {
      assert.equal(starts[i].path, path)
      assert.equal(log.path, path)
    }
    const native = call.name === 'read'
    if (call.id === 'b1-missing') {
      if (native) {
        assert(log.error && t.result.error && /missing-optional/.test(log.text))
        receipts.push([call.id, 'host-error'])
      } else {
        assert(!log.error && t.result.value?.code === 'ENOENT' && JSON.parse(log.text).code === 'ENOENT')
        receipts.push([call.id, 'ENOENT'])
      }
      missing++
      continue
    }
    assert.equal(log.error, false, log.text.slice(0, 160))
    const v = t.result.value,
      expected = fixture.values.get(path)
    const lines = native ? v.lines.map((l) => l.text) : v.content.trimEnd().split('\n')
    assert.deepEqual(lines, expected, call.id)
    const logged = native
      ? log.text.match(/REC\|[A-Z0-9]+\|M\d+\|\w+\|-?\d+\|s\d+/g)
      : JSON.parse(log.text).content.trimEnd().split('\n')
    assert.deepEqual(logged, expected, call.id + ' durable projection')
    receipts.push([call.id, ...fingerprint(expected)])
    const [, b, m] = /^b(\d)-m(\d)$/.exec(call.id)
    matrix[m][b] = lines.map((x) => Number(x.split('|')[4]))
    records += lines.length
  }
  if (isPtc) assert.deepEqual(JSON.parse(r.rows[0].text), receipts)
  const sums = [0, 0, 0, 0],
    balances = [],
    anomalies = [],
    deficits = []
  for (const [m, columns] of matrix.entries()) {
    let balance = 0
    for (let i = 0; i < 128; i++) {
      for (const [b, col] of columns.entries()) sums[b] += col[i]
      const delta = columns[0][i] - columns[1][i] - columns[2][i]
      balance += delta
      if (delta !== columns[3][i]) anomalies.push('M' + m + '/s' + i)
    }
    if (balance < 0) deficits.push(m)
    balances.push(balance)
  }
  const answer = { sums, balances, anomalies, deficits, records, missing }
  assert.deepEqual(answer, golden)
  let from = 0,
    prev = -Infinity
  const spans = batches.map((batch) => {
    const t = trace.slice(from, from + batch.length)
    assert(t[0].start >= prev)
    prev = Math.max(...t.map((x) => x.end))
    from += batch.length
    return interval(t)
  })
  return { answer, spans, matchedIds: trace.map((t) => t.id), receiptHash: sha(JSON.stringify(receipts)) }
}
const o = options()
assert(o.baseline)
const presets = o.preset ?? ['standard', o.flash ? 'flash-lean-ptc-v3' : 'ptc']
const log = await recorder(o, 'reads')
const cwd = await mkdtemp(join(tmpdir(), 'lite-read-'))
const arms = ['native', 'baseline', 'candidate']
const permutations = [
  arms,
  [...arms].reverse(),
  [arms[1], arms[2], arms[0]],
  [arms[0], arms[2], arms[1]],
  [arms[2], arms[0], arms[1]],
  [arms[1], arms[0], arms[2]],
]
const results = []
let tested = false
try {
  const fixture = await corpus(cwd)
  for (const preset of presets) {
    const isPtc = preset !== 'standard'
    await group(
      o,
      { native: undefined, baseline: o.baseline, candidate: o.candidate },
      { mode: 'read-only', preset },
      log.boots,
      async (hosts, measure) => {
        for (let round = -2; round < o.rounds; round++) {
          const order = permutations[(round + 6) % 6]
          for (const arm of order) {
            const groups = plan(arm === 'native' ? 'read' : 'lite_read')
            const batches = isPtc ? ptc(groups) : groups
            const { r, start, base } = await measure(hosts[arm], { cwd, preset, batches })
            verifyEnvelope(r, batches)
            const result = audit(r, fixture, groups, isPtc)
            const verifiedMs = performance.now() - start
            if (!tested && !isPtc) {
              const ids = r.results.map((c) => c.id)
              for (const bad of [
                [...ids, ids[0]],
                ids.slice(1),
                [ids[1], ids[0], ...ids.slice(2)],
                ['bad', ...ids.slice(1)],
              ])
                assert.throws(() => verifyIds(ids, bad))
              assert.throws(() => verifyIds(['x', 'x'], ['x', 'x']))
              tested = true
            }
            const { spans } = result
            if (arm === 'baseline') assert(spans.every((s) => s.peak === 1))
            await log.add({
              ...base,
              arm,
              preset,
              round,
              order,
              fixtureHash: fixture.hash,
              ...result,
              ordered: true,
              innerIds: r.nested.filter((t) => !t.start).map((t) => t.id),
              toolsMs: spans.reduce((s, v) => s + v.ms, 0),
              firstMs: spans[0].firstMs,
              verifiedMs,
            })
          }
          if (round % 5 === 0 || round === o.rounds - 1) console.log(preset, round, 'verified')
        }
      },
    )
    for (const arm of arms) {
      const rows = log.samples.filter((x) => x.preset === preset && x.arm === arm)
      const peaks = {}
      for (const x of rows) {
        const k = x.spans.map((s) => s.peak).join('/')
        peaks[k] = (peaks[k] ?? 0) + 1
      }
      const row = {
        arm,
        preset,
        peaks,
        ...summary(rows, ['toolsMs', 'turnMs', 'verifiedMs', 'firstMs', 'hostCpuMs']),
      }
      results.push(row)
      console.log(preset, arm, row.toolsMs, row.turnMs, row.peaks)
    }
  }
  await log.finish(results, {
    input: fixture.hash,
    negativeChecks: tested ? 5 : 0,
    design: 'Six-order crossover. No artificial delays.',
  })
} finally {
  await rm(cwd, { recursive: true, force: true, maxRetries: 3 })
}
