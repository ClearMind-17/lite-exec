import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { group, interval, nestedPairs, options, recorder, sha, summary, verifyEnvelope } from './common.mjs'
import { openInputs, slots } from './resources.mjs'
const o = options()
assert(o.baseline)
const presets = o.preset ?? ['standard', o.flash ? 'flash-lean-ptc-v3' : 'ptc']
const log = await recorder(o, 'cancel')
const cwd = await mkdtemp(join(tmpdir(), 'lite-stop-'))
const content = 'hit synthetic row for interrupted scan\n'.repeat(400000)
const fixtureHash = sha(content)
const results = []
try {
  await writeFile(join(cwd, 'dense.txt'), content)
  for (const preset of presets) {
    await group(
      o,
      { native: undefined, baseline: o.baseline, candidate: o.candidate },
      { cap: 2, mode: 'workspace-write', preset },
      log.boots,
      async (hosts, measure) => {
        for (const trigger of ['timed', 'pending']) {
          const arms = trigger === 'timed' ? Object.keys(hosts) : ['baseline', 'candidate']
          for (let round = -2; round < o.rounds; round++) {
            const i = (round + 2) % arms.length,
              order = [...arms.slice(i), ...arms.slice(0, i)]
            for (const arm of order) {
              const native = arm === 'native',
                ptc = preset !== 'standard',
                host = hosts[arm]
              const calls = Array.from({ length: 4 }, (_, j) => ({
                id: 'g' + j,
                name: native ? 'grep' : 'lite_grep',
                args: { path: 'dense.txt', pattern: 'hit', ...(native ? {} : { maxMatches: 1 }) },
              }))
              const code = 'await Promise.all(' + JSON.stringify(calls) + '.map(x=>tools[x.name](x.args)))'
              const batches = [
                ptc
                  ? [
                      {
                        id: 'batch',
                        name: 'run_code',
                        args: { description: 'Cancel a synthetic search', code },
                      },
                    ]
                  : calls,
              ]
              const timing =
                trigger === 'pending' ? { cancelOn: 'pending' } : { cancelAfter: 1, cancelDelay: 12 }
              const { r, base } = await measure(host, { cwd, preset, batches, ...timing })
              const trace = r.trace.filter((t) => t.name !== 'run_code')
              const { starts, ends } = nestedPairs(r, 'batch')
              const trial = {
                ...base,
                arm,
                trigger,
                order,
                round,
                preset,
                fixtureHash,
                end: r.end,
                cancelMs: r.cancelMs,
                cancelFromDispatchMs: r.cancelFromDispatchMs,
                results: r.results.map((t) => [t.id, t.error, t.code ?? null]),
                subCalls: starts.map((t) => t.id),
                subResults: ends.map((t) => [t.id, t.error, t.code ?? null]),
                trace: trace.map((t) => [
                  t.id,
                  t.name,
                  t.result?.error?.info?.code ?? t.result?.value?.code ?? null,
                ]),
                span: interval(trace),
                after: slots(cwd),
                openFixtureFiles: openInputs(host.pid, cwd),
              }
              await log.add(trial)
              verifyEnvelope(r, batches, true)
              assert(
                trace.length > 0 && trace.every((t) => t.name === calls[0].name && t.path === 'dense.txt'),
              )
              if (!native) assert.equal(trace.length, 1)
              if (ptc) {
                assert(starts.every((t) => t.name === calls[0].name && t.path === 'dense.txt'))
                assert.equal(r.results[0].code, 'ABORTED')
              } else {
                assert(r.results.every((t) => t.error))
                for (const t of r.results) {
                  const dispatched = trace.some((entry) => entry.id === t.id)
                  assert.equal(
                    t.code,
                    dispatched ? (native ? 'SEARCH_ABORTED' : 'ABORTED') : 'ABORTED_BEFORE_DISPATCH',
                    JSON.stringify(trial.results),
                  )
                }
              }
              assert.deepEqual(trial.after, { pending: 0, done: 0, claims: 0, slots: 0 })
              if (trial.openFixtureFiles !== null) assert.equal(trial.openFixtureFiles, 0)
            }
            if (round % 5 === 0 || round === o.rounds - 1) console.log(preset, trigger, round, 'verified')
          }
          for (const arm of arms) {
            const rows = log.samples.filter(
              (x) => x.preset === preset && x.arm === arm && x.trigger === trigger,
            )
            results.push({
              preset,
              trigger,
              arm,
              peaks: [...new Set(rows.map((x) => x.span.peak))],
              ...summary(rows, ['cancelMs', 'cancelFromDispatchMs', 'turnMs']),
            })
          }
        }
      },
    )
  }
  await log.finish(results, {
    fixtureBytes: Buffer.byteLength(content),
    fixtureHash,
    timing:
      'Cancel 12 ms after first dispatch or on detecting a pending file. Measure to turn/end and session flush.',
  })
} finally {
  await rm(cwd, { recursive: true, force: true, maxRetries: 3 })
}
