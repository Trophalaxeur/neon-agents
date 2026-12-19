---
title: "Neon · version finale"
description: "Synthèse arbitrée de l'équipe JeanMichel, de Neon minimal et des besoins de Tin : principes, documents et ordre de lecture."
---

# Neon · version finale

Ce dossier est la référence de pilotage de Neon. Il condense et arbitre trois sources :

- **l'équipe JeanMichel sur Multica** (`main`) : rôles PO, Arch et Dev, déclenchement par mention, tags d'AC, cache de contexte ;
- **Neon minimal** ([`docs/neon-minimal/`](../neon-minimal/README.md)) : contrôleur GitHub, état SQLite, isolation, preuve liée au SHA, bascule de quota ;
- **les besoins du premier vrai projet**, Tin (`tin-tame-my-inbox`) : environ 100 stories BMAD, des agents spécialisés et une boucle de recette.

Neon minimal reste le détail d'implémentation (contrats, reprise, recette du POC). Ce dossier dit **ce qu'on garde, dans quel ordre on le construit et comment on s'en sert**.

La différence de fond avec l'équipe JeanMichel : **tout est automatisé**. Neon prend seul les stories prêtes, tranche les ambiguïtés à faible impact et journalise tout. Tu n'interviens que pour répondre aux questions à fort impact et vérifier le MVP final.

## En une image

```mermaid
flowchart LR
    U["Toi<br/>réponses · vérification du MVP"] --> GH["GitHub<br/>issues · PR · CI"]
    GH <-->|"polling · publication"| C["Contrôleur Neon<br/>état · profils · droits"]
    C -->|"tentative bornée"| W["Worker<br/>conteneurs isolés"]
    R["Rôles en fichiers<br/>génériques + du dépôt"] --> C
    W -->|"Codex ou Claude"| M["Modèles"]
    C -->|"PR vérifiée · questions"| GH
```

## Les huit principes

1. **GitHub est l'interface.** L'issue porte la demande et la discussion, la PR porte le changement, chaque étape laisse un commentaire.
2. **Le contrôleur décide, les agents proposent.** Transitions, enchaînement des rôles, budgets, droits et écritures GitHub sont du code déterministe. Aucun agent n'en appelle un autre.
3. **Un rôle = un fichier.** Ajouter un agent spécialisé, c'est ajouter un `ROLE.md`, sans toucher au moteur.
4. **Rien n'est publié sans preuve.** Un verdict vaut pour un SHA précis ; toute modification le périme.
5. **L'humain n'intervient que là où il est irremplaçable.** Les questions à fort impact, puis la vérification du MVP et sa mise en production. Le reste est tranché par les agents ou par des portes automatiques.
6. **Tout est journalisé.** Chaque étape, décision et hypothèse prise sans toi laisse une trace : dans l'issue, dans le dépôt, sur un tableau de bord et dans un récap quotidien.
7. **Isolation par défaut.** Un agent ne voit ni les clés GitHub, ni les secrets du homelab, ni les données réelles d'un produit.
8. **Autonomie par paliers.** On n'élargit l'autonomie qu'après une preuve au palier précédent, jusqu'à l'autonomie complète visée pour Tin.

## Plan de lecture

| Document | Contenu |
|---|---|
| [01 · Condensé et arbitrages](01-condense-features.md) | Les fonctionnalités des trois sources, gardées, adaptées ou abandonnées, et pourquoi |
| [02 · Fonctionnement](02-fonctionnement.md) | Composants, cycle d'un run, rôles, profils, états, fournisseurs et paliers, en schémas |
| [03 · Utilisation](03-utilisation.md) | Commandes, labels, quatre exemples complets et l'ajout d'un agent spécialisé |
| [04 · Feuille de route](04-feuille-de-route.md) | Étapes, critères de passage, prérequis Tin et questions ouvertes |
| [05 · Autonomie, alertes et journal](05-autonomie-et-journal.md) | Ordonnanceur, règle des ambiguïtés, portes de jalon, disjoncteurs, alertes, journal et vérification finale |

## Ce qui change par rapport à l'existant

| Avant (Multica) | Neon |
|---|---|
| Kanban et orchestration chez Multica | Issues et PR GitHub, état local en SQLite |
| Tu déclenches chaque agent par `@JeanMichelPO` | Neon prend seul chaque story prête ; `/neon run po` reste possible pour un besoin ponctuel |
| L'agent écrit la mention de l'agent suivant | Le profil définit la suite, le contrôleur l'applique |
| Sections partagées dupliquées dans chaque `SKILL.md` | Socle commun injecté par le contrôleur, un `ROLE.md` court par rôle |
| Cache de contexte reconstruit chaque nuit | Checkout au SHA de base, `AGENTS.md` et références BMAD |
| Interdits rappelés dans le prompt | Droits appliqués par le contrôleur : montage en lecture seule, chemins filtrés |
| Un mail à chaque étape | Mail et mention GitHub seulement si Neon a besoin de toi, plus un récap quotidien |
| Tu relis et fusionnes chaque PR | Portes automatiques par jalon ; tu vérifies le MVP final |
