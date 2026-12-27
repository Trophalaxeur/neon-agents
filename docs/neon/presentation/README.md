# Neon en deux minutes

> Crée un morpion médiéval, en solo ou à deux. Affiche la source des règles.

**La diagonale oubliée** simule le travail des huit agents IA de Neon, de la première demande au lien du jeu. Marcel, le contrôleur logiciel, leur transmet les tâches et les résultats.

**[Voir la vidéo](Neon-la-diagonale-oubliee.mp4?raw=true)** (MP4 · 2 min) · [Scénario V3](Neon-scenario-V3.pdf) · [Texte de présentation](Neon-pitch.txt)

## Du prompt au POC déployé

[![Les étapes du morpion médiéval, les huit agents et leur contrôleur, puis l’architecture de Neon](Neon-vue-ensemble.png)](Neon-vue-ensemble.png)

**Volets pour mobile** · [Du prompt au jeu](01-Du-prompt-au-POC.png) · [L’équipe](02-Equipe-Neon.png) · [L’architecture](03-Neon-architecture.png)

## La partie qui révèle le bug

| Repère vidéo | Ce que fait l’équipe |
|---|---|
| 0:00 | Monique identifie un nouveau projet. Josiane précise les critères de victoire et Colette vérifie les règles sur le Web. |
| 0:38 | Martine découpe le travail. JeanMichel lui montre comment éviter une bibliothèque superflue. |
| 0:59 | Gérard livre le code. Bernard vérifie que trois symboles en diagonale donnent la victoire. |
| 1:14 | Ginette gagne sur mobile, mais la couronne reste invisible. Marcel renvoie le signalement à Gérard. |
| 1:35 | Ginette rejoue les mêmes cinq coups après la correction. La couronne apparaît. |
| 1:42 | Marcel lance le déploiement sur le serveur de test. Martine prépare le bilan et le joueur ouvre le lien. |

Le scénario prévoyait 1 min 36 s. Le montage laisse plus de temps pour lire les dialogues et montre la partie finale.

**Dans le projet** · [Rôles des agents](../../../runner/roles/personas.yml) · [Traitement des demandes](../../../runner/README.md#front-desk) · [Tests et déploiement](../../../runner/README.md#applications) · [Compte rendu d’un essai réel](../acceptance-applications.md)
