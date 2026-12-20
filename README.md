# DSH Lite Exec

Four tools for DeepSeek Harness. The bundle registers all four tools by default.

[中文使用说明](README.zh.md)

## Installing the local candidate

Quit Desktop and run the following commands from the directory containing the candidate archive. From a source checkout, run `npm pack` there first. The CLI may need network access to resolve other Desktop dependencies.

```powershell
$archive = (Resolve-Path -LiteralPath './dsh-lite-exec-0.1.7-dev.0.tgz').Path
dsh plugin --profile desktop add "dsh-lite-exec@file:$archive" --ignore-scripts
```

Keep the archive at that path because the profile records it as a file dependency.

Requires Node 24 or later. The declared DSH range is `>=0.2.2-rc.3 <1.0.0`. Original host checks covered `0.2.2-rc.3`, `0.2.2-rc.5` and `0.3.0-rc.2`. This candidate was checked on Linux with the DSH `0.3.0-rc.4` CLI and Electron. Windows Desktop needs a separate check.

Reopen Desktop and start a new session. In a PTC session, use `run_code` to run the following check. A registered tool returns `exists: true` and `isDir: true` for the current directory.

```js
console.log(await tools.lite_stat({ path: "." }))
```

If the tool is missing after an upgrade, check whether the plugin is disabled in Desktop or whether the profile's `cordis.patch.yml` contains an old `config.enabled: false` or `config.tools: []` override. Lite Exec logs the reason when either config value disables registration.

## Scheduling, cancellation and count-only searches

This archive is an unpublished local candidate. Keep the previous package and back up the target profile's `package.json`, `pnpm-lock.yaml` and `cordis.patch.yml` before installing. Retain your existing permissions, Safety Gate and tool switches.

DSH may overlap independent `lite_read` and `lite_stat` calls. Direct batches and PTC use separate host limits. Commands and searches remain exclusive, including count-only searches. Await a write or command and check its result before issuing dependent reads. Separate sessions and external writes have no shared order or snapshot guarantee.

In a PTC session in the plugin source directory, try this with `run_code`.

```js
const [meta, page] = await Promise.all([
  tools.lite_stat({ path: "README.md" }),
  tools.lite_read({ path: "README.zh.md", limitBytes: 4096 })
])
const hits = await tools.lite_grep({
  path: "lib", pattern: "signal", include: "*.js", countOnly: true
})
if (meta.ok && page.ok && hits.ok && hits.complete) {
  console.log({ size: meta.size, bytes: page.bytes, matchingLines: hits.matchCount })
}
```

With `countOnly: true`, `lite_grep` counts each matching line once and keeps the original filters, decoding, scan limits and `skipped` diagnostics. It returns `matches: []` and `fullResultPath: null` without requesting spill storage. Positive counts imply `truncated: true` because the preview is omitted. Check `complete` for scan completion. Omitting this option or passing `false` keeps the original output.

Cancellation is checked around reads, scans and publication. In-flight filesystem operations may need to finish first. Once the final rename starts it cannot reliably be revoked. Command side effects cannot be rolled back. DSH may mark queued calls as `ABORTED_BEFORE_DISPATCH`.

| Tool | When to use it |
| --- | --- |
| `lite_exec` | Run a command with a bounded preview. Successful stdout shows its beginning, failed or timed-out stdout shows its tail. Stderr shows up to 20 trailing lines. |
| `lite_read` | Read large text files by byte offset, inspect spill files and Electron ASAR entries, decode UTF-16 or GBK/CP936, or inspect binary bytes in hex. |
| `lite_grep` | Search literal text by line. Pass a glob or up to 32 globs in `include` and use `ignoreCase: true` for case-insensitive matching. Overflow results use JSONL. Use `countOnly: true` for just the line count. |
| `lite_stat` | Check whether a path exists and inspect its size and modification time, including the physical size of an ASAR container. |

For lossless pagination of unchanged, well-formed text in a known UTF-8 or UTF-16 encoding, start at zero and use `nextOffsetBytes`, not `offsetBytes + bytes`. Supply the known encoding or let its BOM select it. `bytes` counts raw window bytes, even when a final character is incomplete. If `minimumNextLimitBytes` is returned, retry at the indicated offset with at least that window size. A `null` cursor means EOF or no safe text cursor (GBK/CP936 and binary data have none).

If the file encoding is unknown, leave `encoding` on `auto` for each call. The returned `encoding` describes this window, not necessarily the file: `encodingSource` is `explicit`, `bom`, or `heuristic` (or `null` for a binary preview). For example, an ASCII-only first page does not distinguish UTF-8 from GBK. Auto detection is best effort. If the file ends before the expected window, `FILE_CHANGED` returns no page or cursor: restart at zero after the file stops changing. Separate calls are not a file snapshot.

In recognizable text, `lite_grep` counts malformed lines in `skipped.undecodableLines` and continues searching. It searches the final line even without a trailing newline. Unmarked GBK/CP936 logs with malformed lines can be classified as binary and skipped.

Use the Desktop plugin switch to disable Lite Exec. The profile's `cordis.patch.yml` can also configure the `dsh-lite-exec` entry:

```yaml
- id: dsh-lite-exec
  config:
    tools: [lite_exec, lite_read]
```

Omit `tools` for all four, or use `[]` for none. An explicit `enabled: false` under `config` still disables all four. For a portable Bash installation, set `bashPath` to its absolute executable path in the same config. Restricted Windows sessions default to PowerShell. Explicit Git Bash can fail to initialize in the Windows sandbox (`WINDOWS_BASH_STARTUP`). Rewrite the command for PowerShell if needed. Lite Exec never replays a failed Bash command in another shell. Full-access Windows sessions prefer Git Bash. Shell commands use the current DSH session's permissions.

The default preview budget is 16 KiB. A spill holds up to 16 MiB. Each storage location retains at most eight results and reuses the oldest completed slot when full. Read-only sessions return the preview. Workspace-write sessions save spills under `.dsh-lite-exec/spill` in the workspace. To hide spills from `git status`, add `/.dsh-lite-exec/` to the repository's `.git/info/exclude`. On Windows, workspace path and symlink guards run on every spill while DACL verification is cached for up to 30 seconds per directory identity (and rechecked immediately if a directory is created or replaced).

Run `npm test` from a source checkout or the extracted package. On Windows, `npm test -- --powershell` exercises the explicit PowerShell route. Run `node scripts/spill-check.mjs` to verify physical spills and permission checks.

See `scripts/dsh/README.md` in the source tree for isolated direct, PTC, cancellation and benchmark runs. This integration suite is excluded from the package.
