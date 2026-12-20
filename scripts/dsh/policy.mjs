// Compare the old and candidate registrations with DSH policy active. These
// fixtures only ask for two denials. Never accept a real permission request.
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { group, options, nestedPairs, verifyEnvelope, verifyIds } from './common.mjs'
const o = options()
assert(o.baseline)
const presets = o.preset ?? [
  'standard',
  'ptc',
  ...(o.flash ? ['flash-lean-ptc-v3', 'flash-lean-ptc-v3-balance'] : []),
]
const cwd = await mkdtemp(join(tmpdir(), 'lite-policy-'))
const details = { boots: [], pairs: [] }
const calls = [
  { id: 'safe-a', name: 'lite_read', args: { path: 'plain.txt' } },
  { id: 'ask-a', name: 'lite_read', args: { path: 'approval-a.txt' } },
  { id: 'ask-b', name: 'lite_stat', args: { path: 'approval-b.txt' } },
  { id: 'blocked', name: 'lite_read', args: { path: 'policy-blocked.txt' } },
  { id: 'safe-b', name: 'lite_stat', args: { path: 'plain.txt' } },
]
const program = [
  {
    id: 'policy',
    name: 'run_code',
    args: {
      description: 'Check synthetic permission requests and restrictions',
      code: [
        'const answers=await Promise.all(' + JSON.stringify(calls) + '.map(async c=>{',
        'try{return (await tools[c.name](c.args)).ok}catch{return false}',
        '})); console.log(JSON.stringify(answers))',
      ].join('\n'),
    },
  },
]
function validate(r, preset, batches) {
  verifyEnvelope(r, batches)
  assert.equal(r.permission, 'read-only')
  assert(!JSON.stringify(r).includes('DO_NOT_RETURN'))
  const ptc = preset !== 'standard'
  const { starts, ends } = nestedPairs(r, 'policy')
  const ids = ptc ? starts.map((t) => t.id) : (r.outerIds ?? r.calls.map((t) => t.id))
  if (ptc) {
    assert.equal(r.trace[0].result.value.sandbox.mode, 'read-only')
    assert.deepEqual(JSON.parse(r.rows[0].text), [true, false, false, false, true])
    assert.deepEqual(
      starts.map((t) => [t.name, t.path]),
      calls.map((c) => [c.name, c.args.path]),
    )
  }
  const outcomes = ptc ? ends : r.results
  verifyIds(ids.slice().sort(), outcomes.map((t) => t.id).sort())
  verifyIds(ids.slice(1, 4), r.denied)
  verifyIds(ids.slice(1, 3), r.responses)
  const bodyIds = r.trace.filter((t) => t.name !== 'run_code').map((t) => t.id)
  verifyIds([ids[0], ids[4]], bodyIds)
  assert.equal(r.approvals.length, 4)
  const requests = []
  for (const i of [0, 1]) {
    const ask = r.approvals[i * 2],
      decide = r.approvals[i * 2 + 1]
    assert.equal(ask.type, 'approval/asked')
    assert.equal(decide.type, 'approval/decided')
    assert(ask.seq < decide.seq)
    assert.equal(ask.id, decide.id)
    assert.equal(ask.callId, ids[i + 1])
    assert.equal(ask.toolName, calls[i + 1].name)
    assert.equal(decide.outcome, 'rejected')
    const result = outcomes.find((t) => t.id === ask.callId)
    assert(result.error && result.code === 'APPROVAL_REJECTED')
    requests.push({
      id: ask.callId,
      name: ask.toolName,
      decision: decide.outcome,
      error: result.code,
      text: result.text,
    })
  }
  assert.notEqual(r.approvals[0].id, r.approvals[2].id)
  const blocked = outcomes.find((t) => t.id === ids[3])
  assert(blocked.error && blocked.text.includes('synthetic-policy-refusal'))
  const read = outcomes.find((t) => t.id === ids[0]),
    stat = outcomes.find((t) => t.id === ids[4])
  assert.equal(JSON.parse(read.text).content, 'plain')
  assert.equal(JSON.parse(stat.text).size, 5)
  return { requests, blocked: { id: blocked.id, code: blocked.code, text: blocked.text }, bodyIds }
}
try {
  for (const f of new Set(calls.map((c) => c.args.path)))
    await writeFile(join(cwd, f), f === 'plain.txt' ? 'plain' : 'DO_NOT_RETURN')
  await group(
    o,
    { baseline: o.baseline, candidate: o.candidate },
    { mode: 'read-only' },
    details.boots,
    async (hosts, measure) => {
      for (const preset of presets) {
        const batches = [preset === 'standard' ? calls : program]
        const arms = {}
        for (const [arm, host] of Object.entries(hosts)) {
          const { r, base } = await measure(host, {
            cwd,
            preset,
            batches,
            askFixture: true,
            approvalPause: 35,
          })
          arms[arm] = { ...base, decisions: validate(r, preset, batches), events: r.approvals }
        }
        assert.deepEqual(arms.candidate.decisions, arms.baseline.decisions)
        details.pairs.push({ preset, arms })
        console.log(preset, 'identical requests, denials, and executed IDs')
      }
    },
  )
  await writeFile(o.out, JSON.stringify(details, null, 2) + '\n', { flag: 'wx' })
} finally {
  await rm(cwd, { recursive: true, force: true, maxRetries: 3 })
}
