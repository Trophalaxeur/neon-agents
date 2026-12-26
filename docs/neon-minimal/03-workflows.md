---
title: "Neon minimal · Workflows et rôles"
description: "Parcours GitHub du pilote, profils de travail et étapes de livraison cibles."
---

# Workflows et rôles

[Retour au dossier](README.md) · [Architecture](02-architecture.md) · [Contrats et reprise](04-contrats-et-reprise.md) · [Plan de réalisation](05-plan-realisation.md) · [Recette et exploitation](06-recette-exploitation.md)

## Le ticket comme fil de travail

Une issue porte l'intention, les critères d'acceptation, les décisions et les liens vers la PR. Le code et les spécifications versionnées restent dans Git. Une exécution lie ces éléments à une révision précise et conserve dans SQLite ce dont Neon a besoin pour reprendre. GitHub expose le suivi à l'utilisateur. La machine d'états, les permissions et la décision de publication appartiennent au service.

Chaque tâche reçoit un profil de travail. Le profil choisit les rôles et les vérifications, puis le contrôleur choisit le fournisseur pour chaque tentative d'agent. Un dev Codex et son successeur Claude représentent deux tentatives d'un même rôle sur un même ticket. Le changement de fournisseur conserve les décisions prises et le checkout, puis repart d'un contexte reconstruit.

## Parcours pilote

Le POC autorise un dépôt privé, un petit périmètre documentaire fictif et un seul worker actif. Une issue explicitement autorisée sert d'entrée. Neon publie au maximum une PR ordinaire vers `main` par issue. L'opérateur utilise les preuves de cette PR pour accepter le POC. La fusion, la recette applicative et le déploiement sont des étapes cibles distinctes.

```mermaid
flowchart TB
    I["Issue pilote · commande autorisée"] --> S["Neon · fige la référence et ouvre le run"]
    S --> A["Agent · analyse puis modifie le document"]
    A -->|Question nécessaire| Q["Neon · publie la question et attend"]
    Q -->|Réponse autorisée dans la même issue| A
    A -->|Candidat| C["Neon · contrôle le diff et prépare le commit"]
    C --> V{"Périmètre et tests valides ?"}
    V -->|Oui| P["Neon · publie la branche et la PR"]
    V -->|Non| E["Neon · consigne le motif dans l’issue"]
    P --> H["Opérateur · vérifie la preuve du POC"]
```

### Exemple d'issue et d'échange

L'exemple utilise un dépôt fictif `ORG/example-app`. Le contrôle du pilote vise un dossier autorisé que l'opérateur configure avant l'exécution.

```text
Issue title: Clarify and document the example account status

Goal: Add one Markdown note in docs/neon-poc/ for the example account.

Acceptance criteria:
- The note uses the status label approved in this issue.
- It refers only to the synthetic example account.
- The repository verification command passes.

Open question: Choose the visible label before editing.
```

1. L'opérateur publie `/neon start` dans cette issue.
2. Neon vérifie l'identité de l'auteur et le périmètre autorisé. Il fixe le commit de départ et la version de référence de l'issue, puis journalise le run.
3. L'agent remonte une ambiguïté. Neon enregistre la question et son identifiant `Q1`, puis publie le commentaire. Pendant l'attente, le créneau du worker est libre.
4. L'opérateur répond dans la même issue. Le test de reprise inclut la publication de la réponse alors que le service est arrêté.
5. Au redémarrage, Neon relit ses événements et rattache la réponse à la question correspondante. Le même run et le même checkout reprennent. Une nouvelle tentative reçoit la question, la décision et l'état courant du travail.
6. Neon contrôle le diff, construit un commit candidat et lance les vérifications configurées. Après succès, il publie exactement cette révision et rattache la PR à l'issue.

```text
Operator: /neon start

Neon: Q1 — Should the visible status be “Ready” or “Available”?

Operator: /neon answer Q1 Use “Available”.

Neon: Verification passed. Candidate commit: <sha>. Pull request: <url>.
```

Un commentaire antérieur à la question, un auteur non autorisé ou une réponse qui vise une autre question ne déclenche pas de tentative. Une réponse déjà vue est reconnue malgré une relecture du même intervalle GitHub. Les commentaires du bot sont des traces de suivi. Les règles exactes de déduplication et d'interprétation sont décrites dans les [contrats de reprise](04-contrats-et-reprise.md).

### États visibles et reprise

