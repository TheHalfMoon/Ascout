# Ascout Task Sandbox (`--sandbox`) Qualification Matrix

Ascout provides **Tier T1 OS-enforced task sandboxing** (`ascout check --sandbox` and `ascout test --sandbox`). This document separates **OS-enforced containment**, **application-level restrictions**, **observed native execution results**, and **unqualified capabilities / residual risks** in accordance with Constitution Amendment A09.

---

## 1. Boundary Classification

| Layer | Enforced By | Guarantee Scope |
|---|---|---|
| **OS-Enforced Containment** | Kernel / OS primitives (`bwrap` mount/net/pid/ipc/uts namespaces on Linux; `sandbox-exec` Seatbelt profile on macOS; `AppContainer` SID + Job Object `KILL_ON_JOB_CLOSE` + zero-network capabilities on Windows) | Blocks child & descendant processes from reading/writing unauthorized host paths, `.git/`, `.ascout/` outside declared result directories (Linux `bwrap` isolates `.ascout/` via ephemeral `--tmpfs` hiding host evidence and discarding writes at exit; macOS `sandbox-exec` and Windows AppContainer deny `.ascout/` writes directly), and outbound/loopback sockets (`network: "none"`). Terminates process tree on timeout/close (Linux PID namespace & Windows Job Object). |
| **Application-Level Restrictions** | Ascout host process (`src/check.ts`, `src/assurance/containment/*`) | Fails closed on unsupported VCS states (`.git` worktree file, `.gitmodules`, `.git/config` `[include]`, symlink/junction under `.git`), Windows hard links, restricted Node paths, missing/non-regular cleanup ledgers, and planted symlinks/junctions inside `.ascout/runs/<id>/raw/...` (`sandboxResultLink`) before reading task output. Strips host environment variables via `allowlistedTaskEnvironmentV1` (+ launcher allowlist on Windows) unless explicitly listed with `--pass-env`. Never falls back to unsandboxed execution on setup refusal (`exit 2`). |
| **Observed Native Behavior** | Automated suite in `tests/check-sandbox-native.test.ts`, `tests/containment-windows-task-sandbox.test.ts`, and `tests/sandbox-qualification-matrix.test.ts` | Verified in CI on `ubuntu-24.04` (`ASCOUT_REQUIRE_LINUX_SANDBOX=1`), `macos-15` (`ASCOUT_REQUIRE_MACOS_SANDBOX=1`), and `windows-2025` (`ASCOUT_REQUIRE_WINDOWS_SANDBOX=1`). On locked-down local Windows hosts where PowerShell / Program Files ACL modification is disallowed by host policy, AppContainer self-test refuses safely (`exit 2`, zero task instructions executed). |
| **Unqualified / Residual Capabilities** | — | No CPU, disk quota, or memory cgroup/rlimit caps (beyond task wall-clock `timeoutMs`); repository working files outside `.git`/`.ascout` remain writable to the build/test task; on macOS (`sandbox-exec`, deprecated by Apple) there is no PID namespace so detached descendants remain confined but survive parent exit until timeout/kill; on Windows AppContainer, Node processes spawned with piped stdio can hang (tasks must avoid piped grandchildren), system read-only runtime directories (`Windows`, `Program Files`) remain readable, and `fs.realpathSync` inside AppContainer cannot traverse restricted parents; no external human audit or FIPS/CC certification. |

---

## 2. Twelve-Property Qualification Matrix

