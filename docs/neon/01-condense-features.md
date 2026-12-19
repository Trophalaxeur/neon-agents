---
title: "Neon · Condensé et arbitrages"
description: "Inventaire des fonctionnalités de l'équipe JeanMichel, de Neon minimal et des besoins de Tin, avec le verdict retenu pour chacune."
---

# Condensé et arbitrages

[Retour au dossier](README.md) · [Fonctionnement](02-fonctionnement.md) · [Utilisation](03-utilisation.md) · [Feuille de route](04-feuille-de-route.md)

Sources : **JM** = équipe JeanMichel sur Multica (`main`), **NM** = [Neon minimal](../neon-minimal/README.md), **T** = besoins de Tin et réflexions sur les agents spécialisés.

Verdicts : **Garder** tel quel · **Adapter** l'idée, pas la mise en œuvre · **Simplifier** pour un développeur seul · **Remplacer** par un mécanisme automatique · **Reporter** après preuve · **Abandonner**.

## Interface et déclenchement

| Fonctionnalité | Source | Verdict | Version finale |
|---|---|---|---|
| Le ticket comme fil unique de la demande, des décisions et des échanges | JM, NM | Garder | Une issue GitHub. Multica est abandonné. |
| Déclenchement répétable par mention, avec consignes en ligne, la dernière l'emporte | JM | Adapter | Les stories partent seules (voir plus bas). Pour un besoin ponctuel : `/neon start [profil] [consignes]` ou `/neon run <rôle> [consignes]` ; la consigne la plus récente l'emporte. |
| Démarrage manuel de chaque ticket | JM, NM | Abandonner | Un ordonnanceur importe le backlog BMAD et lance chaque story dont les dépendances sont intégrées. |
| `/neon start` et `/neon answer Q1` | NM | Garder | Étendu aux décisions : `/neon answer D1 option 2`, et `/neon go` pour suivre la recommandation. |
| Polling sortant via une GitHub App, sans webhook | NM | Garder | 45 s. Webhook seulement si la latence gêne vraiment. |
| Statut Kanban et statut de tâche, deux machines d'état | JM | Simplifier | Un seul état, en SQLite. Les labels `neon:*` en sont l'affichage. GitHub Projects reste une vue facultative. |
| Notifications par msmtp à chaque étape | JM | Adapter | Mail immédiat et mention GitHub seulement pour une question à fort impact, un disjoncteur ou le MVP prêt. Le reste va dans un récap quotidien. |

## Rôles et agents

| Fonctionnalité | Source | Verdict | Version finale |
|---|---|---|---|
| Un agent = un `SKILL.md` versionné | JM | Garder | Un rôle = un `ROLE.md` : un en-tête déclare droits, chemins, fournisseur et sorties, le corps décrit la mission. |
| Sections communes dupliquées dans chaque skill | JM | Abandonner | Le contrôleur injecte le socle : identité, dépôt, conventions, format de sortie, version. |
| L'agent passe le relais en écrivant la mention du suivant | JM | Abandonner | Le profil définit l'enchaînement ; le contrôleur l'applique. Chaque étape reste un commentaire, donc la trace ne change pas. |
| PO : `REFINE`, `UNCLEAR`, `TOO COMPLEX`, `SPLIT` | JM | Garder | Sorties du rôle `po` : `refined`, `needs_input`, `split_proposed`, `blocked`. Un découpage n'est appliqué qu'après ton accord. |
| Arch : une à trois options et une recommandation, l'humain choisit | JM | Garder | Devient une décision `D1` dans l'issue, avec options, impacts et recommandation. |
| Tags d'AC 🤖 agent / 👤 humain ; un item 👤 met la chaîne en pause | JM | Garder | Un item 👤 devient une case que tu coches. Une story n'est livrable que lorsque ses items 👤 sont faits. |
| Dev : vérifier que le code n'a pas dérivé depuis l'analyse, ne jamais exécuter de migration | JM | Garder | Les deux font partie du rôle `dev`. Une migration produit un item 👤. |
| Choix de la branche par règles de priorité | JM | Abandonner | Branche déterministe `neon/issue-<n>`, choisie par le contrôleur. |
| Tester / QA indépendant | JM, NM | Garder | Rôle `qa`, dans une session distincte, sur un autre fournisseur que le dev quand c'est possible. |
| Résistance aux injections écrite dans le prompt | JM | Adapter | La résistance devient structurelle : acteurs autorisés par ID, texte d'issue traité comme des données, droits appliqués par le contrôleur. |
| Version affichée dans chaque sortie | JM | Garder | Automatique : chaque commentaire porte `rôle@version`, le fournisseur et le SHA. |
| Rôles spécialisés propres à un dépôt (gardien Gmail, évaluateur des agents) | T | Garder | `ROLE.md` dans `.neon/roles/` du dépôt, déclenchés par les chemins touchés, avec droit de veto. |
| Cinq profils : question, correctif, US, évolution, nouveau projet | NM | Simplifier | Quatre profils : `question`, `fix`, `story`, `change`. Un nouveau projet se cadre avec toi en BMAD interactif, hors Neon. |
| Critique de l'existant, idées, démo, arbitre | NM | Reporter | Après le palier 1. Ce ne sont que de nouveaux `ROLE.md`, le moteur ne bouge pas. |

