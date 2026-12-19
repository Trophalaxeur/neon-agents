---
title: "Neon · Utilisation"
description: "Commandes, labels, quatre exemples complets sur Tin et l'ajout d'un agent spécialisé."
---

# Utilisation

[Retour au dossier](README.md) · [Condensé](01-condense-features.md) · [Fonctionnement](02-fonctionnement.md) · [Feuille de route](04-feuille-de-route.md)

Tout se passe dans GitHub. Les commandes et les échanges sont en anglais, comme le reste des tickets. Les exemples portent sur Tin et sont illustratifs : son code n'existe pas encore, les chemins seront ajustés.

## Les commandes

Une commande occupe la première ligne d'un commentaire de premier niveau, publié par un acteur autorisé. Une commande citée, placée dans un bloc de code ou publiée sur une PR est ignorée.

| Commande | Effet |
|---|---|
| `/neon start [profil] [consignes]` | Lance un run. Sans profil, le dépôt choisit le sien par défaut (`story` pour Tin). |
| `/neon run <rôle> [consignes]` | Lance un seul rôle hors profil, comme les mentions JeanMichel : `/neon run arch focus on storage only`. Les rôles en lecture seule peuvent tourner à tout moment ; un rôle qui écrit n'agit que dans un run. |
| `/neon answer Q<n> <réponse>` | Répond à une question ; le run reprend là où il s'était arrêté. |
| `/neon answer D<n> option <k> [précisions]` | Choisit une option d'une décision. |
| `/neon go` | Accepte la recommandation de la décision ouverte. |
| `/neon retry [consignes]` | Relance un run `neon:blocked` après correction. |
| `/neon stop` | Arrête le run. Le checkout et l'historique restent disponibles. |
| `/neon promote <sha>` | Palier 1 et plus, sur l'issue d'un jalon : envoie en production la version validée. |

Les consignes s'accumulent d'une commande à l'autre ; en cas de contradiction, la plus récente l'emporte.

## Ta routine

```mermaid
flowchart LR
    A["Filtrer les issues<br/>label:neon:needs-you"] --> B["Répondre, choisir<br/>ou cocher les items 👤"]
    B --> C["Relire les PR neon:review<br/>ou la recette du jalon"]
    C --> D["Écrire tes retours<br/>dans une issue de recette"]
    D --> A
```

Neon te mentionne quand il a besoin de toi : la notification GitHub suffit, pas besoin de surveiller le tableau.

## Exemple 1 · Correctif court

Un bug simple, profil `fix`, palier 0.

```text
Issue #41: Sender list shows duplicates after a reset

Steps: open the fictive mailbox, reset the trial, reopen discovery.
Observed: "Newsletter Weekly" appears twice. Expected: once.

Florian: /neon start fix
Neon:    [dev@1.0.0 · codex · base 3f2a1c9] Root cause: the reset keeps the
         previous sender cache. Fix + regression test in test/discovery.
Neon:    [verify · 8be41d0] npm test passed (212 tests).
Neon:    Low-risk change, qa skipped by profile. PR #42 is ready. @Trophalaxeur
```

Label final : `neon:review`. Tu relis le diff et la preuve, tu fusionnes.

## Exemple 2 · Story Tin avec question, décision et veto

Profil `story`. La story vient du découpage BMAD et pointe vers ses références.

```text
Issue #57: Read-only discovery on the fictive mailbox: group senders by volume
Refs: bmad-output/.../SPEC.md#decouverte · story 2.3
- [ ] 🤖 Senders are grouped and sorted by message volume
- [ ] 🤖 No Gmail mutation is possible from this screen
- [ ] 👤 Check the grouping on the real annual copy

Florian: /neon start
Neon:    [po@1.0.0 · claude] Q1 — Should volume count threads or messages?
         The SPEC says "messages", the mockup shows threads. @Trophalaxeur
Florian: /neon answer Q1 Messages, like the SPEC. Update the mockup later.
Neon:    [po@1.0.0 · claude] Refined. Open technical choice detected.
Neon:    [arch@1.0.0 · claude] D1 — Aggregation strategy
         Option 1: SQL GROUP BY on the sync table (simple, fast enough)
         Option 2: in-memory aggregation in the worker (flexible, more RAM)
         Recommendation: option 1. @Trophalaxeur
Florian: /neon go
Neon:    [dev@1.0.0 · codex] Candidate 9c01e77 ready.
Neon:    [verify · 9c01e77] passed.
Neon:    [gmail-guardian@1.0.0 · claude] VETO on 9c01e77: src/gmail/scopes.ts
         adds gmail.modify "for the next story". This story is read-only.
Neon:    [dev@1.0.0 · codex] Scope removed. Candidate d41f0a2.
Neon:    [verify · d41f0a2] passed. [gmail-guardian] approved.
Neon:    [qa@1.0.0 · claude] Criterion 1 fails: equal volumes are not ordered
         deterministically. Evidence: test/discovery/order.test.ts.
Neon:    [dev@1.0.0 · codex] Tie-break on sender name. Candidate 5ab9e3c.
Neon:    [verify · 5ab9e3c] passed. [gmail-guardian] approved. [qa] approved.
Neon:    PR #58 ready. Remaining 👤 item: check on the real annual copy.
```

