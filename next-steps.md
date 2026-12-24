# Next steps

Newest first. Each entry says why it was left out and when it is needed.

## Document projects

A design file or a study instead of code: every trade covered, alternatives compared, one retained. Three things are missing:
- a project can extend a built-in role (`roles.ts`) but not add one, such as an electrician or a plumber;
- a candidate holds UTF-8 text files of 256 KB at most (`candidate.ts`), so no PDF, drawing or image;
- no check reads a document: broken links, totals that do not add up, a choice without its alternatives, a figure without a source.

What only the owner can give (measurements, professional studies) has to be asked once, in one list; the work goes on with marked
assumptions. Left out of the autonomy plan of 2026-12-24, which covers code projects first. **After web research with cited
sources, which it needs.**

## BMAD before a large new project

The autonomy plan reads the stories of a project that already has BMAD documents. Running the BMAD cycle itself (product,
specification, architecture) is not planned: it is a dialogue with the maintainer, and its skills start through `uv`, absent from
the worker image. Too much for a small proof of concept. **For the first large project that starts from nothing.**

## A local model for the projects that need one

Some projects call a local model at run time. No server offers one to the test environment, and the VM is cut off from the LAN: such a
project is shown with a simulated model, which proves the screens, not the quality of the answers. **When a project has to prove
that quality.**

## One reference document, in English

`runner/README.md` says how to run Neon; nothing says in one place how it works and why. `docs/neon-minimal/` describes the first
proof of concept, in French, and is out of date. The branch `docs/neon-final` (pull request #25, closed without a merge) holds a
longer French reference written before the lots, the approvals and the promotion existed: its ideas were used, its text no longer
matches. One English document replaces both. **Before somebody else than the maintainer has to use Neon.**

## Toolchain image and `install` step for project checks

Checks run offline in the worker image, on the candidate files only: a project whose checks need installed dependencies
(`npm ci`) or another toolchain cannot use Neon yet. Decided on 2026-12-20 (option B): an image declared in
`.neon/config.json`, pinned by digest, and a separate networked `install` step from the lockfile, whose result is mounted
read-only in the offline checks. Fallback: checks with network, since their containers hold no secret and the LAN is
blocked. Shelf needs neither. **Before the first project with dependencies.**

## Ignored files in the dev checkout

The worker reports every file that differs from the base, ignored ones included. A dev turn that runs `npm install` would
report `node_modules/` as its change and be refused by the write boundary or the file limit. Comes with the ticket above.

## Old worker images and releases stay on the VM

Each deployed commit leaves about 1.3 GB: a release folder (0.1 GB), its image layers (0.1 GB) and, from the first container on,
a full copy of the image (1.1 GB) that rootless podman writes for `--userns=keep-id`. `podman system df` does not count that
copy: measure with `df`. Removing the image tag removes it too. Cleaned by hand on 2026-12-23 (69 % to 26 % of 30 GB, current
version and the two before it kept). The Ansible role should do the same after each deployment. **Before the disk passes 80 %.**

## What only the maintainer can check is lost, or goes in circles

Seen on 2026-12-24 (`docs/neon/acceptance-autonomous.md`, issue #31). Since the agents know their limits, the quality review reports
as a concern what nobody here can check (an outside service, its price). Dev cannot correct it: two decisions, one blocked
run, and a merge in the end. The last comment and the mail then say "done" without a word of it. Wanted: a separate list in the
answers of `qa` and `dev`, "to check by hand", that never sends a story back, and that the last comment and the mail repeat
with the steps to follow. **Before the next request that depends on an outside service.**

## Try the change against the real service

Offline tests play an outside service as the dev agent imagines it: in the same request all 34 passed, and the lookup failed on
nine real titles of ten. Wanted: a check that may reach the hosts the maintainer lists in the contract, and only those, with no
secret in its container; its result goes back to dev like a red check. Proof: play the request of issue #31 again. **With the
networked `install` step, which opens the same door.**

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
issue stays open (seen on `lot-5@v1`, 2026-12-23). An autonomous project closes it; a supervised one still leaves it to the
maintainer. **When closing it by hand gets tedious.**

## A story may weaken the tests that judge it

`checkFiles` protects the files a check names (`node scripts/lint.mjs`), not what a tool finds by itself: with
`node --test`, a story that may write `test/` may also edit an existing test. An autonomous project refuses it unless the
story names the file; in a supervised one, QA and the maintainer see it in the diff and nothing refuses it. The specification
under `docs/` is protected in neither: stories did update it in the M3 acceptance (one line per new command, as wanted).
**When a story does it unannounced on a supervised project.**

## `neon trace purge`

Nothing is purged while full transcripts are kept until the MVP verification; then 30 days, with a disk cap.

## Daily recap mail

Stories merged, assumptions, open questions, blocked runs, quota. Useful once Neon merges by itself every day (M4).
An autonomous project sends one mail per request instead.
