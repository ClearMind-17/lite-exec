// Logic checks for the Windows branches on any platform. No real Windows
// programs, subprocess, profile, ACL, or sandbox are exercised by this script.
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { win32, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { createContext, SourceTextModule, SyntheticModule } from 'node:vm'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { sha } from './common.mjs'

const string = { type: 'string' }
const { values: o } = parseArgs({
  options: {
    baseline: string,
    candidate: { ...string, default: resolve(import.meta.dirname, '../..') },
    out: string,
  },
})
assert(o.baseline && o.out)
const env = {
  ProgramFiles: 'C:\\Program Files',
  SystemRoot: 'C:\\Windows',
  SCOOP: 'C:\\scoop',
  Path: '"D:\\Tools\\PortableGit\\usr\\bin";C:\\Windows\\System32;D:\\Git\\cmd',
}
const script = 'Write-Output "中文 ✅"'
async function load(dir) {
  const url = pathToFileURL(resolve(dir, 'lib/exec.js'))
  const source = await readFile(url, 'utf8')
  const context = createContext({ Buffer, AbortSignal, process: { platform: 'win32', env } })
  const mod = new SourceTextModule(source, { context, identifier: url.href })
  await mod.link(async (name) => {
    assert(
      [
        'node:fs',
        'node:fs/promises',
        'node:string_decoder',
        'node:path',
        './errors.js',
        './spill.js',
      ].includes(name),
    )
    const exports =
      name === 'node:path'
        ? { join: win32.join, delimiter: win32.delimiter }
        : name === 'node:fs/promises'
          ? { access: assert.fail, stat: assert.fail }
          : await import(name.startsWith('node:') ? name : new URL(name, url).href)
    return new SyntheticModule(
      Object.keys(exports),
      function () {
        for (const [key, value] of Object.entries(exports)) this.setExport(key, value)
      },
      { context, identifier: name },
    )
  })
  await mod.evaluate()
  return { api: mod.namespace, sourceHash: sha(source) }
}
async function check(dir) {
  const { api, sourceHash } = await load(dir)
  const bash = [...api.gitBashCandidates()]
  assert(!bash.some((path) => /System32/i.test(path)))
  assert(bash.includes('D:\\Tools\\PortableGit\\usr\\bin\\bash.exe'))
  assert(bash.includes('C:\\scoop\\apps\\git\\current\\bin\\bash.exe'))
  assert(bash.includes('D:\\Git\\bin\\bash.exe'))
  const shells = [...api.powerShellCandidates()]
  assert(shells[0] === 'C:\\Program Files\\PowerShell\\7\\pwsh.exe')
  assert(shells[1] === 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  const cases = []
  for (const scenario of [
    'restricted',
    'legacy-ps',
    'file-denial',
    'sandbox-denial',
    'runner-failure',
    'empty-confinement',
    'bash-startup',
    'cancel-before',
    'cancel-before-launch',
    'cancel-drain',
  ]) {
    const ctl = new AbortController()
    let cwdChecks = 0,
      launches = 0,
      commits = 0,
      discards = 0,
      guards = 0,
      drained = false,
      program
    const command = scenario === 'bash-startup' ? 'printf test' : script
    const exec = api.createExec({
      resolveCwd: async () => {
        cwdChecks++
        return 'D:\\fixture'
      },
      sandboxFor: async () => async (argv, signal) => {
        guards++
        assert(!signal.aborted)
        if (scenario === 'empty-confinement') return {}
        if (scenario === 'cancel-before-launch') ctl.abort()
        return {
          argv: ['mock-guard', ...argv],
          denialSignatures: ['sandbox rejected file'],
          runnerFailureRules: [{ fatalSignatures: ['fatal test runner'] }],
        }
      },
      subprocess: {
        async resolveExecutable(path) {
          if (scenario === 'legacy-ps' && path === shells[0])
            throw Object.assign(new Error('fixture'), { code: 'ENOENT' })
          program = path
          return path
        },
        spawn({ argv, signal }) {
          launches++
          assert(!signal.aborted && argv[0] === 'mock-guard' && argv[1] === program)
          if (scenario === 'bash-startup') {
            assert(bash.includes(program))
            assert.deepEqual(argv.slice(2), ['--noprofile', '--norc', '-c', command])
          } else {
            assert.equal(program, scenario === 'legacy-ps' ? shells[1] : shells[0])
            assert.deepEqual(argv.slice(2, 6), [
              '-NoLogo',
              '-NoProfile',
              '-NonInteractive',
              '-EncodedCommand',
            ])
            const decoded = Buffer.from(argv[6], 'base64').toString('utf16le')
            assert(decoded.includes("LanguageMode -eq 'FullLanguage'") && decoded.endsWith(command))
          }
          const err =
            {
              'sandbox-denial': 'Sandbox rejected file',
              'file-denial': '拒绝访问',
              'runner-failure': 'Fatal test runner',
              'bash-startup': 'could not create signal pipe',
            }[scenario] ?? ''
          async function* stdout() {
            if (scenario === 'cancel-drain') {
              yield Buffer.alloc(96, 65)
              yield Buffer.from('tail')
            } else yield Buffer.from('中文 ✅')
            drained = true
          }
          return {
            stdout: Readable.from(stdout()),
            stderr: Readable.from([Buffer.from(err)]),
            done: Promise.resolve({ exitCode: err ? 1 : 0 }),
            waitForExit: async () => {},
            terminate: assert.fail,
          }
        },
      },
      spill: {
        open: async () => ({
          path: 'fixture-only',
          write: async () => ctl.abort(),
          commit: async () => {
            commits++
          },
          discard: async () => {
            discards++
          },
        }),
      },
    })
    if (scenario === 'cancel-before') ctl.abort()
    const v = await exec(
      { command, ...(scenario === 'bash-startup' ? { shell: 'bash' } : {}), maxOutputBytes: 64 },
      { signal: ctl.signal },
    )
    assert.equal(
      launches,
      Number(!['empty-confinement', 'cancel-before', 'cancel-before-launch'].includes(scenario)),
    )
    assert(!v.shellFallback)
    if (launches) assert(drained)
    const summary = {
      scenario,
      program,
      cwdChecks,
      guards,
      launches,
      drained,
      ok: v.ok,
      code: v.code,
      diagnostic: v.diagnostic?.code,
      suspected: v.suspectedSandboxDenial,
      commits,
      discards,
    }
    if (scenario === 'bash-startup') assert.equal(v.diagnostic?.code, 'WINDOWS_BASH_STARTUP')
    if (scenario === 'file-denial') assert(v.suspectedSandboxDenial)
    const expect = {
      'file-denial': 'EXIT_NONZERO',
      'sandbox-denial': 'EACCES',
      'runner-failure': 'EACCES',
      'empty-confinement': 'EACCES',
      'bash-startup': 'EXIT_NONZERO',
      'cancel-before': 'ABORTED',
      'cancel-before-launch': 'ABORTED',
    }
    if (scenario !== 'cancel-drain') assert.equal(v.code, expect[scenario])
    if (['restricted', 'legacy-ps'].includes(scenario)) assert(v.ok && v.stdout === '中文 ✅')
    cases.push(summary)
  }
  return { sourceHash, bash, shells, cases }
}
const baseline = await check(o.baseline),
  candidate = await check(o.candidate)
assert.deepEqual(candidate.bash, baseline.bash)
assert.deepEqual(candidate.shells, baseline.shells)
for (const [i, t] of candidate.cases.entries()) {
  if (t.scenario === 'cancel-before') assert.equal(t.cwdChecks, 0)
  else if (t.scenario === 'cancel-drain')
    assert(t.code === 'ABORTED' && !t.ok && t.discards === 1 && t.commits === 0)
  else assert.deepEqual(t, baseline.cases[i])
}
await writeFile(
  o.out,
  JSON.stringify(
    { platform: process.platform, simulated: 'win32', realShell: false, baseline, candidate },
    null,
    2,
  ) + '\n',
  { flag: 'wx' },
)
console.log('Windows logic fixtures checked:', candidate.cases.length, 'per version. No real Windows host.')
