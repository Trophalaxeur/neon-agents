---
title: "Neon · Feuille de route"
description: "Ordre de construction de Neon jusqu'à l'autonomie complète sur Tin, critères de passage, prérequis et questions ouvertes."
---

# Feuille de route

[Retour au dossier](README.md) · [Condensé](01-condense-features.md) · [Fonctionnement](02-fonctionnement.md) · [Utilisation](03-utilisation.md) · [Autonomie et journal](05-autonomie-et-journal.md)

Le principe : **une vraie story livrée le plus tôt possible**, le journal dès le premier vrai run, les agents spécialisés avant le parallélisme, et l'autonomie complète seulement après preuve. Chaque étape se termine par une preuve vérifiable ; sans elle, on ne passe pas à la suivante.

```mermaid
flowchart LR
    E0["0 · POC<br/>plomberie prouvée"] --> E1["1 · Rôles<br/>+ journal"]
    E1 --> E2["2 · 1re story Tin<br/>calibration"]
    E2 --> E3["3 · Ordonnanceur<br/>ambiguïtés · disjoncteurs"]
    E3 --> E4["4 · Intégration<br/>recette · portes de jalon"]
    E4 --> E5["5 · Autonomie MVP<br/>2 workers"]
    E5 --> V["Ta vérification<br/>du MVP"]
    E3 -.-> M["Retrait de Multica"]
```

Neon minimal prévoyait les lots A à E après le POC, avec les rôles en dernier (lot E). Ici, les rôles et le journal passent en étape 1, la première vraie story en étape 2, et l'automatisation complète se construit ensuite par couches.

## 0 · Terminer le POC

Le code du runner, ses tests, le rôle Ansible de la VM et le contrat côté Tin existent sur les branches `feat/neon-minimal-poc`. Il reste à dérouler la [recette du POC](../neon-minimal/06-recette-exploitation.md).

**Critère** — la décision « Passer au dépôt pilote » de la recette est remplie : reprise après arrêt, bascule de quota avec modifications partielles, aucun doublon, aucun push sur un contrôle rouge.

## 1 · Le contrat de rôle et le journal

| Travail | Détail |
|---|---|
| Registre de rôles | Charge `roles/*/ROLE.md` (neon-agents) et `.neon/roles/*/ROLE.md` (dépôt, au SHA de politique). Valide l'en-tête avec Zod ; un rôle invalide bloque l'admission. |
| Socle commun | Identité, dépôt, conventions, format de sortie et version, injectés par le contrôleur. |
| Droits appliqués | `access: read` = checkout monté en lecture seule ; `write_paths` croisé avec la politique du dépôt. |
| Profils | `profiles/fix.yml` et `profiles/story.yml`, avec les étapes optionnelles `?`. |
| Sorties | `candidate`, `needs_input`, `decision`, `hypothesis`, `verdict` et `blocked`. |
| Journal d'événements | Table SQLite en ajout seul pour chaque étape, décision et hypothèse ; un commentaire d'issue par événement visible ; transcriptions complètes sur disque, secrets masqués. |
| Rôles de départ | `po`, `arch` et `dev` repris des `SKILL.md` JeanMichel (on retire tout ce qui concerne Multica, msmtp et le cache de contexte), plus un nouveau rôle `qa`. |

**Critères**

- Un rôle factice ajouté par un simple fichier tourne sans modifier le moteur.
- Un rôle `access: read` qui tente d'écrire est refusé par le contrôleur.
- Pour un run de test, chaque décision se retrouve à la fois dans l'issue, dans le journal SQLite et dans la transcription, avec le même identifiant.

## 2 · La première vraie story de Tin (calibration)

**Prérequis côté Tin**

