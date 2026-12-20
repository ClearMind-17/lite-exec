// The adapter provides a deterministic sequence of tool blocks. DSH owns the
// actual tools, policies, event history, scheduler and PTC sandbox.
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
export const name = 'lite-local-driver'
export const inject = ['tools', 'llm', 'agents', 'sessionController', 'sessions', 'sessionProjections']
const model = { provider: name, id: 'deterministic', name: 'Offline deterministic regression' }
const body = (m) =>
  m.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n')

export function apply(ctx) {
  const active = new Map()
  ctx.llm.registerAdapter([name], {
    providerInfo: (id) => ({ id, name: id }),
    providerRetryPolicy: () => undefined,
    listModels: async () => [model],
    resolveModel: async () => model,
    prepareCall: async () => ({
      model,
      stream: async function* (req) {
        const state = active.get(req.sessionId)
        if (!state) throw new Error('Unexpected adapter request')
        state.declared ??= req.tools?.map((t) => t.name) ?? []
        if (state.inspectSchema && !state.step) {
          const system = req.messages
            .filter((m) => m.role === 'system')
            .map(body)
            .join('\n')
          const outputs = system.split('interface ToolOutputMap {')[1]?.split('type ToolName')[0] ?? ''
          state.contract = {
            declared: state.declared.filter((s) => s.startsWith('lite_') || s === 'run_code'),
            hasOutputs:
              outputs.includes('lite_read') && outputs.includes('lite_grep') && outputs.includes('lite_stat'),
            typed: [
              'content',
              'bytes',
              'nextOffsetBytes',
              'matchCount',
              'countOnly',
              'exists',
              'exitCode',
              'fullResultPath',
            ].filter((k) => new RegExp('\\b' + k + '\\??:').test(outputs)),
            countOnly:
              system.includes('countOnly') ||
              (req.tools ?? []).some(
                (t) => t.name === 'lite_grep' && t.parameters?.properties?.countOnly?.type === 'boolean',
              ),
          }
        }
        state.rows = req.messages
          .filter((m) => m.role === 'tool')
          .map((m) => ({ id: m.toolCallId, error: !!m.isError, text: body(m) }))
        state.modelIds.push(state.rows.map((x) => x.id))
        if (state.step === 1 && state.changeCwd) {
          const agent = ctx.agents.get(req.sessionId)
          await agent.ctx.get('workingDirectory').set(agent, state.changeCwd)
        }
        const batch = state.batches[state.step++]
        if (batch) {
          for (const [index, c] of batch.entries()) {
            yield { type: 'block-start', index, blockType: 'tool-call' }
            yield {
              type: 'block-end',
              index,
              block: { type: 'tool-call', id: c.id, name: c.name, arguments: JSON.stringify(c.args) },
            }
          }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'done' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }),
  })
  // Deliberate refusal can only add a restriction.
  ctx.on('tools/pre-execute', async (exec, next) => {
    const s = active.get(exec.agent?.id)
    if (s?.askFixture && ['approval-a.txt', 'approval-b.txt'].includes(exec.arguments?.path)) {
      s.denied.push(exec.callId)
      return { kind: 'ask', reason: 'synthetic-approval-test' }
    }
    if (s && exec.arguments?.path === 'policy-blocked.txt') {
      s.denied.push(exec.callId)
      return { kind: 'deny', reason: 'synthetic-policy-refusal' }
    }
    return next()
  })
  // Resolve only this test's synthetic asks. No handler grants a request.
  ctx.on(
    'approval/request',
    async (request, next) => {
      const s = active.get(request.agent?.id)
      if (s?.askFixture && request.reason === 'synthetic-approval-test') {
        s.responses ??= []
        s.responses.push(request.callId)
        if (s.approvalPause) await delay(s.approvalPause)
        return 'rejected'
      }
      return next()
    },
    { prepend: true },
  )
  ctx.on('tools/execute', async (exec, next) => {
    const s = active.get(exec.agent?.id)
    if (!s) return next()
    const { name, callId: id, arguments: args } = exec
    const row = { id, name, start: performance.now(), path: args?.path ?? args?.file_path }
    s.trace.push(row)
    if (name !== 'run_code') {
      const index = s.count++
      const cancel = () => {
        s.cancelAt = performance.now()
        ctx.sessionController.cancel({ sessionId: exec.agent.id })
      }
      if (s.cancelAfter === index + 1) s.timer = setTimeout(cancel, s.cancelDelay ?? 5)
      if (index === 0 && s.cancelOn) {
        const spill = join(s.cwd, '.dsh-lite-exec', 'spill')
        s.timer = setInterval(() => {
          let found = false
          try {
            found =
              s.cancelOn === 'pending'
                ? readdirSync(spill, { recursive: true }).some((entry) => entry.includes('.pending-'))
                : existsSync(join(s.cwd, 'child-started.txt'))
          } catch (error) {
            if (error.code !== 'ENOENT') throw error
          }
          if (found) {
            clearInterval(s.timer)
            cancel()
          }
        }, 3)
      }
      row.index = index
    }
    try {
      const wait = s.delays?.[row.index]
      if (wait) {
        // End the artificial wait only. Pass the original, already-aborted
        // signal through to DSH so it can classify unstarted calls.
        try {
          await delay(wait, null, { signal: exec.signal })
        } catch (error) {
          if (!exec.signal.aborted || error.code !== 'ABORT_ERR') throw error
        }
      }
      const result = await next()
      row.end = performance.now()
      row.result = result.isError ? { error: result.error } : { value: result.value }
      return result
    } finally {
      row.end ??= performance.now()
    }
  })
  async function run(input) {
    const { cwd, preset = 'standard' } = input
    const start = performance.now(),
      cpu = process.cpuUsage()
    const { sessionId } = await ctx.sessionController.create({ cwd, agentPreset: preset })
    const agent = ctx.agents.get(sessionId)
    const signal = AbortSignal.timeout(55000)
    const permission = ctx.sessionProjections.snapshot(agent.session, ['permissions']).values.permissions
      ?.currentValue
    assert.equal(permission, process.env.DSH_PERMISSION_MODE)
    const policy = agent.ctx.get('sandboxPolicy').resolve({ session: agent.session })
    assert.equal(policy.mode, permission)
    if (permission === 'workspace-write') assert.equal(policy.workspaceRoot, cwd)
    assert.equal(policy.additionalWritableRoots?.length ?? 0, 0)
    let gate = false
    if (process.env.LITE_EXPECT_GATE === '1') {
      const result = JSON.stringify(
        await ctx.get('commands').execute(agent, '/safety-gate status', [], signal),
      )
      assert(
        result.includes('dsh-safety-gate') &&
          result.includes('enforce') &&
          /\\?"active\\?"\s*:\s*true/.test(result),
      )
      gate = true
    }
    const s = { ...input, step: 0, trace: [], modelIds: [], denied: [], count: 0 }
    active.set(sessionId, s)
    try {
      const receipt = await ctx.sessionController.prompt(
        {
          sessionId,
          requestId: randomUUID(),
          mode: 'queue',
          clientTimeZone: 'UTC',
          content: [{ type: 'text', text: 'Run the synthetic local regression.' }],
        },
        signal,
      )
      assert(receipt.accepted)
      while (!agent.session.snapshotEvents().some((e) => e.type === 'turn/end'))
        await delay(2, null, { signal })
      await ctx.sessions.flush(agent.session)
      const end = performance.now()
      const usage = process.cpuUsage(cpu)
      const events = agent.session.snapshotEvents()
      const calls = events
        .filter((e) => e.type === 'tool/call')
        .map((e) => ({ id: e.data.callId, name: e.data.name, seq: e.seq }))
      const results = events
        .filter((e) => e.type === 'tool/result')
        .map((e) => ({
          id: e.data.message.toolCallId,
          seq: e.seq,
          code: e.data.error?.code,
          error: !!e.data.message.isError,
          text: body(e.data.message),
        }))
      const blocks = events
        .filter((e) => e.type === 'assistant/message')
        .map((e) => e.data.message.content.filter((b) => b.type === 'tool-call').map((b) => b.id))
        .filter((b) => b.length)
      const nested = events
        .filter((e) => ['tool/ptc-dispatch-start', 'tool/ptc-dispatch'].includes(e.type))
        .map((e) => ({
          id: e.data.subCallId,
          parent: e.data.parentCallId,
          seq: e.seq,
          name: e.data.name,
          start: e.type.endsWith('-start'),
          path: e.data.arguments?.path ?? e.data.arguments?.file_path,
          error: !!e.data.isError,
          code: e.data.error?.code,
          text: e.data.content ? body(e.data) : undefined,
        }))
      return {
        sessionId,
        permission,
        gate,
        nested,
        contract: s.contract,
        elapsed: end - start,
        cpu: (usage.user + usage.system) / 1000,
        cancelMs: s.cancelAt && end - s.cancelAt,
        cancelFromDispatchMs: s.cancelAt && s.cancelAt - s.trace.find((t) => t.name !== 'run_code').start,
        declared: s.declared,
        modelIds: s.modelIds,
        rows: s.rows,
        trace: s.trace,
        denied: s.denied,
        ...(s.askFixture
          ? {
              approvals: events
                .filter((e) => e.type === 'approval/asked' || e.type === 'approval/decided')
                .map((e) => ({
                  seq: e.seq,
                  type: e.type,
                  id: e.data.id,
                  callId: e.data.callId,
                  outcome: e.data.outcome,
                  toolName: e.data.toolName,
                })),
              responses: s.responses ?? [],
            }
          : {}),
        calls,
        results,
        blocks,
        end: events.findLast((e) => e.type === 'turn/end')?.data?.reason,
      }
    } finally {
      clearTimeout(s.timer)
      active.delete(sessionId)
      if (preset !== 'standard') await agent.ctx.get('ptcRuntime')?.release?.(agent)
    }
  }
  const receive = async (msg) => {
    if (msg.type === 'lite-exit') return ctx.get('appExit')(0)
    if (msg.type !== 'lite-run') return
    try {
      process.send({ nonce: msg.nonce, result: await run(msg.input) })
    } catch (e) {
      process.send({ nonce: msg.nonce, error: String(e.stack ?? e).slice(0, 2500) })
    }
  }
  ctx.effect(() => {
    const disconnect = () => ctx.get('appExit')(1)
    process.once('disconnect', disconnect)
    process.on('message', receive)
    return async () => {
      process.off('disconnect', disconnect)
      process.off('message', receive)
      if (!process.connected) return
      await new Promise((resolve) => process.send({ type: 'lite-disposed' }, resolve))
      process.disconnect()
    }
  }, 'lite-local-driver.ipc')
  const ready = () =>
    process.send({
      type: 'lite-ready',
      node: process.version,
      platform: process.platform,
      electron: process.versions.electron,
    })
  if (ctx.get('appReady')) ctx.get('appReady').onReady(ready)
  else ctx.on('ready', ready)
}
