---
title: "Neon · Fonctionnement"
description: "Composants, cycle d'un run, rôles en fichiers, profils, états, choix du fournisseur et paliers d'autonomie, en schémas."
---

# Fonctionnement

[Retour au dossier](README.md) · [Condensé](01-condense-features.md) · [Utilisation](03-utilisation.md) · [Feuille de route](04-feuille-de-route.md)

Le détail des contrats (inbox, outbox, adaptateurs, reprise) est dans [Neon minimal · 04](../neon-minimal/04-contrats-et-reprise.md). Cette page montre comment les pièces s'assemblent.

## 1. Les composants

```mermaid
flowchart TB
    subgraph GH["GitHub · dépôt privé"]
        I["Issues<br/>demandes · questions · décisions"]
        P["PR<br/>changements · preuves"]
        CI["CI du dépôt"]
    end
    subgraph VM["VM neon · Gallium"]
        subgraph CTRL["Compte neon-control"]
            POL["Poller<br/>commentaires et commandes"]
            DB[("SQLite<br/>runs · tentatives · questions · outbox")]
            ENG["Moteur de profils<br/>enchaînement · budgets · droits"]
            REG["Registre de rôles<br/>ROLE.md lus au SHA de politique"]
            PUB["Publication<br/>clone propre · branche neon/issue-n"]
            JNL[("Journal<br/>événements · transcriptions")]
            DASH["Tableau de bord<br/>lecture seule"]
        end
        subgraph WRK["Compte neon-worker · Podman rootless"]
            AG["Conteneur agent<br/>Codex ou Claude Code"]
            VER["Conteneur de vérification<br/>sans réseau par défaut"]
        end
    end
    RG["neon-agents/roles<br/>rôles génériques"] --> REG
    RR["dépôt/.neon/roles<br/>rôles du projet"] --> REG
    I --> POL --> DB --> ENG
    REG --> ENG
    ENG -->|"tentative typée par socket"| AG
    AG -->|"patch + sortie structurée"| ENG
    ENG --> VER
    VER -->|"verdict lié au SHA"| PUB
    PUB --> P --> CI
    ENG -->|"questions · états"| I
    VER -.->|"exception déclarée"| OL["Ollama de recette<br/>évaluation Tin"]
    ENG --> JNL --> DASH
    JNL -->|"mail · récap"| H["Toi"]
```

- Le **contrôleur** est le seul à détenir la clé de la GitHub App, la base et la décision de publier.
- Le **worker** lance un conteneur par tentative, monte le checkout de l'issue et la session du seul fournisseur actif. Il ne voit ni la clé GitHub, ni le socket de contrôle, ni les secrets du homelab.
- Le **vérificateur** reçoit une archive du commit candidat et tourne sans réseau. Un dépôt peut déclarer une exception nommée : pour Tin, l'Ollama de recette qui sert le juge d'évaluation.
- Le **journal** enregistre chaque étape, décision et hypothèse, ainsi que les transcriptions complètes des sessions. Il alimente les commentaires d'issue, le fichier `.neon/journal/` des PR, le tableau de bord et les mails ([05 · Autonomie et journal](05-autonomie-et-journal.md)).

## 2. Un rôle = un fichier

Le registre charge deux familles de rôles. Les **rôles génériques** (`po`, `arch`, `dev`, `qa`, `triage`, `analyst`) vivent dans `neon-agents/roles/`. Les **rôles du projet** vivent dans `.neon/roles/` du dépôt et sont lus au SHA de politique approuvé : un agent ne peut donc pas modifier ses propres règles dans son patch.

```markdown
---
name: dev
version: 1.0.0
summary: Implements one story or fix inside the run checkout.
provider: { prefer: codex, fallback: claude }
access: write                       # read | write
write_paths: ["src/**", "test/**"]  # intersection avec la politique du dépôt
outputs: [candidate, needs_input, blocked]
budget: { attempts: 3 }
---

## Mission
Implement the chosen option and the 🤖 acceptance criteria. Explain the diff.

## Procedure
1. Check that the code still matches the ARCH analysis (code drift). If not, ask.
2. Follow the repository's own workflow (AGENTS.md, BMAD dev skills for Tin).
3. Never run a migration: write it and add a 👤 item.
```

Le contrôleur construit le message de chaque tentative en empilant quatre couches. Le `ROLE.md` reste donc court, sans les sections dupliquées de l'ère Multica.

