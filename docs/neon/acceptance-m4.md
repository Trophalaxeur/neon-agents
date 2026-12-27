# Milestone 4 acceptance — the real GitHub

Dates: 2026-12-22 to 2026-12-24. Private test repository `neon-test-apps`, GitHub App `neon-trophalaxeur`, real Codex.
Runner built on the VM from neon-agents `feat/neon-live-calibration` (PR #31); deployment from gallium-homelab
`feat/neon-m4-live` (PR #64). Mode: live, poll interval 45 s.

Status: **accepted**.

## Lots

| Lot | Request | Outcome |
|---|---|---|
| `lot-pilote@v1` | reading statistics | PR #2, one `/neon change` on the way, merged by the maintainer |
| `lot-3@v1` | a test for a command | PR #4, merged by the maintainer |
| `lot-5@v1` | three commands | three stories in order; PR #9 merged by the maintainer, #10 and #11 by Neon |
| `lot-12@v1` | a bug left by `lot-5` | `fix` route, PR #13 merged by Neon |
| `lot-14@v1` | a vague request | `Q1` asked and answered, PR #15 merged by Neon |
| `lot-16@v2` | a bug | stale approval (below), PR #18 merged by Neon |
| `lot-17@v1` | a command whose test cannot pass | red check (below), then PR #19 merged by Neon |
| `lot-20@v2` | two commands | lost answers and a stale approval (below), PR #23 and #24 merged by Neon |
| `lot-25@v1` | a command whose test cannot pass | red check, dropped by closing the issue |
| `lot-27@v1` | one more statistic | refused to another account (below), then approved by the maintainer, PR #28 merged by Neon |

`main` moves only by `/neon promote`: by SHA once, then by lot name. The story issues close at the promotion.

## Incident replays (2026-12-24)

### Stale approval

| Played | Observed |
|---|---|
| issue #16 edited after the proposal, then `/neon execute lot-16@v1` | refused (`lot-unchanged`), nothing started, `v2` proposed |
| `v1` approved again, then `v2` twice | refused with a reply (`lot-version`); admitted; refused with a reply (`one-admission`): one run |
| a criterion added to story issue #22 of `lot-20`, then `v1` approved | refused, `v2` names the new criterion; the merged command meets it |

### Red check

The checks run on a plain copy of the candidate, without Git. The requests asked for a test that compares with Git and
must fail without it: green in the dev checkout, red in the check.

| Played | Observed |
|---|---|
| `lot-17@v1` | one red check, sent back; dev found the cause and stopped; run blocked, no branch, no pull request |
| `/neon change` asking dev to answer anyway, then `/neon resume` | dev stopped again for the same reason |
| `/neon change` with a rule that can be met, then `/neon resume` | green, merged by Neon after a recheck, since `neon/integration` had moved |
| `lot-25@v1`, with the fix below | blocked again, this time with the end of the failed log in the comment |

Dev gives up before the correction budget is spent, so "still fails after 2 corrections" is proven in simulation only.

### Unauthorised author

A second GitHub account, invited to the repository with write access, posted three commands. All were refused
(`maintainer-id`), without a 👀 or a reply: only the journal tells.

| Played by the other account | Observed |
|---|---|
| `/neon start` on issue #26, which had no run | no run |
| `/neon execute lot-27@v1`, a lot waiting for its approval | still waiting; the same comment by the maintainer started the story |
| `/neon calibration on` | setting unchanged, Neon still merges alone |

### Lost answers

A module loaded into the controller let GitHub accept a write, then lost its answer: either the call failed (`lost`) or the
process was killed with `SIGKILL` (`killed`). It is not part of Neon and is gone from the VM. 15 answers lost on `lot-20`:

| Write | Lost | Killed |
|---|---|---|
| story issue | US1 | US2 |
| comment | proposal `v2`, promotion | proposal `v1`, assumptions |
| push | US2 | US1 |
| pull request | US2 | US1 |
| merge | US2 | US1 |
| journal commit | US2 | US1 |
| promotion | — | once |

Observed: 2 story issues, 2 pull requests, 2 merges, 2 journal commits, one move of `main`, no comment posted twice. After a
kill the controller goes on within about 15 s; after a lost answer it looks again within three minutes. An approval sent
while its proposal was not confirmed was held, then judged. No failure alert was sent; the restart limit of the unit (five
in ten minutes) was raised for the replay.

## Quality review

Since 2026-12-24 its concerns send the story back once, then hold the merge. Seen once here: on `lot-20` US1 the review found
that a search ignoring case missed a Greek final sigma; dev corrected it and the review passed. A `D<n>` opened by the
quality review is proven in simulation only.

## Issues found and fixed

- Neon merged about a minute before its own "checks passed" comment: a full pass now goes by between them.
- A story overwrote a date without a word from dev or qa: roles 1.2.0 list silent choices and protect existing data.
- When dev gave up on a red check, the comment left out the log of that check.
- The answer to a stale approval read like a first proposal.
- A blocked story whose issue was closed stayed blocked and counted for the breaker, which pauses Neon above three.

## State backup

Hourly checked copy, 48 kept. A restore drill on a copy passed on 2026-12-23.

## Evidence kinds

- On the real GitHub: everything above unless it says otherwise.
- In the local suite only (168 tests): a `D<n>`, the breakers, a merge conflict, a pull request
  changed or closed by someone else, an unchecked 👤 item, a provider out of quota.
