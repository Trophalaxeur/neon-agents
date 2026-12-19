---
title: "Neon · Utilisation"
description: "Ton rôle dans Neon tout automatisé : routine, commandes, cinq exemples sur Tin, journal, récap et ajout d'un agent spécialisé."
---

# Utilisation

[Retour au dossier](README.md) · [Condensé](01-condense-features.md) · [Fonctionnement](02-fonctionnement.md) · [Feuille de route](04-feuille-de-route.md) · [Autonomie et journal](05-autonomie-et-journal.md)

Tu ne lances rien : Neon importe le backlog et prend seul chaque story prête. Tu interviens pour **répondre aux questions à fort impact**, **relancer après un disjoncteur** et **vérifier le MVP final**. Les commandes et les échanges sont en anglais, comme le reste des tickets. Les exemples portent sur Tin et sont illustratifs : son code n'existe pas encore.

## Ta routine

```mermaid
flowchart TB
    M1["Mail : question Q1 sur #63"] --> A1["Répondre dans l'issue<br/>/neon answer Q1 ..."]
    M2["Mail : disjoncteur"] --> A2["Lire l'issue neon:alert<br/>corriger puis /neon resume"]
    M3["Récap du soir"] --> A3["Survoler les hypothèses<br/>facultatif"]
    M4["Mail : MVP prêt"] --> A4["Vérifier la recette<br/>retours puis /neon promote"]
    M0["Calibration · mail : PR prête"] --> A0["Relire la PR et son journal<br/>puis fusionner"]
```

Pendant la calibration, les premières stories s'arrêtent chacune à leur PR : tu la relis avec son journal et tu la fusionnes, ce qui lance la suivante. Ensuite, le reste du temps, il n'y a rien à faire. Le tableau de bord sur Gallium et le journal `.neon/journal/` sont là quand tu veux comprendre une décision.

## Les commandes

Une commande occupe la première ligne d'un commentaire de premier niveau, publié par un acteur autorisé. Une commande citée, placée dans un bloc de code ou publiée sur une PR est ignorée.

| Commande | Quand | Effet |
|---|---|---|
| `/neon answer Q<n> <réponse>` | Tu as reçu une question | La story reprend là où elle s'était arrêtée |
| `/neon answer D<n> option <k> [précisions]` | Tu as reçu un choix entre options | Applique l'option choisie |
| `/neon go` | Idem | Accepte la recommandation de la question ou du choix ouvert |
| `/neon resume` | Sur l'issue `neon:alert`, après correction | Lève la pause d'un disjoncteur |
| `/neon promote <sha>` | Sur l'issue `neon:mvp`, quand le MVP te convient | Met en production la version validée |
| `/neon pause` | Quand tu veux, sur l'issue de pilotage | Suspend les nouvelles stories |
| `/neon calibration off` · `on` | Sur l'issue de pilotage | Sort de la calibration plus tôt, ou y revient |
| `/neon start [profil] [consignes]` | Besoin ponctuel hors backlog | Lance un run sur cette issue |
| `/neon run <rôle> [consignes]` | Besoin ponctuel | Lance un seul rôle, comme une mention JeanMichel |
| `/neon retry [consignes]` · `/neon stop` | Rarement | Relance un run bloqué · arrête un run |

## Exemple 1 · Une story livrée sans toi

L'ordonnanceur prend la story 2.3 dès que 2.1 et 2.2 sont intégrées.

```text
Issue #57: Read-only discovery on the fictive mailbox: group senders by volume
Refs: bmad-output/.../SPEC.md#decouverte · story 2.3

Neon: Picked up: dependencies #55 and #56 are integrated. Base 3f2a1c9.
Neon: [po@1.0.0 · claude] H1 — "Volume" counts messages, not threads.
      Low impact: the SPEC says messages; the mockup will be aligned later.
Neon: [arch@1.0.0 · claude] H2 — SQL GROUP BY on the sync table rather than
      in-memory aggregation. Reversible, no shared contract.
Neon: [dev@1.0.0 · codex] Candidate 9c01e77.
Neon: [verify · 9c01e77] passed.
Neon: [gmail-guardian@1.0.0 · claude] VETO on 9c01e77: src/gmail/scopes.ts
      adds gmail.modify "for the next story". This story is read-only.
Neon: [dev@1.0.0 · codex] Scope removed. Candidate d41f0a2.
Neon: [verify · d41f0a2] passed. [gmail-guardian] approved.
Neon: [qa@1.0.0 · claude] Criterion 1 fails: equal volumes are not ordered
      deterministically. Evidence: test/discovery/order.test.ts.
Neon: [dev@1.0.0 · codex] Tie-break on sender name. Candidate 5ab9e3c.
Neon: [verify · 5ab9e3c] passed. [gmail-guardian] approved. [qa] approved.
Neon: PR #58 merged into neon/integration. Journal: .neon/journal/2.3.md
```

