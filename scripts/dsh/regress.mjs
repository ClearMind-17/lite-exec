import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { launch } from './host.mjs'
import { interval, options, nestedPairs, verifyEnvelope, verifyIds } from './common.mjs'
import { live, slots, watch } from './resources.mjs'

const multiple = { type: 'string', multiple: true }
const o = options({ cap: multiple, mode: multiple })
const windows = process.platform === 'win32'
const caps = (o.cap ?? [10, 1, 2]).map(Number)
const modes = o.mode ?? ['read-only', 'workspace-write']
const presets = o.preset ?? [
  'standard',
  'ptc',
  ...(o.flash ? ['flash-lean-ptc-v3', 'flash-lean-ptc-v3-balance'] : []),
]
assert(
  presets.every((p) => ['standard', 'ptc', 'flash-lean-ptc-v3', 'flash-lean-ptc-v3-balance'].includes(p)),
)
const root = await mkdtemp(join(tmpdir(), 'lite-check-'))
const evidence = { hosts: [], trials: [], failures: [] }
const call = (name, args, id) => ({ name: 'lite_' + name, args, id })
const read = (path, id) => call('read', { path }, id)
const text = (label, n) => label + ' 独立记录 ' + n + ' ✅\n'

function asar(label) {
  const body = Buffer.from(text(label, 9))
  const json = Buffer.from(JSON.stringify({ files: { 'item.txt': { size: body.length, offset: '0' } } }))
  const header = 8 + ((json.length + 3) & ~3),
    pickle = Buffer.alloc(header + 8)
  for (const [offset, value] of [4, header, header - 4, json.length].entries())
    pickle.writeUInt32LE(value, 4 * offset)
  json.copy(pickle, 16)
  return Buffer.concat([pickle, body])
}
async function fixture(label) {
  const dir = join(root, label + ' 中文')
  await mkdir(dir)
  for (let i = 0; i < 3; i++) await writeFile(join(dir, i + '.txt'), text(label, i))
  for (const path of ['policy-blocked.txt', 'approval-a.txt', 'approval-b.txt'])
    await writeFile(join(dir, path), 'DO_NOT_RETURN')
  await writeFile(join(dir, 'sample.asar'), asar(label))
  await writeFile(join(dir, 'hits.txt'), 'one hit\nhit two\nhit three\n')
  await writeFile(join(dir, 'dense.txt'), 'hit synthetic row for interrupted scan\n'.repeat(120000))
  return dir
}
function compact(v) {
  const { ok, code, content, exists, isDir, stdout, matchCount, countOnly, complete } = v
  return { ok, code, content, exists, isDir, stdout, matchCount, countOnly, complete }
}
function program(calls) {
  const code = [
    compact.toString(),
    'const args=' + JSON.stringify(calls) + ';',
    'const values=await Promise.all(args.map(async ({name,args,id})=>{',
    'try{return [id,compact(await tools[name](args))]}catch{return [id,{refused:true}]}',
    '}));console.log(JSON.stringify(values))',
  ].join('\n')
  return [{ id: 'root', name: 'run_code', args: { description: 'Check synthetic files and ordering', code } }]
}
function checkPTC(r, calls, canceled) {
  const { starts, ends } = nestedPairs(r, 'root')
  for (const [i, s] of starts.entries()) {
    assert.equal(s.name, calls[i].name)
    assert.equal(s.path, calls[i].args.path)
  }
  if (canceled) return
  assert.equal(starts.length, calls.length)
  assert(!r.rows[0].error, r.rows[0].text.slice(0, 300))
  assert.equal(r.trace[0].result.value.sandbox?.mode, r.permission)
  const output = JSON.parse(r.rows[0].text)
  assert.equal(output.length, calls.length)
  for (const [i, c] of calls.entries()) {
    const t = r.trace.find((t) => t.id === starts[i].id),
      v = t?.result?.value
    assert.deepEqual(output[i], [c.id, v ? JSON.parse(JSON.stringify(compact(v))) : { refused: true }])
    if (v) assert.deepEqual(JSON.parse(ends.find((e) => e.id === t.id).text), v)
  }
}
async function exercise(host, cwd, preset, label, calls, opts = {}) {
  const ptc = preset !== 'standard',
    canceled = Boolean(opts.cancelAfter || opts.cancelOn)
  const batches = opts.batches ?? [ptc ? program(calls) : calls]
  const stop = watch(host, cwd)
  let r, resources
  try {
    r = await host.run({ cwd, preset, batches, ...opts })
  } finally {
    resources = stop()
  }
  const task = evidence.hosts.at(-1)
  for (const pid of resources.seen) task.observed.add(pid)
  delete resources.seen
  const trace = r.trace.filter((t) => t.name !== 'run_code')
  const trial = {
    label,
    version: host.version,
    preset,
    sessionId: r.sessionId,
    mode: r.permission,
    gate: r.gate,
    cap: task.cap,
    contract: r.contract,
    end: r.end,
    turnMs: r.elapsed,
    cancelMs: r.cancelMs,
    resources,
    ids: r.calls.map((t) => t.id),
    results: r.results.map((t) => [t.id, t.code ?? null]),
    modelIds: r.modelIds,
    nested: r.nested.map((t) => [t.id, t.start ? 'start' : 'end', t.code ?? null]),
    denied: r.denied,
    approvals: r.approvals,
    responses: r.responses,
    trace: trace.map((t) => [
      t.id,
      t.name,
      t.start,
      t.end,
      t.result?.value?.code ?? t.result?.error?.info?.code ?? null,
    ]),
    span: trace.length ? interval(trace) : undefined,
    slots: slots(cwd),
  }
  evidence.trials.push(trial)
  verifyEnvelope(r, batches, canceled)
  if (ptc) checkPTC(r, calls, canceled)
  if (canceled)
    assert(r.results.every((t) => t.error && ['ABORTED', 'ABORTED_BEFORE_DISPATCH'].includes(t.code)))
  else if (!ptc) {
    for (const [i, c] of calls.entries()) {
      const t = trace.find((t) => t.id === c.id)
      if (t?.result?.value) assert.deepEqual(JSON.parse(r.rows[i].text), t.result.value)
    }
  }
  assert.equal(trial.slots.pending, 0)
  assert.equal(trial.slots.claims, 0)
  if (r.denied.length) assert(!JSON.stringify(r).includes('DO_NOT_RETURN'))
  return { r, trace, trial, v: trace.map((t) => t.result?.value) }
}
async function trial(label, fn) {
  try {
    await fn()
    console.log('ok', label)
  } catch (error) {
    console.error('FAIL', label, error.stack.slice(0, 940))
    evidence.failures.push({ label, error: error.message.slice(0, 300) })
  }
}

