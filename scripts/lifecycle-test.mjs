import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createExec } from '../lib/exec.js'
import { createFileTools } from '../lib/files.js'
import { apply } from '../lib/index.js'
import { openSpillFile } from '../lib/spill.js'

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'lite-lifecycle-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  return dir
}
function registered(config) {
  const tools = new Map()
  apply({ inject: (_, use) => use({ tools: { register: (t) => tools.set(t.name, t) } }) }, config)
  return tools
}
const fixture = (spill) => createFileTools({ fs, authorize: async (x) => x, spill })

test('only reads and stats advertise overlap, preserving opt-outs and strict validation', async () => {
  const tools = registered()
  for (const n of ['lite_read', 'lite_stat']) {
    const t = tools.get(n)
    assert.equal(t.isConcurrencySafe(Object.freeze({ path: 'a' })), true)
    assert.equal((await t.execute({ path: 'a', hidden: true }, {})).code, 'EINVAL')
    assert.equal((await t.execute({ path: 'a' }, {})).code, 'EACCES')
  }
  for (const n of ['lite_grep', 'lite_exec']) assert.equal(tools.get(n).isConcurrencySafe, undefined)
  assert.equal(registered({ enabled: false }).size, 0)
  assert.deepEqual([...registered({ tools: ['lite_stat'] }).keys()], ['lite_stat'])
})

test('a non-local backend never falls back to node:fs during concurrent reads', async () => {
  const tools = registered()
  const agent = {
    session: {},
    ctx: { get: (key) => (key === 'fs' ? { processPathFromHostPath: () => undefined } : undefined) },
  }
  const results = await Promise.all(
    ['lite_read', 'lite_stat'].map((n) => tools.get(n).execute({ path: '.' }, { agent })),
  )
  assert.deepEqual(
    results.map((x) => x.code),
    ['EACCES', 'EACCES'],
  )
})

test('small files use a single bounded window without dropping zero-size virtual files', async () => {
  for (const text of ['a', 'utf8 text', '\ufeffok', 'virtual']) {
    const bytes = Buffer.from(text)
    const size = text === 'virtual' ? 0 : bytes.length
    let reads = 0
    const host = {
      stat: async () => ({ size, isFile: () => true, isDirectory: () => false }),
      open: async () => ({
        read: async (buf, off, len, position) => {
          reads++
          if (size) assert.equal(buf.length, size)
          return { bytesRead: bytes.copy(buf, off, position, position + len) }
        },
        close: async () => {},
      }),
    }
    const { read } = createFileTools({ fs: { promises: host }, authorize: async (x) => x })
    const v = await read({ path: 'small', limitBytes: 1024 * 1024 })
    assert.equal(v.content, text.replace(/^\ufeff/u, ''))
    if (size) assert.equal(reads, 1)
  }
})

test('cancellation wins over late ENOENT, suggestions, partial reads and close', async () => {
  for (const phase of ['before', 'resolve', 'stat', 'suggest', 'read', 'close']) {
    const ctl = new AbortController(),
      abort = () => ctl.abort(new Error('custom cancellation'))
    if (phase === 'before') abort()
    let reads = 0,
      closes = 0,
      requests = 0
    const host = {
      stat: async () => {
        if (phase === 'stat') {
          abort()
          throw Object.assign(new Error('late'), { code: 'ENOENT' })
        }
        if (phase === 'suggest') throw Object.assign(new Error('missing'), { code: 'ENOENT' })
        return { size: 4096, isFile: () => true, isDirectory: () => false }
      },
      open: async () => ({
        read: async (buf, off, len) => {
          reads++
          if (phase === 'read') abort()
          buf.fill(65)
          return { bytesRead: phase === 'read' ? 1 : len }
        },
        close: async () => {
          closes++
          if (phase === 'close') abort()
        },
      }),
      opendir: async () => {
        abort()
        return []
      },
    }
    const tools = createFileTools({
      fs: { promises: host },
      authorize: async (x) => {
        requests++
        if (phase === 'resolve') abort()
        return x
      },
    })
    const result = await tools[phase === 'stat' ? 'stat' : 'read']({ path: 'test' }, { signal: ctl.signal })
    assert.equal(result.code, 'ABORTED', phase)
    assert.equal(result.ok, false)
    assert.equal('content' in result, false)
    if (phase === 'before') assert.equal(requests, 0)
    const opened = phase === 'read' || phase === 'close'
    assert.equal(closes, Number(opened))
    assert.equal(reads, Number(opened))
  }
})

