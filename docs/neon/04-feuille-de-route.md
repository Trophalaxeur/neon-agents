---
title: "Neon · Feuille de route"
description: "Ordre de construction de Neon, critères de passage, prérequis côté Tin et questions ouvertes."
---

# Feuille de route

[Retour au dossier](README.md) · [Condensé](01-condense-features.md) · [Fonctionnement](02-fonctionnement.md) · [Utilisation](03-utilisation.md)

Le principe : **une vraie story livrée le plus tôt possible**, et les agents spécialisés avant le parallélisme. Chaque étape se termine par une preuve vérifiable ; sans elle, on ne passe pas à la suivante.

```mermaid
flowchart LR
    E0["0 · POC<br/>plomberie prouvée"] --> E1["1 · Rôles<br/>en fichiers"]
    E1 --> E2["2 · 1re story Tin<br/>palier 0"]
    E2 --> E3["3 · Retours<br/>fix · change · triage"]
    E3 --> E4["4 · Palier 1<br/>intégration · recette"]
    E4 --> E5["5 · Palier 2<br/>2 workers"]
    E3 -.-> M["Retrait de Multica"]
```

Neon minimal prévoyait les lots A à E après le POC, avec les rôles en dernier (lot E). Ici, les rôles passent en étape 1 et la première vraie story en étape 2. L'intégration et la recette (lots B et C) arrivent quand il y a quelque chose à intégrer.

## 0 · Terminer le POC

Le code du runner, ses tests, le rôle Ansible de la VM et le contrat côté Tin existent sur les branches `feat/neon-minimal-poc`. Il reste à dérouler la [recette du POC](../neon-minimal/06-recette-exploitation.md).

**Critère** — la décision « Passer au dépôt pilote » de la recette est remplie : reprise après arrêt, bascule de quota avec modifications partielles, aucun doublon, aucun push sur un contrôle rouge.

## 1 · Le contrat de rôle

| Travail | Détail |
|---|---|
| Registre de rôles | Charge `roles/*/ROLE.md` (neon-agents) et `.neon/roles/*/ROLE.md` (dépôt, au SHA de politique). Valide l'en-tête avec Zod ; un rôle invalide bloque l'admission. |
| Socle commun | Identité, dépôt, conventions, format de sortie et version, injectés par le contrôleur. |
| Droits appliqués | `access: read` = checkout monté en lecture seule ; `write_paths` croisé avec la politique du dépôt. |
| Profils | `profiles/fix.yml` et `profiles/story.yml`, avec les étapes optionnelles `?`. |
| Sorties et commandes | `decision` (D1, D2…) en plus de `candidate`, `needs_input`, `verdict` et `blocked`. Commandes `/neon run`, `/neon go`, `/neon retry` et `/neon stop`. |
| Rôles de départ | `po`, `arch` et `dev` repris des `SKILL.md` JeanMichel (on retire tout ce qui concerne Multica, msmtp et le cache de contexte), plus un nouveau rôle `qa`. |

**Critères**

- Un rôle factice ajouté par un simple fichier tourne sans modifier le moteur.
- Un rôle `access: read` qui tente d'écrire est refusé par le contrôleur.
- Une question Q1 et une décision D1 aboutissent dans le même run, y compris après un redémarrage.

## 2 · La première vraie story de Tin (palier 0)

**Prérequis côté Tin**

- [ ] Pousser les stories et leurs dépendances. Au 19/12/2026, `main` ne contient ni epics ni `stories.yaml`.
- [ ] Un squelette Node 24 / TypeScript et un vrai `scripts/neon-verify.sh` : lint, vérification de types, tests.
- [ ] `.neon/config.json` en version 2 (voir [Utilisation](03-utilisation.md#configurer-un-dépôt)) avec des `writePaths` élargis.
- [ ] `.neon/roles/gmail-guardian/ROLE.md`.
- [ ] Un cache npm en lecture seule pour le worker.

**Le pilote** — la première story de l'epic « découverte en lecture seule », sur les boîtes fictives, un seul worker, fusion par toi.

**Critères**

- La PR est fusionnable sans réécriture majeure.
- La mémoire maximale, le disque, la durée et la consommation de quota par story sont mesurés.
- La VM est redimensionnée si besoin, avant l'étape 4.

## 3 · Les retours : `fix`, `change` et `triage`

| Travail | Détail |
|---|---|
| Profil `fix` | Correctif avec test de régression, `qa` selon le risque. |
| Profil `change` | `triage`, puis `po` qui propose le delta de spec via BMAD correct-course, ta décision, une PR de spec, puis les stories mises à jour ou créées. |
| Issue de recette | Modèle d'issue : version testée, scénario, observé, attendu, preuve. |

**Critères**

- Un retour qui change une règle produit une PR de spec et ne relance que les stories touchées.
- Un bug produit un correctif accompagné d'un test qui échouait avant.

**Retrait de Multica** — une fois `po`, `arch` et `dev` utilisés pour de vrai dans Neon : clôturer les tickets en cours, archiver les `SKILL.md` et `scheduler/`, retirer le LXC `neon` dans gallium-homelab.

## 4 · Palier 1 : intégration et recette

| Travail | Détail |
|---|---|
| Intégration sérialisée | Branche `neon/integration` : fusion une par une, revérification du résultat intégré, déblocage des stories dépendantes. |
| Recette | Déploiement du SHA intégré exact sur un LXC de recette Gallium, via le playbook gallium-homelab, avec un smoke test. |
| Jalon | Une issue par jalon : version déployée, lien de test, retours. |
| Production | `/neon promote <sha>` : promotion du SHA validé, retour automatique au précédent si le smoke test échoue. |

**Critères** — ceux des lots B et C de [Neon minimal](../neon-minimal/05-plan-realisation.md#5-passer-du-pilote-à-un-lot-de-développement) : preuve rendue obsolète par un changement concurrent, SHA intégré vérifié, retour arrière prouvé sur un échec injecté.

## 5 · Palier 2 : le lot

- Deux workers sur des stories indépendantes, sans conflit de périmètre.
- Un résumé hebdomadaire dans une issue `neon:report` : runs, durées, bascules, quotas, blocages.
- Les extensions, chacune un simple `ROLE.md` : critique de l'existant, idées, démo, évaluateur avec juge LLM.

**Critère** — deux stories avancent en parallèle sans intervention manuelle sur les branches ; la VM tient la charge mesurée.

## Questions ouvertes

| Question | Pourquoi elle compte | Quand trancher |
|---|---|---|
| Quels abonnements ? | Le workflow `claude-review` tourne sur l'abo Claude Pro : un rôle `qa` systématique sur Claude risque de le saturer. | Avant l'étape 2 |
| Où vivent les profils ? | Proposition : dans neon-agents. Un dépôt ne peut qu'ajouter des gardiens et choisir son profil par défaut. | Étape 1 |
| Quelle route vers Ollama ? | Le futur juge d'évaluation de Tin en a besoin ; le vérificateur est hors réseau par défaut. | Quand le juge existe |
| La taille de la VM suffit-elle ? | 2 vCPU et 4 Gio sont estimés pour de la documentation, pas pour un build TypeScript. | Mesures de l'étape 2 |
| Où sont les stories de Tin ? | L'étape 2 ne peut pas démarrer sans elles. | Maintenant |