Les libellés de ce tableau décrivent le suivi affiché. Les identifiants persistés et les transitions atomiques figurent dans les [contrats](04-contrats-et-reprise.md).

| État visible | Condition | Reprise ou sortie |
| --- | --- | --- |
| En cours | La commande est admise. Le run, les révisions et la tentative sont enregistrés. | La tentative produit un résultat compatible avec le profil ou s'arrête pour un motif classé. |
| Réponse attendue | Une question est enregistrée avec les éléments nécessaires à la décision. | Une réponse admise déclenche une nouvelle tentative du même run et conserve le checkout. |
| Quota en attente | Les moteurs autorisés sont indisponibles pour une limite d'usage reconnue. | Le contrôleur attend une fenêtre connue ou une action opérateur. Il conserve le run et les modifications locales. |
| Bloqué | Le périmètre, la configuration, les vérifications ou un état Git ne permettent plus d'avancer. | Le commentaire expose le motif et les éléments utiles. Une reprise demande une correction identifiable et une nouvelle admission. |
| Prête à relire | La PR correspond au candidat vérifié et se rattache à l'issue. | L'opérateur contrôle le diff et les preuves. Toute modification crée un nouveau candidat à vérifier. |

Le service contrôle qu'un worker interrompu a terminé avant de réattribuer son checkout. Une consommation de quota confirmée peut entraîner une nouvelle tentative sous Claude. Une panne réseau, un compte expiré ou un test rouge gardent leur propre traitement. Une modification de la spécification de référence pendant un run est signalée. L'ancien candidat garde son empreinte et la nouvelle révision doit être admise avant tout travail basé sur elle.

## Workflow cible par profil

Le POC démarre avec un profil documentaire limité. Les profils suivants sont introduits après la recette du POC. Ils partagent la même file, les mêmes adaptateurs et les mêmes règles de publication.

| Profil | Point d'entrée | Rôles et vérifications | Résultat et arbitrage |
| --- | --- | --- | --- |
| Question ou diagnostic | Question technique bornée sur une révision connue. | Analyste en lecture seule. Recherche dans les sources, les tests et la documentation versionnée. | Une réponse argumentée, ou une question si l'information manque. Une proposition de changement revient à un profil d'édition après admission. |
| Correctif court | Comportement attendu déjà clair, régression reproductible ou ajustement local. | Dev, contrôle du périmètre, tests ciblés et checks du dépôt. QA indépendant selon le risque. | Une PR. Un contrat partagé, une migration, un effet externe ou une ambiguïté produit fait requalifier le ticket avant de dépasser le périmètre. |
| US existante | Critères écrits, version BMAD ou spécification équivalente, prérequis connus. | Planificateur si le lot contient des dépendances, puis dev. QA rejoue les parcours concernés et CI vérifie le candidat. | Une PR par US livrable. L'intégration débloque uniquement les branches dépendantes dont les prérequis sont effectivement présents. |
| Évolution produit | Le retour change les critères, le comportement ou un contrat déjà décidé. | Produit qualifie le delta. UX et architecture interviennent selon l'impact. Le planificateur découpe après arbitrage. | Un changement limité des documents concernés, relié au retour initial. Les US affectées passent ensuite par le profil US existante. |
| Nouveau projet ou epic sans référence | Intention générale, contraintes et critères à préciser. | Produit, UX si le parcours l'exige, architecture si un choix structurant est ouvert, puis planification. | Une référence BMAD ou équivalente approuvée, avec des critères observables et des dépendances explicites. Le développement utilise ensuite le profil US existante. |

Un profil explicitement demandé donne un point de départ. Le contrôleur vérifie son admissibilité et applique les garde-fous du dépôt. L'agent de triage peut recommander un autre profil. Une décision à prendre est publiée dans l'issue avec l'impact et une recommandation. Les autres issues prêtes continuent à avancer en cible.

### Du lot d'US à la recette

```mermaid
flowchart TB
    R["Référence produit versionnée"] --> D["US et dépendances validées"]
    D --> S{"US prête ?"}
    S -->|Prérequis incomplet| W["Attente du prérequis"]
    S -->|Oui| I["Dev · checkout isolé"]
    I --> K["PR · vérification et revue selon le risque"]
    K -->|Écart| I
    K -->|Candidate valide| M["Intégration sérialisée"]
    M -->|Prérequis intégré| S
    M --> J["Jalon · build et tests de la révision intégrée"]
    J --> T["Artefact immuable en recette"]
    T --> H["Validation humaine de la version"]
    H -->|Validée| P["Promotion du même artefact"]
    H -->|Retour| F["Issue de recette · version et scénario liés"]
```