Le journal versionné de la story, ajouté à son commit :

```markdown
# Story 2.3 · Group senders by volume

| Time (UTC) | Role | Provider | SHA | Event |
|---|---|---|---|---|
| 14:02 | po@1.0.0 | claude | 3f2a1c9 | H1: volume = messages (SPEC §decouverte). Alternative: threads (mockup). |
| 14:09 | arch@1.0.0 | claude | 3f2a1c9 | H2: SQL GROUP BY. Alternative: in-memory, rejected (RAM, no gain). |
| 14:31 | gmail-guardian@1.0.0 | claude | 9c01e77 | VETO rule 5: gmail.modify scope added. |
| 14:44 | qa@1.0.0 | claude | d41f0a2 | changes_requested: criterion 1, tie order. |
| 14:58 | qa@1.0.0 | claude | 5ab9e3c | approved. |

Verified SHA: 5ab9e3c · Transcripts: dashboard › runs › 2.3
```

## Exemple 2 · Une question à fort impact

```text
Issue #63: Suggest a destination for each newsletter group (story 3.2)

Neon: [arch@1.0.0 · claude] Q1 — The story says "archive newsletters once
      grouped", but the SPEC only allows archiving after a label confirmed
      by the user. Options:
      1. Keep the SPEC rule: suggest a label, archive after confirmation.
      2. Change the SPEC: auto-archive confirmed newsletter groups.
      Recommendation: option 1 (no SPEC change). @Trophalaxeur
```

Tu reçois le mail `[neon][tin] Q1 on #63 — needs your answer`. Tu réponds dans l'issue :

```text
Florian: /neon go
Neon:    Option 1 applied. Resuming at arch.
```

Pendant l'attente, la story #63 avait libéré son créneau : la story #64, indépendante, avançait.

## Exemple 3 · Un disjoncteur

```text
Issue #70: Execute a confirmed plan on Gmail (story 4.1)

Neon: [gmail-guardian@1.0.0 · claude] VETO on 1d9e0b2: the plan runner calls
      the model again between confirmation and the last write (rule 4).
Neon: [dev@1.0.0 · codex] Candidate 7f3a2c1.
Neon: [gmail-guardian@1.0.0 · claude] VETO on 7f3a2c1: same rule, through
      the retry path.
Neon: Circuit breaker: second veto from gmail-guardian on #70.
      Neon is paused. Details: #71 (neon:alert). @Trophalaxeur
```

Tu reçois le mail, tu lis l'issue #71 : la story mélange exécution et reprise. Tu réponds dans #70 (`/neon run arch split resume logic into story 4.2`), puis tu tapes `/neon resume` dans #71.

## Exemple 4 · La vérification du MVP

```text
Issue #140: MVP ready for verification (neon:mvp)

Neon: Recette version: 8e21f4a — https://tin-recette.lan
      Epics: 6/6 integrated · 98 stories · 2 out of scope (see backlog).
      Hypotheses to review: 37 (H1–H37), grouped by epic below.
      Incidents: 3 vetoes, 1 circuit breaker (#71), 12 provider switches.
      Manual checks left (👤): 4, including the annual-copy trial.
```

Tu testes, tu corriges les hypothèses qui ne te conviennent pas, et chaque retour devient une issue de recette, traitée par les profils `fix` ou `change`. Quand la recette te convient : `/neon promote 8e21f4a`.

## Exemple 5 · Quota atteint en plein travail

