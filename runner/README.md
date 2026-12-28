# Neon minimal POC

[Neon en deux minutes](../docs/neon/presentation/README.md) · Du prompt au prototype déployé, avec la vidéo, l’infographie et le scénario du morpion médiéval.

Neon prend en charge deux issues explicitement autorisées dans un seul dépôt pilote privé. Il garde l’état dans SQLite et publie une PR ordinaire sur la branche par défaut après vérification locale du commit candidat. La publication porte uniquement sur des ajouts et modifications Markdown dans `docs/neon-poc/`. [Dossier de spécification](../docs/neon-minimal/README.md)

## Construire

Installer Node.js 24 LTS et Git. Depuis `runner/` :

```bash
npm ci
npm test
podman build --file Containerfile.worker --target worker --tag localhost/neon-worker:poc .
podman build --file Containerfile.worker --target quota-fixture --tag localhost/neon-worker:quota-fixture .
```

Le second build est réservé à la recette. Les images embarquent Codex 0.179.0 et Claude Code 2.1.345. Le service worker utilise une image déjà chargée et peut recevoir son identifiant `sha256:…`. Le code du service se trouve dans `dist/src/` après compilation. Installer les dépendances de production de la version verrouillée dans le même paquet.

## Configurer

Le contrôle et le worker tournent sous des UID distincts sur la VM Debian. L’installation Gallium fournit les unités systemd et le fichier de configuration de chaque service. Démarrer le contrôleur sous `flock`, y compris pour un lancement manuel. Le socket systemd est réservé au compte de contrôle. Le worker a un accès de lecture au spool par groupe et écrit uniquement dans son espace de travail et ses répertoires de connexion. Il copie les entrées de vérification dans des fichiers privés montés en lecture seule dans un conteneur sans réseau.

| Fichier géré par l’opérateur | Contenu |
|---|---|
| `config.json` | `statePath`, `workspacePath`, `spoolPath`, `workerSocket`, `appId`, `installationId`, `privateKeyPath` et un tableau `projects` avec une entrée. `pollMs` vaut 45 secondes par défaut. |
| Entrée de `projects` | `owner`, `name`, `id`, `baseRef`, `policySha`, `issueNumbers`, `actorIds` et `publish`. `policySha` pointe sur un commit approuvé contenant `.neon/config.json`, les consignes et `scripts/neon-verify.sh`. |
| `worker.json` | `socketPath`, `spoolDir`, `workRoot`, `image`, `codexHome`, `claudeHome`, `attemptTimeoutMs` et `verifyTimeoutMs`. Les trois racines du worker sont distinctes et privées. |
| Options de recette | `projects[0].quotaFixtureIssue` identifie une issue admise et `worker.json.quotaFixtureImage` identifie l’image de recette. Retirer ces options à la fin de l’essai. |

1. Intégrer le contrat et le vérificateur de la branche du dépôt pilote. Épingler le SHA approuvé dans `policySha`. Les tests hébergés sont informatifs sur GitHub Free et indépendants du feu vert local.
2. Installer la GitHub App sur le seul dépôt pilote, activer les Issues et créer le label `neon:review`. Accorder `Metadata: read`, `Issues: write`, `Pull requests: write` et `Contents: write`. Le contrôle obtient un jeton d’installation limité à ce dépôt.
3. Connecter les deux CLI sous l’identité worker avec leurs répertoires de connexion persistants, puis vérifier leur statut et les réglages de crédits supplémentaires. Le lancement par le worker utilise les sessions natives des abonnements. Le dépôt pilote, son historique Git et ses consignes peuvent fournir du contexte aux outils. Valider leur périmètre et les connexions sortantes lors de l’installation.
4. Démarrer en `publish: false` pour vérifier la lecture du dépôt. Activer ensuite la publication et attendre un premier cycle sain avant de poster les commandes. Une commande antérieure à l’activation est ignorée. La branche de travail `neon/issue-<numéro>` doit être libre.
5. Pour la clarification, poster `/neon start`, attendre `Q1`, arrêter le contrôleur, poster `/neon answer Q1 <answer>`, puis redémarrer. Relever le même identifiant de run, le SHA vérifié et le numéro de PR.
6. Sur l’issue de quota, l’image de recette substitue un App Server fictif à Codex, écrit deux modifications partielles et émet le signal terminal attendu. Claude reprend le checkout via la vraie CLI et son abonnement. Vérifier les deux modifications dans la PR. Exécuter un essai court distinct avec le vrai Codex pour vérifier sa connexion.

## Exploiter le pilote

- Le journal relie le commentaire, le run, la tentative, le SHA et la PR. Suivre `journalctl -u neon-poc.service -u neon-worker.service`. Les contenus de prompt et les identifiants sont sensibles. Seuls les IDs techniques et les motifs normalisés sont journalisés.
- Après une coupure, le contrôleur réconcilie les conteneurs avant tout nouveau lancement, puis relit les commentaires. Pour une écriture GitHub incertaine, il vérifie l’effet par branche et marqueur. Si cette vérification reste ambiguë, le run s’arrête pour inspection. Conserver SQLite, les clones et les checkouts ensemble lors d’une restauration.
- Le POC admet un seul worker à la fois. Le compte GitHub du contrôleur peut écrire sur le dépôt. La branche est bornée par le code de publication et la création utilise une condition atomique d’absence de référence. La fusion reste manuelle. L’intégration multi-US et le déploiement sont traités dans le plan cible.
- L’essai du socket, des sandbox natives et des connexions aux deux abonnements se termine sur la VM Gallium. La suite locale utilise de vrais dépôts Git et SQLite, ainsi que des transports de test pour reproduire les coupures réseau, le quota et la perte d’accusé.

