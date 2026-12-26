# Architecture de Neon minimal

[Dossier de spécification](README.md) · [Workflows](03-workflows.md) · [Contrats et reprise](04-contrats-et-reprise.md)

Une VM Debian exécute le service de contrôle. Celui-ci relève les commandes dans GitHub, conserve les reprises dans SQLite et publie le résultat. Un worker séparé ouvre les sessions Codex ou Claude Code sous Podman rootless. GitHub conserve le ticket, les décisions et la PR. Le POC s’arrête à une PR ordinaire vérifiée sur un seul dépôt privé fictivement nommé `ORG/example-app`.

## Topologie

```mermaid
flowchart TB
    U["Mainteneur"] -->|Issue et réponses| GH["GitHub Free · dépôt privé"]
    GH -->|PR ordinaire| CI["GitHub Actions · CI du dépôt"]
    subgraph H["Hôte Proxmox"]
        LEG["LXC historique · service Multica"]
        subgraph VM["VM Debian dédiée · neon-poc"]
            N["neon-poc.service · contrôle"]
            DB["SQLite · état persistant"]
            S["Socket Unix · exécution autorisée"]
            W["neon-worker · Podman rootless"]
            V["Vérificateur · conteneur hors ligne"]
            N --> DB
            N --> S --> W
            N --> V
        end
    end
    N -->|HTTPS sortant · relève et publication| GH
    W -->|Session CLI native| M["OpenAI ou Anthropic"]
```

Le compte de contrôle possède l’identité GitHub App. Le compte worker possède les connexions aux CLI et les répertoires d’état des sessions du modèle. La VM constitue une frontière d’exploitation entre ce code et les autres services du homelab. Le POC fonctionne avec des connexions sortantes et un accès d’administration habituel au serveur. Il n’expose aucun endpoint webhook.

L’estimation initiale est de **2 vCPU, 4 Gio de RAM et 30 Gio de disque** pour un seul worker et une vérification courte. Mesurer la mémoire maximale, l’espace consommé par l’image et le checkout, puis ajuster avant d’augmenter le parallélisme. Un déploiement du POC s’effectue dans une VM distincte du LXC historique. La configuration et le cycle de vie de Multica restent séparés pendant la recette de migration.

## Composants

| Composant | Choix | Responsabilité |
|---|---|---|
| Supervision | TypeScript strict sur Node.js 24 LTS épinglé, `neon-poc.service` | Polling, états, file, décisions de passage, réconciliation GitHub et journaux structurés. |
| GitHub | `octokit`, GitHub App dédiée, API REST | Issues et commentaires, lecture des branches, publication d’une branche réservée et ouverture de PR. |
| Persistance | `node:sqlite`, migrations SQL versionnées | Inbox dédupliquée, outbox réconciliable, runs, tentatives et métadonnées de reprise. Le module est en *release candidate* dans Node 24, donc l’installation valide `DatabaseSync` sur la version épinglée. |
| Contrats | Zod, types TypeScript, fichiers JSON | Configuration du projet, sorties d’agents et validation du protocole d’exécution local. |
| Exécution locale | `neon-worker.socket` et `neon-worker.service`, Podman rootless | Demandes bornées, profils d’authentification distincts, conteneurs nommés par tentative et nettoyage contrôlé. |
| Agent par défaut | Codex App Server, JSON-RPC sur `stdio` | Session Codex native et signal de limite d’usage exploitable dans les événements structurés. |
| Agent de secours | Claude Code CLI, sortie `stream-json` | Nouvelle session native qui reprend la même copie de travail avec un dossier de reprise explicite. |
| Vérification | Git, archive d’un SHA exact, conteneur sans réseau | Vérification locale du commit candidat. La CI hébergée ajoute une preuve indépendante lorsque le dépôt l’a configurée. |
| Tests du moteur | `node:test`, doubles d’adaptateurs et de GitHub | Crashs reproductibles, déduplication, entrées hors périmètre et erreurs terminales de fournisseur. |
| Provisionnement | Proxmox, Terraform, Ansible, systemd | VM, utilisateurs, sockets, secrets, volumes persistants, image worker, unité de contrôle et supervision. |