Ce que l'exemple montre :

- la question et la décision passent par l'issue, sans quitter GitHub ;
- le gardien a vu ce que les tests ne voient pas : une permission ajoutée « pour plus tard » ;
- chaque correction produit un nouveau SHA, et toutes les vérifications sont rejouées dessus ;
- l'item 👤 reste à toi : aucun agent ne touche à ta vraie correspondance.

## Exemple 3 · Retour de recette qui change la spec

Palier 1, sur l'issue du jalon « Découverte ». Tu as testé la version déployée en recette.

```text
Issue #80: Milestone "Discovery" — recette of 7d2e9b4

Florian: Tested version: 7d2e9b4
         Scenario: discovery on the fictive mailbox B.
         Observed: newsletters are mixed with personal senders.
         Expected: newsletters should form their own group.
Florian: /neon start change
Neon:    [triage@1.0.0 · claude] This changes a rule of the SPEC (grouping),
         not a defect against current criteria. Routing to po.
Neon:    [po@1.0.0 · claude] D1 — Spec delta (via BMAD correct-course)
         Option 1: add a "newsletters" group to the SPEC, update stories
                   2.3 and 2.5, create story 2.7 (detection rules).
         Option 2: keep one list, add a "newsletter" badge only (story 2.3).
         Recommendation: option 1. @Trophalaxeur
Florian: /neon answer D1 option 1
Neon:    Spec PR #81 opened (bmad-output only). Stories #57 and #61 updated,
         story #82 created. They will start once #81 is merged.
```

Le retour ne part pas directement chez le dev : il est d'abord qualifié, la spec reste la référence, et seules les stories touchées repartent.

## Exemple 4 · Quota atteint en plein travail

```text
Neon: [dev@1.0.0 · codex] Usage limit reached (resets at 18:40).
      Switching to claude on the same checkout: 2 modified files kept.
Neon: [dev@1.0.0 · claude] Candidate e18c4d2 ready.
Neon: [qa] Independent review would need codex (quota until 18:40).
      Running qa on claude and adding a 👤 item: human review required.
```

La bascule ne se déclenche que sur l'événement de quota du protocole. Si les deux abonnements sont saturés, le run passe en `neon:quota` et reprend seul à la réinitialisation.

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

Il tourne quand un prompt ou un agent change, lance le comparateur hors ligne `python evaluation-agents/evaluer.py <résultats>` et bloque toute régression. Il bloque aussi, quelle que soit la note, toute mutation en simulation, tout archivage sans libellé ou tout appel de modèle pendant l'exécution d'un plan. Quand le juge local de Tin existera, le dépôt déclarera l'exception réseau vers l'Ollama de recette.

## Configurer un dépôt

Le dépôt décrit ce qu'il attend dans `.neon/config.json`, lu au SHA de politique :

```json
{
  "schemaVersion": 2,
  "instructions": "AGENTS.md",
  "defaultProfile": "story",
  "verification": "scripts/neon-verify.sh",
  "writePaths": ["src/**", "test/**", "bmad-output/**"],
  "roles": ".neon/roles",
  "networkExceptions": [],
  "autonomy": 0
}
```

La politique de l'opérateur, côté VM, reste la borne supérieure : dépôts et acteurs autorisés, chemins maximaux, images et palier maximal. En cas de désaccord entre les deux, le run est bloqué avant de démarrer.