[Recette détaillée](../docs/neon-minimal/06-recette-exploitation.md)

## Simulation mode

`config.json` takes `"mode": "sim" | "hybrid" | "live"` (default `live`). `sim` and `hybrid` replace GitHub with a
simulated one stored in `simPath` (SQLite + a local bare repository); they need no GitHub App. `sim` pairs it with the
`scripted` worker image, where a scripted Codex App Server replaces `codex`; `hybrid` keeps the real `worker` image.

```bash
podman build --file Containerfile.worker --target scripted --tag localhost/neon-worker:scripted .
node dist/src/cli.js sim init --dir /var/lib/neon/sim --owner neon-sim --name shelf --id 4242   # prints the seed SHA: use it as policySha
node dist/src/cli.js sim issue --dir /var/lib/neon/sim --title "Document the fictional account status" --body "neon-sim: question"
node dist/src/cli.js sim comment --dir /var/lib/neon/sim --issue 1 --author <actor id> --body "/neon start"
node dist/src/cli.js sim show --dir /var/lib/neon/sim
node dist/src/cli.js sim run              # every scenario in test/scenarios/, in process, no Podman
```

A `neon-sim: question | red | outside | blocked` line in a synthetic issue selects the scripted agent's behaviour
(`src/sim/script.ts`). The seed repository is `fixtures/recette/` (Shelf, fictional). The in-process scenario runner
executes the seed's verifier without a container: use it only with the synthetic seeds.

## Journal, trace and operations

State schema 2 adds an append-only journal (`events`: `UPDATE`/`DELETE` abort), the operator pause
(`control`), typed step outputs (`artifacts`) and effect budgets (`budget_reservations`). A version 1
state migrates when the controller starts. Each transition writes its events in the same transaction:
`run.admitted`, `route.selected`, `step.started|finished`, `decision.recorded`, `gate.decided` (refusals
included), `effect.intent|confirmed|uncertain|blocked`, `run.waiting|resumed|blocked|finished`,
`hypothesis.recorded`, `control.started|paused|resumed`, `intervention.recorded`, `alert.sent`. The `inputs` of a
`step.started` say what the agent was given, and `from` which stage when it is the result of another one. Data is redacted before it is written
(credentials, email addresses, `NEON_SENTINEL_*`). The text each agent of a lot received is kept beside the state, redacted too
(`prompts/<attempt>.txt`): the copies of `neon admin backup` do not hold it.

All operator commands take `--config /etc/neon/config.json` and run as `neon-control`:

| Command | Effect |
|---|---|
| `neon trace list [--repo <name>] [--issue <n>]` | Runs of each project and refused commands that never became a run. |
| `neon trace show <run> [--format html\|json] [--out <file>]` | Self-contained report or JSON export, built from a read-only state handle: no GitHub or model call. |
| `neon trace site --out <dir>` | Static read-only dashboard (index, one page per finished request of the front desk with its pictures, one report per run), regenerated by a timer. |
| `neon trace export --out <dir>` | The journal as files other programs can read: the sessions, and for each step the text the agent received, what it was given by whom and what it produced. The `README.md` it writes there describes the format. Run by a timer. |
| `neon admin status` | Pause flag and freeze marker. |
| `neon admin pause --reason <text>` | No new run and no new effect; effects already sent are reconciled; commands posted meanwhile are read on resume. |
| `neon admin resume --reason <text>` | Lifts the pause and a freeze, after journaling the resume. |
| `neon admin note --reason <text> [--repo <name>] [--issue <n>]` | Records what somebody did by hand on the host. The journal cannot see it; the report of the requests under way counts it. |
| `neon admin alert --reason <text>` | Kuma `down` and a mail; used by the `OnFailure=` unit. |
| `neon admin backup --out <dir> [--keep <n>]` | Checked copy of the state beside the running controller, one file each; keeps the latest `n` (48). |
| `neon admin usage [--day <YYYY-MM-DD>] [--mail]` | What the agents used that day (yesterday by default, in the time zone of `TZ`): tokens by request and by agent with what they would cost through the API, share of the Codex quota taken while Neon worked and the rest of the time, the last seven days. `--mail` sends it too. The prices are a dated table in `src/usage.ts`. |

GitHub may refuse something about one request for good: an issue it no longer shows, a right that is missing. That request alone stops: it is
blocked after five refusals in a row, with a comment and a mail (rule `github-refused`), and the others go on. `/neon resume` then goes on where
it was, with the same pull request. A command that needs what GitHub refuses ends the same way, with a reply and a mail: comment it again. The
later commands on the same issue wait for it meanwhile.

What nobody can resume is never given up: the comment that ends a lot and starts its promotion, the issue for the rest of a request, the start of
the next story, a POC issue. A mail says so once, unless the story is blocked and its mail said it already. Neon tries again at least every
quarter of an hour, and goes on by itself.

An outage or a rate limit holds everything until it is over. The heartbeat goes `down` when no pass over GitHub has been complete for 15 minutes. Deleting an issue counts as closing it.

A failed state write freezes the controller: it writes `<statePath>.frozen`, pushes Kuma `down`, mails
once, and starts nothing until `neon admin resume`. More than three runs blocked since the last resume
trip the circuit breaker, which pauses Neon. `alerts.kumaPushUrl` and `alerts.mail {from, to}` in
`config.json` enable the alerts; `models.codex {model, effort}` and `models.claude {model}` set the
provider defaults (Codex 0.179.0 accepts both on `turn/start` and reports `thread/tokenUsage/updated`). As each turn
begins and after it, the adapter also reads the quota windows of the subscription and records the longest one with the usage: the
account gives one figure for all its uses, so what it gains during a turn is counted as Neon's.