[Node.js et SQLite](https://nodejs.org/download/release/v24.22.1/docs/api/sqlite.html) · [Octokit](https://github.com/octokit/octokit.js) · [Podman run](https://docs.podman.io/en/latest/markdown/podman-run.1.html)

## Frontières de confiance

```mermaid
flowchart TB
    U["GitHub · données du ticket"] -->|Validation des auteurs et commandes| C["Contrôle · identité GitHub App"]
    C -->|Requête typée sur socket| W["Worker · UID séparé"]
    W -->|Montage du checkout et de sa propre session| A["Agent · conteneur rootless"]
    A -->|Patch et résultat structuré| P["Publication · clone propre"]
    P -->|Archive du SHA candidat| V["Test · conteneur hors ligne"]
    V -->|Verdict lié au SHA| P
    P -->|Branche réservée et PR| U
```

- Installer la GitHub App sur les seuls dépôts retenus. Utiliser une identité d’installation distincte et des jetons renouvelés à expiration. Accepter les commandes seulement pour les identifiants GitHub autorisés côté contrôle. Le corps d’une issue, les commentaires et les fichiers du dépôt fournissent des données à l’agent. La politique de contrôle, les droits et les paramètres de publication proviennent de la configuration de l’opérateur.
- Seul le compte `neon-control` ouvre la socket Unix, lit sa base et charge la clé d’App. Le service worker s’exécute sous le compte `neon-worker`. Son interface accepte une opération déclarée, un identifiant de tentative et un profil connu. Le worker dérive les chemins sous un spool privé partagé par ACL. Il contrôle le chemin canonique, le propriétaire et l’absence de redirection par lien symbolique. Aucune commande shell, argument libre ou cible arbitraire ne traverse cette interface.
- Un checkout est indépendant pour chaque issue. Son Git et ses objets résident dans le répertoire monté. Le cache d’origine et la copie de publication restent dans le domaine du contrôle. Le conteneur reçoit son checkout, un répertoire temporaire, la connexion du seul fournisseur actif et les entrées nécessaires à la tentative. La clé GitHub App, les jetons d’installation, la socket de contrôle, le socket Podman, le Git de publication et les secrets du homelab restent hors des montages du worker.
- Les fichiers de la session native persistent entre les tentatives du même fournisseur. Ils appartiennent au worker, dans des répertoires fermés et séparés par fournisseur. En cas de bascule, seule la preuve de travail indispensable est transmise au second fournisseur. La séparation des UID et des montages limite ce que l’agent peut lire. Le worker peut accéder à la connexion native qui lui a été fournie. Traiter ce stockage comme un secret et exclure ces répertoires des journaux, archives de vérification et rapports de diagnostic.
- Les limites d’exécution du conteneur couvrent CPU, mémoire, processus, temps et espace disque. Le système de fichiers de l’image est en lecture seule et les capacités supplémentaires sont retirées. La VM agents n’a pas de routes utilisables vers les services internes sensibles. Le worker dispose des sorties Internet nécessaires au fournisseur et à ses dépendances autorisées. Le préflight prouve que les CLI fonctionnent avec les restrictions prévues. Si Podman ou le sandbox natif sont indisponibles, la tâche reste bloquée pour correction de l’environnement.
- Le runner ne reprend jamais l’environnement ou le Git configuré par le modèle pour publier. Le contrôle exporte un patch comprenant les modifications et les créations de fichiers, valide le format et les chemins, puis reconstruit un candidat dans un clone propre basé sur le SHA attendu. Le contrôle fixe ses propres arguments Git, son environnement et son transport. Les fichiers sensibles et les formes de changements non autorisées sont rejetés avant application.
- Le vérificateur reçoit une archive du commit candidat sans historique Git, sans clé et sans connectivité réseau. Il lance le script approuvé, par arguments explicites. Le contrôle publie seulement le SHA qui vient de passer ce test. Une correction, une nouvelle base ou une mutation du candidat invalident la preuve et déclenchent une nouvelle vérification.

Le nom réservé de branche est `neon/issue-<numéro>`. Le code du compte de contrôle refuse le push hors de ce périmètre et ne force pas de mise à jour distante. GitHub Free sur un dépôt privé ne fait pas respecter cette restriction au moyen d’une protection de branche native. La permission GitHub `Contents: write` est attribuée au dépôt. Le dispositif local réduit l’exposition de cette permission et la fusion reste une décision humaine au POC.

[Authentification d’une installation GitHub App](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation) · [Permissions des GitHub Apps](https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps) · [Branches protégées](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches) · [API des pull requests](https://docs.github.com/en/rest/pulls/pulls)

## Configuration d’un dépôt pilote

Le dépôt produit décrit le parcours de vérification et les documents de référence dans `.neon/config.json`. Le moteur lit la version de ce fichier présente au **SHA de base contrôlé**. La politique externe de l’opérateur borne les projets enregistrés, les identités habilitées, les chemins modifiables, la branche de base et les commandes que le worker peut lancer. Une divergence entre configuration de dépôt et politique opérateur bloque avant exécution.

| Donnée | Emplacement | Exemple fictif |
|---|---|---|
| Références produit et contrat de tests | `.neon/config.json` suivi dans le dépôt | `AGENTS.md`, `docs/specs/`, `scripts/neon-verify.sh` |
| Projet enregistré, issue pilote, commande et droits | Configuration de l’opérateur dans la VM | `ORG/example-app`, issue autorisée, `/neon start`, base `main` |
| Chemins autorisés et profils de départ | Politique de l’opérateur | `docs/neon-poc/`, Codex puis Claude, une exécution active |
| Credentials GitHub et fournisseurs | Stockage sous l’identité qui en a besoin | Clé d’App côté contrôle, profils CLI persistés côté worker |
| État de reprise | Volume privé de Neon | SQLite, checkout par issue, identifiants de tentative et traces filtrées |

Les agents reçoivent uniquement les références BMAD concernées et la révision Git de référence. Le POC configure une tâche de documentation ou une maquette fictive, avec vérification déterministe sans installation de dépendances en cours de tâche. La release du worker épingle les runtimes et les outils nécessaires.

## Authentification et politique de quota

Connecter Codex avec le compte ChatGPT sous l’identité worker. Un hôte headless peut utiliser le flux device code documenté. Connecter Claude Code au plan Claude sous la même identité d’exécution, avec son répertoire d’authentification indépendant. La phase de recette vérifie les deux modes de connexion et la politique de crédits supplémentaires des comptes avant d’activer le secours. Les clés API, les recharges automatiques et la bascule facturable restent des configurations distinctes du POC sur abonnements.

Le contrôleur déclenche le secours après un **événement terminal de quota Codex confirmé**. Il attend la fin du conteneur précédent, prend un état du checkout et lance une nouvelle session Claude avec le brief en cours, les réponses humaines, le SHA de base et l’état du travail. Une erreur transitoire, un défaut d’authentification ou un test rouge suit son propre circuit. Lorsque les deux comptes sont indisponibles, le run reste en attente avec une raison explicite. Une tâche suivante retrouve la priorité Codex après confirmation de sa disponibilité. [Contrats de quota et de reprise](04-contrats-et-reprise.md)

[Connexion Codex](https://learn.chatgpt.com/docs/auth) · [Codex App Server](https://learn.chatgpt.com/docs/app-server) · [Claude Code en mode non interactif](https://code.claude.com/docs/en/headless) · [Crédits personnels ChatGPT et Codex](https://help.openai.com/en/articles/12642688-chatgpt-rate-card-for-plus-pro-and-business) · [Crédits d’usage Claude](https://support.claude.com/en/articles/12429409-manage-usage-credits-for-paid-claude-plans)

## Architecture cible de livraison

```mermaid
flowchart TB
    I["US prêtes · même jalon"] --> W["Workers · branches par US"]
    W --> T["Revue et tests prouvés"]
    T --> G["Intégration sérielle · branche de recette"]
    G --> C["Candidat immuable · SHA et digest"]
    C --> D["Recette · environnement privé"]
    D -->|Validation du candidat exact| H["Promotion par service de release"]
    H --> S["Cible et test de bon fonctionnement"]
    D -->|Retour produit ou défaut| I
```

Une fois le POC accepté, le même moteur peut gérer plusieurs profils de tâches, puis plusieurs US indépendantes. Les workers conservent une branche par US. Une fonction d’intégration de confiance peut, après validation séparée, intégrer les candidats admissibles un à un dans une branche de recette nommée. À chaque intégration, elle vérifie les dépendances, la base courante et les contrôles du résultat intégré avant de débloquer la suite. Cette fonction applique des contrôles locaux sur une branche dédiée. Les limitations de protection native des dépôts privés GitHub Free restent applicables.

Le livrable de recette est construit depuis un commit intégré ou fusionné vérifié. Le manifeste relie au minimum **le dépôt, le SHA, l’identifiant du build, la vérification et le digest de l’artefact**. Le service de release consomme cet artefact précis et vérifie que l’exécution productrice autorisée a réussi sur ce SHA. Une empreinte fournie uniquement par le worker est insuffisante. Une approbation porte sur le candidat immuable. Toute nouvelle révision doit obtenir une nouvelle preuve et une nouvelle approbation.

L’identité de release est distincte des comptes agents et du compte de publication GitHub. Elle seule rejoint la cible privée avec les droits de déploiement nécessaires. Les aperçus et les démonstrations s’exécutent sur une cible dédiée, alimentée par des fixtures. Le mécanisme de release conserve la dernière version validée, vérifie la disponibilité de la nouvelle version et revient à la précédente si le test final échoue. La version effectivement servie et sa référence sont reportées dans l’issue. Le POC livre la PR et ses preuves. Les étapes de recette et de promotion sont des jalons séparés.

[Environnements et protections GitHub](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments) · [Plan de réalisation](05-plan-realisation.md) · [Recette et exploitation](06-recette-exploitation.md)
