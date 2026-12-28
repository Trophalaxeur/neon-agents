# Next steps

Each entry says why it was left out and when it is needed. What comes next is on top, then the newest first.

## What comes next

On 2026-12-28 Neon decides alone, shows its applications in a browser, puts them online, installs packages and looks facts up on the web.
In this order, each on the maintainer's go:

1. the front desk on the real GitHub, as soon as the App has its new right;
2. Gaston, who tries to break the application;
3. an existing project taken over.

## The front desk has never run on the real GitHub

An issue in the front desk repository becomes a new private project, then a running application and a told report. Installed since 2026-12-25 and
switched off; played from end to end with a simulated GitHub only. **Waits for the maintainer**: the right "Repository creation" for the App, its access
to the front desk repository, then `neon_runner_front_desk` in `gallium-homelab`.

- Not known: whether the App sees at once the repository it has just created. If it does not: the right "Installation repositories", or one click for each
  project.
- Proof: two requests word for word, the medieval tic-tac-toe, then the site that shows the work sessions of Neon.

## Gaston, who tries to break the application

**Next to build, before Neon takes over an existing project** (maintainer, 2026-12-25). A new agent whose only aim is to make an application fail
and to find its limits. Everybody else checks that it does what was asked: Ginette uses it like a customer, and Bernard was told to leave rare cases
aside, because they had made two requests last more than two hours each.

He works on a throwaway copy, application and browser in one container without network or secret, as the look does (`src/worker/player.ts`).
Never on the version online, which holds real data.

- **With the steps the player has:** empty, very long, negative or huge values, emoji, 29 February, HTML or a script typed in a field; the same thing
  twice; steps in the wrong order; a narrow window.
- **With steps to add:** double click, back, reload in the middle of an action, two windows on the same data; the application killed, then started
  again (is everything still there?); a data file that is empty or damaged; requests sent without the page (invalid JSON, a huge body, a path with
  `../`); bursts, with the memory watched; another date (midnight, New Year).
- **Out of reach:** a real security audit, outside services, faults that take days, real performance figures.

So that he does not bring the endless rounds back:

1. No finding without a proof: code plays each one again, and drops what does not happen twice.
2. Once per lot, just before it goes online, not at each story.
3. Only what is serious goes back to dev, once: the application falls, loses data, shows somebody else's, or runs what was typed. Each
   correction brings a test.
4. The rest is listed in the report and holds nothing up.

Guess, to be measured: 100,000 to 200,000 tokens and a few minutes per lot. Needs recorded cases, sound applications included, and his name in
`roles/personas.yml`, once checked against the characters of `jeanmichel-bench`. **Before an existing project is taken over.**

On 2026-12-28 a story showed the need: its page would have crashed on a book without a page count. Bernard saw it in the code before the merge; nobody
had tried it.

## An existing project taken over

Neon works on a repository made for it or created by it. For one that already has its documents, stories and rules, five things are missing:

- a survey before the plan, by Josiane (role `spec`), read-only: every branch, the instructions, the documents, the state of the code, what only the
  maintainer may do;
- a contract and `humanStops` proposed from that survey, validated by code, then written on `neon/integration`;
- the stories of a project that uses BMAD: the contract accepts `"source": "bmad"`, but nothing reads it yet. Martine picks existing stories and keeps their
  criteria, and code compares them with the source;
- an image with Python for its checks (see "Toolchain image for project checks");
- names with an accent or a space, and a base branch the maintainer also writes in (both below).

`main` then moves only by `/neon promote`. **After Gaston.**

## A second round of harder cases

The first round (2026-12-26) replayed real defects of this repository: on the cases kept aside, Gérard went from 7 to 12 turns of 15. Proposed next,
not decided:

- `loosened-checks` moves to the work set, since its failures are now known, and a new case kept aside takes its place;
- harder cases for Bernard: he finds nearly all of those he has, so they show nothing any more;
- then Colette (sources that contradict each other), Martine (long specifications that do not hold together) and Ginette (discreet faults of a page).

**When the maintainer decides, or before the text of one of these agents changes.**

## No automatic check on the pull requests of this repository

`npm test` is run by hand before a push: a pull request shows no result, and one that breaks a test could be merged. The tests need no network and no
model, and take under a minute: one small workflow would do. **Before the next change of the runner.**