test('last grep flush is cancelable and ordinary storage errors preserve the preview', async (t) => {
  const path = join(await setup(t), 'input.txt')
  await writeFile(path, 'hit one\nhit two\n')
  for (const when of ['normal', 'write', 'error', 'write+error', 'open', 'discard']) {
    const ctl = new AbortController(),
      calls = []
    const spill = {
      open: async () => {
        if (when === 'open') ctl.abort()
        return {
          path: 'fixture',
          async write() {
            calls.push('write')
            if (when.includes('write')) ctl.abort()
            if (when.includes('error') || when === 'discard') throw new Error('write failed')
          },
          async commit() {
            calls.push('commit')
          },
          async discard() {
            calls.push('discard')
            if (when === 'discard') ctl.abort()
          },
        }
      },
    }
    const v = await fixture(spill).grep({ path, pattern: 'hit', maxMatches: 1 }, { signal: ctl.signal })
    assert.equal(v.ok, !ctl.signal.aborted, when)
    assert.equal(v.complete, !ctl.signal.aborted, when)
    if (ctl.signal.aborted) assert.equal(v.code, 'ABORTED')
    if (when === 'error') assert.equal(v.spill.reason, 'UNAVAILABLE')
    assert.equal(v.matches.length, 1)
    assert.equal(v.fullResultPath, when === 'normal' ? 'fixture' : null)
    assert.deepEqual(
      calls,
      when === 'normal' ? ['write', 'commit'] : when === 'open' ? ['discard'] : ['write', 'discard'],
    )
  }
})

test('a real spill canceled inside its last asynchronous path check leaves no file or slot', async (t) => {
  const root = await setup(t),
    path = join(root, 'input.txt'),
    dir = join(root, 'output')
  await mkdir(dir)
  await writeFile(path, 'hit one\nhit two\n')
  const ctl = new AbortController()
  const spill = {
    open: () =>
      openSpillFile(dir, async (f) => {
        if (f.endsWith('.done.log')) ctl.abort()
      }),
  }
  const v = await fixture(spill).grep({ path, pattern: 'hit', maxMatches: 1 }, { signal: ctl.signal })
  assert.equal(v.code, 'ABORTED')
  assert.equal(v.complete, false)
  assert.equal(v.fullResultPath, null)
  assert.deepEqual(await readdir(dir), [])
})

test('shell cancellation after exit drains streams, discards unpublished output and never retries', async () => {
  for (const phase of ['before', 'open', 'write', 'cleanup', 'normal']) {
    const ctl = new AbortController()
    let launches = 0,
      commits = 0,
      discards = 0,
      drained = false
    const exec = createExec({
      resolveCwd: async () => resolve('.'),
      sandboxFor: async () => null,
      bashCandidates: () => ['test-program'],
      subprocess: {
        resolveExecutable: async (p) => p,
        spawn() {
          launches++
          return {
            done: Promise.resolve({ exitCode: 0 }),
            async waitForExit() {
              if (phase === 'cleanup') throw new Error('unverified')
            },
            terminate() {},
            stdout: Readable.from(
              (async function* () {
                yield 'head'
                yield 'middle'.repeat(30)
                yield 'tail'
                drained = true
              })(),
            ),
            stderr: Readable.from([]),
          }
        },
      },
      spill: {
        async open() {
          if (phase === 'open') ctl.abort()
          return {
            path: 'fake.log',
            async write() {
              if (phase === 'write' || phase === 'cleanup') ctl.abort()
            },
            async commit() {
              commits++
            },
            async discard() {
              discards++
            },
          }
        },
      },
    })
    if (phase === 'before') ctl.abort()
    const v = await exec({ command: 'fixture', shell: 'bash', maxOutputBytes: 8 }, { signal: ctl.signal })
    assert.equal(launches, Number(phase !== 'before'))
    assert.equal(drained, phase !== 'before')
    assert.equal(v.code, phase === 'normal' ? undefined : phase === 'cleanup' ? 'CLEANUP' : 'ABORTED')
    assert.equal(v.spillPath, phase === 'normal' ? 'fake.log' : null)
    if (phase === 'write' || phase === 'open') assert(v.stdout.endsWith('tail'))
    assert.equal(commits, Number(phase === 'normal'))
    assert.equal(discards, Number(phase !== 'normal' && phase !== 'before'))
  }
})

