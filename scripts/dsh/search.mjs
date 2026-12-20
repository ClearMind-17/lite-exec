// The optional concurrent variant only exists in a temporary sibling copy.
import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve, isAbsolute } from 'node:path'
import { group, interval, nestedPairs, options, recorder, sha, summary, verifyEnvelope } from './common.mjs'
import { slots } from './resources.mjs'

const o = options({
  experiment: { type: 'boolean' },
  cap: { type: 'string', multiple: true },
  bucket: { type: 'string', multiple: true },
})
assert(o.baseline)
const preset = o.preset?.[0] ?? 'standard'
assert(
  (o.preset?.length ?? 0) <= 1 &&
    ['standard', 'ptc', 'flash-lean-ptc-v3', 'flash-lean-ptc-v3-balance'].includes(preset),
)
const ptc = preset !== 'standard'
if (ptc) assert(!o.cap, 'The ordinary batch limit is not the PTC dispatch limit')
const caps = ptc ? [10] : (o.cap ?? [1, 2, 4]).map(Number)
const buckets = o.bucket ?? ['small', 'large', 'spill']
assert(
  (ptc || caps.every((x) => [1, 2, 4].includes(x))) &&
    buckets.every((x) => ['small', 'large', 'spill'].includes(x)),
)
const log = await recorder(o, 'search')
const root = await mkdtemp(join(tmpdir(), 'lite-search-'))
const cwd = join(root, 'data')

async function data(bucket) {
  const spill = bucket === 'spill',
    path = bucket + '.txt'
  const n = spill ? 12000 : bucket === 'large' ? 131072 : 64
  const patterns = spill ? ['HIT', 'EVEN', 'ROW', 'ALL'] : ['RARE', 'SOME', 'FREQ', 'ABSENT']
  const expected = patterns.map(() => []),
    lines = []
  for (let i = 0; i < n; i++) {
    const tags = spill
      ? 'HIT ROW ALL ' + (i % 2 === 0 ? 'EVEN' : 'ODD')
      : [
          i === 0 ? 'RARE' : '',
          i % (n / 4) === 0 ? 'SOME' : '',
          i % (n / (n === 64 ? 8 : 64)) === 0 ? 'FREQ' : '',
        ].join(' ')
    const text = (String(i).padStart(7, '0') + ' ' + tags).padEnd(spill ? 30 : 63, '_')
    lines.push(text)
    for (const [p, needle] of patterns.entries())
      if (text.includes(needle)) expected[p].push([i + 1, text, text.indexOf(needle) + 1])
  }
  const content = lines.join('\n') + '\n'
  await writeFile(join(cwd, path), content)
  const counts = expected.map((x) => x.length)
  assert.deepEqual(counts, spill ? [12000, 6000, 12000, 12000] : [1, 4, bucket === 'small' ? 8 : 64, 0])
  return { path, patterns, expected, counts, hash: sha(content), size: Buffer.byteLength(content) }
}
async function experiment() {
  const temp = join(root, 'grep-experiment')
  await mkdir(temp)
  for (const f of ['lib', 'package.json', 'cordis.patch.yml'])
    await cp(resolve(o.candidate, f), join(temp, f), { recursive: true })
  const file = join(temp, 'lib', 'index.js')
  const original = await readFile(file, 'utf8')
  const target = 'operation === "read" || operation === "stat"'
  assert.equal(original.split(target).length, 2)
  await writeFile(file, original.replace(target, target + ' || operation === "grep"'))
  return temp
}
async function snapshot() {
  const dir = join(cwd, '.dsh-lite-exec', 'spill')
  const files = await readdir(dir, { recursive: true }).catch((e) => {
    if (e.code === 'ENOENT') return []
    throw e
  })
  return files.sort()
}
function callsFor(fixture, native, count) {
  const { path, patterns } = fixture
  const calls = patterns.map((pattern, i) => ({
    id: 'g' + i,
    name: native ? 'grep' : 'lite_grep',
    args: { path, pattern, ...(native ? {} : { maxMatches: 250, ...(count ? { countOnly: true } : {}) }) },
  }))
  calls.push({
    id: 'missing',
    name: native ? 'grep' : 'lite_grep',
    args: { path: 'absent.txt', pattern: 'MISS' },
  })
  return calls
}