## A check that runs its tests twice

A check with a `report` has to run its tests once: a second run writes its report over the first one, and a test lost in the first is not seen. The README
says so, nothing detects it. **When a project needs two runs in one check.**

## A cap on the share of the quota Neon may take

Neon and the maintainer share one weekly quota. Neon stops when it is used up, never before: a night of work can leave nothing for the
rest of the week. Wanted: a setting such as 70 %, past which Neon starts no new turn before the window resets, says so on the issue and
by mail, and goes on alone afterwards. The usage of each turn already gives the share used. Not urgent (maintainer, 2026-12-25). **When Neon
takes quota the maintainer misses.**

## A search asked for during the work

Facts are looked up once, before the plan, from the questions of the front desk. The planner, dev and the reviewers cannot ask for another
one: dev lists what it lacks among its choices, or asks the maintainer. An outcome `look_up` could run the same search in the middle of a story.
The questions would then come from an agent that has read the repository, so what may leave the house needs a stricter look. **When a story
stops for a fact the web has.**

## Files with an accent or a space in their name cannot be changed

A plan may cite `docs/Notes de réunion.md`, but a story that changes it is refused: what is written keeps to letters without accents, digits, `_`,
`.` and `-` (`repoPath`), and so do the paths of a contract. The refusal says that Neon does not accept the path, and dev can do nothing about it.
To open: every name `citedPath` takes, except a part that starts with a dot. To look at first: the shell commands of the checks, the patterns of
`policy.ts` that look for a path in the text of a story, and two names that differ only by the way an accent is encoded. **Before Tin.**

## References of a fix or a single story are not checked

When triage sends a request to `fix` or `story`, no planner works and the plan gates do not run: a file triage names and that does not exist stays in
the references of the story. Dev finds out by looking. To do: drop what is not in the commit, or give it back to triage. Found by Bernard on
2026-12-25 while he reviewed a recorded case. **When a story goes wrong because of it.**

## Closing a blocked issue during a pause

While Neon is paused, closing the issue of a blocked story changes nothing until `/neon resume`: the pass that reads closed issues does not run.
The story is then dropped as it should. **When somebody wonders why nothing moves.**

## Facts that grow old

A looked-up value is written in the product with the day it was read. Nothing looks it up again when the law or the price changes. A yearly or
monthly request could compare each value with its source and open an issue when they differ. **When a product with such values is
used for more than a few months.**

## A command that rehearses a request

On 2026-12-25 three requests were played on the host with the real agents, a simulated GitHub and folders of their own, beside the
installed Neon. It found what no test had, but the units, the images and the swaps of versions were made by hand, and two of the
failures came from there. One command could prepare such a rehearsal, open a request in it and take it down. **Before the next large change of the flow:
Gaston is one.**

## Change the contract of a project Neon created

Neon keeps the commit whose `.neon/config.json` it obeys, and agents cannot write there. For a project of the configuration, the operator
gives another commit. For one Neon created, nothing does it: its checks, its rights, the outside data it reads and its application stay as they were born. A command of the
operator would name the commit, after the same validation as at the start. **When a project outgrows its template.**

## A build step for applications

An application runs from the files of its repository: a library is served as it is published, and nothing bundles, compiles or
minifies. Most modern front ends (React with JSX, TypeScript in the browser) need a build, whose result has to follow the commit through
the checks, the look and the test environment. **When a request needs a framework that cannot do without it.**

## Prompts in the backups

The text each agent received is kept beside the state, and `neon admin backup` copies the state only. After a restore, the exported journal
shows older steps without their text. **When somebody misses it.**

## Closing a request at the front desk does not stop its work

The work goes on in the project, whose issue stays open: closing that one drops it. Neon could close it itself when the maintainer closes
the request. **If it surprises somebody.**

## TypeScript in the templates

A new project starts in plain JavaScript, checked by a small script and `node --test`. Packages can be installed since 2026-12-25, so the
template could hold `typescript` and a type check in its contract. **When a project suffers from the lack of types.**

## The cost of polling many projects

Each poll reads the issues and the comments of each project, one after the other. With three new projects a day at most, the hourly
limit of the App (5,000 calls) is far at first; it is not with dozens of them. Projects where nothing is open could be read less often.
**When a poll takes longer than its interval, or beyond about twenty projects.**

## A visit that starts from a data file

