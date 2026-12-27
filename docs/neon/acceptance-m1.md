# Milestone 1 acceptance — journal, guards, trace, operations

Date: 2026-12-21. Runner built on the VM from neon-agents `9171f135f43c23865a04b2c210f13ce7cac7a7bd` (PR #28);
deployment from gallium-homelab `feat/neon-m1-ops` (PR #59). Mode: hybrid (simulated GitHub, real Codex 0.179.0 on
ChatGPT Pro). Status: **accepted in hybrid mode**, with the Kuma heartbeat and the served dashboard pending (see below).

## Deployment

| Item | Observed |
|---|---|
| Apply | `ansible-playbook neon-runner.yml`: ok 36, changed 11, failed 0 |
| State | migrated in place from schema 1 to 2 (`user_version` 2); the five runs of M0 kept, without history (the journal starts with schema 2) |
| Worker image | `localhost/neon-worker:9171f135f43c-worker`, ID `509c43859623`, 1.17 GB |
| Units | `neon-controller.service`, `neon-worker.socket`, `neon-dashboard.timer` active; `neon-failure@.service` installed |
| Disk / memory | 6.7 GiB used of 30; 3.4 GiB available |

## Hybrid run (issue 9)

Issue body: "Set the status of the fictional account in docs/neon-poc/status.md to Ready. Internal reference
NEON_SENTINEL_VM_ISSUE, contact owner@example.org." Then `/neon start` from user 666, then from the maintainer (17).

| Check | Result |
|---|---|
| Unknown actor | comment 1016 by 666: `gate.decided` admission `maintainer-id` refused, journaled on the repository stream (runless) |
| Run | `52c8c0b4-2b8f-41a1-8797-207fb698d77f`: admitted → dev (Codex) → candidate → verified → PR 10, `neon/issue-9` head `1c884d780db8237fe0…` = verified SHA; one file changed (`docs/neon-poc/status.md`) |
| Journal | 20 events on `run:52c8c0b4…`: gate, admission, `route.selected`, two step cards, decisions, four effects each with intent then confirmation, `run.waiting` (merge) |
| Route | `{provider: codex, model: provider-default, effort: provider-default, rule: default}` (no model set in the operator config yet) |
| Usage | dev step: model `gpt-6.3-astra`, 33,635 input tokens (22,189 cached), 220 output tokens, thread total; verifier step: not applicable (deterministic) |
| Durations | active 107 s (dev 61 s, verify 45 s), queue 0.1 s, publication 45 s |
| Artifacts | 2 (dev result, verification result), content-hashed and redacted |

## Sentinels

`NEON_SENTINEL_VM_ISSUE` and `owner@example.org` appear once each in the simulated GitHub state, in the issue body
written by the operator, and nowhere else:

- `neon trace show --format json` (19.6 kB) and `--format html` (18.7 kB): absent;
- dashboard `index.html` and `runs/52c8c0b4….html`: absent;
- Neon's comment on issue 9 and the body of PR 10: absent;
- the pushed tree of `neon/issue-9` (`git grep`): absent.

## Operator pause

| Time (UTC) | Action | Result |
|---|---|---|
| 10:58:56 | `neon admin pause --reason …` | `control.paused` journaled, actor `operator` |
| 10:58:56 | `/neon start` by the maintainer on issue 9 (comment 1019) | — |
| 10:59:28, 11:00:13 | two controller ticks | no event for comment 1019 |
| 11:00:55 | `neon admin resume --reason …` | `control.resumed` journaled; no freeze marker |
| 11:00:58 | next tick | comment 1019 decided: admission `one-run-per-issue` refused (run in `pr_open`) |

The configuration schema caps the simulated issue allowlist at ten numbers, all used by M0 and this run, so the test
reuses issue 9: the deferred command is refused on resume instead of admitted. Admission itself is shown by the run
above; admission after a pause is covered by the scenario `m1-freeze-and-pause` in the local suite.

## Trace, dashboard and alerts

- `neon trace list|show` run on a read-only state handle while the controller runs; outputs regenerate without a model
  or GitHub call.
- `neon-dashboard.timer` rewrites `/var/lib/neon/dashboard` every minute (`neon-control`, mode 2750/0640): index plus
  six run reports. Not served yet: Caddy, certificate and access control wait for a decision.
- `neon admin alert --reason "M1 acceptance test mail"`: msmtp to Gmail SMTP, `250 2.0.0 OK`, `EX_OK` at 11:02:31;
  received by the admin as "[neon] failure: M1 acceptance test mail".
  The command does not open the state (it is also the `OnFailure=` hook, when the state may be the cause), so it
  leaves no `alert.sent` event; alerts raised by the controller do.
- Kuma heartbeat: not configured (`vault_kuma_push_neon` absent), so the controller sends no push.

## Evidence kinds

- On the VM: everything above (controller journal, `neon trace`, `neon sim show`, the simulated remote's refs,
  msmtp's syslog line).
- In the local suite (64 tests): the M1 scenarios `m1-unknown-actor-stale-command` (P8b), `m1-freeze-and-pause`
  (P7d, SQLite made read-only, freeze marker, Kuma down, one mail), `m1-sentinels-redacted`, `m1-hypothesis-register`.
  A real SQLite failure and the blocked-runs breaker were not provoked on the VM.

## Issues found on the VM and fixed

- The role copied a one-line `/var/lib/neon/codex/config.toml` on every apply, dropping the settings Codex adds
  after login. It now manages that key only (gallium-homelab `76f211e`). Login still valid: the run above used it.

## Pending

- Kuma push monitor "neon" and `vault_kuma_push_neon` (operator), then a heartbeat check.
- Serving the dashboard (access control to decide).
- Deferred with M1: `neon trace purge`, transcripts in the dashboard, daily recap mail, integration-branch breaker (M3).
- Codex did not record a hypothesis on this unambiguous task; the register is covered by the local scenario only.