- [ ] Pousser les stories et leurs dépendances. Au 19/12/2026, `main` ne contient ni epics ni `stories.yaml`.
- [ ] Un squelette Node 24 / TypeScript et un vrai `scripts/neon-verify.sh` : lint, vérification de types, tests.
- [ ] `.neon/config.json` en version 2 (voir [Utilisation](03-utilisation.md#configurer-un-dépôt)).
- [ ] `.neon/roles/gmail-guardian/ROLE.md`.
- [ ] Un cache npm en lecture seule pour le worker.

**Ajouts côté Neon** — journal versionné `.neon/journal/<story>.md` dans chaque PR, mails immédiats et récap quotidien par msmtp, première version du tableau de bord (runs, chronologie, transcriptions).

**Le pilote** — les premières stories de l'epic « découverte en lecture seule », sur les boîtes fictives, un seul worker, au palier 0. C'est la seule fois où il est recommandé de relire les PR : le journal complet sert à régler les rôles et la règle des ambiguïtés avant de laisser Neon seul.

**Critères**

- Les PR sont fusionnables sans réécriture majeure.
- Les hypothèses prises seules te paraissent justes en relisant le journal.
- La mémoire maximale, le disque (transcriptions comprises), la durée et la consommation de quota par story sont mesurés. La VM est redimensionnée si besoin.

## 3 · L'ordonnanceur, les ambiguïtés et les disjoncteurs

| Travail | Détail |
|---|---|
| Import du backlog | Une issue par story BMAD, dépendances natives GitHub, jalons par epic ; import idempotent. |
| Ordonnanceur | Lance seul chaque story prête ; libère le créneau d'une story en attente. |
| Règle des ambiguïtés | Grille impact faible / fort dans le socle commun ; hypothèses `H<n>` publiées et journalisées. |
| Disjoncteurs | Intégration rouge, veto répété, plus de trois stories bloquées : pause globale, issue `neon:alert`, mail, `/neon resume`. |
| Retours | Profils `fix` et `change`, rôle `triage`, modèle d'issue de recette. |

**Critères**

- Dix stories s'enchaînent sans aucune commande de ta part.
- Chaque disjoncteur, déclenché volontairement en recette, met Neon en pause et t'alerte une seule fois.
- Un retour qui change une règle produit une PR de spec et ne relance que les stories touchées.

**Retrait de Multica** — une fois `po`, `arch` et `dev` utilisés pour de vrai dans Neon : clôturer les tickets en cours, archiver les `SKILL.md` et `scheduler/`, retirer le LXC `neon` dans gallium-homelab.

## 4 · Intégration, recette et portes de jalon

| Travail | Détail |
|---|---|
| Intégration sérialisée | Branche `neon/integration` : fusion une par une, revérification du résultat intégré, déblocage des stories dépendantes. |
| Recette | Déploiement du SHA intégré exact sur un LXC de recette Gallium, via le playbook gallium-homelab, avec un smoke test. |
| Porte de jalon | Rôle `recette` qui rejoue les scénarios d'acceptation de l'epic, banc `evaluation-agents/`, gardiens sur le diff cumulé ; journal `.neon/journal/jalons/<epic>.md`. |
| Production | `/neon promote <sha>`, avec retour automatique au précédent si le smoke test échoue. Utilisé seulement après ta vérification du MVP. |

**Critères** — ceux des lots B et C de [Neon minimal](../neon-minimal/05-plan-realisation.md#5-passer-du-pilote-à-un-lot-de-développement), plus : une régression volontairement injectée est arrêtée par la porte de jalon.

## 5 · L'autonomie jusqu'au MVP

- Palier 3 : Neon déroule le backlog epic après epic ; tu ne réponds qu'aux questions.
- Deux workers sur des stories indépendantes, sans conflit de périmètre.
- Issue `neon:mvp` en fin de parcours, avec le registre des hypothèses et les items 👤 accumulés.

**Critère** — le MVP arrive en recette avec toutes ses portes de jalon vertes. Ta vérification commence.

## Questions ouvertes

| Question | Pourquoi elle compte | Quand trancher |
|---|---|---|
| Quels abonnements ? | Le workflow `claude-review` tourne sur l'abo Claude Pro ; `qa` et les gardiens sur Claude pour 100 stories risquent de le saturer. | Avant l'étape 2 |
| Combien de stories en calibration ? | Relire les toutes premières PR est la seule entorse au « je ne vérifie qu'à la fin », mais c'est ce qui rend la suite fiable. Proposition : 3. | Étape 2 |
| Quelle taille de disque ? | Les transcriptions complètes sont gardées jusqu'au MVP ; les 30 Gio de la VM ont été estimés sans elles. | Mesures de l'étape 2 |
| Où vivent les profils ? | Proposition : dans neon-agents. Un dépôt ne peut qu'ajouter des gardiens et choisir son profil par défaut. | Étape 1 |
| Quelle route vers Ollama ? | Le futur juge d'évaluation de Tin en a besoin ; le vérificateur est hors réseau par défaut. | Quand le juge existe |
| Où sont les stories de Tin ? | L'étape 2 ne peut pas démarrer sans elles. | Maintenant |