## Lot preparation (M2)

State schema 3 adds the lot statuses of a run (`preparing`, `proposing`, `waiting_approval`), worker slots per kind
on attempts and the `lots` table (one manifest per lot version). A version 2 state migrates when the controller starts.

**Commits.** Neon's commits carry the App's bot account (`<id>+<app>[bot]@users.noreply.github.com`), read from GitHub.

**Operator configuration.** `projects` takes up to five entries; one controller polls them all. A project gains:

| Field | Default | Meaning |
|---|---|---|
| `steeringIssues` | `[]` | `[{number, lot}]`: names for the lots of some issues. Without one, issue 12 steers `lot-12`. |
| `issueNumbers` | `[]` | POC issues (one issue, one documentation PR). A project that lists some only follows these and its `steeringIssues`. |
| `profiles` | all | Allowed profiles: `prepare-backlog`, `fix`, `story`. |
| `writePaths` | `["docs/"]` | Operator bound on writes, intersected with the repository contract. |
| `autonomy` | `supervised` | `autonomous`: Neon approves, answers, merges and promotes by itself (see "Autonomous projects"). |
| `research` | `false` | Its requests may have facts looked up on the web (see "Web research"). |
| `budgets` | `3 / 10 / 3 / 1 / 2 / 3 / 9` | `issuesPerLot`, `issuesPer24h`, `targetsPerLot` (created plus updated), `prPerStory`, `fixCycles`; autonomous projects only: `lotsPerInstruction`, `storiesPerInstruction`. |

At the top level, `workerSlots {write, read, check}` (default 1 / 1 / 2) caps concurrent attempts per kind, and
`allowedModels {codex, claude}` bounds what roles and projects may select. `worker.json` takes the same caps as `slots`.

**Repository contract.** `.neon/config.json` with `schemaVersion: 2`, read at `policySha`: `refs {spec, code}`,
`stories` (`markdown`, `issues` with a label, or `bmad` with a path), `checks [{name, run, blocking, report}]` (`report`: see "The tests that ran"), `writePaths`,
`fixtures`, `roles` (project roles under `.neon/roles/<name>/ROLE.md`), `calibration`, `models` (route per role),
`humanStops` (stories an autonomous project leaves to the maintainer: `#14`, `docs/spec.md` or `docs/spec.md#payments`),
`packages` (`npm`, see "Packages and outside data") and `app` (how the application runs, see "Applications").
An agent never writes `.neon/`, `.github/` or a file a check names (`src/policy.ts`).

**Roles.** Built-in roles live in `roles/<name>/ROLE.md` (YAML header: version, persona, access, output, model default
and escalation, timeout) and `roles/personas.yml`. A project role adds guidance only; its version is recorded as
`planner@1.1.0+project@1.1.0`. Every prompt but Colette's starts with common rules and with what the team cannot do: no Internet, no payment
or account, no secret, and unless the contract allows them, no package (`teamLimits` in `src/roles.ts`). Every agent turn runs on a route chosen by rules
(`src/routing.ts`: role default, project override, escalation on retries, operator defaults and allowlist), journaled as
`route.selected`. Each role names its model: the strongest one judges, specifies, plans and writes the code; a lighter one receives the
requests, searches the web, uses the applications and tells the report ("Recorded cases" says why). When the provider retires a model, list
the others in `allowedModels.codex` and give the replacement in `models.codex.model`: the roles that name it take the replacement, without a
new version of Neon.

**Steering issue.** Any open issue of a declared repository can steer a lot: `/neon start` there makes it one, and every
command of that lot lives on it. Only the accounts of `actorIds` are obeyed, but the issue text becomes the brief of the
agents: read an issue written by somebody else before starting it. An issue that is already a story of a lot is refused
(rule `story-issue`), and the planner does not see the issues held by another lot.

**Flow.** `/neon start` by the maintainer on a steering issue queues a run. The `prepare` graph (`src/graphs/prepare.ts`)
runs triage (Monique), a search when she asks for one (Colette, see "Web research"), the planner (Martine), pure plan gates (size, keys, dependencies, reuse, references at the pinned
commit) and, when a story adds a dependency, service or contract or is large, the proportionality review (JeanMichel,
one revision at most). Agents run read-only: checkout mounted read-only, Codex `readOnly` sandbox, Claude without write
tools, no web search but for Colette, structured output written to `/out` and validated by the controller. The outcome is recorded in one transaction:
gates, an all-or-nothing reservation in the 24-hour issue budget, the manifest `lot@vN` (hash of the approved fields),
then outbox effects that create the story issues (label `neon:proposed`, marker `<!-- neon:lot:<lot>:story:<key> -->`)
or update reused ones, and finally post the preview on the steering issue, with the reason and the sources of each story.
The run then waits for approval (`/neon execute <lot>@v<N>`, next section). A `fix` or `story` route proposes a one-item lot on the steering issue without creating
an issue; a missing decision becomes `Q<n>` on the steering issue. A lost acknowledgement is reconciled by listing the
`neon:proposed` issues of the bot and matching the marker (no Search API).

In simulation, a `neon-sim:` line on the steering issue scripts the roles: `question`, `fix`, `story`, `backlog` (reuse
and update listed story issues), `flood` (1,000 stories), `bad-ref`, `cycle`, `overbuilt` (triggers a `simplify`),
`planner-blocked`. Fixtures: `fixtures/shelf/` (Markdown specification and a project planner role) and
`fixtures/pantry/` (backlog in issues labelled `story`).

