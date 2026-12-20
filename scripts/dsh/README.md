# Lite Exec 的 DSH 回归与对照

需要 Node 24 或以上、Git 和 npm。离线安装验收还需要 PATH 中的 pnpm。脚本只在临时目录内创建 profile、会话和合成语料。脚本不读取原 Desktop profile，不连接模型。拉取公开依赖需要网络，测试阶段用本地适配器提供固定调用顺序。只使用可信来源的 CLI、Electron 和插件目录，宿主插件会在进程内执行。

以下命令从已应用补丁的 Lite Exec 根目录执行。保持工作树干净的方式是把基线、依赖和结果放在独立的同级目录。`--out` 指向新的文件或目录，脚本拒绝覆盖已有明细。重新运行时请换一个输出名。

```bash
git worktree add --detach ../lite-base 938d30d51e61bed1514cc3bc7b55c441b0c624d3
mkdir -p ../lite-checks/flash ../lite-checks/out
npm install --ignore-scripts --no-audit --no-fund --prefix ../lite-checks/rc4 @deepseek-ai/dsh@0.3.0-rc.4
npm install --ignore-scripts --no-audit --no-fund --prefix ../lite-checks/min @deepseek-ai/dsh@0.2.2-rc.3
npm pack --ignore-scripts --pack-destination ../lite-checks/flash dsh-flash-presets@0.4.2
tar -xzf ../lite-checks/flash/dsh-flash-presets-0.4.2.tgz -C ../lite-checks/flash
npm test
node scripts/spill-check.mjs
node scripts/dsh/differential.mjs --baseline ../lite-base --out ../lite-checks/out/parity.json
node scripts/dsh/rotation.mjs --out ../lite-checks/out/rotation.json
node --experimental-vm-modules scripts/dsh/windows-contract.mjs --baseline ../lite-base --out ../lite-checks/out/windows-logic.json
npm pack --ignore-scripts --pack-destination ../lite-checks
node scripts/dsh/verify-package.mjs --runtime ../lite-checks/rc4 --archive ../lite-checks/dsh-lite-exec-0.1.7-dev.0.tgz --out ../lite-checks/out/install.json
```

普通 Node 可直接启动 DSH。设置 `--electron` 为可信的本机 Electron 可执行文件时，脚本通过 `ELECTRON_RUN_AS_NODE` 启动同一 CLI，并额外覆盖真实 ASAR。以下 Bash 命令默认使用 Node，设置 `ELECTRON` 可复现 Electron 路径。云端使用 Electron 44.11.5 Linux x64。Windows 从 PowerShell 执行单条 `node` 命令时，把数组展开为相应的参数即可。

```bash
args=()
if [ -n "${ELECTRON:-}" ]; then args+=(--electron "$ELECTRON"); fi
node scripts/dsh/regress.mjs "${args[@]}" --runtime ../lite-checks/min --out ../lite-checks/out/min.json
args+=(--runtime ../lite-checks/rc4)
flash=(--flash ../lite-checks/flash/package)
presets=(--preset standard --preset ptc --preset flash-lean-ptc-v3 --preset flash-lean-ptc-v3-balance)
node scripts/dsh/regress.mjs "${args[@]}" "${flash[@]}" --out ../lite-checks/out/rc4.json
node scripts/dsh/policy.mjs "${args[@]}" "${flash[@]}" --baseline ../lite-base --out ../lite-checks/out/policy.json
node scripts/dsh/reads.mjs "${args[@]}" "${flash[@]}" "${presets[@]}" --baseline ../lite-base --rounds 36 --out ../lite-checks/out/reads
node scripts/dsh/cancel.mjs "${args[@]}" "${flash[@]}" "${presets[@]}" --baseline ../lite-base --rounds 20 --out ../lite-checks/out/cancel
node scripts/dsh/search.mjs "${args[@]}" --baseline ../lite-base --rounds 20 --experiment --out ../lite-checks/out/search
node scripts/dsh/search.mjs "${args[@]}" --baseline ../lite-base --preset ptc --rounds 20 --experiment --out ../lite-checks/out/search-ptc
```

