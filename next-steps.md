# Next steps

Newest first. Each entry says why it was left out and when it is needed.

## Toolchain image and `install` step for project checks

Checks run offline in the worker image, on the candidate files only: a project whose checks need installed dependencies
(`npm ci`) or another toolchain cannot use Neon yet. Decided on 2026-12-20 (option B): an image declared in
`.neon/config.json`, pinned by digest, and a separate networked `install` step from the lockfile, whose result is mounted
read-only in the offline checks. Fallback: checks with network, since their containers hold no secret and the LAN is
blocked. Shelf needs neither. **Before the first project with dependencies.**

## Ignored files in the dev checkout

The worker reports every file that differs from the base, ignored ones included. A dev turn that runs `npm install` would
report `node_modules/` as its change and be refused by the write boundary or the file limit. Comes with the ticket above.

## A story may weaken the tests that judge it

`checkFiles` protects the files a check names (`node scripts/lint.mjs`), not what a tool finds by itself: with
`node --test`, a story that may write `test/` may also edit an existing test. QA and the maintainer see it in the diff,
nothing refuses it. Options: refuse changes to existing test files unless the story announces them, or run the base
version of the tests as an extra check. **To decide during calibration (M4), from what the first stories really do.**

## `neon trace purge`

Nothing is purged while full transcripts are kept until the MVP verification; then 30 days, with a disk cap.

## Daily recap mail

Stories merged, assumptions, open questions, blocked runs, quota. Useful once Neon merges by itself every day (M4).
