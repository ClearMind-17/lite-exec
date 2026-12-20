// A fresh, credential-free DSH CLI web profile for every experiment arm.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'

function bounded(promise, label, timeout = 45000) {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + ' timed out')), timeout)
    }),
  ]).finally(() => clearTimeout(timer))
}

export async function launch({ runtime, plugin, flash, gate, electron, mode = 'read-only', cap = 10 }) {
  assert(['read-only', 'workspace-write'].includes(mode))
  assert(Number.isSafeInteger(cap) && cap > 0 && cap <= 10)
  const cli = join(resolve(runtime), 'node_modules', '@deepseek-ai', 'dsh')
  const version = JSON.parse(await readFile(join(cli, 'package.json'), 'utf8')).version
  const dir = await mkdtemp(join(tmpdir(), 'lite-dsh-'))
  const home = join(dir, 'home'),
    profile = join(home, 'profiles', 'lite-test')
  const modules = join(profile, 'node_modules'),
    fixture = join(modules, 'lite-local-driver')
  const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']
  let child,
    log = '',
    ready,
    startupError,
    disposed = false
  const pending = new Map()
  const finish = (err) => {
    startupError?.(err)
    for (const p of pending.values()) p.reject(err)
    pending.clear()
  }
  const cleanup = async () => {
    if (child?.exitCode === null && !child.signalCode) child.kill()
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
  try {
    await mkdir(fixture, { recursive: true })
    for (const [name, pkg] of [
      ['dsh-safety-gate', gate],
      ['dsh-flash-presets', flash],
      ['dsh-lite-exec', plugin],
    ]) {
      if (!pkg) continue
      const manifest = JSON.parse(await readFile(resolve(pkg, 'package.json'), 'utf8'))
      assert.equal(manifest.name, name)
      await mkdir(join(modules, name))
      if (name === 'dsh-lite-exec') {
        for (const file of ['lib', 'package.json', 'cordis.patch.yml'])
          await cp(resolve(pkg, file), join(modules, name, file), { recursive: true })
      } else
        await cp(resolve(pkg), join(modules, name), {
          recursive: true,
          filter: (f) => !/[/\\](\.git|node_modules)$/.test(f),
        })
      bundles.push(name)
    }
    bundles.push('lite-local-driver')
    await cp(join(import.meta.dirname, 'driver.mjs'), join(fixture, 'index.mjs'))
    await writeFile(
      join(fixture, 'package.json'),
      JSON.stringify({
        name: 'lite-local-driver',
        version: '0.0.0',
        type: 'module',
        main: 'index.mjs',
        dsh: { bundle: { patch: './cordis.patch.yml' } },
      }),
    )
    await writeFile(
      join(fixture, 'cordis.patch.yml'),
      [
        '- insert:',
        '    - id: lite-local-driver',
        '      name: lite-local-driver',
        '- id: agent-default-model',
        '  config:',
        '    provider: lite-local-driver',
        '    model: deterministic',
        '- id: session-title-llm',
        '  disabled: true',
        ...(cap === 10 ? [] : ['- id: agent-loop', '  config:', '    maxParallelToolCalls: ' + cap]),
      ].join('\n') + '\n',
    )
    await writeFile(
      join(profile, 'package.json'),
      JSON.stringify({ name: 'lite-test', private: true, dsh: { profile: { bundles } } }),
    )
    for (const f of ['cordis.yml', 'cordis.patch.yml']) await writeFile(join(profile, f), '[]\n')
    const env = {
      DSH_HOME: home,
      DSH_PERMISSION_MODE: mode,
      DSH_TELEMETRY_DISABLED: '1',
      DSH_CLIENT_VERSION: version,
      HOME: dir,
      USERPROFILE: dir,
      TMPDIR: dir,
      TEMP: dir,
      TMP: dir,
      APPDATA: dir,
      LOCALAPPDATA: dir,
      PATH: [dirname(process.execPath), process.env.PATH].join(delimiter),
      LANG: 'C.UTF-8',
      NO_COLOR: '1',
      LITE_EXPECT_GATE: gate ? '1' : '0',
    }
    for (const key of ['SystemRoot', 'WINDIR', 'ProgramFiles', 'ProgramW6432', 'ComSpec', 'PATHEXT']) {
      if (process.env[key]) env[key] = process.env[key]
    }
    const startup = new Promise((resolve, reject) => {
      ready = resolve
      startupError = reject
    })
    const t = performance.now()
    if (electron) env.ELECTRON_RUN_AS_NODE = '1'
    child = spawn(
      electron ? resolve(electron) : process.execPath,
      [
        ...(electron ? ['--expose-internals'] : []),
        '--import',
        pathToFileURL(join(import.meta.dirname, 'offline.mjs')).href,
        join(cli, 'lib', 'bin.js'),
        '--profile',
        'lite-test',
        '--host',
        '127.0.0.1',
        '--port',
        '0',
        '--no-open',
      ],
      { cwd: dir, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
    )
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (chunk) => {
        log = (log + chunk).slice(-8000).replace(/([?&]token=|Bearer\s+)[^\s&"']+/gi, '$1[redacted]')
      })
    child.on('message', (msg) => {
      if (msg?.type === 'lite-ready') ready(msg)
      if (msg?.type === 'lite-disposed') disposed = true
      const job = pending.get(msg?.nonce)
      if (!job) return
      if (msg.error) job.reject(new Error(msg.error))
      else job.resolve(msg.result)
    })
    child.once('error', finish)
    child.once('exit', (code, signal) => finish(new Error('DSH stopped: ' + (code ?? signal))))
    const info = await bounded(startup, 'DSH startup', 35000)
    const bootMs = performance.now() - t
    return {
      version,
      pid: child.pid,
      bootMs,
      info,
      dir,
      async run(input) {
        const nonce = randomUUID()
        try {
          return await bounded(
            new Promise((resolve, reject) => {
              pending.set(nonce, { resolve, reject })
              child.send({ type: 'lite-run', nonce, input })
            }),
            'DSH turn',
            65000,
          )
        } catch (e) {
          throw new Error(e.message + '\n' + log.slice(-2200))
        } finally {
          pending.delete(nonce)
        }
      },
      async close() {
        try {
          if (child.exitCode !== null || child.signalCode) throw new Error('Unexpected DSH exit')
          const exit = once(child, 'close')
          child.send({ type: 'lite-exit' })
          const [code] = await bounded(exit, 'DSH shutdown', 15000)
          assert.equal(code, 0, 'Unclean host exit: ' + log.slice(-1000))
          assert(disposed, 'Driver disposal not acknowledged')
          return code
        } finally {
          await cleanup()
        }
      },
    }
  } catch (e) {
    await cleanup()
    throw new Error(e.message + '\n' + log)
  }
}