- `--runtime` 指向包含 `node_modules/@deepseek-ai/dsh` 的目录。`--candidate` 可切换到已解包插件。Flash 包独立解压并由 DSH 加载。无需修改版本豁免或权限。
- 仅在有相同且可信的 Safety Gate 插件时添加 `--gate <插件目录>`。会检查包名、`/safety-gate status` 的 active 和 enforce 状态，未启用时不会标记为已验证。内置测试仅在指定合成路径增加拒绝或发起审批并拒绝，不同意任何请求。真正的 Windows Desktop、用户配置、UI 提示仍需在目标环境验证。
- `rotation.mjs` 用两个临时工作区模拟读到一半时文件被轮换。每轮在 8 个槽位上竞争 16 个申请，检查旧内容、取消、关闭、新内容以及超额申请的 `LIMIT`。运行环境的文件系统必须支持已打开文件被删除后继续读取。
- `windows-contract.mjs` 在隔离的 VM 中以 `win32` 条件载入两份 `exec.js`，提供 Windows 路径和模拟进程，断言受限 PowerShell 启动参数、编码、拒绝、Git Bash 诊断和取消行为。全程没有启动 Windows Shell，也没有执行传入的字符串。真实平台验证请在 Windows 上另跑 `npm test` 和 `npm test -- --powershell`。
- `policy.mjs` 对照旧版和候选版在四个预设中对合成路径产生的审批事件，延迟 35 毫秒后拒绝每次测试请求。比较请求顺序、拒绝文案、执行 ID，并检查被拒内容没有返回。
- `regress.mjs` 覆盖逆序完成、相对路径、切换目录、跨会话、权限拒绝、审批事件、只读写入失败、池补位与取消、命令顺序和 spill。刻意延迟只用于制造顺序和取消场景。进程树退出断言依赖 Linux 的 `/proc`。Windows 可另运行 `npm test -- --powershell`。
- `reads.mjs` 使用 32 文件、4,096 条记录、1 个预期缺件，四批宽度为 8、9、8、8。原生臂不加载 Lite。检查工具值和日志中的每一行，模型下一步回执按原 ID 顺序返回。PTC 的日志允许乱序，按子调用 ID 匹配。PTC 只打印紧凑回执，外层验证器另算余额和异常。
- `search.mjs` 可传 `--bucket small`、`--bucket large`、`--bucket spill` 和 `--cap 1`、`--cap 2`、`--cap 4` 选取子集。`--experiment` 只在临时副本测试开放搜索并发，不改交付包。只统计行数与完整输出分开计时。指定 `--preset ptc` 时不可另传 `--cap`。PTC 的 `cap: 10` 记录未覆盖的宿主默认外层上限，子调用看实测 `peak`。rc.4 的原生 PTC 搜索子调用只传完整结构化数组和事件预览，普通调用另有完整结果文件。脚本分别核对全部结构化行和存在的落盘结果。
- `cancel.mjs` 在首个分发 12 毫秒后或首次观察到 Lite 临时文件时取消。原生搜索有自己的取消错误码。PTC 校验已分发子调用与外部 `run_code` 的终态，未启动的子调用可能没有子事件。取消确认包含宿主收尾和会话刷新。
- 原始 JSONL 中 `round=-2` 和 `-1` 为预热，首个会话没有清空系统页缓存。`toolsMs` 为每批工具最早进入到最后完成的跨度之和，PTC 取内层调用。`turnMs` 从建会话计到 `turn/end` 和刷新完成，含适配器和轮询。`verifiedMs` 另含 IPC、释放本次 PTC 进程和外部核验。p50、p95 取最近秩。宿主 CPU 不含后代，RSS 和文件描述符为每约 10 毫秒采样的宿主加后代，可能漏掉短时峰值。无法读取的进程描述符会记在 `restricted`。宿主退出后再核对已观察到的存活进程。

### 扩展版本检查

如要复测两个端点之间已发布的 RC，可以单独执行以下 Bash 循环。旧版本不加载 Flash 插件，保留默认并发上限。选用 Node 时跳过 ASAR 检查。每个版本单独安装，建议先检查磁盘空间。

```bash
engine=()
if [ -n "${ELECTRON:-}" ]; then engine+=(--electron "$ELECTRON"); fi
for version in 0.2.2-rc.4 0.2.2-rc.5 0.3.0-rc.1 0.3.0-rc.2 0.3.0-rc.3; do
  npm install --ignore-scripts --no-audit --no-fund --prefix "../lite-checks/$version" "@deepseek-ai/dsh@$version"
  node scripts/dsh/regress.mjs "${engine[@]}" --runtime "../lite-checks/$version" --cap 10 --out "../lite-checks/out/$version.json"
done
```