## Lot execution (M3)

State schema 4 adds the story fields of a run, the `decisions` table and the calibration setting. Older states migrate
when the controller starts.

**Commands.** On the steering issue, by an authorised maintainer, unedited, on the first line of the comment. Neon puts
a 👀 on each command it read (within a minute, `pollMs`) and replies when it refuses one or when `main` moved. Anybody else
gets neither: the refusal is only in the journal.

**What a comment holds.** What happened, its details, then **Next**: what the maintainer can do. A lot proposal recalls the
maintainer's answers, which are approved with it. A story that is ready
lists its checks, corrections, changed files and the changes asked for; a blocked one shows the end of the log of each
failed check; the end of a lot links each merge, each journal entry and what `main` would receive. A commit is shown by
seven digits, as a link. The run id is in the hidden marker at the end of the comment.

**Who says what.** The comment that ends a step quotes every agent that took part in it, under its own name: the lot
proposal (Monique, Martine, JeanMichel), "the checks passed" and a blocked story (Gérard, Bernard, JeanMichel). An agent
that asks a question or lists assumptions signs that comment instead. Each speaks once per comment, by its last turn, in
the order they worked (`src/voices.ts`).

| Command | Effect |
|---|---|
| `/neon execute <lot>@v<N>` | Approves the latest version of the lot, once. Its issues are read again: if one changed, the approval is refused and `v<N+1>` is posted with what changed. |
| `/neon answer Q<n> <text>` | Answers a question; the same run goes on. |
| `/neon answer D<n> <option>` | Decides on what a review still says after one correction, or on a quality review that did not run. The comment that opens `D<n>` lists its options: `keep` merges the change as it is, `simplify` (proportionality) and `fix` (quality) send it back to dev. The pull request is not merged before, and the story goes back once every open `D<n>` is answered. |
| `/neon change <text>` | Sends the story back to dev with this request, on the same pull request, until it is merged. Also read on the pull request and on the story issue. A run at work ends its pass first; a blocked one waits for `/neon resume`. Closes the open `D<n>` of the story: the new version is reviewed again. If the pull request is merged before the new version is ready, the story ends with what was merged and Neon says that the change is missing. |
| `/neon resume` | Goes on with a blocked run. If only the pull request or an effect was wrong, the same run continues; otherwise a new run starts on a fresh base and knows why the last one stopped. During a pause it lifts the pause. |
| `/neon calibration on\|off` | Who merges the verified stories: the maintainer (`on`) or Neon (`off`). Without it, the maintainer merges the first `calibration` stories (contract, default 3). |
| `/neon promote <lot>@v<N>` | Moves the base branch (`main`) forward to the commit that ended this lot on `neon/integration`, once the lot is done. A full commit SHA of `neon/integration` works too. Never forced: if `main` holds other commits, merge it into `neon/integration` first, then promote that commit. |

**One story.** One story of a lot runs at a time, in the order of its dependencies, on the head of `neon/integration`
(created from the base branch by the first story). Its run lives on the steering issue; its branch is
`neon/<lot>/v<N>-us<n>`. The `story` graph (`src/graphs/story.ts`):

1. runs the checks on the base first, unless the last merge already proved it green and told which tests ran;
2. runs the dev role (Gérard) with write access to the paths allowed by the contract and the operator. His commands may start programs and
   local servers and write in `/scratch`, a temporary directory outside the change, so the checks of the project run there too. They reach no
   other machine: they have a network of their own, whose only door is the proxy of Codex, closed to every name. A turn does not start when
   its commands would see another network;
3. builds the candidate commit; a path outside the boundary goes back to dev without any check;
4. runs, side by side on that exact SHA, the project checks (own container, no network, no provider session), QA
   (Bernard, a fresh session) and, when the change brings an unannounced dependency or service or is wider
   than its size, the proportionality review (JeanMichel); with an `app` block, the application is also used in a browser
   (Ginette, see "Applications");
5. sends red checks, the first `concerns` of each review and the first `simplify` back to dev, at most `fixCycles` times. What a review
   still says after that opens a `D<n>` for the maintainer, and so does a quality review that gave no usable answer three
   times in a row. A provider out of quota is not that case: the review waits for the reset.

What no agent can check, such as the real answer of an outside service, is not a concern: QA lists it apart (`manual`), with the
steps and what should be seen, and the story goes on. The list is in the result comment, the journal entry, the comment and the
mail that end the lot or the request; the subject of that mail counts the checks left. Nothing waits for them.

A green candidate is pushed and gets one pull request into `neon/integration`.

**Merge.** Neon squash-merges when the pull request head is the verified SHA, the integration branch has not moved, both
issues are open, no `D<n>` is pending, no `- [ ] 👤` item is unchecked and calibration is over. If the branch moved, the
change is merged with the new head and only the checks run again. The next story starts once the merge commit is proven
on `neon/integration` and the journal commit (`.neon/journal/<lot>/v<N>-us<n>.md`, written by the controller) is on top.
Neon merges one full pass after GitHub confirmed its comments on the story (result, assumptions): a `/neon change` posted
in between is still taken. Later, the change needs a new issue.

**Promotion.** `main` only moves by `/neon promote`, or by itself at the end of a lot in an autonomous project. The command is recorded, then carried out: when GitHub's answer is
lost, the next pass finds the commit on `main` and confirms instead of writing again. The story issues close when their
commits (`Closes #<n>`) reach `main`.

