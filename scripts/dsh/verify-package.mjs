// Install a local candidate in a disposable profile through the real DSH CLI.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, dirname, delimiter } from 'node:path'
import { promisify } from 'node:util'
import { launch } from './host.mjs'
import { options, sha, verifyEnvelope } from './common.mjs'
const o = options({ archive: { type: 'string' } })
assert(o.archive)
const cli = resolve(o.runtime, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const archive = resolve(o.archive)
const home = await mkdtemp(join(tmpdir(), 'lite-package-'))
const profile = 'lite-package-check'
const dsh = join(home, 'dsh')
const dir = join(dsh, 'profiles', profile)
const env = {
  HOME: home,
  USERPROFILE: home,
  DSH_HOME: dsh,
  DSH_PERMISSION_MODE: 'read-only',
  DSH_TELEMETRY_DISABLED: '1',
  TMPDIR: home,
  TEMP: home,
  TMP: home,
  APPDATA: home,
  LOCALAPPDATA: home,
  NO_COLOR: '1',
  CI: '1',
  PATH: [dirname(process.execPath), process.env.PATH].join(delimiter),
}
for (const k of ['SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT', 'ProgramFiles', 'ProgramW6432'])
  if (process.env[k]) env[k] = process.env[k]
try {
  const pkg = JSON.parse(await readFile(resolve(o.candidate, 'package.json'), 'utf8'))
  const args = [
    cli,
    'plugin',
    '--profile',
    profile,
    'add',
    pkg.name + '@file:' + archive,
    '--ignore-scripts',
    '--offline',
  ]
  await promisify(execFile)(process.execPath, args, { env, cwd: home, timeout: 120000, windowsHide: true })
  const manifest = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
  assert(manifest.dsh.profile.bundles.includes(pkg.name), 'package was not activated')
  assert(manifest.dependencies[pkg.name].startsWith('file:'))
  const installed = await realpath(join(dir, 'node_modules', pkg.name))
  const metadata = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8'))
  assert.equal(metadata.version, pkg.version)
  assert.equal(metadata.name, pkg.name)
  const files = {}
  for (const f of ['cordis.patch.yml', ...(await readdir(join(installed, 'lib'))).map((s) => 'lib/' + s)]) {
    const bytes = await readFile(join(installed, f))
    assert(bytes.equals(await readFile(resolve(o.candidate, f))), f)
    files[f] = sha(bytes)
  }
  const report = {
    name: pkg.name,
    version: pkg.version,
    archiveSha256: sha(await readFile(archive)),
    files,
    activated: true,
    offline: true,
    ignoreScripts: true,
    checks: [],
  }
  const cwd = join(home, 'check')
  await mkdir(cwd)
  await writeFile(join(cwd, 'message.txt'), 'verified\n')
  const h = await launch({ ...o, plugin: installed, mode: 'read-only' })
  try {
    report.host = { dsh: h.version, ...h.info }
    for (const preset of ['standard', 'ptc']) {
      const call =
        preset === 'standard'
          ? { id: 'r', name: 'lite_read', args: { path: 'message.txt' } }
          : {
              id: 'ptc',
              name: 'run_code',
              args: {
                description: 'Read synthetic installed-package fixture',
                code: 'console.log((await tools.lite_read({path:"message.txt"})).content.trim())',
              },
            }
      const batches = [[call]]
      const r = await h.run({ cwd, preset, batches })
      verifyEnvelope(r, batches)
      assert(!r.rows[0].error)
      assert.equal(
        preset === 'standard' ? JSON.parse(r.rows[0].text).content.trim() : r.rows[0].text.trim(),
        'verified',
      )
      report.checks.push({
        preset,
        permission: r.permission,
        gate: r.gate,
        sessionId: r.sessionId,
        verified: true,
      })
    }
  } finally {
    report.exit = await h.close()
  }
  await writeFile(o.out, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
  console.log('Installed, activated and read through both paths:', pkg.name, pkg.version)
} finally {
  await rm(home, { recursive: true, force: true, maxRetries: 3 })
}
