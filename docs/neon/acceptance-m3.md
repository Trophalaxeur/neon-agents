# Milestone 3 acceptance — executing an approved lot

Date: 2026-12-22. Runner built on the VM from neon-agents `feat/neon-lot-execute` (PR #30); deployment from
gallium-homelab `feat/neon-m3-execute` (PR #63). Modes: sim, then hybrid (simulated GitHub, real Codex 0.179.0 on
ChatGPT Pro). Status: **accepted in simulated and hybrid modes**, after one fix made during the acceptance.

| Commit | Used for |
|---|---|
| `5fac7b9` | sim runs (issues 1 and 2); hybrid runs on issue 3, issue 4 `v1` and issue 5 until its merge conflict |
| `0d07d46` | hybrid, with the fix: issue 5 from `/neon resume`, issue 4 `v2` |

The poll interval was 10 s during the acceptance; the VM is back to 45 s.

## Deployment and migration

| Item | Observed |
|---|---|
| State copy | `/var/lib/neon/control/before-schema-4/state.sqlite`, taken with the controller stopped: schema 3, `integrity_check` ok |
| Migration | schema 3 to 4 in place at the first start; `integrity_check` ok, `foreign_key_check` empty; 12 runs, 161 events, 33 attempts and 5 lots kept |
| Simulated repository | `/var/lib/neon/sim-shelf-m3`, project 4244, seed `shelf` with real checks (`lint`, `test`) and one real bug |
| Write paths | contract and operator: `src/`, `test/`, `docs/` |

## Containers (Podman)

`podman inspect` on every container that appeared, in sim and in hybrid:

| Kind | Network | Root filesystem | Memory | Mounts |
|---|---|---|---|---|
| `check` | none | read-only | 1 GiB | the candidate archive, read-only; no provider session |
| `read` (triage, planner, QA, proportionality) | slirp4netns | read-only | 2 GiB | checkout read-only, `/out`, `/auth`, the request |
| `write` (dev) | slirp4netns | read-only | 2 GiB | checkout read-write, its `.git` read-only, `/auth`, the request |

A dev container and a read container of two different lots ran at the same time in hybrid. No container is left at rest.

## Simulated runs

| Issue | What was played | Observed |
|---|---|---|
| 1 | `/neon execute` by an unknown user | refused (`maintainer-id`), no effect |
| 1 | a criterion of US1 edited, then `/neon execute lot-pilote@v1` | refused (`lot-unchanged`), `v2` proposed; `v2` approved, the same command again refused (`one-admission`) |
| 1 | controller killed (`SIGKILL`) while both checks of the base ran | restarted by systemd; same run and same thread; the two interrupted checks ran again; one pull request |
| 1 | US1 merged by the maintainer, then `/neon calibration off` | US2 (one red check, corrected on the second turn) merged by Neon |
| 1 | US3 too large twice for the proportionality review | `D1` asked, merge held (`decision-pending`), merged by Neon after `keep`; lot done |
| 2 | dev never fixes a red test | 3 dev turns, run blocked with the reason, nothing pushed; the same after `/neon resume` |

## Hybrid runs (real Codex)

| Issue | Request | Outcome |
|---|---|---|
| 3 | "`shelf list` crashes on an empty file" | triage `fix`, no issue created; one-line fix and its regression test in 15 s; merged by the maintainer |
| 4 `v1` | yearly statistics command | one story; the integration branch moved during its review: updated, checked again, pushed with a lease; merged by Neon |
| 5 | an export whose format must be asked | `Q1` during the preparation; asked again by dev as `Q2` (bug below), answered while the controller was stopped; merge conflict with issue 4, run blocked |
| 5 | `/neon resume` | new run on the new base, same branch and same pull request #17, merged by Neon |
| 4 `v2` | remove a book, after the fix | `Q1` during the preparation, not asked again by dev; merged by Neon |

After the last merge, the project checks pass on the head of `neon/integration` (13 tests). `main` still has its single
seed commit, and each journal commit touches only `.neon/journal/`.

Codex usage per story (model `gpt-6.3-astra`, thread totals):

| Story | Triage (low) | Dev (medium) | QA (high) |
|---|---|---|---|
| issue 3 | 33 k tokens, 32 s | 36 k, 15 s | 36 k, 16 s |
| issue 4 `v1` | 34 k, 16 s | 120 k, 46 s | 50 k, 21 s |
| issue 5, first run | 22 k + 34 k, 26 s | 11 k (question) + 122 k, 57 s | 49 k, 16 s |
| issue 5, resumed | — | 110 k, 67 s | 38 k, 16 s |
| issue 4 `v2` | 45 k + 34 k, 48 s | 84 k, 56 s | 40 k, 16 s |

Most of the input tokens are cached. QA gave three `pass` and two `concerns`. One was useful: the export command itself
had no test. The other asked for a test that an option is rejected.

## Sentinels

`NEON_SENTINEL_VM_M3`, `_FIX`, `_STATS`, `_REMOVE` and `owner@example.org` were placed in the steering issues. They are
absent from the JSON and HTML traces of the 16 runs, from Neon's comments and pull requests, and from the created
story issues.

## Issues found on the VM and fixed

- An answer given while the lot was prepared did not reach the stories: with real Codex, dev asked the same question
  again. Every turn now gets all the answers given since the request started, also after a new version of the lot
  (scenario `m3-answers-carry-over`, which fails without the fix).
- Each controller crash sent a failure alert, while the guide promises one after five. `RestartMode=direct` in the unit
  gives one alert when the restarts are exhausted; checked with throwaway units on the VM, not by crashing the
  controller five times.
- The local crash test P10 could kill the process before a finished check was stored: 11 failures in 96 runs under
  load, 0 after. Only the test was wrong.

## Evidence kinds

- On the VM: everything above (controller journal, state, `neon trace`, `neon sim show`, `podman inspect`).
- In the local suite only (134 tests): a red integration branch and its breaker (P12), a path outside the boundary and
  an injected instruction (P8c), lost answers around a merge, a pull request changed or closed by someone else, an
  unchecked 👤 item, pause and resume.
- Not proven anywhere yet: the same flow on the real GitHub (M4).