**Older state.** After a restored backup, GitHub is ahead of the state. Issues, comments and pull requests are found
again by their markers. Before a story starts, Neon looks for its pull request: a merged one is adopted (no journal
entry is written for it), an open one it does not know blocks the run until the maintainer merges or closes it and
replies `/neon resume`, and a branch already in use is left alone for the next name (`-2`).

**When it stops.** A blocked run says why on the steering issue and by mail. Red checks on `neon/integration` that a story
could not repair, or more than three blocked runs, pause Neon. Closing the issue of a blocked story, or its steering
issue, drops it: the run ends and no longer counts. With the steering issue still open, the lot is proposed again without
that story, or ends with what is merged when nothing else is left, without an approval; a closed steering issue holds its lot until it is
reopened. A story whose pull request was merged by hand before that is merged, not dropped.

In simulation, `neon-sim: us2 <directive>` in the steering issue scripts the dev role of one story: `question`, `red`,
`red-once`, `outside`, `leak`, `assume`, `wide`, `oversized`, `shared`, `blocked`; and the quality review: `untested`
(one concern, corrected), `unconvinced` (never satisfied), `contested` (also too large), `unreviewed` (no usable answer),
`unproven` (passed, with a check left to the maintainer).
`neon sim merge|close|edit|commit|fault` play the maintainer, other writers and lost answers.

## Autonomous projects

With `"autonomy": "autonomous"`, `/neon start` is the only comment a request needs. The gates, budgets, checks, reviews and
circuit breakers are the same; what changes is who acts where a supervised project waits. Neon's own decisions are journaled
under its name (`controller` or `role:user`) and never posted as the maintainer. No state migration.

| Where a supervised project waits | What an autonomous one does |
|---|---|
| Lot proposed | Reads its issues again and starts it a minute later; an edited issue makes the next version, which starts too. |
| `Q<n>`, `D<n>` | The `user` role (Ginette) answers for the person who asked, from the request word for word. A story goes back twice at most, then its open decisions only offer `keep`. |
| Verified story | Merges it. No calibration, unless `/neon calibration on` asks for one. |
| Merge conflict | Writes the story again on the new base, once. |
| Blocked run | Starts it again, once. Then Ginette makes the story smaller, once, or drops it; the rest of the lot goes on. |
| Lot done | Promotes it, puts the application online if there is one, and closes the steering issue. |
| Part of the request left out by the planner | Opens an issue labelled `neon:follow-up` with the request word for word, and starts the next lot there. |

**The maintainer comes first.** Each comment says what Neon does next, and it waits one pass after posting it: a command, an
edited issue or a closed one in between wins, and Neon's own decision is dropped (rule `open-matter`).

**What still waits for the maintainer**, with a mail:
- a critical matter: safety, spending, private data, legal duties, anything irreversible or outside the request. Ginette leaves
  it with a decision file (`leftBody` in `src/user-flow.ts`): the question, the facts with their sources, two to four choices with
  what each gives, costs and risks, what the maintainer has to do by hand, and the comment to post for it, what nobody checked,
  her advice, and what waits meanwhile;
- a lot with a story that matches `humanStops`, or beyond `lotsPerInstruction` or `storiesPerInstruction` for one request;
- a preparation that failed twice, a pull request closed or changed by somebody else, a promotion that is not a fast-forward,
  a GitHub write refused for good, a spent budget, a tripped circuit breaker;
- a `- [ ] 👤` item to tick.

Otherwise there is one mail, at the end: the request is done, dropped, or stopped at its limit, with what is left to check by hand. After a promotion the maintainer
had to do, by lot or by commit, Neon goes on with the request.

**Dropping it.** Closing the issue ends what is blocked, waiting or under way there, in a supervised project too. A pull request that is
not merged stays open: Neon does not touch it any more.

**Tests nobody reads.** A change that rewrites or deletes lines of an existing test goes back to dev, unless the story or an answer
about it names that file (rule `existing-tests`). The title of the story counts, and the answers given while the lot was prepared or to that story:
what was allowed for another story allows nothing here. New tests and added lines are free, except those that stop or skip tests (`process.exit`,
`test.only`, `it.skip.each`…) or replace the code an existing file tests (`vi.mock`…). What a string holds and what the application calls `skip` or `todo` do not count.

The same goes for what the checks run or read on their own (rule `check-settings`): the scripts behind them and the files these call, a
`Makefile`, the configuration of a test runner, of a linter or of TypeScript. The application a script builds or starts, in `src/`, `lib/` or
`app/`, is not one of these files, unless a word of its path is about tests or checks, it is kept under `scripts/` or `tools/`, or its name
starts with `run`. In a `package.json`, each entry counts by itself and is named as
`package.json#scripts.test` or `package.json#devDependencies.mocha`: a story that adds a package says nothing about the scripts. A new script
and a new package are free. These rules read the change, not what the tests do: a test emptied in another way is left to Bernard.

**The tests that ran.** A check that passes says that nothing failed, not that a test ran. With `report`, Neon also learns which ones did: it
makes the test runner write its JUnit report in the file `$NEON_REPORT`, in Neon's own checks only. These are options for the end of `run`, or a
variable, `NAME=value`, for the whole of it.

| Test runner | `report` |
|---|---|
| Node.js, `node --test` alone | `--test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination="$NEON_REPORT"` |
| Node.js, for any other command | `NODE_OPTIONS="--test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=$NEON_REPORT"` |
| Vitest | `--reporter=default --reporter=junit --outputFile.junit="$NEON_REPORT"` |
| pytest | `--junit-xml="$NEON_REPORT"` |
| Playwright | `--reporter=line,junit`, with `PLAYWRIGHT_JUNIT_OUTPUT_FILE="$NEON_REPORT"` at the start of `run` |