function program(calls) {
  const code = [
    'const receipts=await Promise.all(' + JSON.stringify(calls) + '.map(async ({name,args,id})=>{',
    ' try {const v=await tools[name](args);',
    ' if(name==="grep")return [id,v.matches.length,!v.incomplete];',
    ' return v.ok?[id,v.matchCount,v.complete]:[id,v.code]',
    ' }catch{return [id,"host-error"]}',
    '}));console.log(JSON.stringify(receipts))',
  ].join('\n')
  return [
    [
      {
        id: 'search',
        name: 'run_code',
        args: { description: 'Check literal patterns on synthetic rows', code },
      },
    ],
  ]
}
async function verify(r, host, fixture, calls, batches, native, count) {
  verifyEnvelope(r, batches)
  const trace = r.trace.filter((t) => t.name !== 'run_code')
  const { starts, ends } = nestedPairs(r, 'search')
  const ids = ptc ? starts.map((t) => t.id) : calls.map((c) => c.id)
  assert.equal(ids.length, calls.length)
  assert.deepEqual(
    trace.map((t) => t.id),
    ids,
  )
  if (ptc) {
    assert.equal(r.rows[0].error, false, r.rows[0].text.slice(0, 300))
    assert.equal(r.trace[0].result.value.sandbox?.mode, r.permission)
    const expected = calls.map((c, i) =>
      c.id === 'missing' ? [c.id, native ? 'host-error' : 'ENOENT'] : [c.id, fixture.counts[i], true],
    )
    assert.deepEqual(JSON.parse(r.rows[0].text), expected)
  }
  const byId = new Map((ptc ? ends : r.results).map((v) => [v.id, v]))
  const paths = new Set(),
    hashes = []
  let spillBytes = 0
  for (const [i, call] of calls.entries()) {
    const t = trace[i],
      row = byId.get(t.id),
      value = t.result.value
    assert.equal(t.name, call.name)
    if (ptc) {
      assert.equal(starts[i].path, call.args.path)
      assert.equal(row.name, call.name)
    }
    if (!native) assert.deepEqual(JSON.parse(row.text), value)
    assert.equal(t.path, call.args.path)
    if (call.id === 'missing') {
      if (native) {
        assert(row.error && /absent\.txt/.test(row.text))
        assert.equal(row.code, 'SEARCH_FAILED')
      } else assert(!row.error && value.code === 'ENOENT' && !value.complete)
      continue
    }
    const expected = fixture.expected[i]
    assert(!row.error, row.text.slice(0, 180))
    const file = join(cwd, fixture.path)
    let path
    if (native) {
      assert(!value.incomplete)
      assert.equal(value.matches.length, expected.length)
      for (const [j, rec] of value.matches.entries()) {
        assert.equal(rec.path, fixture.path)
        assert.equal(rec.lineNumber, expected[j][0])
        assert.equal(rec.line, expected[j][1])
      }
      if (expected.length > 250) {
        assert(row.text.startsWith('Found 250 of ' + expected.length + ' matches'))
        path = /Full grep result stored at: (.+?)\. /.exec(row.text)?.[1]
        // In rc.4, the native post-execute spill hook explicitly excludes
        // exec.parent. The PTC child receives all structured matches and
        // only a capped text event, without the ordinary recovery locator.
        if (ptc) {
          assert.equal(path, undefined)
          assert(
            row.text.endsWith(
              '(The complete result could not be saved; narrow pattern, path, or include to see more.)',
            ),
          )
          assert.deepEqual(
            row.text.split('\n').filter((s) => s.startsWith('Line ')),
            expected.slice(0, 250).map(([n, line]) => 'Line ' + n + ': ' + line),
          )
          continue
        }
      }
    } else {
      assert(value.ok && value.complete && !value.spillError, JSON.stringify(value.spill))
      assert.equal(value.matchCount, expected.length)
      assert.equal(value.truncated, expected.length > (count ? 0 : 250))
      assert.equal(value.matches.length, count ? 0 : Math.min(250, expected.length))
      assert.deepEqual(value.skipped, { archives: 0, binaryFiles: 0, undecodableLines: 0 })
      for (const [j, m] of value.matches.entries())
        assert.deepEqual([m.path, m.line, m.text, m.column], [file, ...expected[j]])
      assert.equal(value.countOnly === true, count)
      path = value.fullResultPath
      if (count || expected.length <= 250) assert.equal(path, null)
    }
    if (count || expected.length <= 250) continue
    assert(path && !paths.has(path), 'missing or reused result path')
    const under = relative(native ? host.dir : join(cwd, '.dsh-lite-exec', 'spill'), path)
    assert(under && !under.startsWith('..') && !isAbsolute(under))
    paths.add(path)
    const body = await readFile(path, 'utf8')
    spillBytes += Buffer.byteLength(body)
    hashes.push(sha(body))
    const records = body.trimEnd().split('\n')
    if (native)
      assert.deepEqual(records.splice(0, 3), ['Found ' + expected.length + ' matches', '', fixture.path])
    assert.equal(records.length, expected.length)
    for (const [j, line] of records.entries()) {
      const [num, text, column] = expected[j]
      if (native) assert.equal(line, 'Line ' + num + ': ' + text)
      else {
        const rec = JSON.parse(line)
        assert(rec.path === file && rec.line === num && rec.text === text && rec.column === column)
      }
    }
  }
  const after = slots(cwd)
  assert(after.claims === 0 && after.pending === 0 && after.slots <= 8 && after.done === after.slots)
  return {
    spillBytes,
    spillFiles: paths.size,
    spillHashes: hashes,
    after,
    ...(ptc
      ? {
          subCalls: ids,
          subResults: ends.map((t) => t.id),
          nativeStructuredOnly: native && fixture.counts[0] > 250,
          expectedRowsSha256: sha(JSON.stringify(fixture.expected)),
        }
      : {}),
  }
}

