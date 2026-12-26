# Plan de réalisation

[Dossier de spécification](README.md) · [Architecture](02-architecture.md) · [Contrats et reprise](04-contrats-et-reprise.md) · [Recette](06-recette-exploitation.md)

Le chemin critique va du comportement observable hors réseau à un essai à une seule issue sur le NUC. Chaque lot finit par une preuve vérifiable. Les noms de chemins ci-dessous sont les conventions de réalisation du dossier. Les commandes d’administration s’appliquent après création des éléments correspondants.

## 0. Préparer le terrain

1. Choisir le dépôt privé pilote et sa branche par défaut. Vérifier la permission de lecture des issues et d’écriture des PR avec l’identité d’installation. Relever l’ID numérique du dépôt et ceux des utilisateurs autorisés, localement.
2. Créer deux issues pilotes autorisées dans la configuration locale. La première demande un choix de formulation dans un fichier de documentation fictif. La seconde sert au transfert Codex → Claude après une écriture partielle. Le diff admissible du POC se limite à `docs/neon-poc/**`.
3. Sélectionner une commande de vérification courte, déterministe et sans accès à des systèmes réels. Préparer son image avec les dépendances épinglées. L’exécution se fera hors ligne sur un export du commit candidat.
4. Réserver dans l’infrastructure le VMID, l’IP, le disque et les comptes de service. Vérifier la capacité restante, les accès de la station d’administration et le périmètre du plan Terraform.
5. Valider le coût attendu. Préparer un compte Codex connecté à ChatGPT et un compte Claude connecté à Claude Code. Confirmer les règles d’utilisation des crédits supplémentaires et les autorisations d’envoyer du code de ce dépôt aux fournisseurs.

**Sortie attendue** — référence du dépôt et des issues sur l’hôte privé, périmètre d’écriture attendu, contrôle de vérification vert sur la référence de départ et comptes choisis. Le code public utilise un dépôt d’exemple et des fixtures fictives.

## 1. Construire le contrôleur hors réseau

### Dépôt `neon-agents`

| Fichier ou dossier à ajouter | Travail |
|---|---|
| `runner/package.json`, `runner/package-lock.json`, `runner/tsconfig.json` | Node 24 épinglé, TypeScript strict, Octokit, Zod et lancement des tests `node:test`. Figer les dépendances et construire un paquet d’installation versionné. |
| `runner/src/config/` | Charger une configuration de confiance sur l’hôte et des règles du dépôt lues à la révision retenue. Valider les identifiants, les filtrages, les chemins, les versions et les limites. Échouer avant le polling si la config est invalide. |
| `runner/src/state/` | Créer les migrations SQLite, l’inbox, la file, les tentatives, les questions et l’outbox. Encapsuler le verrou et les transactions de changement d’étape. |
| `runner/src/github/` | Isoler l’authentification GitHub App, la lecture paginée des commentaires et l’émission des commentaires et PR. Rechercher un effet distant avant de rejouer une action incertaine. |
| `runner/src/workflow/` | Parser les deux commandes, construire les snapshots de travail, faire évoluer l’état du profil court et produire les effets attendus. Les fonctions de transition sont testables avec une horloge et des interfaces injectables. |
| `runner/src/worker/` et `runner/src/providers/` | Mettre en place le protocole local avec l’exécuteur, un adaptateur Codex sur stdio, un adaptateur Claude headless et des faux adaptateurs en test. Capturer les erreurs et sorties structurées, conserver le checkout et attendre l’arrêt du worker avant d’autoriser toute reprise. |
| `runner/src/publish/` | Construire le commit dans un clone de contrôle, vérifier le patch et la branche, appeler le vérificateur de commit puis réconcilier la publication et la PR. |
| `runner/Containerfile.worker` et `runner/test/` | Image versionnée des CLI, environnement de test déterministe, fixtures de protocole et simulations de crash. Aucun identifiant réel d’installation ou dépôt pilote. |

Implémenter d’abord le noyau avec un faux GitHub et deux faux fournisseurs. Les premiers tests couvrent un démarrage autorisé, un commentaire répété, une question/réponse, le refus hors périmètre et une PR simulée créée une seule fois après perte d’accusé. Ensuite, connecter les transporteurs réels derrière les mêmes contrats.

**Sortie attendue** — tests locaux au vert et paquet exécutable. Les tests de transition, d’authentification et de réconciliation tournent avec des fixtures ou un serveur local.

## 2. Déclarer le contrat du dépôt pilote

### Dépôt projet privé