1. **Préparer le lot.** Le planificateur lit les US disponibles, conserve les identifiants existants, repère les contrats partagés et propose un ordre sans cycles. Un lien de dépendance exprime une condition de démarrage. Il ne valide pas à lui seul un changement de code.
2. **Lancer les US indépendantes.** Le contrôleur déclenche une US lorsque ses prérequis sont intégrés et que son périmètre n'entre pas en conflit avec un autre travail actif. Il ouvre un checkout par US. Une modification d'un contrat ou d'une migration partagés passe par une US de socle ou par une intégration dans l'ordre.
3. **Vérifier et intégrer.** Le service relie la preuve au SHA réellement vérifié. Une modification du candidat, ou un changement de base qui affecte la preuve, entraîne une nouvelle vérification. La cible prévoit une intégration sérialisée sur une branche dédiée, selon une politique du dépôt. Les changements classés sensibles conservent une validation humaine.
4. **Livrer un jalon en recette.** La CI teste la révision intégrée et produit un artefact identifié par son SHA et son empreinte. La recette reçoit cet artefact et publie le lien de test dans l'issue du jalon. L'opérateur valide l'identifiant de la version essayée, puis le service de déploiement promeut le même artefact. Les résultats d'une version précédente ne valident pas une nouvelle version.

Le lot est prêt pour recette quand les US exigées sont intégrées, que les cas bloquants de la référence produit passent et que la version est accessible avec ses preuves. Une PR ouverte ou un ticket fermé ne tient pas lieu de preuve de déploiement.

### Conditions de passage entre les étapes

| Condition observée | Décision du contrôleur |
| --- | --- |
| Le périmètre et les critères sont clairs. | Le dev reçoit la référence et les commandes de test dès le lancement. |
| Le candidat modifie une dépendance commune, une migration, un workflow CI, une politique d'accès ou une action externe. | Une revue indépendante et la décision prévue par la politique du dépôt deviennent nécessaires. La publication attend si l'un de ces éléments manque. |
| Le QA relève un écart reproductible. | Le dev reçoit le critère, la preuve et l'identifiant du candidat. Le correctif produit un nouveau SHA et les anciennes validations expirent. |
| Les tentatives de correction atteignent la limite du profil. | Neon passe le ticket à l'état bloqué et publie le dernier résultat reproductible. L'opérateur décide de la reprise. |
| L'issue est fermée, l'autorisation est révoquée ou la politique est en pause. | Neon suspend les nouvelles tentatives et les effets distants. Le checkout et l'historique restent disponibles pour le diagnostic. |
| La promotion est approuvée. | Le service de livraison contrôle l'identité de la version, l'empreinte de l'artefact et l'approbation humaine avant d'agir. |

### Retours de recette et retours de PR

Un retour de recette indique la version testée, le scénario, le comportement observé, le comportement attendu et une preuve utile. Le triage compare cette observation à la version et aux critères applicables.

| Nature du retour | Suite |
| --- | --- |
| Écart reproductible aux critères | Correctif court avec test de régression. Le lien avec la révision de référence est conservé. |
| Ajustement borné aux critères déjà validés | Mise en œuvre sur le profil correctif, avec une preuve observable. |
| Demande qui change la règle ou l'expérience | Proposition d'un delta BMAD et de ses impacts, arbitrage puis reprise des seules US touchées. |
| Résultat ambigu ou impossible à reproduire | Question ciblée, accompagnée de la version utilisée et des essais déjà menés. |
| Commentaire de revue d'une PR | Retour au dev sur la branche et la PR existantes. La validation précédente est invalidée dès que le SHA change. |

Exemple de demande produit sur un fil de recette, en anglais pour les échanges GitHub du projet.

```text
Tested version: <sha>
Scenario: Open the synthetic example account.
Observed: The status reads “Available”.
Expected: The account should instead expose two separate availability states.
Evidence: The same result appears in two fresh sessions.
```

Dans cet exemple, créer deux états modifie le contrat. Le rôle produit précise leur sens, l'architecte intervient si le stockage ou une API est touché et le planificateur prépare les US requises après la décision. Changer simplement la chaîne affichée après accord sur les critères relève du profil court.

