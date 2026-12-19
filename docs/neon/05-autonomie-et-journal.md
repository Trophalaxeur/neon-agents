---
title: "Neon · Autonomie, alertes et journal"
description: "Comment Neon avance seul jusqu'au MVP : ordonnanceur, règle des ambiguïtés, portes de jalon automatiques, disjoncteurs, alertes et journal complet."
---

# Autonomie, alertes et journal

[Retour au dossier](README.md) · [Fonctionnement](02-fonctionnement.md) · [Utilisation](03-utilisation.md) · [Feuille de route](04-feuille-de-route.md)

Différence majeure avec l'équipe JeanMichel : **tout est automatisé**. Tu ne lances rien, tu ne relis aucune PR et tu ne valides aucun jalon. Tu interviens dans deux cas seulement : **répondre à une question à fort impact** et **vérifier le MVP final**. En contrepartie, chaque décision prise sans toi est journalisée et relisible.

| Décidé le 19/12/2026 | Choix |
|---|---|
| Vérification humaine | Uniquement sur le MVP complet, après une calibration story par story sur les premières US |
| Démarrage des stories | Neon prend seul chaque story dont les dépendances sont intégrées |
| Ambiguïtés | L'agent tranche si l'impact est faible et journalise son hypothèse ; sinon il te pose la question |
| Alertes | Mail immédiat et mention GitHub pour une question bloquante ou un disjoncteur |
| Disjoncteurs | Intégration rouge, veto répété d'un gardien, plus de trois stories bloquées |
| Journal | Issue GitHub, fichier versionné dans le dépôt, tableau de bord sur Gallium, récap quotidien par mail |
| Transcriptions complètes | Conservées jusqu'à la fin du MVP |

## Vue d'ensemble

```mermaid
flowchart LR
    BL["Backlog importé<br/>stories + dépendances"] --> SCH["Ordonnanceur<br/>story prête = dépendances intégrées"]
    SCH --> RUN["Profil story<br/>rôles · vérification · gardiens · qa"]
    RUN --> INT["Intégration automatique"]
    INT --> GATE{"Porte de jalon<br/>automatique"}
    GATE -->|"Verte"| SCH
    GATE -->|"Epic terminé"| NEXT["Epic suivant"]
    NEXT --> SCH
    RUN -.->|"Question à fort impact"| H["Toi : mail + GitHub"]
    H -.->|"Réponse"| RUN
    INT -.->|"Disjoncteur"| P["Pause globale + alerte"]
    GATE -->|"Tous les epics"| MVP["Toi : vérification du MVP"]
    MVP --> PROD["/neon promote"]
```

## L'ordonnanceur

1. **Import.** À l'activation du dépôt, et à chaque fusion d'une PR de spec, Neon lit le backlog BMAD (`stories.yaml`, ou les fichiers de stories) et crée ou met à jour une issue par story : label `neon:story`, jalon GitHub = epic, dépendances natives GitHub. L'import est déterministe : une story garde son identifiant BMAD et n'est jamais dupliquée.
2. **Sélection.** Une story est *prête* quand toutes ses dépendances sont intégrées et qu'aucun travail actif ne touche le même périmètre. Parmi les prêtes, Neon prend la première dans l'ordre du backlog.
3. **Lancement.** Pas de `/neon start` : Neon démarre le profil `story` dès qu'un créneau est libre. Un seul worker au début, deux au palier lot.
4. **Attente.** Une story qui attend ta réponse libère son créneau, et les autres continuent.
5. **Pilotage.** Neon tient une issue épinglée `neon:control` : état global, stories en cours, disjoncteurs actifs. `/neon pause` et `/neon resume` y sont acceptés, comme dans chaque issue `neon:alert`.

## La calibration : les premières stories une par une

Avant de dérouler le backlog seul, Neon passe par une phase de calibration :

1. Il traite **une seule story à la fois** et s'arrête à sa PR vérifiée (label `neon:review`), avec un mail.
2. Tu relis la PR et son journal (`.neon/journal/<story>.md`), puis tu la fusionnes. C'est la fusion qui débloque la story suivante.
3. Si une hypothèse ou une décision ne te va pas, tu le dis dans l'issue : on ajuste le `ROLE.md` concerné ou la grille des ambiguïtés avant la story suivante.
4. Au bout de `calibration` stories (3 par défaut, dans `.neon/config.json`), Neon passe en autonomie. `/neon calibration off` dans l'issue de pilotage y passe plus tôt, `/neon calibration on` y revient à tout moment.

