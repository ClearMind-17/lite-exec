// Seeded parity suite against a clean Lite Exec baseline. No DSH installation required.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { createHash } from 'node:crypto'
const { values: o } = parseArgs({
  options: {
    candidate: { type: 'string', default: resolve(import.meta.dirname, '../..') },
    baseline: { type: 'string' },
    out: { type: 'string' },
  },
})
assert(o.baseline && o.out)
let state = 78237
const next = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0)
const data = Buffer.from('中文🙂HIT\r\nStraße HiT\t\n没有\n')
const corpus = [
  Buffer.alloc(0),
  Buffer.of(0x61),
  Buffer.of(0xef, 0xbb),
  Buffer.from('\ufeff'),
  Buffer.from(' \n\n\r\n\n\r\r\nhit\r'),
  Buffer.from('\ufeff中HIT🙂\r\n\ufeffhit'),
  Buffer.from('\ufeffone hit\r\n中文二\n🙂\thIt\nend', 'utf16le'),
  Buffer.from('\ufeffone hit\r\n中文二\n🙂\thIt\nend', 'utf16le').swap16(),
  Buffer.from('hIt\none\nhit\r\n', 'utf16le'),
  Buffer.from('one\nHIT', 'utf16le').swap16(),
  Buffer.from('d6d0cec44849540d0a484954d6d00a', 'hex'),
  Buffer.concat([data, Buffer.from([255, 10, 240]), data]),
  Buffer.from([0, 0x48, 0x49, 0x54, 0, 7, 0x80, 255, 0, 0, 10, 0]),
  Buffer.from('HIThiT\nStraßeİ\t🙂\n👨‍💻 e\u0301\nHIΤ\n'.repeat(256)),
]
for (const width of [65533, 65534, 65535, 65536, 65537, 131073]) {
  corpus.push(Buffer.concat([Buffer.alloc(width, 65), data, Buffer.from('hit\n'.repeat(120))]))
  corpus.push(
    Buffer.concat([
      Buffer.alloc(width, 65),
      Buffer.from('\r\n'),
      Buffer.of(0xd6, 0xd0),
      Buffer.from('hit\n'),
    ]),
  )
  corpus.push(Buffer.concat([Buffer.from('a\n'.repeat(width >> 1)), Buffer.from('\r\nHIT\tx\n🙂HIT\n')]))
}
for (let i = 0; i < 32; i++) {
  const pieces = [i % 2 ? Buffer.from('\ufeff') : Buffer.alloc(0)]
  for (let j = 0; j < 30; j++) {
    pieces.push(Buffer.alloc(next() % 230, 65 + (next() % 26)), data)
    if (j % 3 === 0)
      pieces.push(Buffer.from(Array.from({ length: (next() % 6) + 1 }, () => next() >> 24)), Buffer.of(10))
  }
  corpus.push(Buffer.concat(pieces))
}
async function build(dir) {
  const { createFileTools } = await import(pathToFileURL(resolve(dir, 'lib/files.js')))
  const receipts = []
  const spill = {
    async open() {
      const digest = createHash('sha256')
      receipts.push('open')
      return {
        path: 'fixture.log',
        async write(chunk) {
          digest.update(chunk)
        },
        async commit() {
          receipts.push(digest.digest('hex'))
        },
        async discard() {
          receipts.push('discard')
        },
      }
    },
  }
  const { read, grep } = createFileTools({ fs, authorize: async (x) => x, spill })
  return {
    read,
    grep: async (args) => {
      receipts.length = 0
      const result = await grep(args)
      return [result, [...receipts]]
    },
  }
}
const a = await build(o.baseline),
  b = await build(o.candidate),
  checks = []
const root = await mkdtemp(join(tmpdir(), 'lite-parity-'))
try {
  for (const [i, bytes] of corpus.entries()) {
    const path = join(root, '输入-' + i + '.txt')
    await writeFile(path, bytes)
    const row = {
      index: i,
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      reads: 0,
      searches: 0,
      counts: 0,
      spills: 0,
    }
    for (const offsetBytes of new Set([
      0,
      1,
      2,
      3,
      Math.floor(bytes.length / 2),
      Math.max(0, bytes.length - 2),
      bytes.length,
      bytes.length + 3,
    ])) {
      for (const limitBytes of [1, 2, 3, 7, 512, 65536]) {
        const args = Object.freeze({ path, offsetBytes, limitBytes })
        assert.deepEqual(
          await b.read(args),
          await a.read(args),
          'read mismatch ' + [i, offsetBytes, limitBytes],
        )
        row.reads++
      }
    }
    for (const [index, pattern] of [
      'HIT',
      '',
      '中',
      '🙂',
      'SS',
      'Missing',
      '\r',
      '\n',
      '\ufeff',
      '\t',
      'hit',
    ].entries()) {
      for (const ignoreCase of [false, true]) {
        const args = Object.freeze({
          path,
          pattern,
          ignoreCase,
          maxMatches: index % 2 ? 5 : 115,
          maxBytes: index % 3 ? 4096 : 1048576,
        })
        const expected = await a.grep(args),
          actual = await b.grep(args)
        assert.deepEqual(actual, expected, 'grep mismatch ' + [i, index, ignoreCase])
        row.searches++
        if (actual[1].length) row.spills++
        const [count, calls] = await b.grep({ ...args, countOnly: true })
        assert.deepEqual(calls, [])
        assert.equal(count.fullResultPath, null)
        assert.deepEqual(count.matches, [])
        assert.equal(count.countOnly, true)
        for (const field of ['matchCount', 'skipped', 'ok', 'complete', 'code'])
          assert.deepEqual(count[field], expected[0][field])
        assert.equal(count.truncated, count.matchCount > 0)
        row.counts++
      }
    }
    checks.push(row)
  }
  const total = Object.fromEntries(
    ['reads', 'searches', 'counts', 'spills'].map((k) => [k, checks.reduce((n, v) => n + v[k], 0)]),
  )
  await writeFile(
    o.out,
    JSON.stringify({ seed: 78237, files: checks.length, total, checks }, null, 2) + '\n',
    { flag: 'wx' },
  )
  console.log('Parity passed', total)
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 3 })
}