## Exécution et sûreté

| Fonctionnalité | Source | Verdict | Version finale |
|---|---|---|---|
| SQLite : inbox, outbox, réconciliation, effets GitHub uniques | NM | Garder | Cœur du moteur. Déjà codé et testé (27 tests). |
| VM dédiée, deux identités système, Podman rootless, réseau isolé | NM | Garder | Sans changement. |
| Patch filtré, clone propre, vérification hors ligne, preuve liée au SHA | NM | Adapter | Le dépôt peut déclarer des exceptions réseau nommées (par exemple l'Ollama de Tin pour l'évaluation) et un cache npm en lecture seule. |
| Codex prioritaire, Claude en secours sur quota confirmé | NM | Adapter | Chaque rôle a un fournisseur préféré ; la bascule de quota devient le secours dans les deux sens. Par défaut : dev sur Codex, `qa` et gardiens sur Claude. |
| Budgets de tentatives et de corrections | NM | Garder | Par rôle et par run. Un budget épuisé bloque le run, avec la cause dans l'issue. |
| Cache de contexte reconstruit chaque nuit | JM | Abandonner | L'agent lit le checkout au SHA de base, `AGENTS.md` et les références BMAD. Le cache périmé faisait inventer des faits. |
| Rapport quotidien de tokens | JM | Adapter | Intégré au récap quotidien par mail, avec les stories intégrées, les hypothèses et les blocages. |
| Journaux limités aux identifiants techniques | NM | Adapter | Journal d'événements complet, avec quatre vues : issue, `.neon/journal/` dans le dépôt, tableau de bord sur Gallium, récap par mail. Transcriptions complètes gardées jusqu'à la fin du MVP, secrets masqués. |

## Livraison et retours

| Fonctionnalité | Source | Verdict | Version finale |
|---|---|---|---|
| PR ordinaire, fusion manuelle | NM | Garder | Palier 0. |
| Intégration sérialisée sur une branche dédiée | NM | Garder | Palier 1 : `neon/integration`, fusion automatique quand toutes les vérifications sont vertes. |
| Artefact immuable, service de release distinct, retour arrière | NM | Simplifier | Palier 1 : la recette reçoit exactement le SHA intégré, via le playbook existant. La production passe par ta commande `/neon promote <sha>`. Le service de release dédié est reporté. |
| Revue humaine par jalon plutôt que par PR | T | Remplacer | Une porte de jalon automatique (scénarios d'acceptation, banc d'évaluation, gardiens) remplace ta validation. Toi, tu relis les premières stories une par une (calibration), puis tu ne vérifies plus que le MVP final. |
| Questions systématiques au moindre doute | JM | Adapter | Règle des ambiguïtés : l'agent tranche si l'impact est faible et journalise l'hypothèse `H<n>` ; il te pose la question sinon. |
| Arrêt sur incident | NM | Garder et étendre | Disjoncteurs qui mettent Neon en pause : intégration rouge, veto répété d'un gardien, plus de trois stories bloquées. |
| Retour de recette → triage → correctif ou delta de spec | NM, T | Garder | Profil `change` : `triage`, puis `po` qui propose le delta BMAD (correct-course), ta décision, puis les stories mises à jour repartent en `story`. |

## Les challenges qui ont changé le plan

1. **L'usine avant le produit.** Neon minimal prouve la plomberie sur du Markdown fictif ; la première vraie story arrivait après plusieurs lots. La feuille de route place maintenant **une vraie story de Tin juste après le contrat de rôle**.
2. **Les agents spécialisés arrivaient en dernier (lot E).** Ils sont la raison d'être du framework : le contrat de rôle devient l'**étape 1**, et les rôles de l'équipe JeanMichel y sont repris.
3. **Deux fournisseurs utilisés seulement pour le quota.** Les répartir par rôle donne une relecture vraiment indépendante et étale la consommation. Faire finir par Claude un travail entamé par Codex reste possible, mais comme secours.
4. **Rien de propre au produit.** Le bac à sable protège le homelab, pas les données des utilisateurs de Tin. Les **rôles gardiens** du dépôt comblent ce trou, avec droit de veto.
5. **Un vrai développement installe des dépendances.** Le POC l'interdit en cours de tâche. La version finale prévoit un cache npm en lecture seule ; toute modification de `package.json` ou du lockfile ajoute une revue `qa` obligatoire et un item 👤.
6. **Maintenance d'un moteur maison par une seule personne.** On s'en tient à deux CLI aux versions épinglées, testées contre des enregistrements de leur protocole, et à un moteur qui n'apprend aucun métier : tout ce qui est métier vit dans les `ROLE.md`.
7. **Dimensionnement.** 2 vCPU et 4 Gio pour une CLI, un build TypeScript et des tests sur un NUC partagé : à mesurer pendant la première story, avant de passer à deux workers. Les transcriptions complètes conservées jusqu'au MVP s'ajoutent au disque.
8. **Tout automatisé, vérification en fin de MVP seulement.** C'est le choix le plus ambitieux. Il est compensé par les portes de jalon, le registre des hypothèses, les disjoncteurs et un journal complet ([05 · Autonomie et journal](05-autonomie-et-journal.md)).