```mermaid
flowchart LR
    S["Socle commun<br/>identité · dépôt · format de sortie · version"] --> MSG["Message de la tentative"]
    R["ROLE.md<br/>mission · procédure"] --> MSG
    B["Brief du run<br/>issue · consignes · réponses · décisions"] --> MSG
    F["Références<br/>AGENTS.md · specs BMAD au SHA de base"] --> MSG
```

Les droits ne sont pas une promesse du prompt. Le contrôleur les applique : un rôle `access: read` reçoit un checkout monté en lecture seule, et tout chemin hors de `write_paths` est rejeté avant la vérification.

## 3. Les profils

Un profil est une liste ordonnée d'étapes. Un `?` marque une étape optionnelle : le contrôleur la lance si une condition simple est vraie, ou si le rôle précédent la demande et que le profil la prévoit.

```yaml
# neon-agents/profiles/story.yml
name: story
steps:
  - po?        # si l'issue n'a pas de critères d'acceptation
  - arch?      # si le rôle précédent signale un choix ouvert
  - dev
  - verify     # script du dépôt, sur l'archive du SHA candidat
  - guardians  # rôles du dépôt déclenchés par les chemins touchés
  - qa
  - publish    # PR au palier 0, intégration au palier 1
```

```mermaid
flowchart LR
    subgraph Q["question"]
        q1["analyst<br/>lecture seule"] --> q2["Réponse dans l'issue"]
    end
    subgraph F["fix"]
        f1["dev"] --> f2["verify"] --> f3["guardians"] --> f4["qa si risque"] --> f5["publish"]
    end
    subgraph S["story"]
        s1["po ?"] --> s2["arch ?"] --> s3["dev"] --> s4["verify"] --> s5["guardians"] --> s6["qa"] --> s7["publish"]
    end
    subgraph C["change"]
        c1["triage"] --> c2["po<br/>delta de spec"] --> c3["Décision humaine"] --> c4["Stories mises à jour<br/>puis profil story"]
    end
```

Quand une vérification, un gardien ou `qa` refuse, le dev reçoit le motif, le critère et le SHA concerné, dans la limite de son budget. Chaque correction produit un nouveau SHA, et les verdicts précédents expirent.

## 4. Le cycle d'un run

Exemple d'une story lancée par l'ordonnanceur, avec une hypothèse tranchée seule, une question à fort impact et une correction demandée par `qa`.

```mermaid
sequenceDiagram
    actor H as Toi
    participant G as GitHub
    participant N as Contrôleur
    participant A as Agents
    participant V as Vérificateur
    N->>N: story prête · SHA de base figé · run créé
    N->>G: issue en neon:running
    N->>A: po (Claude)
    A-->>N: refined + hypothèse H1 (impact faible)
    N->>G: H1 publiée et journalisée
    N->>A: arch
    A-->>N: question Q1 : changer un contrat partagé ?
    N->>G: Q1 publiée · neon:needs-you
    N->>H: mail immédiat
    H->>G: /neon answer Q1 ...
    N->>A: arch reprend avec la réponse
    A-->>N: plan retenu, journalisé
    N->>A: dev (Codex)
    A-->>N: candidate
    N->>V: archive du SHA candidat
    V-->>N: vert
    N->>A: gardiens puis qa (Claude)
    A-->>N: qa : écart sur le critère 3
    N->>A: dev corrige
    A-->>N: nouveau candidate
    N->>V: re-vérification du nouveau SHA
    V-->>N: vert
    N->>A: qa
    A-->>N: approved
    N->>G: PR · fusion en intégration · journal de la story
```

Pendant que la story attend ta réponse à Q1, son créneau est libéré : une autre story prête avance.

## 5. Les états visibles

L'état réel est dans SQLite. Les labels `neon:*` en sont l'affichage. Deux seulement te concernent, et ils t'arrivent aussi par mail : `neon:needs-you` et `neon:paused`.

```mermaid
stateDiagram-v2
    [*] --> queued: story prête ou /neon start
    queued --> running: créneau libre
    running --> needs_you: question à fort impact
    needs_you --> queued: réponse
    running --> quota: aucun fournisseur disponible
    quota --> queued: quota rétabli
    running --> running: rôle suivant, correction ou hypothèse journalisée
    running --> blocked: budget épuisé · hors périmètre · config
    blocked --> queued: /neon retry après correction
    running --> review: PR vérifiée (palier 0)
    running --> integrated: fusion en intégration (palier 1 et plus)
    queued --> paused: disjoncteur
    paused --> queued: /neon resume
    review --> [*]: fusion par toi
    integrated --> [*]: porte de jalon verte
```

