# Review brief

What a reviewer of this repository has to know. `@claude review` in a pull request starts one
(`.github/workflows/claude-review.yml`), which reads this file from `main`.

## What is here

- `runner/`: Neon. A controller, code without AI, drives agents in containers and does every GitHub write itself.
  `runner/README.md` says how it behaves, `runner/roles/` is what each agent is told, `next-steps.md` holds the tickets.
- `agents/` and `scheduler/`: the older Multica agents, described in `CLAUDE.md`.

In an `autonomous` project nobody reads the code Neon merges: what a guard lets through reaches the users.

## What is serious here

| Severity | Examples |
|---|---|
| Blocking | A secret, or the private data of a project, reaches an agent, a comment, another project or the web. A GitHub write that a guard should have refused. State lost, or a migration that keeps Neon from starting. A critical matter settled without the maintainer |
| Important | A wrong result on a path a real request takes. The same write done twice after a restart or a lost answer. One project that holds up the others. A guard that an agent gets around in ordinary work, without trying to. A failure nobody hears about |
| Minor | A real defect with a small effect somebody would notice |

## What not to report

- Style, names, wording, counts in the documents, refactoring, and what the compiler or an existing test already catches.
- A missing test, unless you show the defect it would have caught.
- What `next-steps.md` already says, and these choices:
  - GitHub Free has no branch protection on private repositories: the controller is the only guard.
  - `policy.ts` knows some forms of a weakened test, not all of them. Counting the tests that ran is the planned cure. Report the
    natural forms it misses in a single finding. `spyOn` and `mock.method` are left out on purpose.
  - A `supervised` project refuses less than an `autonomous` one: the maintainer reads the change.

## How to prove a finding here

The packages are installed. No test needs a network or a model.

- `cd runner && npm test` builds, then runs everything in about a minute. For one file: `npm run build`, then
  `node --test dist/test/roles.test.js`.
- A small script that imports from `runner/dist/src/` shows what a function answers.
- A scenario in `runner/test/scenarios/` plays a whole request against a simulated GitHub, with lost answers and restarts: the right
  proof for anything about state, duplicates or order.
