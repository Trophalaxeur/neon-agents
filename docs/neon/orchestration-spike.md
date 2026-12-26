# Orchestration spike: story graph under the homemade lifecycle

Milestone 0b gate for the "mix" orchestration: a homemade lot lifecycle (Marcel) plus LangGraph.js compute graphs.
The graphs compute; Marcel records, acts and waits. This spike runs the `story` graph in simulation, with scripted
ports, and kills the controller in the middle of the checks.

## Verdict

The mix holds. Both open questions are answered by tests, and the observed behaviour is the one Neon needs:
after a crash or a failed branch, only the unfinished work runs again. One choice remains for the maintainer: the
checkpoint saver (see "Dependency cost").

## What was built

| Piece | File | Role |
|---|---|---|
| Story graph | `runner/src/graphs/story.ts` | `dev → [checks ∥ qa] → synthesis → dev` (at most `fixCycles` corrections) → typed outcome `candidate \| needs_input \| blocked`. No `interrupt()`, no GitHub write. |
| Lifecycle | `runner/src/graphs/lifecycle.ts` | One story attempt = one graph thread (attempt id = thread id). Records the outcome once, in the same SQLite transaction as the run transition and its outbox effect (`push`, `question-Q<n>` or `blocked`). `recover()` resumes every open attempt after a restart. |
| Checkpoint saver | `runner/src/graphs/checkpointer.ts` | Port of the official SQLite saver to `node:sqlite` (MIT, about 200 lines). |
| Scripted ports | `runner/test/story-script.ts` | Dev, checks and QA outcomes per cycle and SHA; every call logged to a file that survives a `SIGKILL`. |
| Crash harness | `runner/test/fixtures/story-child.ts` | A controller stand-in that the test kills with `SIGKILL`, then restarts. |

Pinned versions: `@langchain/langgraph` 1.8.1, `@langchain/core` 1.5.6, `@langchain/langgraph-checkpoint` 1.2.3.
Graph invocations use `durability: "sync"`: the checkpoint is written before the next step starts.

## Answers

| Question | Observed behaviour | Test (`runner/test/story.test.ts`) |
|---|---|---|
| Resuming an unfinished thread after a crash | `invoke(null)` on the same thread resumes from the last checkpoint. Controller killed with `SIGKILL` while lint and QA had finished and the tests were running: on restart only the tests ran again. Dev, lint and QA were not replayed, and their results were kept. | `P10: a controller killed while checks run …` |
| What re-runs when one parallel branch fails | Once its retries are exhausted, the failing branch makes `invoke` reject. Its siblings' results are kept as pending writes. A resume re-runs only the failed branch. | `a failing branch keeps its siblings results …` |
| Crash windows at the boundary | Before the first checkpoint: the thread is `absent` and `recover()` starts it from the brief. After the graph ends but before recording: the thread is `finished`, so its stored outcome is returned without running any node. After recording: the attempt is closed and `recover()` does nothing. | `an attempt opened before the first checkpoint …`, `the lifecycle records an outcome once …` |
| Exactly once at the handoff | One push effect, one verified SHA and one closed attempt, even across two restarts. | P10 (second restart: no call, no effect) |
| Real parallelism | Lint, tests and QA wait on a shared barrier. A sequential run would time out. | `checks and QA run in parallel …` |
| Correction loop | A red blocking check sends its log to dev. The new SHA is fully re-checked. After `fixCycles` corrections the story is `blocked`. Non-blocking checks and QA concerns never trigger a correction. | three tests |

Full suite: 38 tests pass (27 from the POC + 11 new); the story tests passed 5 runs out of 5.

## Dependency cost

- 22 more packages; `node_modules` grows from 62 MB to 131 MB. `@langchain/core` pulls `js-tiktoken` (22 MB) and
  `langsmith` (9 MB), which Neon does not use.
- The official saver (`@langchain/langgraph-checkpoint-sqlite`) depends on `better-sqlite3`, a native module.
  npm 12 blocks its install script (`prebuild-install`, which downloads a binary from GitHub, or else `node-gyp`)
  until the script is approved in `package.json`.
- The spike therefore uses a `node:sqlite` port. Neon already uses `node:sqlite`, and the port needs no native code and
  no install script. LangGraph's own validation suite (`@langchain/langgraph-checkpoint-validation` 1.2.1, run
  outside the repository) passes 716 of 720 cases. The 4 failures are expected:
  - 3 cover migrating checkpoints older than format v4, which the port deliberately leaves out because Neon starts
    from an empty database.
  - 1 checks that only changed channels are stored, a test LangGraph skips for its own SQLite saver.
- Telemetry: `@langchain/core` ships the LangSmith client. Tracing only starts when `LANGSMITH_TRACING` is set.
  The controller unit must not set it, and Neon holds no LangSmith key.

Choice for the maintainer:
- keep the port (about 200 lines to maintain, checked against the validation suite on each LangGraph bump);
- or approve `better-sqlite3`'s install script and use the official saver (a second SQLite library, native code, a
  binary download at build time on the VM).

## Not covered here

- Real ports: dev through the worker (`start`/`status`, then the publication boundary in `candidate.ts`) and each
  check in its own no-network container. The graph only sees the port interface.
- Worker slots per kind (write, read, check): Milestone 2. The POC still allows one open attempt at a time, and a
  story thread holds that slot.
- Wiring into `Controller.tick()`: the graph runs in the background, and the tick polls for its outcome.
- Graph version across deployments: threads are drained before a deploy, so a resume across versions is not
  needed. A test should assert that the deploy waits for open threads.