test('countOnly respects filters and binary diagnostics without requesting storage', async (t) => {
  const root = await setup(t)
  await mkdir(join(root, 'src'))
  await mkdir(join(root, '.dsh-lite-exec', 'spill'), { recursive: true })
  const write = (file, data) => writeFile(join(root, file), data)
  await write('src/a.txt', 'hit HIT\nignore\nhit\nHIT\n'.repeat(5000))
  await write('src/b.txt', 'Hit one\r\nhit two')
  await write('src/b.log', 'hit')
  await write('src/binary.txt', Buffer.from([0, 1, 2, 3, 4, 0, 0]))
  await write('.dsh-lite-exec/spill/hidden.txt', 'hit\n')
  let opens = 0
  const { grep } = fixture({
    async open() {
      opens++
      throw new Error('unexpected spill')
    },
  })
  const args = {
    path: root,
    pattern: 'Hit',
    ignoreCase: true,
    include: ['**/*.txt'],
    countOnly: true,
    maxMatches: 1,
    maxBytes: 1,
  }
  const v = await grep(args)
  assert(v.ok && v.complete && v.countOnly && v.truncated)
  assert.deepEqual(v.matches, [])
  assert.equal(v.fullResultPath, null)
  assert.equal(v.matchCount, 15002)
  assert.equal(v.skipped.binaryFiles, 1)
  assert(!('spill' in v))
  const miss = await grep({ ...args, pattern: 'MISSING' })
  assert(miss.ok && miss.complete && !miss.truncated && miss.matchCount === 0)
  assert.equal((await grep({ ...args, countOnly: 'yes' })).code, 'EINVAL')
  assert.equal(
    (
      await registered()
        .get('lite_grep')
        .execute({ ...args, countOnly: 1 }, {})
    ).code,
    'EINVAL',
  )
  const ctl = new AbortController()
  ctl.abort()
  const canceled = await grep(args, { signal: ctl.signal })
  assert.equal(canceled.code, 'ABORTED')
  assert(!canceled.complete && canceled.countOnly)
  assert.equal(opens, 0)
})
test('chunked search preserves line numbers, UTF-16 columns, blanks and CRLF around 64 KiB', async (t) => {
  const path = join(await setup(t), 'boundaries.txt')
  const { grep } = fixture()
  for (const offset of [-4, -3, -2, -1, 0, 1, 2, 3]) {
    const prefix = '\ufeffone\n\n'
    const pad = 'x'.repeat(65536 - Buffer.byteLength(prefix) + offset)
    await writeFile(path, prefix + pad + '🙂中hit\r\nßHiT hit\r\n\ufeffhit\n\n\t🙂hit\r')
    const args = { path, pattern: 'HIT', ignoreCase: true, maxBytes: 1024 * 1024 }
    const full = await grep(args)
    assert(full.ok && full.complete && !full.truncated && !('countOnly' in full))
    assert.deepEqual(
      full.matches.map((m) => [m.line, m.column, m.text]),
      [
        [3, pad.length + 4, pad + '🙂中hit'],
        [4, 2, 'ßHiT hit'],
        [5, 2, '\ufeffhit'],
        [7, 4, '\t🙂hit'],
      ],
    )
    assert.equal((await grep({ ...args, countOnly: true })).matchCount, full.matchCount)
    assert.equal((await grep({ ...args, pattern: '', countOnly: true })).matchCount, 7)
    assert.deepEqual(await grep({ ...args, countOnly: false }), full)
  }
})
test('damaged UTF-8 falls back line by line, including after a split CRLF', async (t) => {
  const path = join(await setup(t), 'damage.txt')
  const prefix = Buffer.from('\ufeff' + 'z'.repeat(65532) + '\r')
  await writeFile(
    path,
    Buffer.concat([
      prefix,
      Buffer.from('\nHIT alpha\n'),
      Buffer.from([255, 10]),
      Buffer.from('HIT beta\r\n'),
    ]),
  )
  for (const countOnly of [false, true]) {
    const v = await fixture().grep({ path, pattern: 'HIT', countOnly })
    assert(v.ok && v.complete)
    assert.equal(v.matchCount, 2)
    assert.equal(v.skipped.undecodableLines, 1)
    if (!countOnly)
      assert.deepEqual(
        v.matches.map((x) => [x.line, x.text]),
        [
          [2, 'HIT alpha'],
          [4, 'HIT beta'],
        ],
      )
  }
})
test('all eight writers retain their slots while a ninth search degrades and then recovers', async (t) => {
  const root = await setup(t),
    path = join(root, 'input.txt'),
    dir = join(root, 'store')
  await mkdir(dir)
  await writeFile(path, 'hit 1\nhit 2\nhit 3\n')
  const spill = { open: () => openSpillFile(dir) }
  const { grep } = fixture(spill)
  const args = { path, pattern: 'hit', maxMatches: 1 }
  const holders = []
  try {
    for (let i = 0; i < 8; i++) holders.push(await spill.open())
    const before = (await readdir(dir, { recursive: true })).sort()
    const full = await grep(args)
    assert(full.ok && full.complete && full.truncated)
    assert.equal(full.spill.reason, 'LIMIT')
    assert.equal(full.matchCount, 3)
    assert.equal(full.fullResultPath, null)
    assert.deepEqual(full.matches, [{ path, line: 1, text: 'hit 1', column: 1 }])
    const counted = await grep({ ...args, countOnly: true })
    assert.equal(counted.matchCount, 3)
    assert.equal(counted.spill, undefined)
    assert.deepEqual((await readdir(dir, { recursive: true })).sort(), before)
  } finally {
    await Promise.all(holders.map((h) => h.discard()))
  }
  assert.deepEqual(await readdir(dir), [])
  const v = await grep(args)
  assert(v.ok && v.fullResultPath && !v.spill)
  const records = (await readFile(v.fullResultPath, 'utf8')).trimEnd().split('\n').map(JSON.parse)
  assert.deepEqual(
    records.map((m) => m.text),
    ['hit 1', 'hit 2', 'hit 3'],
  )
})
test('abort during replay of a large preview stops at the first write and never publishes', async (t) => {
  const path = join(await setup(t), 'overflow.txt')
  const ctl = new AbortController(),
    calls = []
  await writeFile(path, ('hit ' + 'x'.repeat(1024) + '\n').repeat(320))
  const { grep } = fixture({
    async open() {
      return {
        path: 'fixture',
        async write() {
          calls.push('write')
          ctl.abort()
        },
        async commit() {
          calls.push('commit')
        },
        async discard() {
          calls.push('discard')
        },
      }
    },
  })
  const v = await grep(
    { path, pattern: 'hit', maxMatches: 250, maxBytes: 1024 * 1024 },
    { signal: ctl.signal },
  )
  assert.equal(v.code, 'ABORTED')
  assert(!v.complete && !v.fullResultPath)
  assert.equal(v.matches.length, 250)
  assert.deepEqual(calls, ['write', 'discard'])
})