## Rôles et autorisations

| Rôle | Mission | Résultat autorisé |
| --- | --- | --- |
| Opérateur | Lance, répond aux questions et tranche les décisions produit ou de livraison. | Commande GitHub autorisée, réponse, validation d'une révision précise. |
| Produit et UX | Reformulent l'intention, les scénarios, les critères observables et les questions. | Recommandation, question, ou proposition de delta des spécifications dans le périmètre défini. |
| Architecte | Examine un choix ou l'impact sur les contrats et les dépendances. | Avis étayé ou proposition d'évolution de la référence. |
| Planificateur | Relie les US, identifie les dépendances, propose des lots et des critères de vérification. | Plan ou proposition de tickets, avec identifiants et révisions. |
| Dev | Implémente la tâche, explique le diff et propose les tests. | Changements limités au checkout de la tâche, synthèse et preuve. |
| QA indépendant | Vérifie les critères, le diff et les régressions dans une session distincte. | Verdict motivé sur un candidat précis. |
| Service Neon | Enregistre, autorise, distribue, réconcilie et publie les effets selon la politique. | Transitions déterministes, commentaire du bot et mise à jour de la branche ou de la PR. |
| CI et déploiement | Exécutent les contrôles et livrent la version admissible. | Résultats attribués à une révision et reçu de publication. |

Un verdict de QA se réfère au SHA et au critère observé. Un test exigé en échec bloque la transition indépendamment du verdict. Un arbitre peut instruire un désaccord entre reviewers sur la même révision. La décision produit revient à l'opérateur. Le POC se limite au dev et aux vérifications déterministes autour de lui. Les rôles supplémentaires sont déclenchés selon le profil cible et réutilisent les mêmes contrats.

```mermaid
flowchart TB
    H["Opérateur"] -->|Demande et arbitrage| N["Neon · routage et publication"]
    N -->|Contrat à préciser| P["Produit et UX · critères"]
    N -->|Contrat technique touché| A["Architecture · impacts"]
    N -->|Lot à ordonner| L["Planification · dépendances"]
    N -->|Tâche prête ou écarts| D["Dev · changement"]
    D -->|Candidat| T["Vérification et CI · résultat lié au SHA"]
    T -->|Si le profil le prévoit| Q["QA indépendant · verdict"]
    T -->|Contrôles| N
    Q -->|Verdict| N
    N -->|PR et preuves| H

    classDef human fill:#fff3dd,stroke:#9b5b13,color:#251b12
    classDef neon fill:#edf0f5,stroke:#42526b,color:#121b2b
    classDef product fill:#f9e8f3,stroke:#a13979,color:#281326
    classDef architecture fill:#eee7fa,stroke:#6f48a3,color:#241432
    classDef planner fill:#dff5f2,stroke:#16786d,color:#0c2724
    classDef dev fill:#e0edff,stroke:#2858a1,color:#142341
    classDef tests fill:#f8eadd,stroke:#925632,color:#2a1c17
    classDef qa fill:#e8f4dc,stroke:#567c2b,color:#202c14
    class H human
    class N neon
    class P product
    class A architecture
    class L planner
    class D dev
    class T tests
    class Q qa
```

La légende est portée par les libellés et la table des rôles. Chaque rôle agent dispose de sa propre couleur. Le contrôleur demande une correction au dev quand les vérifications ou la revue l’exigent, dans le budget du profil.

### Extensions après le pilote

| Extension | Déclenchement proposé | Limite de capacité |
| --- | --- | --- |
| Critique de l'existant | Diagnostic demandé sur une révision. | Lecture seule, observations liées à des critères, propositions séparées des tâches admises. |
| Idées d'évolution | Demande explicite ou planification autorisée par dépôt. | Recherche de doublons et propositions en attente de sélection. Une suggestion ne lance pas un worker d'édition. |
| Démo | Demande sur un commit ou un artefact vérifié. | Le rôle prépare le scénario et les preuves. Un script de recette exécute la démo avec des données fictives et un accès limité. |
| Arbitre | Désaccord documenté entre verdicts sur un candidat précis. | Rend un avis et la justification. Les tests requis et les autorisations de l'opérateur restent des conditions du contrôleur. |

Le [plan de réalisation](05-plan-realisation.md) définit l'ordre d'introduction de ces étapes. La [recette](06-recette-exploitation.md) couvre les preuves de reprise et les conditions pour ouvrir le système à plusieurs US.