| Label | Signification | Ton action |
|---|---|---|
| `neon:queued` | En file, attend un créneau | Rien |
| `neon:running` | Un rôle travaille | Rien |
| `neon:needs-you` | Question à fort impact | Répondre (tu reçois aussi un mail) |
| `neon:quota` | Les deux fournisseurs sont saturés | Rien : reprise à la réinitialisation |
| `neon:blocked` | Budget épuisé ou périmètre refusé ; la cause est dans l'issue | Rien, sauf disjoncteur |
| `neon:paused` | Un disjoncteur a mis Neon en pause | Lire l'issue `neon:alert`, corriger, puis `/neon resume` |
| `neon:review` | PR vérifiée, prête à relire (palier 0 seulement) | Relire et fusionner |
| `neon:integrated` | Fusionnée en intégration | Rien : la porte de jalon est automatique |

## 6. Le choix du fournisseur

```mermaid
flowchart TB
    S["Étape à lancer"] --> D{"Le rôle exige-t-il un fournisseur<br/>différent du dev de ce run ?"}
    D -->|"Oui"| O["Candidat : l'autre fournisseur"]
    D -->|"Non"| P["Candidat : provider.prefer"]
    O --> A{"Disponible ?"}
    P --> A
    A -->|"Oui"| RUN["Tentative"]
    A -->|"Non, quota confirmé"| FB{"Fallback disponible<br/>et compatible ?"}
    FB -->|"Oui"| RUN2["Tentative sur le fallback<br/>même checkout, contexte reconstruit"]
    FB -->|"Non"| W["neon:quota<br/>attente de la réinitialisation"]
```

- Par défaut, `dev` passe par Codex, et `qa` comme les gardiens par Claude : la relecture vient d'un autre modèle, et la consommation se répartit sur les deux abonnements.
- La bascule de quota de Neon minimal reste en place, dans les deux sens. Elle n'est déclenchée que par l'événement de quota du protocole, jamais par une phrase du modèle.

## 7. Les deux boucles et les paliers d'autonomie

```mermaid
flowchart LR
    subgraph B["Boucle 1 · construire, sans toi"]
        ST["Stories prêtes<br/>dépendances intégrées"] --> RUN["Profil story<br/>une issue = un checkout"]
        RUN --> PR["PR vérifiée"]
        PR --> INT["Intégration sérialisée<br/>neon/integration"]
        INT --> GATE{"Porte de jalon<br/>automatique"}
        GATE -->|"Écarts"| ST
        GATE -->|"Verte"| ST
    end
    subgraph R["Boucle 2 · recetter, avec toi"]
        MVP{"Toi : MVP vérifié ?"}
        MVP -->|"Retour"| FB["Issue de recette<br/>profil change ou fix"]
    end
    GATE -->|"Dernier epic"| MVP
    MVP -->|"Oui"| PROD["/neon promote sha<br/>production"]
    FB --> ST
```

| Palier | Neon fait seul | Toi |
|---|---|---|
| **0 · Calibration** | Une story à la fois, du run jusqu'à la PR vérifiée | Tu relis et fusionnes chaque PR des premières stories (3 par défaut) |
| **1 · Intégration** | Fusion sérialisée en intégration, recette, porte de jalon automatique | Tu réponds aux questions |
| **2 · Lot** | Deux workers sur des stories indépendantes | Tu réponds aux questions |
| **3 · MVP (cible Tin)** | Tout le backlog, epic après epic, jusqu'au MVP | Tu réponds aux questions et tu vérifies le MVP final |

La mise en production reste humaine à tous les paliers. On passe au palier suivant seulement après les critères de la [feuille de route](04-feuille-de-route.md). L'ordonnanceur, les portes de jalon, les disjoncteurs et le journal sont détaillés dans [05 · Autonomie et journal](05-autonomie-et-journal.md).

## 8. Sûreté et reprise, en bref

- Chaque commande et chaque effet GitHub est enregistré avant d'agir, puis rapproché après une coupure : pas de doublon de commentaire, de branche ou de PR ([Neon minimal · 04](../neon-minimal/04-contrats-et-reprise.md)).
- Seuls les acteurs autorisés par leur ID numérique peuvent lancer une commande. Le texte de l'issue est une donnée pour l'agent, jamais un ordre pour le contrôleur.
- Un run interrompu reprend sur le même checkout, après confirmation que l'ancien conteneur est bien arrêté.
- Un agent ne reçoit jamais de secret ni de donnée réelle d'un produit. Pour Tin : ni jeton OAuth Gmail, ni copie annuelle de ta correspondance (ce sont de vrais mails) ; seulement les deux boîtes fictives et le corpus fictif de `evaluation-agents/`.