```mermaid
flowchart LR
    S["Story suivante"] --> R["Run complet<br/>jusqu'à la PR vérifiée"]
    R --> W{"Calibration ?"}
    W -->|"Oui"| H["Toi : relis la PR<br/>et son journal, fusionnes"]
    H --> A["Ajuster rôles ou grille<br/>si besoin"]
    A --> S
    W -->|"Non"| I["Fusion automatique<br/>en intégration"]
    I --> S
```

## La règle des ambiguïtés

```mermaid
flowchart TB
    A["Ambiguïté détectée par un rôle"] --> R{"Réversible et dans le périmètre<br/>de la story ?"}
    R -->|"Non"| Q["Question Q<n><br/>la story attend · mail + GitHub"]
    R -->|"Oui"| C{"Touche un sujet réservé ?<br/>spec · contrat · données · sécurité · Gmail · coût"}
    C -->|"Oui"| Q
    C -->|"Non"| S{"La référence tranche-t-elle ?<br/>SPEC · architecture · AGENTS.md"}
    S -->|"Oui"| F["Suit la référence<br/>et le journalise"]
    S -->|"Non"| H["Hypothèse H<n><br/>choix + raison + alternatives<br/>la story continue"]
```

| Impact faible : l'agent tranche | Impact fort : il te demande |
|---|---|
| Nom, ordre d'affichage, libellé interne, détail d'implémentation | Changer une règle du PRD, de la SPEC ou de l'architecture |
| Choix entre deux options réversibles, sans contrat partagé | Modifier un contrat partagé, un schéma de données ou une migration |
| Écart entre la maquette et la SPEC, que la SPEC tranche | Tout ce qui touche Gmail, OAuth, la sécurité ou des données réelles |
| Test ou cas limite manquant, dans l'esprit des critères | Ajouter une dépendance payante ou un service externe |

Chaque hypothèse `H<n>` est publiée dans l'issue, écrite dans le journal versionné et rappelée dans le récap du soir. Lors de la vérification finale, tu reçois le registre complet des hypothèses pour les confirmer ou les corriger en bloc.

## Les portes de jalon automatiques

Puisque tu ne valides plus les jalons, une porte automatique les remplace à la fin de chaque epic. Elle tourne sur l'environnement de recette, avec les boîtes fictives uniquement.

| Contrôle | Source |
|---|---|
| Build et tests de la révision intégrée | `scripts/neon-verify.sh` du dépôt |
| Scénarios d'acceptation de l'epic, rejoués de bout en bout | Rôle `recette`, à partir des parcours de recette BMAD |
| Aucune régression des agents de Tin, zéro écriture interdite | `evaluation-agents/evaluer.py`, puis le juge local quand il existera |
| Les gardiens du dépôt sur le diff cumulé de l'epic | `gmail-guardian` et les rôles de `.neon/roles/` |

Une porte verte débloque l'epic suivant. Une porte rouge renvoie les écarts en correctifs, dans le budget de l'epic ; au-delà, c'est un disjoncteur.

## Les disjoncteurs

Un disjoncteur met **Neon entier en pause** : aucune nouvelle story n'est lancée, les tentatives en cours finissent jusqu'à un point de reprise. Neon ouvre une issue `neon:alert`, t'envoie un mail et te mentionne.

| Disjoncteur | Déclenchement | Pourquoi tout arrêter |
|---|---|---|
| Intégration rouge | La branche d'intégration reste rouge après une tentative de correction | Toutes les stories suivantes s'appuieraient sur une base cassée |
| Veto répété | Deux veto d'un même gardien sur la même story | Un risque de sécurité ou Gmail que le dev ne sait pas lever seul |
| Trop de blocages | Plus de trois stories `neon:blocked` en même temps | Un problème de fond : spec, environnement ou rôle mal réglé |

Tu lis l'alerte, tu corriges ou tu réponds, puis tu tapes `/neon resume` dans l'issue d'alerte. Un quota épuisé n'est pas un disjoncteur : Neon attend la réinitialisation.

## Les alertes

| Événement | Mail immédiat | Mention GitHub | Récap du soir |
|---|---|---|---|
| Question `Q<n>` à fort impact | ✅ | ✅ | ✅ |
| Disjoncteur | ✅ | ✅ | ✅ |
| Hypothèse `H<n>` prise seule | | | ✅ |
| Story intégrée, porte de jalon | | | ✅ |
| MVP prêt à vérifier | ✅ | ✅ | ✅ |