try {
  await mkdir(cwd)
  const variants = { native: undefined, baseline: o.baseline, candidate: o.candidate, count: o.candidate }
  if (o.experiment) {
    variants.experiment = await experiment()
    variants['count-experiment'] = variants.experiment
  }
  const arms = Object.keys(variants)
  const results = []
  for (const bucket of buckets) {
    const fixture = await data(bucket)
    for (const cap of caps) {
      // Separate hosts avoid comparing 2n retained sessions with n sessions.
      await group(
        o,
        variants,
        { mode: 'workspace-write', cap, bucket, preset },
        log.boots,
        async (hosts, measure) => {
          const orderSeed = (cap + bucket.length) % arms.length
          for (let round = -2; round < o.rounds; round++) {
            const i = (orderSeed + round + 2) % arms.length
            const order = [...arms.slice(i), ...arms.slice(0, i)]
            if (Math.floor((round + 2) / arms.length) % 2) order.reverse()
            for (const arm of order) {
              const native = arm === 'native',
                count = arm.startsWith('count'),
                host = hosts[arm]
              const calls = callsFor(fixture, native, count)
              const before = count ? await snapshot() : undefined
              const batches = ptc ? program(calls) : [calls]
              const { r, start, base } = await measure(host, { cwd, preset, batches })
              const checks = await verify(r, host, fixture, calls, batches, native, count)
              if (count) assert.deepEqual(await snapshot(), before)
              const verifiedMs = performance.now() - start
              const span = interval(r.trace.filter((t) => t.name !== 'run_code'))
              assert(span.peak <= cap)
              if (!native && !arm.endsWith('experiment')) assert.equal(span.peak, 1)
              await log.add({
                ...base,
                ...checks,
                cap,
                preset,
                bucket,
                round,
                orderSeed,
                order,
                arm,
                fixtureHash: fixture.hash,
                bytes: fixture.size,
                counts: fixture.counts,
                expectedMissing: 1,
                verified: true,
                toolsMs: span.ms,
                firstMs: span.firstMs,
                peak: span.peak,
                completion: span.order,
                verifiedMs,
              })
            }
            if (round % 5 === 0 || round === o.rounds - 1) console.log(cap, bucket, round, 'verified')
          }
        },
      )
      for (const arm of arms) {
        const rows = log.samples.filter((x) => x.arm === arm && x.cap === cap && x.bucket === bucket)
        const row = {
          bucket,
          preset,
          cap,
          arm,
          peaks: rows.map((x) => x.peak),
          ...summary(rows, ['toolsMs', 'turnMs', 'firstMs', 'verifiedMs', 'hostCpuMs', 'spillBytes']),
        }
        results.push(row)
        console.log(bucket, cap, arm, row.toolsMs, row.turnMs)
      }
    }
  }
  await log.finish(results, {
    design:
      'Counterbalanced order with one host per arm. Four explicit literal patterns plus one expected missing path.',
  })
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 3 })
}
