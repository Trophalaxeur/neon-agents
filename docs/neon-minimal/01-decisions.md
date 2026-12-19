# Décisions et alternatives

[Dossier de spécification](README.md)

## Comparaison des options

| Option | Mécanisme à reprendre | Coût résiduel pour Neon |
|---|---|---|
| [Chipping Orchestrator](https://github.com/chippingway/chipping-orchestrator) | Un ticket GitHub sert de fil de discussion et de preuve. Le découpage, le développement et la revue ont des rôles distincts. | La reprise après quota conserve le fournisseur du run. Les stages supplémentaires et la recette autonome demanderaient d’étendre le moteur. |
| [Cezar](https://github.com/open-mercato/cezar/blob/main/docs/reference.md) | Les workflows déclarent des agents, des scripts et des chemins de retour distincts. | Les validations vivent notamment dans le cockpit. La [bascule de quota documentée](https://github.com/open-mercato/cezar/pull/1603) vise les tâches rapides et la dernière étape agent des workflows séquentiels. |
| [Creso Pilot](https://github.com/cresohq/cresoedit/blob/main/docs/creso-pilot.md) | Des priorités par fournisseur et une reprise sur le checkout déjà modifié. | L’éditeur pilote la file. Le flux serveur permanent et la conversation GitHub complète restent à raccorder. |
| [ProPR](https://github.com/integry/propr) | Le service possède la publication Git et route les retours de revue vers la même PR. | Le [déploiement documenté](https://docs.propr.dev/docs/features/self-hosting) comprend plusieurs services. Il représente davantage de composants que le pilote a besoin d’exploiter. |
| Multica historique | L’historique des rôles, de la conversation et des reprises. | Le [retour d’exploitation du dépôt](../operations.md) documente des relances manuelles après incident. La configuration et le contexte sont distribués entre le service, le tableau et les agents. |

Le choix est **un contrôleur Neon spécialisé dans les événements GitHub et deux adaptateurs de CLI**. Il permet de prouver les transitions qui manquent dans les options prêtes à l’emploi. En contrepartie, l’équipe maintient la persistance, la réconciliation GitHub et la compatibilité des CLI. Le POC borne cette maintenance à deux commandes, une file, un profil court et une publication.

## Arbitrages retenus

| Sujet | Décision | Limite et traitement |
|---|---|---|
| Interface | GitHub Issues pour la demande, les questions et les réponses. GitHub PR pour le changement et les retours de code. | Projects peut servir de vue. Les labels sont des états dérivés pour les humains. La base locale décide si une transition a déjà eu lieu. |
| Déclenchement | Polling HTTPS sortant via une GitHub App sur les dépôts retenus. Le POC vise un passage toutes les 45 secondes, conditionné par les limites GitHub. | GitHub recommande les webhooks à grande échelle. Le polling facilite une installation privée. Passer au webhook si la latence ou le volume le justifie, avec les mêmes identifiants de déduplication et un rattrapage après incident. |
| Exécution locale | VM Debian dédiée en parallèle du service historique. Contrôleur et exécuteur sous deux identités système. Conteneurs Podman rootless sous l’identité worker. | Un espace Git isole les changements entre tickets. L’isolation des outils, des identités et des secrets dépend du conteneur et de la VM. Si le confinement du provider ne s’initialise pas, le run est bloqué et l’incident est journalisé. |
| État | SQLite local sur stockage persistant, une instance de contrôleur par base et un seul worker actif dans le POC. | SQLite suffit à un service mono-hôte. Un multi-hôte persistant demanderait un protocole de verrouillage et une réconciliation distribués. |
| Modèles | Les rôles restent indépendants des fournisseurs. Pour le choix d’un worker, Codex est prioritaire et Claude est le secours sur quota confirmé. | Une conversation de fournisseur dépend de sa version et de son identité. Le transfert s’appuie sur le checkout, le contexte structuré et les preuves locales. Chaque fournisseur démarre sa propre session. |
| Validation | Des instructions versionnées, un diff limité par la politique de l’opérateur et une vérification scriptée du SHA candidat. Un relecteur apporte un avis séparé lorsque le profil le prévoit. | Les tests couvrent les critères codés. Le jugement produit et les parcours manuels restent utiles pour décider de promouvoir un lot. |
| Publication | Cloner et authentifier côté contrôleur. Produire le commit publiable dans un checkout de contrôle propre et y appliquer le patch filtré. Pousser uniquement une branche déterministe appartenant au run. | Le compte qui écrit dans le dépôt peut techniquement écrire sur d’autres branches si GitHub le permet. Le filtre de branche est une garantie du programme et de sa frontière de credentials. |
| Sortie | POC : PR ordinaire sur la branche par défaut, sans fusion automatisée. Cible : fusion sérialisée des PR admissibles vers une branche d’intégration, puis recette d’un artefact immuable. | Tout changement après vérification invalide le verdict. La promotion du livrable accepté utilise un contrôleur de livraison et une autorisation distincte. |

Références : [bonnes pratiques REST GitHub](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api) · [authentification GitHub App](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation) · [sandbox Codex](https://learn.chatgpt.com/docs/app-server) · [sandbox Claude Code](https://code.claude.com/docs/en/sandboxing) · [Podman](https://docs.podman.io/en/latest/markdown/podman-run.1.html)

## Compatibilité GitHub Free pour un dépôt privé

| Fonction | Conséquence |
|---|---|
| Issues, commentaires, dépendances et PR ordinaires | Socle du workflow. Configurer l’App sur le dépôt pilote, vérifier que les issues sont activées et autoriser explicitement les utilisateurs capables de lancer un run. |
| PR brouillon, auto-merge natif, branches protégées et rulesets privés | Le scénario repose sur une PR ordinaire et le label informatif `neon:review`. Le pilote ne dépend d’aucun de ces mécanismes pour ses contrôles. |
| Environnements de déploiement privés | L’autorisation et les accès de recette ou de production restent dans un service de livraison de confiance, avec validation du SHA et de l’empreinte de l’artefact. |
| Actions standard hébergées | GitHub documente pour Free un calcul inclus équivalent à 12 USD mensuels et 500 Mo de stockage d’artefacts. À 0,006 USD la minute Linux x64 standard, cela représente environ 2 000 minutes si l’enveloppe ne sert qu’à ce runner. Vérifier la disponibilité au moment du pilote. Un quota épuisé déclenche une attente ou une exécution locale autorisée, avec preuve distincte. |
| GitHub Pages | Une prévisualisation privée du dépôt pilote est hébergée sur le réseau de recette, avec le niveau d’accès souhaité. |

[Plans et calcul inclus](https://docs.github.com/en/billing/reference/product-usage-included) · [Tarifs Actions](https://docs.github.com/en/billing/reference/actions-runner-pricing) · [Dépendances entre issues](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/creating-issue-dependencies) · [PR](https://docs.github.com/en/rest/pulls/pulls) · [Branches protégées](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches) · [Auto-merge](https://docs.github.com/en/pull-requests/how-tos/merge-pull-requests/automatically-merging-a-pull-request) · [Environnements](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments) · [GitHub Pages](https://docs.github.com/en/pages/getting-started-with-github-pages/what-is-github-pages)

## Hypothèses et risques à tester tôt

| Risque | Test ou réduction |
|---|---|
| Le service relance le même commentaire après incident | Événements uniques en base, chevauchement de lecture, horodatage de mise en service et test de rejeu. Une édition du commentaire ne lance pas un second run. |
| Une PR est créée malgré un retour réseau incertain | Journal d’actions sortantes, identifiant stable dans le corps, recherche par branche et base avant tout nouvel essai. Une ambiguïté reste en attente d’opérateur. |
| Le worker lit le secret GitHub ou change le périmètre | Identités et volumes séparés. Le contrôleur limite le patch, contrôle les effets du dépôt et n’exécute pas son code dans le processus qui détient les clés. Vérifier ces propriétés dans l’environnement effectivement déployé. |
| Le quota consomme des crédits payants ou une panne déclenche la bascule | Vérifier les réglages de recharge et les soldes au lancement. Classifier par événements du fournisseur, après fin des tentatives. Une 429 générique, un échec d’authentification ou un test rouge suivent les parcours dédiés. |
| La VM est trop petite ou la CLI perd sa session | Démarrer avec un seul worker, suivre mémoire, espace disque et rechargements de session. Tester les deux connexions et le sandbox sous l’identité du service, puis consigner les modes dégradés. |
| Un dépôt privé contient du code non autorisé à sortir | Activer par dépôt l’envoi de contexte au fournisseur choisi. Les documents réels, secrets et données de production restent hors du dépôt public et hors des fixtures. |

La réconciliation est une exigence de sûreté fonctionnelle. Une opération GitHub peut réussir alors que son accusé est perdu. Le dossier prévoit une exécution **au moins une fois avec déduplication et lecture de l’effet**, sous réserve des limites des opérations distantes. [Contrats et reprise](04-contrats-et-reprise.md)