| # | Property | Linux (`bwrap`, `ubuntu-24.04`) | macOS (`sandbox-exec`, `macos-15`) | Windows (`AppContainer`, `windows-2025`) | Enforcement Class |
|---|---|---|---|---|---|
| 1 | Outside-workspace file read blocked | Denied (`ENOENT`) | Denied (`EPERM`) | Denied (`EPERM`) | OS-Enforced |
| 2 | Unauthorized writes blocked (outside, `.git/config`, `.ascout/` outside raw task dir) | Outside/`.git/config` denied (`EROFS`/`EPERM`); host `.ascout/` hidden under ephemeral `--tmpfs` (writes discarded at exit) | Denied (`EPERM`) | Denied (`EPERM`; result dir ACL revoked in `afterTask`) | OS-Enforced + App-Revoked |
| 3 | Loopback (`127.0.0.1`) & network blocked under `network: "none"` | Denied (isolated net ns) | Denied (Seatbelt `(deny network*)`) | Denied (`AppContainer` zero network capabilities) | OS-Enforced |
| 4 | Child & grandchild process containment | Confined (`pid`/mount/net ns) | Confined (`sandbox-exec` inherited) | Confined (`AppContainer` token + Job Object; avoid piped stdio) | OS-Enforced |
| 5 | Environment-variable isolation & `--pass-env` | Host secrets stripped; named vars only | Host secrets stripped; named vars only | Host secrets stripped twice (host + `run-task.ps1` allowlist) | Application-Enforced |
| 6 | Credential inheritance & host credential file isolation | Unreadable (`ENOENT`) | Unreadable (`EPERM`) | Unreadable (`EPERM`) | OS-Enforced |
| 7 | Symlinks & Windows reparse points (raw link refusal + workspace junction containment) | Planted raw symlink fails closed (`exit 2`); `.git` links refused | Planted raw symlink fails closed (`exit 2`); `.git` links refused | Planted raw junction fails closed (`exit 2`); `ReparsePoint` skipped from ACLs (`EPERM`); `.git` & hard links refused | Application + OS-Enforced |
| 8 | Process termination & descendant cleanup | Reaped with PID namespace | Task process group killed; Seatbelt stays on descendants | Job Object `KILL_ON_JOB_CLOSE` terminates entire tree | OS-Enforced |
| 9 | Timeout enforcement (`timeoutMs` / `budgetMs`) | Timed-out process tree stopped; receipt records `task_timeout` (live) | Timed-out process group stopped; receipt records `task_timeout` (live) | Job Object tree kill + timeout tested separately (`containment-windows-task-sandbox` + `check-task-tree-lifetime`; combined live CI timeout omitted for 45m runner budget) | Application + OS-Enforced |
| 10 | Crash cleanup | Private tmpdir cleaned in `dispose()` | Ephemeral temp `.sb` profile deleted in `dispose()` | Live `dispose()` ledger cleanup in `containment-windows-task-sandbox`; stale `.ascout/pending-acl-cleanup.json` replay verified in mocked-`deps` unit tests | Application + OS ACL Cleanup |
| 11 | Concurrent workloads | Same repo fails closed on `.ascout/run.lock`; separate repos run in parallel | Same repo fails closed on `.ascout/run.lock`; separate repos run in parallel | Same repo fails closed on `.ascout/run.lock`; separate repos isolate per-run `SID` + temp dirs | Application + OS Isolation |
| 12 | Unsupported platforms & fail-closed repo states | Refuses non-Linux/macOS/Windows (`exit 2`, 0 task execution) | Refuses `.git` worktree/`.gitmodules`/`[include]`/`.git/hooks` links | Also refuses hard-linked repo files & restricted `Program Files` ACL hosts (`exit 2`, 0 task execution) | Application-Enforced |

---

## 3. Honest Verification Status

- Cross-platform verification is enforced on GitHub Actions CI (`project / ubuntu-24.04`, `project / macos-15`, `project / windows-2025` with `ASCOUT_REQUIRE_*_SANDBOX=1`).
- **Linux (`ubuntu-24.04`) & macOS (`macos-15`):** `tests/sandbox-qualification-matrix.test.ts` (together with `tests/check-sandbox-native.test.ts`) executes all 12 properties natively under `bwrap` and `sandbox-exec`.
- **Windows (`windows-2025`):** `tests/containment-windows-task-sandbox.test.ts` and `tests/check-sandbox-native.test.ts` execute 8 live `AppContainer` runs qualifying Properties 1–8 (including NTFS junctions, hard-link refusal, `--pass-env`, Job Object termination, and live `dispose()` ledger cleanup) on CI with `ASCOUT_REQUIRE_WINDOWS_SANDBOX=1`. Windows Property 9 (`timeoutMs`) is qualified via Job Object termination in `tests/containment-windows-task-sandbox.test.ts` plus non-sandboxed `tests/check-task-tree-lifetime.integration.test.ts`, and Property 10 stale crash-ledger replay (`.ascout/pending-acl-cleanup.json`) is qualified via mocked-`deps` unit tests (`tests/containment-windows-task-sandbox.test.ts:335-393`). Because AppContainer blocks `FSCTL_SET_REPARSE_POINT` inside the sandboxed task and additional live containers exceed the 45-minute runner budget, `tests/sandbox-qualification-matrix.test.ts` qualifies Windows Property 7 (`sandboxResultLink` raw junction refusal), Property 11 (`.ascout/run.lock` concurrency), and Property 12 (fail-closed platform/VCS refusal) locally and on CI.
- On locked-down local Windows workstations where `Program Files` ACL / PowerShell AppContainer policy refuses container creation, `tests/check-sandbox-native.test.ts` verifies **fail-closed refusal (`exit 2`, nothing ran)** while `tests/sandbox-qualification-matrix.test.ts` still verifies Properties 7, 11, and 12 locally.