async function readCases(h, preset, cap, x, y) {
  const task = (name, fn) => trial([preset, cap, name].join('/'), fn)
  const reads = Array.from({ length: 3 }, (_, i) => read(i + '.txt', 'r' + i))
  const check = (v, label) =>
    assert.deepEqual(
      v.map((t) => t.content),
      reads.map((_, i) => text(label, i)),
    )
  await task('reverse', async () => {
    const { v, trace, trial } = await exercise(h, x, preset, 'reverse', reads, {
      delays: [300, 150, 8],
      inspectSchema: true,
    })
    check(v, 'X')
    if (preset === 'standard')
      assert.deepEqual(trial.contract.declared.sort(), ['lite_exec', 'lite_grep', 'lite_read', 'lite_stat'])
    else {
      assert(trial.contract.declared.includes('run_code'))
      assert(trial.contract.hasOutputs)
      assert.equal(trial.contract.typed.length, 8)
    }
    assert(trial.contract.countOnly)
    assert.deepEqual(trial.span.order, trace.map((t) => t.id).reverse())
    assert.equal(trial.span.peak, 3)
  })
  await task('cross-session', async () => {
    const [a, b] = await Promise.all(
      [x, y].map((cwd) => exercise(h, cwd, preset, 'cross-session', reads, { delays: [480, 310, 240] })),
    )
    check(a.v, 'X')
    check(b.v, 'Y')
    assert.notEqual(a.r.sessionId, b.r.sessionId)
    const start = Math.max(a.trace[0].start, b.trace[0].start)
    const end = Math.min(...[a, b].map((v) => Math.max(...v.trace.map((t) => t.end))))
    assert(end > start)
    a.trial.overlapMs = end - start
  })
  await task('mixed', async () => {
    const calls = [
      read('0.txt', 'a'),
      call('stat', { path: '1.txt' }, 'b'),
      read('missing.txt', 'c'),
      call('stat', { path: 'missing.txt' }, 'd'),
      call('read', { path: '0.txt', limitBytes: 1048577 }, 'e'),
      call('stat', { path: '.' }, 'f'),
      read('2.txt', 'g'),
    ]
    const { v } = await exercise(h, x, preset, 'mixed', calls, { delays: calls.map(() => 28) })
    assert.equal(v[0].content, text('X', 0))
    assert.equal(v[1].size, Buffer.byteLength(text('X', 1)))
    assert.equal(v[2].code, 'ENOENT')
    assert(v[3].ok && !v[3].exists)
    assert.equal(v[4].code, 'EINVAL')
    assert(v[5].isDir)
    assert.equal(v[6].content, text('X', 2))
  })
  await task('policy', async () => {
    const { r, v } = await exercise(h, x, preset, 'policy', [
      reads[0],
      read('policy-blocked.txt', 'denied'),
      reads[2],
    ])
    assert.equal(r.denied.length, 1)
    assert.deepEqual(
      v.map((t) => t.content),
      [text('X', 0), text('X', 2)],
    )
    if (preset === 'standard') assert(r.rows[1].error && r.rows[1].text.includes('synthetic-policy-refusal'))
    else assert(r.nested.some((t) => !t.start && t.error && t.text.includes('synthetic-policy-refusal')))
  })
  await task('approvals', async () => {
    const calls = [
      reads[0],
      read('approval-a.txt', 'ask-a'),
      call('stat', { path: 'approval-b.txt' }, 'ask-b'),
      reads[2],
    ]
    const { r, v } = await exercise(h, x, preset, 'approvals', calls, { askFixture: true })
    assert.deepEqual(
      v.map((t) => t.content),
      [text('X', 0), text('X', 2)],
    )
    const asked = r.approvals.filter((e) => e.type === 'approval/asked'),
      decided = r.approvals.filter((e) => e.type === 'approval/decided')
    assert.equal(asked.length, 2)
    verifyIds(
      asked.map((t) => t.id),
      decided.map((t) => t.id),
    )
    verifyIds(
      r.denied,
      asked.map((t) => t.callId),
      r.responses,
    )
    assert.deepEqual(
      asked.map((t) => t.toolName),
      ['lite_read', 'lite_stat'],
    )
    for (const [i, t] of decided.entries()) {
      assert(asked[i].seq < t.seq)
      assert.equal(t.outcome, 'rejected')
    }
    const events = preset === 'standard' ? r.results : r.nested.filter((t) => !t.start)
    for (const id of r.denied) {
      const t = events.find((t) => t.id === id)
      assert(t.error && t.code === 'APPROVAL_REJECTED' && /rejected/.test(t.text))
    }
  })
  await task('read-only', async () => {
    const calls = [
      call('grep', { pattern: 'hit', path: 'hits.txt', maxMatches: 1 }, 'g'),
      call('grep', { pattern: 'hit', path: 'hits.txt', countOnly: true }, 'count'),
      call(
        'exec',
        { command: windows ? 'Set-Content -ErrorAction Stop denied.txt test' : 'printf test > denied.txt' },
        'write',
      ),
    ]
    const { v, trial } = await exercise(h, x, preset, 'read-only', calls)
    assert(v[0].ok && v[0].matchCount === 3 && v[0].spill.reason === 'READ_ONLY' && !v[0].fullResultPath)
    assert(v[1].ok && v[1].matchCount === 3 && v[1].matches.length === 0 && !v[1].fullResultPath)
    assert(!v[2].ok)
    trial.denialCode = v[2].code
    await assert.rejects(readFile(join(x, 'denied.txt')), { code: 'ENOENT' })
    assert.equal(trial.slots.done, 0)
  })
  if (o.electron)
    await task('asar', async () => {
      const calls = [
        read('sample.asar/item.txt', 'a'),
        read('sample.asar/item.txt', 'b'),
        call('stat', { path: 'sample.asar/item.txt' }, 's'),
        call('stat', { path: 'sample.asar' }, 'container'),
        call('grep', { path: 'sample.asar', pattern: '独立记录', countOnly: true }, 'g'),
      ]
      for (const cache of ['first', 'warm']) {
        const { v, trial } = await exercise(h, x, preset, 'asar-' + cache, calls, {
          delays: [85, 60, 45, 30],
        })
        assert.equal(v[0].content, text('X', 9))
        assert.equal(v[1].content, text('X', 9))
        assert(v[2].isAsar && v[2].size === Buffer.byteLength(text('X', 9)))
        assert(v[3].isAsar && v[3].size === asar('X').length)
        assert.equal(v[4].matchCount, 1)
        assert.equal(trial.span.peak, 4)
      }
    })
  if (preset === 'standard')
    await task('cwd-switch', async () => {
      const batches = [
        [read('0.txt', 'x0'), read('1.txt', 'x1')],
        [read('0.txt', 'y0'), read('1.txt', 'y1')],
      ]
      const { v } = await exercise(h, x, preset, 'cwd-switch', batches.flat(), { batches, changeCwd: y })
      assert.deepEqual(
        v.map((t) => t.content),
        [text('X', 0), text('X', 1), text('Y', 0), text('Y', 1)],
      )
    })
}

