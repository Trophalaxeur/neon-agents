# Neon minimal

> La [version finale de Neon](../neon/README.md) condense ce dossier avec l'équipe JeanMichel et les besoins de Tin, puis réordonne la feuille de route. Ce dossier reste la référence des contrats, de la reprise et de la recette du POC.

## Décision proposée

Construire un service qui fait vivre une tâche de développement dans une issue GitHub, du cadrage jusqu’aux preuves de vérification et à la pull request. Le service tourne sur une VM Linux dédiée. Il lance les CLI officielles Codex et Claude Code, et transfère le travail vers Claude quand Codex atteint une limite d’abonnement confirmée. L’enveloppe du service reste la même pour un correctif ponctuel et pour un lot d’US.

Le projet historique a validé l’intérêt de conversations visibles dans un ticket et d’agents spécialisés. Il documente aussi trois difficultés opérationnelles qui motivent cette conception : les mentions programmatiques parfois sans déclenchement, les exécutions à relancer après incident et le contexte mis en cache qui peut diverger du dépôt. Neon minimal reprend la conversation GitHub, lie chaque travail à une révision Git et rend les transitions récupérables par le service. [Dépannage du système historique](../troubleshooting.md) · [Cycle de ticket historique](../ticket-lifecycle.md)

## Périmètres

| | POC | Cible |
|---|---|---|
| Entrée | Deux issues autorisées dans un dépôt privé, commandes explicites depuis GitHub | Plusieurs dépôts autorisés, discussion et demandes de recette dans le ticket |
| Travail | Un changement documentaire borné, un worker à la fois, un contrôle déterministe | Correctifs courts, US existantes, changements de spécification et lots parallèles |
| Résultat | Une PR ordinaire sur la branche par défaut, un SHA vérifié, une preuve de reprise | PR par US, intégration sérialisée, version testable et promotion du livrable accepté |
| Opérations | Deux identités système sur une VM, SQLite local, test simulé de quota et connexion réelle aux deux CLI | Politiques par dépôt, maintenance, budget, CI, exploitation et automatisation de recette |
| Autorité humaine | Réponse aux questions, fusion manuelle après les essais | Arbitrages produit et promotion réelle d’une version identifiée |

Le POC valide une boucle de développement sur un dépôt pilote. La cible décrit l’intégration des lots et le déploiement, qui feront l’objet d’une étape distincte après la recette du POC.

## Plan de lecture

| Document | Contenu |
|---|---|
| [01 · Décisions et alternatives](01-decisions.md) | Arbitrages, hypothèses, limites de GitHub Free et risques résiduels |
| [02 · Architecture cible](02-architecture.md) | Schémas d’architecture et de déploiement, identités, composants et secrets |
| [03 · Workflows et agents](03-workflows.md) | Parcours par type de tâche, séquences, rôles et points d’arbitrage |
| [04 · Contrats et reprise](04-contrats-et-reprise.md) | Entrées GitHub, état persistant, adaptateurs et idempotence |
| [05 · Plan de réalisation](05-plan-realisation.md) | Fichiers à ajouter, ordre d’implémentation, mise en place et migration |
| [06 · Recette et exploitation](06-recette-exploitation.md) | Scénarios reproductibles, preuves, incidents et décision de mise en service |

## Définition du POC terminé

1. Une issue déclenche un seul run. Une réponse publiée pendant l’arrêt du service est reprise au redémarrage avec le même identifiant de run.
2. Un Codex simulé en limite d’usage laisse une modification partielle. Un Claude réel reprend le même checkout après extinction du worker Codex et termine le changement. Les deux CLI réussissent aussi un essai d’identité et une invocation réelle courte.
3. Le service obtient une seule PR, y compris si l’accusé local manque après sa création distante. Le commit publié est celui qui a passé les contrôles.
4. Les essais négatifs couvrent un commentaire non autorisé, un test rouge, une sortie ambiguë, une écriture hors périmètre et une tentative d’accès aux secrets du contrôleur.
5. Les traces permettent de relier le commentaire, le run, les tentatives, le commit vérifié et la PR. L’essai d’un épuisement réel de Codex reste une mesure distincte du test injecté.

Les exemples utilisent un dépôt fictif. La configuration des dépôts, les identifiants d’installation, les données de recette et les secrets sont fournis sur l’environnement privé de l’opérateur. Les commandes et commentaires émis sur les tickets sont en anglais dans les exemples, conformément à la convention du dépôt.