| Fichier ajouté ou complété | Travail |
|---|---|
| `.neon/config.json` | Décrire la version du contrat, le chemin des consignes, le profil autorisé et l’identifiant du contrôle. La liste de dépôts et d’utilisateurs autorisés, les références d’images et la politique maximale restent dans la config locale du contrôleur. |
| `AGENTS.md` | Fournir les conventions du projet, les chemins de spécification et les commandes de vérification. Issu d’une révision approuvée, ce fichier donne le contexte de travail aux deux CLI. |
| `scripts/neon-verify.sh` | Exécuter le contrôle existant du dépôt ou le contrôle de fixture. Le script est sélectionné depuis une révision de référence approuvée. Le code testé vient du candidat. Renvoyer le code de sortie au service. |
| `.github/workflows/neon-poc-ci.yml` | Exécuter la vérification indépendante sur PR quand l’enveloppe Actions le permet. Déclarer les permissions en lecture et vérifier explicitement le SHA de tête. Si un mode de test du résultat de fusion est ajouté, publier séparément son SHA synthétique. |

Configurer une seule règle d’autorisation des chemins pour le pilote, avec des fichiers Markdown ordinaires dans le sous-dossier réservé. Amorcer un fichier Markdown suivi dans le sous-dossier avant de créer l’issue de bascule. L’agent peut proposer le texte de la modification. Les règles de publication et le choix du contrôle sont contrôlés par la politique de référence, qui n’est pas modifiable via le patch.

Exemple de contrat `.neon/config.json` à implémenter dans le lot 1. Le contrôleur résout `docs-poc` vers un script approuvé et une image épinglée. Les champs inconnus ou les chemins hors politique entraînent un refus au chargement.

```json
{
  "schemaVersion": 1,
  "instructions": "AGENTS.md",
  "profile": "poc-docs",
  "verification": "docs-poc"
}
```

**Sortie attendue** — référence stable du dépôt, un contrôle simple reproductible à partir d’un export du commit et deux issues prêtes. Aucun merge ou déploiement n’est nécessaire pour cette étape.

