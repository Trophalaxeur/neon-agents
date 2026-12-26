# Milestone 2 acceptance — project registration, triage, lot preparation

Date: 2026-12-22. Runner built on the VM from neon-agents `feat/neon-lot-prepare` (PR #29); deployment from
gallium-homelab `feat/neon-m2-lots` (PR #62). Modes: sim, then hybrid (simulated GitHub, real Codex 0.179.0 on
ChatGPT Pro). Status: **accepted in simulated and hybrid modes**, after four fixes made during the acceptance.

The commit changed as the fixes landed; each run below names the one it ran on.

| Commit | Used for |
|---|---|
| `edbc522` | sim runs (issues 1 and 2), hybrid triage (issues 3 and 4) |
| `e338426` | first hybrid planning (issue 11) |
| `faae87b` | bounded hybrid planning with a lost acknowledgement (issue 12) |

## Deployment and migration

| Item | Observed |
|---|---|
| State copy | `/var/lib/neon/control/before-schema-3/state.sqlite`, taken with the controller stopped: schema 2, `integrity_check` ok |
| Migration | schema 2 to 3 in place at the first start; `integrity_check` ok, `foreign_key_check` empty; the 6 runs of M0 and M1 and their 23 events kept |
| Simulated repository | `/var/lib/neon/sim-shelf`, project 4243, seed `shelf` (contract v2, project planner role); the M0/M1 repository is untouched |
| Steering issues | 1 `lot-pilote`, 2 `lot-overbuilt`, 3 `lot-hybrid`, 4 `lot-hybrid-fix`, 11 `lot-hybrid-plan`, 12 `lot-hybrid-first` |

## Read-only worker attempts (Podman)

`podman inspect` on the running containers, in sim and in hybrid: label `io.neon.kind=read`, read-only root filesystem,
`/workspace` read-only, `/out` writable, request file read-only. Two runs started in the same tick shared the single
read slot: the second container was created after the first was removed. Real Codex turns completed under the `readOnly` sandbox policy.

## Runs

| Issue | Mode | Outcome |
|---|---|---|
| 1 | sim | triage, planner, 9 gates allowed, 3 issues created (#5 to #7), preview, `waiting_approval` |
| 2 (`neon-sim: overbuilt`) | sim | proportionality `simplify`, one planner revision, second plan accepted, 3 issues (#8 to #10) |
| 3 | hybrid | triage route `story` in 15 s: the specification defines one command, so one story. One-item lot, no issue created |
| 4 | hybrid | triage route `fix` in 27 s, citing `src/shelf.ts`. One-item lot, no issue created |
| 11 | hybrid | planner proposed 6 stories; gate `issues-per-lot` refused them (limit 3), no issue created, run blocked with the reason |
| 12 | hybrid | same request, planner 1.1.0: 3 stories, proportionality `pass`, 3 issues (#13 to #15), preview naming what is left for a later lot |

Codex usage (model `gpt-6.3-astra`, thread totals):

| Step | Effort | Tokens in (cached) / out | Duration |
|---|---|---|---|
| triage, issue 3 | low | 33,290 (22,030) / 181 | 15 s |
| planner, issue 11 | high | 35,457 (22,979) / 1,376 | 41 s |
| planner, issue 12 | high | 47,847 (35,384) / 771 | 26 s |
| proportionality, issue 12 | high | 11,298 (0) / 224 | 10 s |

## Lost acknowledgement (P7a) on issue 12

| Time (UTC) | Event |
|---|---|
| 16:45:34 | three issue effects journaled as intents |
| 16:46:06 | issue US1 created on the simulated GitHub, answer lost (502): `effect.uncertain` |
| 16:46:07 | controller restarted |
| 16:46:08 | two effects confirmed |
| 16:48:22 | third effect confirmed |
| 16:49:08 | preview confirmed, `waiting_approval` |

The simulated GitHub counts 9 issue creations for the 9 stories of the three created lots: the issue whose answer was
lost was adopted, not created again.

## Sentinels

`NEON_SENTINEL_VM_LOT`, `_HYBRID`, `_PLAN`, `_FIRST` and `owner@example.org` were placed in the steering issues. They
are absent from `neon trace show` (JSON and HTML), from Neon's comments and from the created story issues.

## Issues found on the VM and fixed

- Neon judged its own previews and questions as malformed commands: a refused `command-syntax` gate in the journal for
  each. No effect, only noise, and present since M1. Bot comments that quote a command are now ignored; the scenario
  runner checks it in every scenario.
- The planner role did not say what to do with the lot limits it receives. Planner 1.1.0 returns the first lot only and
  names the rest; the preview shows it as "Not in this lot".
- Created issues showed an escaped copy of the story marker above the real one. The issues of this acceptance keep it;
  the fix is covered by a unit test, not replayed on the VM.
- The Ansible role still required a POC issue; steering issues alone are now enough.

## Evidence kinds

- On the VM: everything above (controller journal, `neon trace`, `neon sim show`, `podman inspect`).
- In the local suite only (94 tests): backlog reuse and update (P2), the 1,000-story flood (P8a), two projects under one
  runner (P9), a question at the triage stage, the race between two controllers for the 24-hour budget (P7e).

## Pending

- A refused plan blocks the run, and an issue takes one run: the maintainer opens a new steering issue. Commands to
  resume or prepare a `v2` come with M3.
- Project checks (`checks[]`) are parsed but not run before M3.