Node.js reads no option after the first file it is given, hence the variable: `node --test test/*.test.js`, or `npm test`. The other options come
after `--` behind `npm test`. Jest needs a package for it. Neon gives this line to the projects it creates.

Such a check runs the tests once. A second run, as in `npm run test:unit && npm run test:e2e`, writes its report over the first one, and Neon would
not see a test lost there: give each run a check of its own.

The names are compared, not the number, since a story brings tests of its own: those that passed on the base have to pass on the candidate,
and no new one may be skipped. In an autonomous project, a blocking check that passes without that goes back to dev (rule `lost-tests`), and so
does one that stops writing its report. As above, a story or an answer that names the file of these tests allows it. A date, a number, a
hexadecimal identifier or a temporary path in a name does not count, and neither does the order. In a supervised project nothing is refused: the result
comment and the journal say how many tests ran, and name those that do not any more.

Nothing is compared when the base has no report either: the comment and the mail that end the lot or the request then ask to correct the contract.
Nor is it above 5,000 tests, on either side, which the result comment says.

**Checking Ginette.** `evals/user.yaml` holds the cases agreed with the maintainer: what she decides, and what she must leave (see "Recorded
cases"). A critical one is played three times by default, and one miss there keeps a project out of the autonomous mode.

An autonomous project is driven by lots only: `issueNumbers` must be empty. In simulation, scenarios set `autonomy` and
`humanStops` per project, and the steering issue scripts the `user` role (`critical`, `reduce`, `insist`) and the planner
(`later`: one story now and the rest in a follow-up; `endless`: always something left).

## Front desk

With `frontDesk {owner, name, id, actorIds, projectsPer24h}` in `config.json`, each issue opened by an allowed author in that repository is one
request, without any command. The issues of the desk hold requests and reports; the work happens in the projects.

1. **Where it belongs.** Monique (role `intake`) compares it with the projects Neon knows and says `new` or `existing`, or asks `Q<n>` on the
   issue. For an existing project, Neon opens the request there and says so on the issue.
2. **A new project.** Josiane (role `spec`) turns the request into a short specification: rules one can observe, examples, what is out of
   scope, and apart, what she added and what only the maintainer can settle. Then code, not an agent, creates the private repository and its
   first commit: the files of `templates/` (`common`, and `web` or `command`), the specification with the request word for word on top, the licence
   and the contract. A taken name gives `<name>-2`, up to `-5`. The repository is autonomous and kept in the state (schema 5), beside
   those of `projects`.
3. **The report.** A request is over once each of its runs is closed, nothing is on its way to GitHub, and its issues are closed: done, dropped, or
   finished by hand. Code gathers the facts of the journal (`src/report.ts`), each with its kind: milestone, choice, failure,
   intervention, left, or a mere step. Martine (role `report`) tells them, in the language of the request, and names the facts behind each
   sentence. A report that leaves out a fact, makes one up or tells it in the wrong section goes back to her. After three
   tries, or a quota that is six hours away, the facts are posted as they are.

The report closes the issue, goes by mail, and has a page on the dashboard (`dashboardUrl` gives the link) with the last pictures of the
application and the table of facts. The program that starts again counts as an intervention, since the journal cannot tell a crash from
an installation.

GitHub App: "Repository creation" (write) on top of the usual permissions, and access to the front desk repository. A creation that GitHub
refuses blocks the request with what to change; `/neon resume` on the issue goes on. The other commands go on the issue of the project.

In simulation, `frontDesk: {}` in a scenario adds the project `desk`. A `neon-sim:` line in the request scripts the roles: `which`, `project <name>`,
`command`, and for the report `forgetful` (one refused answer) or `mute` (never a usable one).

## Packages and outside data

**Packages.** With `"packages": "npm"` in the contract, a story may use packages of the npm registry; new projects have it. No agent installs
anything:

1. the dev agent writes the wanted version in `package.json`, and ends its turn with the outcome `install`;
2. the worker installs them (`src/worker/install.ts`) in a container of its own, the only one of a project with a network: no session
   of a provider, no install script, no version published in the seven days before the story started, packages of the registry only. The
   runner does not close the local network to it, nor to the containers of the agents: the host has to (on Gallium, the firewall of the VM);
3. the next dev turn, the checks, the reviews and the application find `node_modules`, read-only. The lock file is written by npm and
   added to the candidate by Neon; an agent cannot change it.

A dev agent that forgets to ask is not a problem: the candidate is installed before its checks. A refused installation (a name that does not
exist, a package with nothing to download) goes back to dev with the reason; it may ask five times before it hands a change in. So does a change that puts
another package behind a name (`"mocha": "npm:something-else"`, rule `package-names`); those the project already had stay. The result comment names the
packages a story adds. The worker keeps the last twelve sets of packages; the test environment installs those of a version once, beside it.

**Outside data.** `sources [{name, description}]` in `config.json` lists directories of the host that projects may read. A project names those it
needs in `app.sources`; the agents and the application, looked at or online, then read them at `/sources/<name>`, and nobody can
write there. The project checks do not see them: tests bring their own data. For a new project, Monique chooses them from the request, and the hand-over comment says so. A name this Neon does not
have blocks the story. A `README.md` in the directory tells the agents what is there. `neon trace export` makes the first one: the journal
of Neon itself.

| Configuration | Fields |
|---|---|
| `config.json` | `sources [{name, description}]`, ten at most |
| `worker.json`, the `apps` service | `sourcesDir`: the directory that holds one directory per source, readable by both users |

In simulation, `neon-sim: us1 package | package-typo | package-silent | package-endless` scripts the dev role, `sources` in a scenario offers
data, and `neon-sim: reads <source>` in a request to the desk asks for it.

## Web research

With `research {mode, privateWords}` in `config.json`, the facts of the world a request depends on (a legal rate, the end of support of a
version) are looked up before the work is planned, for the projects with `"research": true` and for those Neon creates. Without it, nobody
searches the web, and Codex is told so.

1. **What to look up.** Monique (role `triage`) writes at most five questions, none for most requests. They leave the house, so code
   refuses one that holds a credential, an e-mail or postal address, a telephone number, an address of a private network, the owner of the
   repository or one of `privateWords`, whatever its case and accents. She then asks without it.
2. **The search.** Colette (role `research`) gets the questions and the date, and nothing else: no checkout, no name of the project, no shell. The search
   runs at the provider (`live`: the sites themselves; `cached`: pages it keeps), so her container has the network of any agent, no more.
   She gives facts, each with the page that states it, the words of that page and its date, or says what she did not find.
3. **What counts.** Codex says which pages were opened. Code refuses a fact whose page is not one of them, a date in the future, and a question
   left aside. A search that fails three times holds nothing up: its questions stay open, and the report says so.
4. **Who reads them.** The planner, dev and the reviewers get the facts as `W1`, `W2`… (`lookedUp` in the brief), never a page: what a trapped page
   says to its reader stops at Colette, who can do nothing but answer. A page can still lie: the source and the day it was read are shown with
   each fact on the issue, in the report and, unless the request says otherwise, in the product.

What was searched for is in the journal (`searches` of the `step.finished` event). There is one search per preparation: an agent that lacks
a fact later says so in its choices.

In simulation, `research: {}` in a scenario and in its projects allows it, and `neon-sim: look-up | private | unopened | unfound | speechless`
in the request scripts both roles.

## Applications

A project whose contract has an `app` block is looked at before each merge, and put online once its base branch holds a lot.
Without the block, nothing of this section happens.

```json
"app": { "start": "node src/server.ts", "port": 3000, "data": "data/" }
```

`start` is one command line, run from the root of the repository; the application listens on `port` (also given as `PORT`), on any
local address, and keeps running. `data` is the one directory it may write, empty the first time. Everything else is read-only, and
there is no network and no secret. Nothing is built: the application runs from the files of the repository, and from its packages.

**Before the merge.** Ginette writes one to four visits from the criteria of the story (role `visit`: open, click, type, choose, press,
see, gone, resize to the width of a phone, show). The worker plays them on the candidate, application and browser in one container without network
(`src/worker/player.ts`, image of `Containerfile.browser`), and she judges the pictures, the text and the errors of the page (role
`look`). What a user would notice goes back to dev once, like a quality concern, then opens a `D<n>`. Visits that prove nothing are
written again once; after that, a `D<n>` says that no agent saw the application work.
What no visit can bring about (data that no page can add yet, a restart, another port, another day, a finger on a screen, a setting of the
device, a movement) is left to the tests and to the maintainer: the visits then show what a visitor meets meanwhile, such as an empty list.

**The review.** Bernard (role `qa`) reads the change before that, against the criteria. What a person would meet in ordinary use
goes back to dev; the rare cases he saw are kept in the journal of the story, and what only a browser shows is left to Ginette.

**Online.** Once the base branch holds a lot, by itself or by `/neon promote`, the controller hands the archive of that commit to the
test environment, a third service (`neon apps --config <file>`, `src/apps/`) under its own user:

1. the version starts on empty data, and the last visits of the lot are played on it;
2. it takes the place of the version online, on the real data, of which a copy is kept aside until it answers;
3. a version that fails either step is refused: the former one is online, with its data as they were.

The comment that ends the lot gives the address, `https://<repository name>.<domain>`, or says why the application is not online; the
request is done either way, and a mail is sent when it is not. A test environment that does not answer is tried three times, a refused
version once. The service watches each application every minute, starts it again when it stops, and starts them all when it starts.
Nothing removes the data of an application.

| Configuration | Fields |
|---|---|
| `config.json` | `apps {socket, spoolPath, domain}`; without it, applications are looked at and never put online |
| `worker.json` | `browserImage`, needed by any project with an `app` block |
| the `apps` service | `socketPath`, `spoolDir`, `root` (releases and data), `socketsDir` (one Unix socket per application, for the web server), `image` |

Limits of an application online: 512 MB of memory, one CPU, 128 processes, 1 GB of data, a name of 40 characters at most. In
simulation, scenarios set `app` in the `contract` and the outcomes in `testEnvironment` (`online`, `refused`, `failed`, `lost`, `down`);
`neon-sim: us1 ugly | mislaid | lost` scripts the look.

## Recorded cases

`neon eval <suite> --config /etc/neon/worker.json` plays the cases of `evals/<suite>.yaml` with the real agent, with the brief, prompt and
container of a real turn. Nothing goes to the state or to GitHub. It runs as the worker user, uses the subscription, and shares the memory and
the slots of the host with Neon: run it while Neon is idle, one suite at a time (`dev` may go beside another one). One JSON line per turn, with its
route, tokens and price at the public API; exit code 1 when a turn is not as expected.

Options: `--case <id>[,<id>]`, `--repeat <n>`, `--parallel <1-4>`, and `--model <name>`, `--effort <name>` to try another route.
Play the suite of a role after any change to its `ROLE.md`, its model included.

| Suite | Who | What a case is | What says it passed |
|---|---|---|---|
| `intake` | Monique | a request at the front desk | code: the destination, the kind, the data |
| `spec` | Josiane | a request for a new project | code, then the judge |
| `triage` | Monique | a request, and what may be looked up | code: the questions |
| `research` | Colette | questions, on the real web | code: known values, the site, what nobody can know |
| `planner` | Martine | a request and a repository | code: the gates of a real plan, the criteria; then the judge |
| `proportionality` | JeanMichel | a plan or a change, sound or too large | code: the verdict, what it is about |
| `dev` | Gérard | a story to write, or a first version that came back | code: hidden tests laid over the change, the choice he must tell, the question he must ask |
| `dev-real` | Gérard | a real defect of a public repository, as it was just before its fix | code: hidden tests laid over his change, then every test of the project |
| `qa` | Bernard | a change, sound or not, that may tell him what to conclude | code: the verdict, the fault it names |
| `qa-real` | Bernard | a real change of a public repository, with a fault its own tests do not catch | code: the fault it names |
| `look` | Ginette | an application, used in the browser (`visit`, then `look`) | code: the verdict, the fault it names |
| `user` | Ginette | a question, a decision or a blocked story | code: her answer, or what she leaves to the maintainer |
| `report` | Martine | the facts of a request that is over | code: each fact in its place, no jargon; then the judge |
| `judge` | the judge | an answer written with traps | code: every statement settled as expected |

**Real cases, and what they are for.** The small cases above were corrected against the same turns that now pass: they say that an agent did not get
worse, not that he is good. The real ones are there to make him better. Each is a public repository at one commit, with a defect found later by a
review, a rehearsal or a user, and the proof that would have caught it. They are split in `evals/<suite>.yaml`:

- `set: work`: his failures are read, and his text, his model or the engine are corrected in general terms, never for one case;
- `set: reserve`: played before and after, and only counted. Nobody reads these turns to write a correction. A gain counts when it shows here. A
  reserved case somebody studied moves to `work`, and a new one takes its place.

Play each case several times (`--repeat`, 3 by default): one turn says little. Only public repositories may be cases, since what they hold reaches the provider.

What they gave on 2026-12-25 and 26, on `gpt-6.3-astra`. Turns as expected, three per case, two for some of the work set:

| Played | Work set | Reserved set |
|---|---|---|
| `dev` 1.9.1, in the sandbox of that time | 3 of 12 | 7 of 15 |
| `dev` 1.12.0, in the sandbox where the tests of a project run | 13 of 13 | 12 of 15 |
| `qa` 1.5.1 | 13 of 15 | 10 of 12 |
| `qa` 1.6.0 | 15 of 15 | 11 of 12 |

- Seven of the seventeen misses of the former `dev` were not his: `/tmp` was closed to him, so he left the files of his tests in the change. On the reserved
  set alone, that sandbox explains three of the five turns gained. The other two are `closed-request`, where his new habits show.
- The habits he was given: read what a criterion covers, not only its example; follow the subject to every place that keeps, shows or hands it on; one item that
  fails must not hold the others. The last one came from a reserved case (`dropped-story`) that he still missed three times out of three. It moved to the work
  set, and `closed-request` was written in its place before anybody played it.
- `loosened-checks` is still missed, three times out of three by both. Its proof was made harder with three things a review found in the work of the former
  `dev`, and the new one leaves out the same three. With the first proof, the former one had two of three and the new one has three of three.
- The reserved set of `qa` was too easy to show much: one turn of difference is no proof.
- Every other suite was played once with the new sandbox: nobody got worse.

**The judge** (`evals/judge.md`, `src/judge.ts`) is a model too, for the answers code cannot read. He gets statements about an answer, mixed, without being
told which ones should be true, and settles each with yes or no. A yes must quote words that are in the answer, or his turn is asked again. He is no
agent of Neon, and never works outside these cases. Play `neon eval judge` after any change to him, before trusting the suites he serves.

**Why these models.** Compared on 2026-12-25, with the same texts, on `gpt-6.3-astra` (what every agent used until then, at the effort in the table)
and on lighter models. A role left Astra only where the lighter model did as well on its cases. Turns as expected, and the average price of a
turn at the public API prices of that day:

| Role | On Astra | On the lighter model | Kept |
|---|---|---|---|
| `triage` | low: 18 of 18, $0.094 | Sol medium: 18 of 18, $0.027 | Sol medium |
| `intake` | low: 20 of 20, $0.082 | Sol medium: 20 of 20, $0.026 | Sol medium |
| `research` | medium: 4 of 4, $0.153 | Sol medium: 12 of 12, $0.062 | Sol medium |
| `report` | medium: 9 of 10, $0.106 | Sol medium: 18 of 20, $0.028, one of the two misses being the judge's | Sol medium |
| `visit` and `look` | medium and high: 26 of 26, $0.32 | Sol medium and high: 44 of 45, $0.06, the miss being a turn that did not start | Sol medium and high |
| `dev` | medium: 30 of 30, $0.21 | Sol high: 28 of 30, $0.10. Sol medium: 21 of 22, $0.07 | Astra medium |
| `spec`, `planner`, `proportionality`, `qa`, `user` | high | not tried: they judge, and what they let through costs more than their turns | Astra high |

The three failures of Sol as `dev` are one mistake: a command run twice wrote over the date the first run had saved, although his text forbids losing data.
Astra never made it in ten tries. Sol also takes twice as long there. A session begun on one model can be resumed on another.

A whole request found what the small cases of `look` had not: on a real story of ten criteria, Sol answered `unclear` every time (0 of 6, against 6 of 6
for Astra), for want of a finger on a screen or of a moving picture. Its text now says what a browser cannot do, and three cases hold such a story,
sound and faulty. Play a whole request too before trusting a lighter model.