[Références déclenchées par `pull_request`](https://docs.github.com/en/actions/reference/events-that-trigger-workflows#pull_request)

## 3. Préparer l’infrastructure du pilote

### Dépôt d’infrastructure

| Fichier ajouté ou complété | Travail |
|---|---|
| `terraform/neon-poc.tf`, `terraform/variables.tf`, variables de l’environnement | Provisionner une **VM** Debian dédiée, sous le provider Proxmox existant. Réutiliser un template validé disponible, ou en provisionner un séparément. Prévoir 2 vCPU, 4 Gio de mémoire et 30 Gio de disque comme estimation à mesurer. |
| `ansible/inventory.ini`, variables du groupe `neon_poc`, `ansible/playbook.yml` | Déclarer le groupe du pilote et son play distinct. Aligner l’entrée DNS administrative sur les pratiques du homelab. |
| `ansible/roles/neon-poc/` | Installer le paquet Neon, Node, Git et Podman dans la VM. Déclarer les deux identités système, la configuration, les répertoires persistants, l’unité `neon-poc.service` et l’exécuteur via `neon-worker.socket`. Épingler les versions et protéger l’accès au socket. |
| Configuration privée du pilote | Provisionner la clé d’App par le coffre d’applications de l’opérateur. Provisionner les profils natifs de CLI par la procédure de connexion de chaque fournisseur, sous l’identité worker. Renseigner les ID de dépôts, d’utilisateurs et la révision de politique. |

Prévoir les espaces locaux `/etc/neon-poc/` pour la configuration, `/var/lib/neon-poc/` pour la base, les clones et les données de travail, et les sockets sous `/run/` gérés par systemd. Appliquer la frontière d’accès aux sous-dossiers et au socket dès le provisionnement.

Depuis la station d’administration, lancer les vérifications statiques et le plan avec le wrapper Terraform existant. Examiner le plan avant application et exiger que le service historique garde ses ressources. Dans le répertoire `ansible/`, exécuter `ansible-playbook playbook.yml --limit neon_poc --check` avec le coffre disponible, puis appliquer le play ciblé. Inspecter le contrôle de démarrage et journaliser les versions effectives.

**Sortie attendue** — VM joignable par l’administration, contrôleur et socket configurés, redémarrage local vérifié, aucune route entrante nécessaire à GitHub. Les essais de confinement sont verts avant d’activer l’entrée des tickets.

## 4. Brancher GitHub et les fournisseurs natifs

1. Créer une GitHub App privée, sans webhook, et l’installer sur le dépôt pilote autorisé uniquement. Accorder `Metadata: read`, `Issues: read/write`, `Pull requests: read/write`, `Contents: read/write` et `Checks: read` et/ou `Actions: read` si la lecture du verdict hébergé est activée. La clé de l’App reste dans la frontière du contrôleur. Enregistrer et tester les numéros d’installation sur l’hôte.
2. Contrôler les permissions App par des lectures sur le dépôt autorisé, puis prouver le refus sur un dépôt hors installation. Activer le polling en mode lecture et constater que les commentaires historiques ne démarrent pas de travail.
3. Sur l’exécuteur, épingler Codex et Claude Code. Compléter les sign-ins natifs. Faire une invocation courte en mode lecture sur une fixture et un test d’écriture dans le checkout dédié. Vérifier qu’aucune clé API du fournisseur ne supplante l’identité d’abonnement attendue.
4. Tester le périmètre du conteneur et les montages. Un test doit prouver l’écriture dans le checkout, le refus d’accès à la clé GitHub, l’absence du socket de contrôle dans le worker, et le comportement de la sandbox interne de chaque CLI.
5. Activer la file avec les deux issues autorisées. Poster une commande de démarrage puis suivre la recette complète avant d’élargir l’installation à d’autres dépôts.

**Sortie attendue** — preuve d’identité des deux CLI, réconciliation des commentaires réussie et clôture de la [recette POC](06-recette-exploitation.md), avec une PR ordinaire dans GitHub.

[Créer une GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app) · [Authentification d’installation](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation) · [Authentifier Codex](https://learn.chatgpt.com/docs/auth) · [Authentifier Claude Code](https://code.claude.com/docs/en/authentication)

## 5. Passer du pilote à un lot de développement

Le passage au lot suppose le succès documenté du POC. Ajouter les capacités dans cet ordre.

| Lot | Ajout | Critère de passage |
|---|---|---|
| **A. Plusieurs US BMAD** | Relier la révision de référence aux US et à leurs critères. Importer ou lier les US existantes. Reporter les dépendances natives dans GitHub. Tester l’ordre et commencer avec deux workers maximum, une US par checkout. | Deux US indépendantes continuent avec des checkouts distincts. Un prérequis effectivement intégré débloque la suivante. Une issue bloquée n’est pas lancée. |
| **B. Intégration de recette** | Cibler une branche d’intégration dédiée. Ajouter un intégrateur déterministe et sérialisé qui vérifie la tête de la PR, l’état de la base, les résultats du contrôle et, selon profil, le verdict du relecteur. Revalider après toute modification de tête ou rebase. | Un changement concurrent rend la preuve obsolète. La fusion retenue produit un SHA d’intégration vérifié et un état de ticket explicite. |
| **C. Livraison de recette** | Construire un artefact à partir du SHA intégré. Conserver un manifeste avec SHA, version, empreinte et provenance du build. Faire récupérer l’artefact par un service de livraison distinct avec un droit de lecture limité. Pour une application empaquetée en OCI, éprouver Podman avec une image référencée par digest sur une cible de recette séparée de la VM des agents. Exécuter le smoke test. | URL privée et SHA visibles dans l’issue, contrôle d’intégrité, smoke réussi et retour arrière prouvé sur un échec injecté. |
| **D. Retours et promotion** | Reprendre un bug lié à la version testée avec un test de régression. Pour une évolution, mettre à jour les éléments de spécification concernés et recalculer les US dépendantes. Prévoir une décision explicite pour promouvoir l’artefact de recette validé vers la cible réelle. | Une décision produit entraîne une nouvelle révision traçable. La promotion référence le SHA et l’empreinte acceptés. Un changement de contenu exige une nouvelle recette. |
| **E. Rôles supplémentaires** | Ajouter critiques, idées, revue renforcée et démos via le même contrat de rôle. Déclencher par profil et confier la publication à un extrait de politique déterministe. | Chaque rôle a un déclencheur, une sortie vérifiable et des droits bornés. Aucun rôle ajouté ne s’attribue les prérogatives du contrôleur. |

La branche d’intégration n’est pas une garantie fournie par GitHub Free. L’intégrateur applique sa politique avant toute opération. Si une promotion passe aussi par une fusion sur la branche par défaut, enregistrer la relation avec le SHA approuvé, vérifier le contenu issu de cette fusion et conserver l’artefact accepté. Un artefact reconstruit avec un contenu différent repasse en recette.

Le passage au système cible se fait dépôt par dépôt. Commencer en parallèle du service historique, basculer le déclencheur pour un dépôt pilote après recette, puis étendre l’installation. Une désactivation locale du nouveau poller arrête la prise en charge. La reprise du système historique, si nécessaire, repart d’un état de ticket explicitement vérifié.