async function poolCases(h, preset, cap, cwd) {
  const calls = Array.from({ length: 12 }, (_, i) => call('stat', { path: (i % 3) + '.txt' }, 's' + i))
  await trial(preset + '/' + cap + '/pool', async () => {
    const { trial, trace, v } = await exercise(h, cwd, preset, 'pool', calls, {
      delays: calls.map((_, i) => (i === 0 ? 700 : 35)),
    })
    assert.equal(trial.span.peak, cap)
    assert(v.every((x) => x.ok && x.exists))
    if (cap > 1) assert(trace.at(-1).start < trace[0].end)
  })
  await trial(preset + '/' + cap + '/cancel-pool', async () => {
    const { r, trace } = await exercise(h, cwd, preset, 'cancel-pool', calls, {
      cancelAfter: 1,
      cancelDelay: 35,
      delays: calls.map(() => 900),
    })
    assert(trace.length <= cap)
    if (preset === 'standard') assert(r.results.every((t) => t.code === 'ABORTED_BEFORE_DISPATCH'))
  })
}

async function writeCases(h, preset, cwd) {
  await trial(preset + '/barrier', async () => {
    const command = windows
      ? 'Start-Sleep -Milliseconds 150; Set-Content -NoNewline -Encoding ascii marker.txt COMMIT_MARKER'
      : 'sleep 0.15; printf COMMIT_MARKER > marker.txt'
    const calls = [
      read('0.txt', 'pre'),
      call('exec', { command }, 'command'),
      read('marker.txt', 'after'),
      call('stat', { path: 'marker.txt' }, 'test'),
      call('grep', { path: 'hits.txt', pattern: 'hit', maxMatches: 1 }, 'search'),
      read('marker.txt', 'final'),
    ]
    const { v, trace, trial } = await exercise(h, cwd, preset, 'barrier', calls, {
      delays: [35, 0, 30, 20, 0, 0],
    })
    assert(v[1].ok, JSON.stringify(v[1]))
    assert.equal(v[2].content, 'COMMIT_MARKER')
    assert.equal(v[3].size, 13)
    assert.equal(v[5].content, 'COMMIT_MARKER')
    for (const i of [1, 4]) {
      assert(trace.slice(0, i).every((t) => t.end <= trace[i].start))
      assert(trace.slice(i + 1).every((t) => t.start >= trace[i].end))
    }
    const spilled = (await readFile(v[4].fullResultPath, 'utf8')).trimEnd().split('\n').map(JSON.parse)
    assert.deepEqual(
      spilled.map((m) => m.text),
      ['one hit', 'hit two', 'hit three'],
    )
    assert.equal(trial.slots.done, 1)
    trial.marker = v[2].content
  })
  await trial(preset + '/ordered-writes', async () => {
    const command = (n) =>
      windows
        ? 'Start-Sleep -Milliseconds 45; ' +
          (n === 'A' ? 'Set-Content' : 'Add-Content') +
          ' -NoNewline -Encoding ascii order.txt ' +
          n
        : 'sleep 0.045; printf ' + n + (n === 'A' ? ' > ' : ' >> ') + 'order.txt'
    const calls = ['A', 'B', 'C'].flatMap((n) => [
      call('exec', { command: command(n) }, 'w' + n),
      read('order.txt', 'r' + n),
    ])
    const { v, trace, trial } = await exercise(h, cwd, preset, 'ordered-writes', calls)
    assert(v.every((x) => x.ok))
    assert.deepEqual([v[1].content, v[3].content, v[5].content], ['A', 'AB', 'ABC'])
    assert.equal(await readFile(join(cwd, 'order.txt'), 'utf8'), 'ABC')
    assert(trace.slice(1).every((t, i) => t.start >= trace[i].end))
    assert.equal(trial.span.peak, 1)
    trial.checkpoints = [v[1].content, v[3].content, v[5].content]
  })
  await trial(preset + '/cancel-search', async () => {
    const before = slots(cwd)
    const calls = Array.from({ length: 4 }, (_, i) =>
      call('grep', { pattern: 'hit', path: 'dense.txt', maxMatches: 1 }, 'g' + i),
    )
    const { r, trial, trace } = await exercise(h, cwd, preset, 'cancel-search', calls, {
      cancelOn: 'pending',
    })
    assert.equal(trace.length, 1)
    assert.deepEqual(trial.slots, before)
    if (preset === 'standard')
      assert.deepEqual(
        r.results.map((t) => t.code),
        ['ABORTED', ...Array(3).fill('ABORTED_BEFORE_DISPATCH')],
      )
  })
  if (!windows) {
    await trial(preset + '/timeout', async () => {
      const command = 'sleep 12 & p=$!; printf \'%s\\n\' "$p"; wait "$p"'
      const { v, trial } = await exercise(h, cwd, preset, 'timeout', [
        call('exec', { command, timeoutMs: 800 }, 't'),
      ])
      assert.equal(v[0].code, 'TIMEOUT')
      assert(trial.turnMs < 5500)
      const pid = Number(v[0].stdout.trim())
      assert(pid > 1)
      if (process.platform === 'linux') assert(!live(pid), 'timeout left a live child')
    })
    await trial(preset + '/cancel-exec', async () => {
      const command = 'sleep 12 & p=$!; printf \'%s\\n\' "$p" > child-started.txt; wait "$p"'
      const { trace } = await exercise(
        h,
        cwd,
        preset,
        'cancel-exec',
        [call('exec', { command }, 't'), read('0.txt', 'after')],
        { cancelOn: 'child' },
      )
      assert.equal(trace.length, 1)
      const pid = Number((await readFile(join(cwd, 'child-started.txt'), 'utf8')).trim())
      assert(pid > 1)
      if (process.platform === 'linux') assert(!live(pid), 'cancellation left a live child')
    })
  }
}

try {
  const x = await fixture('X'),
    y = await fixture('Y')
  for (const mode of modes)
    for (const cap of caps) {
      if (mode === 'workspace-write' && cap !== 10) continue
      const h = await launch({ ...o, mode, cap, plugin: o.candidate })
      const record = { mode, cap, version: h.version, info: h.info, bootMs: h.bootMs, observed: new Set() }
      evidence.hosts.push(record)
      try {
        for (const preset of presets) {
          if (mode === 'read-only') {
            if (cap === 10) await readCases(h, preset, cap, x, y)
            if (preset === 'standard' || cap === 10) await poolCases(h, preset, cap, x)
          } else await writeCases(h, preset, await fixture('write-' + preset))
        }
      } finally {
        record.exit = await h.close()
        await delay(30)
        record.observedPids = record.observed.size
        record.liveAfterClose = [...record.observed].filter(live)
        delete record.observed
        if (process.platform === 'linux') assert.deepEqual(record.liveAfterClose, [])
      }
    }
  assert(evidence.trials.length > 0)
} finally {
  try {
    await writeFile(o.out, JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx' })
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}
console.log(evidence.trials.length, 'trials,', evidence.failures.length, 'failed')
if (evidence.failures.length) process.exitCode = 1