Les mails partent de la VM par msmtp, avec le même relais SMTP que le reste du homelab. Le sujet porte le dépôt, l'issue et le type d'événement, par exemple `[neon][tin] Q3 on #57 — needs your answer`.

## Le journal : une source, quatre vues

```mermaid
flowchart LR
    subgraph SRC["Source unique sur la VM"]
        EV[("Journal d'événements<br/>SQLite, en ajout seul")]
        TR["Transcriptions complètes<br/>prompts · outils · sorties"]
    end
    EV --> V1["Issue GitHub<br/>un commentaire par étape et décision"]
    EV --> V2["Dépôt<br/>.neon/journal/story-id.md dans la PR"]
    EV --> V3["Tableau de bord Gallium<br/>lecture seule, réseau local"]
    TR --> V3
    EV --> V4["Récap quotidien<br/>par mail"]
```

**Ce que contient chaque événement** : horodatage, dépôt, issue, run, tentative, rôle et version, fournisseur et modèle, SHA, type d'événement, résumé, et pour une décision : choix, raison, alternatives écartées, niveau d'impact.

| Vue | Contenu | Pour quoi faire |
|---|---|---|
| **Issue GitHub** | Un commentaire court par étape, question, hypothèse, verdict et changement de fournisseur | Suivre une story au fil de l'eau |
| **Dépôt** | `.neon/journal/<id-story>.md` ajouté au commit de la story : décisions, hypothèses, verdicts, SHA vérifiés. Un fichier par story, donc pas de conflit entre PR. Un `.neon/journal/jalons/<epic>.md` à chaque porte de jalon | Relire les décisions à côté du code, les retrouver dans `git log` |
| **Tableau de bord** | Liste des runs, chronologie d'une story, transcriptions complètes, durées, quotas, registre des hypothèses, disjoncteurs | Comprendre en détail pourquoi un agent a fait quelque chose |
| **Récap du soir** | Stories intégrées, hypothèses du jour, questions en attente, blocages, quotas, prochaines stories | Garder un œil sans rien ouvrir |

**Niveau de détail.** Jusqu'à la fin du MVP, Neon est en mode `full` : transcription complète de chaque session (prompt construit, appels d'outils, sorties, résultat structuré), conservée jusqu'à la vérification finale. Les secrets connus (jetons, clés, en-têtes d'authentification) sont masqués avant écriture. Les transcriptions restent sur la VM et ne vont jamais sur GitHub. Après le MVP, le mode `normal` ne garde que les événements et 30 jours de transcriptions.

**Le tableau de bord** est une page en lecture seule servie par le contrôleur, derrière un Caddy local à la VM comme les autres services du homelab (certificat et réécriture DNS AdGuard). Il n'est joignable que depuis le réseau d'administration, et il n'a aucune action d'écriture : on agit toujours par GitHub.

## La vérification finale du MVP

Quand la dernière porte de jalon est verte, Neon ouvre une issue `neon:mvp` et te prévient. Elle contient :

- la version exacte en recette (SHA), avec son lien ;
- les epics et leurs stories, chacune liée à sa PR et à son journal ;
- le registre des hypothèses `H<n>`, à confirmer ou à corriger ;
- les incidents : veto, disjoncteurs, bascules de fournisseur, budgets dépassés ;
- les parcours de recette à rejouer à la main, dont les items 👤 accumulés (par exemple l'essai sur ta copie annuelle).

Tes retours deviennent des issues de recette traitées par les profils `fix` et `change`. Quand tu es satisfait : `/neon promote <sha>`.

## Le risque assumé, et ce qui le compense

Ne vérifier qu'à la fin, c'est accepter de découvrir tard un produit qui aurait dérivé. Ce qui compense :

1. **Les portes de jalon** rejouent les scénarios d'acceptation à chaque epic, sans attendre la fin.
2. **Le registre des hypothèses** rend visible chaque choix pris sans toi, dès le récap du soir.
3. **Les disjoncteurs** arrêtent tout avant que les erreurs ne s'empilent.
4. **La calibration** : les premières stories s'arrêtent chacune à la PR pour ta relecture ; le journal complet sert à ajuster les rôles et la règle des ambiguïtés avant de laisser Neon dérouler le reste du backlog.
