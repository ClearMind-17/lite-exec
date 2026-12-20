// Best-effort sampling. Short-lived processes can start and exit between observations.
import { existsSync, readFileSync, readdirSync, readlinkSync } from 'node:fs'
import { join, sep } from 'node:path'
const linux = process.platform === 'linux'
function sample(pid, seen) {
  const data = { rssKiB: 0, fds: 0, children: 0, restricted: 0 }
  if (!linux) return data
  const byParent = new Map()
  // Some cloud kernels omit task/<tid>/children. Group processes by parent ID.
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue
    try {
      const raw = readFileSync('/proc/' + entry + '/stat', 'utf8')
      const ppid = Number(raw.slice(raw.lastIndexOf(')') + 4).split(' ', 1)[0])
      if (!byParent.has(ppid)) byParent.set(ppid, [])
      byParent.get(ppid).push(Number(entry))
    } catch (e) {
      if (!['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(e.code)) throw e
    }
  }
  const queue = [pid]
  while (queue.length) {
    const p = queue.pop(),
      base = '/proc/' + p
    try {
      const status = readFileSync(base + '/status', 'utf8'),
        rss = /^VmRSS:\s*(\d+)/m.exec(status)
      if (!rss) continue
      data.rssKiB += Number(rss[1])
      if (p !== pid) data.children++
      seen.add(p)
      queue.push(...(byParent.get(p) ?? []))
      data.fds += readdirSync(base + '/fd').length
    } catch (e) {
      if (['EACCES', 'EPERM'].includes(e.code)) data.restricted++
      else if (!['ENOENT', 'ESRCH'].includes(e.code)) throw e
    }
  }
  return data
}
export function live(pid) {
  if (!linux) return undefined
  try {
    return !/^State:\s*Z/m.test(readFileSync('/proc/' + pid + '/status', 'utf8'))
  } catch (e) {
    if (['ENOENT', 'ESRCH'].includes(e.code)) return false
    throw e
  }
}
export function openInputs(pid, cwd) {
  if (!linux) return null
  const fd = '/proc/' + pid + '/fd'
  let open = 0
  for (const item of readdirSync(fd)) {
    try {
      const target = readlinkSync(join(fd, item))
      if (
        target.startsWith(cwd + sep) &&
        (target.includes('dense.txt') || target.includes('.pending-') || target.includes('.claim-'))
      )
        open++
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
    }
  }
  return open
}
export function slots(cwd) {
  const dir = join(cwd, '.dsh-lite-exec', 'spill')
  const state = { pending: 0, done: 0, claims: 0, slots: 0 }
  if (!existsSync(dir)) return state
  try {
    for (const item of readdirSync(dir)) {
      if (item.startsWith('.claim-')) state.claims++
      if (!item.startsWith('slot-')) continue
      state.slots++
      for (const child of readdirSync(join(dir, item))) {
        if (child.includes('.pending-')) state.pending++
        if (child.endsWith('.done.log')) state.done++
      }
    }
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
  }
  return state
}
export function watch(host, cwd) {
  const seen = new Set(),
    start = sample(host.pid, seen)
  const peak = { ...start, slots: 0, pending: 0 }
  let observations = 0
  function observe() {
    const now = sample(host.pid, seen)
    if (cwd) Object.assign(now, slots(cwd))
    observations++
    for (const key of Object.keys(peak)) peak[key] = Math.max(peak[key], now[key] ?? 0)
  }
  const timer = setInterval(observe, 10)
  return () => {
    clearInterval(timer)
    observe()
    return { linux, observations, start, peak, end: sample(host.pid, seen), seen: [...seen] }
  }
}
