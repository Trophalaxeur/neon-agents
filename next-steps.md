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

## A merge conflict waits for `/neon resume`

Two lots of one project can touch the same lines. The second story is then blocked until the maintainer replies
`/neon resume`, which writes it again on the new base. Neon could do it alone, once, within the correction budget. Seen in
the M3 acceptance. **When several lots run at the same time (M4).**

## Old worker images and releases stay on the VM

Each deployed commit leaves about 1.3 GB: a release folder (0.1 GB), its image layers (0.1 GB) and, from the first container on,
a full copy of the image (1.1 GB) that rootless podman writes for `--userns=keep-id`. `podman system df` does not count that
copy: measure with `df`. Removing the image tag removes it too. Cleaned by hand on 2026-12-23 (69 % to 26 % of 30 GB, current
version and the two before it kept). The Ansible role should do the same after each deployment. **Before the disk passes 80 %.**

## The assumptions are listed again after a correction

Each dev turn lists its choices, and a comment is posted for each turn. When a review or a red check sends the story back, the
same choices come back under new numbers (`H1` to `H3`, then `H4` to `H7` in lot 20). One comment with the choices of the last
turn would do, once the candidate is ready. More frequent now that quality concerns send a story back. **When it gets in the way.**

## Run a quality review again without a dev turn

When the quality review gives no usable answer three times in a row, `D<n>` offers `keep` only. To get a review, the
maintainer has to send the story back with `/neon change`, which costs a dev turn. A `review` option would examine the same
commit again: the push and the pull request of that commit are already done, so the run needs a way back to `pr_open` without
them. Never seen on a real run yet. **When it happens.**

## The steering issue stays open after the promotion

`Closes #<n>` names the story issue only: once `main` holds a lot of several stories, their issues close and the steering
issue stays open (seen on `lot-5@v1`, 2026-12-23). Closing it takes an API call at the promotion, unless another lot of the
same issue is in progress. **When closing it by hand gets tedious.**

## A story may weaken the tests that judge it

`checkFiles` protects the files a check names (`node scripts/lint.mjs`), not what a tool finds by itself: with
`node --test`, a story that may write `test/` may also edit an existing test. QA and the maintainer see it in the diff,
nothing refuses it. The same goes for the specification under `docs/`, which stories did update in the M3 acceptance (one
line per new command, as wanted). Options: refuse changes to existing test files unless the story announces them, or run the base
version of the tests as an extra check. **To decide during calibration (M4), from what the first stories really do.**

## `neon trace purge`

Nothing is purged while full transcripts are kept until the MVP verification; then 30 days, with a disk cap.

## Daily recap mail

Stories merged, assumptions, open questions, blocked runs, quota. Useful once Neon merges by itself every day (M4).