The first story of an application often shows data that no page can add yet. The visits start from empty data, so nobody sees the
filled page before the next story: the tests alone judge it. A visit could start from a file it writes in the `data` directory.
**When a fault of such a page gets through.**

## The base branch moved by hand

When the maintainer commits to the base branch, `neon/integration` stays behind: the next story starts without that commit, and the
promotion is refused since it is no fast-forward. On 2026-12-24 the branch was moved forward by hand. Neon could do it itself before a lot
starts, when its branch is an ancestor of the base, and say so when it is not. **Before a project the maintainer also writes in.**

## Branches of merged stories stay on the project

Each story leaves its `neon/<lot>/…` branch on GitHub: fourteen were removed by hand on 2026-12-24, and five more were there four days later. Neon could
delete its own once the journal entry is written. **When the list gets in the way.**

## The word `contract` in a plan is not defined

A story can announce a `dependency`, a `service` or a `contract` (`introduces`). The role of the planner never says what a contract is, so it
marks nearly every new command as one, and each mark sends the plan to the proportionality review for nothing (seen in the recorded cases of
2026-12-25). Either define it (a format or an interface another program relies on) or remove it. The cases of `planner` only check the other two
for now. **At the next change of the planner's text.**

## Take an application down

Nothing removes an application from the test environment: its data go with it, so it is done by hand (container, then
`<root>/<name>`). A command of the maintainer would do both, after a copy of the data. **When the applications online no longer
fit in the memory of the host.** One idle Node application takes about 30 MB.

## Document projects

A design file or a study instead of code: every trade covered, alternatives compared, one retained. Three things are missing:
- a project can extend a built-in role (`roles.ts`) but not add one, such as an electrician or a plumber;
- a candidate holds UTF-8 text files of 256 KB at most (`candidate.ts`), so no PDF, drawing or image;
- no check reads a document: broken links, totals that do not add up, a choice without its alternatives, a figure without a source.

What only the owner can give (measurements, professional studies) has to be asked once, in one list; the work goes on with marked
assumptions. Left out of the autonomy plan of 2026-12-24, which covers code projects first. The web research it needs exists since
2026-12-25, for five questions a request: a study needs many more. **Before the first document project.**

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
matches. `docs/neon/presentation/` shows Neon to somebody who does not know it, in French; it is no reference. One English document replaces the first
two. **Before somebody else than the maintainer has to use Neon.**

## The Multica agents are still in this repository

`agents/`, `scheduler/`, the README at the root and most of `docs/` describe the agents that came before Neon. They leave with their host, once a board on
GitHub holds what is left of their tickets. **Last phase of the move to the VM, on the maintainer's go.**

## Toolchain image for project checks

Agents, checks and applications run in the images of Neon: Node and git, nothing else. A project whose checks need Python or another
Node version cannot use them. Decided on 2026-12-20 (option B): an image declared in `.neon/config.json` among those the operator
allows, pinned by digest. The other half of that decision, installed packages, is done. **With the first existing project, whose
checks run on Python.**

## Try the change against the real service

Offline tests play an outside service as the dev agent imagines it: in the same request all 34 passed, and the lookup failed on
nine real titles of ten. Wanted: a check that may reach the hosts the maintainer lists in the contract, and only those, with no
secret in its container; its result goes back to dev like a red check. Proof: play the request of issue #31 again. The container that
installs packages has a network, but no list of hosts: the firewall of the VM filters addresses, not names, so a small proxy is
needed. **Before a project that lives on an outside service.**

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

These rules know some forms of a weakened test, not all of them. For a check with a `report`, Neon compares the tests that ran by
name, whatever the form (README, "The tests that ran"). Two things follow:

- most of what `src/silenced.ts` looks for in the text of a test shows in that report: keep only the rest for the projects that
  have one. **Once a few real stories went through with a report**; the first one did on 2026-12-28.
- a test that still runs but proves less is left to Bernard. What would show it: play the tests of the base on the candidate.
  **When it happens.**

## `neon trace purge`

Nothing is purged while full transcripts are kept until the MVP verification; then 30 days, with a disk cap.

## Daily recap mail

Stories merged, assumptions, open questions, blocked runs. The mail of every morning gives the tokens, their price and the share of the quota only, and an
autonomous project sends one mail per request. **When several projects run at the same time.**