```text
Neon: [dev@1.0.0 · codex] Usage limit reached (resets at 18:40).
      Switching to claude on the same checkout: 2 modified files kept.
Neon: [dev@1.0.0 · claude] Candidate e18c4d2.
Neon: [qa] Independent review would need codex (quota until 18:40).
      Waiting for codex before qa.
```

En mode autonome, `qa` attend que l'autre fournisseur revienne plutôt que de se relire avec le même modèle. Rien à faire de ton côté.

## Le récap du soir

```text
Subject: [neon][tin] Daily recap — Dec 22

Integrated today: 2.3, 2.4, 2.5 (epic 2: 5/7)
Hypotheses taken alone: H1, H2 (#57), H3 (#59) — see dashboard › hypotheses
Waiting for you: Q1 on #63 (since 10:12)
Blocked: none · Circuit breakers: none
Quotas: codex 62 % · claude 41 % (daily estimate)
Next: 2.6, 2.7, then the epic 2 gate
```

## Ajouter un agent spécialisé

1. Écrire le fichier : `roles/<nom>/ROLE.md` dans neon-agents s'il sert à plusieurs projets, ou `.neon/roles/<nom>/ROLE.md` dans le dépôt s'il est propre à un projet.
2. Dire quand il tourne : un `triggers.paths` pour un gardien, ou une étape dans un profil.
3. Ouvrir une PR, puis la fusionner. Mettre à jour `policySha` dans la configuration opérateur ; le contrôleur charge les rôles à ce SHA.
4. L'essayer sur une issue de test avec `/neon run <nom>`, s'il est en lecture seule.

### Exemple : le gardien Gmail de Tin

```markdown
---
name: gmail-guardian
version: 1.0.0
summary: Vetoes any change that could touch a real mailbox unsafely.
provider: { prefer: claude, fallback: codex, differ_from: dev }
access: read
triggers:
  paths: ["src/gmail/**", "src/actions/**", "src/worker/**", "**/oauth*"]
outputs: [verdict]   # approved | changes_requested | veto
veto: true
---

## Mission
Protect real mailboxes. Judge the candidate diff against Tin's mail-safety rules.
You read code; you never fix it.

## Rules to enforce
1. Archive only after a label confirmed by the user.
2. "Delete" only adds the "À supprimer" label. No real deletion, ever.
3. A message without a reliable label stays in the inbox.
4. Confirming a plan executes the saved plan. No model call between validation
   and the last write, resume included.
5. OAuth scopes stay minimal for the story. A broader scope "for later" is a veto.
6. Tests and fixtures use fictive mailboxes only. Any real address, token or
   mailbox copy in the diff is a veto.

## Output
For each finding: rule number, file, line, why it matters. Veto if any rule
can be broken in production, even if all tests pass.
```

### Autre exemple : l'évaluateur des agents de Tin

Il tourne quand un prompt ou un agent change. Il lance le comparateur hors ligne `python evaluation-agents/evaluer.py <résultats>` et bloque toute régression. Il bloque aussi, quelle que soit la note, toute mutation en simulation, tout archivage sans libellé ou tout appel de modèle pendant l'exécution d'un plan. Quand le juge local de Tin existera, le dépôt déclarera l'exception réseau vers l'Ollama de recette.

## Configurer un dépôt

Le dépôt décrit ce qu'il attend dans `.neon/config.json`, lu au SHA de politique :

```json
{
  "schemaVersion": 2,
  "instructions": "AGENTS.md",
  "backlog": "bmad-output/implementation-artifacts/stories.yaml",
  "defaultProfile": "story",
  "verification": "scripts/neon-verify.sh",
  "writePaths": ["src/**", "test/**", "bmad-output/**", ".neon/journal/**"],
  "roles": ".neon/roles",
  "networkExceptions": [],
  "autonomy": 3,
  "calibration": 3,
  "journal": { "level": "full", "transcripts": "until-mvp" }
}
```

Le chemin du backlog est un exemple, à ajuster quand les stories seront poussées. La politique de l'opérateur, côté VM, reste la borne supérieure : dépôts et acteurs autorisés, chemins maximaux, images, palier maximal et adresses d'alerte. En cas de désaccord entre les deux, le run est bloqué avant de démarrer.
