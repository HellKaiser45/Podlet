<p align="center">
  <img src="podlet-logo.png" width="180" alt="Podlet logo" />
</p>

# Podlet

*Orchestration d'agents IA scriptable et utilisable en mode headless — un orchestrateur auto-hébergé pour agents spécialisés, avec un CLI d'abord et une interface web quand vous en avez besoin.*

![License](https://img.shields.io/badge/license-MIT-blue.svg)
![Bun](https://img.shields.io/badge/runtime-Bun-black.svg)
![CLI](https://img.shields.io/badge/CLI-podlet-informational.svg)

---

Podlet exécute des agents spécialisés — chacun avec son propre modèle, prompt,
skills et serveurs MCP — sur un espace de travail isolé (sandboxé). Pilotez-le
depuis un terminal avec le CLI `podlet`, depuis des scripts et de la CI, ou
ouvrez l'interface web pour suivre une exécution et approuver les appels
d'outils à la main. L'interface web est **optionnelle** : tout ce que fait l'UI
passe par la même gateway, et par la même API HTTP `/v1` que celle utilisée par
le CLI.

---

## Voir en action

<p align="center">
  <img src="docs/demo/podlet-ui.gif" width="820" alt="Interface web Podlet — ouvrez une conversation, saisissez un prompt et regardez la réponse arriver en streaming" />
</p>

<p align="center"><em>Interface web (<code>podlet --start-ui</code>) — une vraie session enregistrée depuis l'application : saisissez un prompt, envoyez-le et la réponse s'affiche en streaming, avec le panneau d'activité de l'agent en dessous.</em></p>

<table align="center">
  <tr>
    <td><img src="docs/screenshots/ui-roster.png" alt="Interface web Podlet — le roster d'agents" /></td>
    <td><img src="docs/screenshots/ui-chat.png" alt="Interface web Podlet — un échange terminé avec la réponse et le panneau Agent Activity" /></td>
  </tr>
  <tr>
    <td align="center"><em>Roster d'agents — chaque agent avec son modèle, ses skills et ses serveurs MCP.</em></td>
    <td align="center"><em>Un échange terminé — la réponse, l'activité de l'agent et le même champ de saisie pour le tour suivant.</em></td>
  </tr>
</table>

<p align="center">
  <img src="docs/demo/podlet-cli.gif" width="820" alt="CLI podlet — serve --ui, exécution d'un prompt, puis sessions list, runs list et runs show --json" />
</p>

<p align="center"><em>CLI <code>podlet</code> — une session capturée : <code>run</code>, <code>sessions list</code>, <code>runs list</code>, <code>runs show --json</code>.</em></p>

---

## Démarrage rapide

### Une commande (natif)

**Prérequis :** Python 3.10+ (l'installeur installe [Bun](https://bun.sh) s'il est absent).

```bash
curl -fsSL https://raw.githubusercontent.com/HellKaiser45/Podlet/dev/scripts/install.sh | bash
```

Une seule commande installe et prépare tout :

1. installe [Bun](https://bun.sh) s'il est absent,
2. clone Podlet dans `~/Podlet` (modifiable avec `PODLET_DIR=...`),
3. lance `bun run setup` — dépendances du workspace, venv de l'agent core
   Python, initialisation de `~/.podlet`, `podlet` sur le `PATH`, et build de
   l'interface web.

Ajoutez ensuite une clé de fournisseur dans `~/.podlet/.env` :

```
ANTHROPIC_API_KEY=sk-ant-...
```

puis lancez :

```bash
podlet --start-ui                  # gateway + agent core + interface web sur http://localhost:3000
podlet run "résume README.md"      # exécution headless unique (démarre la pile au besoin)
```

`podlet --start-ui` (alias de `podlet serve --ui`) démarre la gateway, l'agent
core Python et sert l'application web précompilée — le tout sur un seul port.
`podlet run` et les autres commandes client démarrent automatiquement une pile
headless si aucune n'est en cours.

Vous avez déjà le dépôt ?
`git clone https://github.com/HellKaiser45/Podlet.git && cd Podlet && bun run setup`
fait exactement la même chose. `bun run setup` est idempotent — relancez-le à
volonté (`--reset` réinitialise `~/.podlet`, `--no-build` saute le build web,
`--no-link` ne met pas `podlet` sur le `PATH`).

> [!NOTE]
> Windows : lancez la commande unique depuis WSL ou Git Bash ; la forme clone +
> `bun run setup` fonctionne aussi dans PowerShell.
> `podlet --start-ui` sert le bundle frontend *compilé* (`apps/web/dist`, compilé
> par `bun run setup`) ; relancez `bun run build` après tout changement du code web.

### Docker

**Prérequis :** Docker et Docker Compose.

```bash
git clone https://github.com/HellKaiser45/Podlet.git
cd Podlet
docker compose up -d
```

Ajoutez au moins une clé de fournisseur dans `~/.podlet/.env` (créé au premier lancement — voir [Configuration](#configuration)) :

```
ANTHROPIC_API_KEY=sk-ant-...
```

Ouvrez **<http://localhost:3000>**. *(Docker sert le frontend précompilé via le serveur gateway/Elysia — un seul processus, un seul port.)*

Le même port expose l'API `/v1`, donc un CLI lancé ailleurs peut piloter une
gateway conteneurisée avec `--remote` :

```bash
podlet run "résume README.md" --remote http://localhost:3000
```

---

## CLI

`podlet` est la porte d'entrée scriptable de la gateway : un client HTTP + SSE,
et un lanceur pour le processus de la gateway lui-même.

<p align="center">
  <img src="docs/assets/cli-terminal.svg" width="820" alt="Session de terminal montrant la sortie de podlet run, podlet sessions list et podlet runs attach" />
</p>

### Référence des commandes

| Commande | Objectif |
|---|---|
| `podlet serve [--ui] [--port N] [--no-core]` | Démarre la gateway et l'agent core Python au premier plan. `--ui` sert aussi l'application web compilée (`apps/web/dist`) ; `serve` seul est headless. `--no-core` saute l'agent core (quand il tourne ailleurs). Écrit `~/.podlet/gateway.json`. |
| `podlet --start-ui` | Alias de `podlet serve --ui` — gateway + agent core + interface web en un seul processus. |
| `podlet run [prompt] [-p PROMPT]` | Exécution unique jusqu'à la fin. |
| `podlet sessions list [--json]` | Liste les sessions (id, état, date de création, aperçu). |
| `podlet sessions show <id>` | Résumé lisible d'une session et de son historique. |
| `podlet sessions export <id> [--out FILE]` | Export JSON complet de la session (stdout, ou écrit dans `FILE`). |
| `podlet sessions prune --older-than DAYS` | Supprime les sessions plus anciennes que `DAYS` (409 refusé tant qu'une exécution est `working`/`blocked`). |
| `podlet runs list [--session ID] [--json]` | Liste les exécutions. |
| `podlet runs show <id> [--json]` | Affiche une exécution (statut + résultat). |
| `podlet runs attach <id>` | Suit en direct les événements d'une exécution, lisible sur stderr ; demande les approbations sur un TTY. |
| `podlet agents list [--json]` | Liste les agents configurés. |
| `podlet --help`, `podlet help [cmd]`, `podlet <cmd> --help` | Aide. |

### Options de `run`

| Option | Signification |
|---|---|
| `--output-format text\|json\|stream-json` | Format de stdout. Par défaut `text`. |
| `--approval-mode ask\|auto-safe\|auto-all\|deny-all` | Par défaut `ask` sur un TTY, `deny-all` hors TTY. L'exécution n'est créée avec `interactive: true` que si le mode est `ask` **et** que stdin + stdout/stderr sont un TTY. |
| `--agent ID` | Identifiant d'agent (par défaut `default`). |
| `--session ID` / `--resume ID` | Reprendre une session précise (alias). |
| `--continue` | Reprendre la dernière session. Incompatible avec `--session`. |
| `--timeout SECS` | Interrompt l'exécution et sort avec le code `4` après `SECS`. |
| `--remote URL` | Parle à la gateway à `URL` au lieu de la découverte. Valable pour toutes les commandes client. |

### Formats de sortie et discipline de stdout

Pour `run` et `attach`, **stdout ne porte que les résultats/JSONL** ; tous les
logs, la progression et les invites interactives vont sur **stderr**. Le CLI
peut ainsi être inséré sans risque dans un pipeline.

- `text` — n'affiche que la chaîne `result` finale du `CliResultRecord`.
- `json` — affiche le JSON complet du `CliResultRecord` (avec saut de ligne
  final) : `subtype`, `isError`, `result`, `stopReason`, `numTurns`, `usage`.
- `stream-json` — affiche chaque `CliEvent` sur une ligne JSONL dès son arrivée
  (sans ligne de résumé finale). Les événements incluent `run_started`,
  `message_delta`, `tool_started`, `tool_finished`, `approval_requested`,
  `approval_resolved`, `run_finished` et `error`, chacun portant un `seq`
  monotone par exécution.
- `attach` — événements lisibles sur stderr ; rien sur stdout.

### Approbations : sécurité en mode non supervisé

Les approbations ne bloquent jamais une exécution :

- Le mode d'approbation par défaut est `ask` sur un TTY et `deny-all` hors TTY,
  pour qu'une tâche cron ou une étape de CI n'attende jamais un humain absent.
- Le mode `ask` n'est interactif que si stdin et stdout/stderr sont un TTY et que
  l'exécution a été créée avec `interactive: true` ; sinon la demande est
  refusée immédiatement au lieu de bloquer.
- `auto-safe` autorise les outils en lecture seule / à faible risque et refuse
  le reste ; `auto-all` autorise tout — à n'utiliser que si vous en acceptez le
  risque ; `deny-all` refuse toutes les demandes d'approbation.

### Sessions : lister, afficher, exporter, purger

```bash
podlet sessions list                      # id, état, date, aperçu
podlet sessions show 0198f0c4-1f5a-7b3e-9d2c-0a1b2c3d4e5f
podlet sessions export <id> --out session.json
podlet sessions prune --older-than 30     # en jours ; 409 si une exécution tourne
```

Reprendre une session dans une invocation ultérieure :

```bash
podlet run "ajoute maintenant des tests" --continue           # dernière session
podlet run "ajoute maintenant des tests" --resume <sessionId> # session précise
```

`--resume` est un alias de `--session` ; `--continue` choisit la dernière session
et ne peut pas être combiné avec `--session`.

### Suivi en direct

```bash
podlet runs list                       # exécutions récentes
podlet runs list --session <sessionId>
podlet runs show <runId>               # statut + résultat
podlet runs show <runId> --json
podlet runs attach <runId>             # suit les événements en direct ; prompts d'approbation sur un TTY
```

`run` et `attach` consomment `GET /v1/runs/:id/events?since=N` (SSE). Le client
mémorise le `seq` le plus élevé reçu et, en cas de connexion interrompue, se
reconnecte avec `?since=lastSeq` en utilisant des tentatives exponentielles
bornées et en dédupliquant les événements rejoués.

### Découverte de la gateway et démarrage automatique

Les commandes client (`run`, `sessions`, `runs`, `agents`) résolvent la gateway
dans cet ordre :

1. `--remote URL`, s'il est fourni (vérifié par health-check, ne lance rien).
2. Sinon, lire `~/.podlet/gateway.json` et vérifier la santé de l'URL.
3. Si le fichier est absent ou l'URL impropre, lancer un `podlet serve` headless
   détaché (sous-processus bun écrivant dans `~/.podlet/logs/gateway.log`) et
   attendre, de façon bornée (~20 s), qu'il réponde.

### Codes de sortie

Partagés avec le contrat de la gateway (`apps/gateway/src/cli/exit-codes.ts`) :

| Code | Signification |
|---|---|
| `0` | ok |
| `1` | erreur générale |
| `2` | erreur d'usage (commande/option inconnue, arguments invalides) |
| `3` | refusé par la politique |
| `4` | délai dépassé (`--timeout SECS`) |
| `5` | interrompu |
| `130` | SIGINT (le CLI envoie d'abord `POST /v1/runs/:id/interrupt`) |

### Dans un pipeline

Parce que stdout ne contient que le résultat et que le code de sortie est dérivé
du résultat de l'exécution, `podlet` se compose comme n'importe quel outil Unix :

```bash
podlet run "résume CHANGELOG.md" \
  --approval-mode deny-all \
  --output-format json \
  | jq -r '.result'

# faire échouer la tâche si l'exécution est en erreur ou si le code de sortie est non nul
podlet run "lance la suite de tests" --approval-mode auto-safe --output-format json \
  | jq -e '.isError == false' > /dev/null
```

Lire un événement par ligne pendant le flux :

```bash
podlet run "refactorise le parseur" --output-format stream-json \
  | jq -c 'select(.type == "tool_started") | .toolName'
```

> [!NOTE]
> La documentation du paquet — toutes les options, le contrat d'événements et les
> notes d'implémentation du client — se trouve dans
> [`apps/cli/README.md`](apps/cli/README.md).

---

## Architecture

<p align="center">
  <img src="docs/assets/architecture.svg" width="820" alt="Architecture de Podlet : le CLI, l'interface web et les scripts parlent à la gateway Elysia via /v1 REST et SSE ; la gateway pilote l'agent core Python, qui exécute les outils dans un espace de travail isolé" />
</p>

Podlet, c'est deux processus et un seul propriétaire de l'état :

- **Clients** — l'interface web (SolidJS), le CLI `podlet` et vos propres
  scripts parlent tous à la même surface `/v1` REST + SSE. Aucun client ne
  détient d'état.
- **Gateway** (Bun + Elysia) est le **seul écrivain** de l'état. Elle expose
  `/v1` pour les exécutions, décisions, interruptions, sessions et agents ;
  diffuse les événements d'exécution en SSE avec curseur `?since=N` ; respecte
  un `Idempotency-Key` à la création d'une exécution ; et porte la politique
  d'approbation. Les exécutions et leurs `run_events` vivent en SQLite, ce qui
  permet de rejouer, reprendre ou rattacher une exécution après une reconnexion.
- **Agent core** (Python, LiteLLM) exécute la boucle de l'agent : prompts,
  modèles, skills, serveurs MCP et délégation vers des sous-agents.
- **Exécutions isolées** — chaque exécution dispose de ses dossiers `workspace/`
  et `artifacts/`, et les commandes shell sont confinées par Landlock (voir
  [Isolation et sécurité](#isolation-sandboxing-et-sécurité)).

Comme l'UI et le CLI passent par la même gateway, les deux sont interchangeables
en cours d'exécution. La barre supérieure de l'interface web dispose d'un bouton
**Copy CLI** qui copie

```bash
podlet run --resume <sessionId>
```

une conversation démarrée dans le navigateur peut ainsi être poursuivie dans un
terminal — et inversement.

---

## Configuration

**Comment la configuration arrive là :** le dépôt fournit un dossier `.podlet/` germe (« seed ») — `config.json`, `models.json`, `mcp.json`, les agents, les skills, et un modèle `.env` vide par défaut. Au premier `bun run setup` (source) ou au premier `docker compose up -d` (Docker), ce dossier germe est copié vers `~/.podlet/`, qui devient le dossier de configuration actif que l'application lit ensuite.

Vous pouvez le personnaliser avant ou après cette première copie :

- **Avant :** modifiez le dossier germe `.podlet/` du dépôt avant votre premier init/build — vos modifications seront reprises dans la copie.
- **Après :** modifiez directement `~/.podlet/` à tout moment — c'est ce que l'application en cours d'exécution lit.

**Où sont mes données ?** Les données de Podlet se trouvent dans `~/.podlet` sur la machine hôte, montées (bind mount) dans le conteneur à `/root/.podlet`. Rien n'est stocké à l'intérieur des conteneurs — la configuration, les agents, l'historique des conversations et les fichiers générés survivent tous aux reconstructions et réinitialisations.

> [!NOTE]
> **Utilisateurs Windows :** le montage utilise `$HOME/.podlet`. Dans un shell `cmd` Windows classique, `HOME` n'est souvent pas définie — définissez-la (`set HOME=%USERPROFILE%`) avant d'exécuter `docker compose up`. Dans PowerShell, utilisez plutôt `$env:HOME = $env:USERPROFILE`.

> [!CAUTION]
> L'emplacement du dossier `.podlet` dépend de votre système d'exploitation. Linux : `/home/<user>/.podlet`. macOS : `/Users/<user>/.podlet`. Windows : `C:\Users\<user>\.podlet`.
> Le dossier est caché et doit être affiché dans votre explorateur de fichiers.
> Pour le port Docker, ne changez pas les ports dans `config.json` — changez plutôt le port exposé directement dans `compose.yml`.

### `config.json`

<details>
<summary>Configuration par défaut complète (cliquer pour développer)</summary>

```json
{
  "server": {
    "port": 3000,
    "host": "127.0.0.1",
    "pythonPort": 8000,
    "webPort": 3002
  },
  "database": {
    "path": "podlet.db"
  },
  "features": {
    "safemode": false,
    "vision": { "enabled": true, "max_edge": 1568, "max_images_per_call": 4 }
  }
}
```

</details>

| Champ | Type | Valeur par défaut | Effet |
|---|---|---|---|
| `server.port` | nombre | `3000` | Port de l'API de la gateway. |
| `server.host` | chaîne | `"127.0.0.1"` | Adresse d'écoute. Docker force `0.0.0.0`. |
| `server.pythonPort` | nombre | `8000` | Port du backend Python (mode natif). |
| `server.webPort` | nombre | `3002` | Port de l'interface web (natif uniquement). Détermine aussi l'origine CORS. |
| `database.path` | chaîne | `"podlet.db"` | Nom du fichier SQLite dans `~/.podlet`. |
| `features.safemode` | booléen | `false` | Validation humaine (Human-in-the-Loop) pour les appels d'outils destructeurs. |
| `features.vision.enabled` | booléen | `true` | Interrupteur global de l'outil de lecture d'images. |
| `features.vision.max_edge` | nombre | `1568` | Bord le plus long utilisé lors du redimensionnement d'une image avant envoi. |
| `features.vision.max_images_per_call` | nombre | `4` | Nombre d'images qu'un appel `see_image` peut demander. |

**Règles de port selon le mode :**

| Paramètre | Natif | Docker |
|---|---|---|
| `server.port` | 🟢 modifiable | 🔴 laisser à `3000` — le mapping du compose cible cette valeur |
| `server.pythonPort` | 🟢 modifiable | 🔴 laisser à `8000` — agent-core écoute sur ce port |
| `server.webPort` | 🟢 modifiable | ⚪ sans effet — la gateway sert le bundle précompilé |
| `server.host` | 🟢 modifiable | 🔵 forcé à `0.0.0.0` (géré automatiquement, non configurable par l'utilisateur) |

### Changer le port exposé

Le fichier compose mappe la gateway en `3000:3000`. Pour exposer Podlet sur un autre port de la machine hôte, modifiez cette ligne dans `compose.yml` (par exemple `8080:3000`) puis relancez `docker compose up -d`.

> [!WARNING]
> Sous Docker, modifier `server.port` ou `server.pythonPort` dans `config.json` casse l'application silencieusement — le mapping du compose et l'image agent-core dépendent de ces valeurs fixes. Utilisez plutôt la ligne de port du compose pour changer le port exposé.

---

### `.env`

Les clés d'API se trouvent dans `~/.podlet/.env`, une par fournisseur (`OPENAI_API_KEY=...`, `ANTHROPIC_API_KEY=...`, ...). Le nom de la variable est dérivé du fournisseur — `openrouter` → `OPENROUTER_API_KEY` — l'éditeur de modèles y écrit donc la valeur que vous collez. Le core Python lit ce fichier à chaque requête — les modifications s'appliquent sans redémarrage.

### `models.json`

Fait correspondre les identifiants de modèles utilisés par les agents aux modèles réels des fournisseurs :

```json
{
  "fast": { "provider": "openrouter", "model": "zai/glm-4.6" },
  "smart": { "provider": "anthropic", "model": "claude-sonnet-4-20250514" }
}
```

Pour un fournisseur connu de litellm, `provider` + `model` suffisent : litellm résout lui-même la clé depuis `<PROVIDER>_API_KEY`. `base_url` et `api_key_name` ne servent qu'aux endpoints personnalisés — un fournisseur non pris en charge officiellement par [litellm](https://docs.litellm.ai/docs/providers), ou dont le nom de variable diffère (`fireworks_ai` → `FIREWORKS_AI_API_KEY`, `cohere` → `CO_API_KEY`).

**`request_body`** — optionnel, par modèle. Un objet JSON simple fusionné en surface (shallow merge) dans l'appel LiteLLM à chaque requête : une clé que vous définissez remplace celle envoyée par Podlet, et les objets imbriqués (`extra_body`, `extra_headers`, …) sont transmis tels quels. C'est l'échappatoire pour les options propres à un fournisseur que litellm n'expose pas :

```json
{
  "fast": {
    "provider": "openai",
    "model": "gpt-5",
    "request_body": { "extra_body": { "enable_search": true } }
  }
}
```

Les clés réservées à Podlet — `model`, `messages`, `stream`, `tools`, `functions`, `input`, `api_key`, `api_base` — sont rejetées (422) pour qu'une entrée de modèle ne puisse pas casser la requête, tout comme un `request_body` dépassant 8 Ko une fois sérialisé.

Les fichiers d'agents référencent ces entrées par leur clé (`"model": "smart"`) — voir [Configuration des agents](#configuration-des-agents) ci-dessous.

### `mcp.json`

Déclare les serveurs MCP ; l'ensemble par défaut inclut `context7` (recherche documentaire) et `ddg-search` (recherche web).

---

## Configuration des agents

Les agents sont des fichiers JSON dans `~/.podlet/agents/`, chargés au démarrage de la gateway.

<details>
<summary>Exemple de fichier d'agent (cliquer pour développer)</summary>

```json
{
  "agentId": "backend-architect",
  "agentDescription": "Conçoit les contrats d'API, les modèles de données et les limites des services.",
  "model": "smart",
  "system_prompt": "backend_architect.md",
  "mcps": ["context7"],
  "skills": ["api-and-interface-design"],
  "subAgents": ["frontend-architect", "database-designer"]
}
```

</details>

> [!IMPORTANT]
> **Les identifiants d'agent sont des identifiants, pas des libellés.** Autorisés : lettres (majuscules ou minuscules), chiffres, `-` et `_`, de 1 à 58 caractères. L'identifiant devient le nom de l'outil de délégation (`agent_<id>`), donc les espaces cassent les appels d'outils — et les identifiants invalides sont rejetés au chargement, avec un avertissement dans les logs de la gateway.

- **`model`** — une clé de `models.json` (par ex. `"smart"`, `"fast"`), pas un identifiant brut de modèle fournisseur.
- **`system_prompt`** — le nom de fichier d'un fichier Markdown (un prompt par fichier) dans `~/.podlet/prompts/`. `"backend_architect.md"` correspond à `~/.podlet/prompts/backend_architect.md`.
- **`mcps`** — suit la même convention que Claude Code : une liste de noms de serveurs déclarés dans `mcp.json` auxquels cet agent doit avoir accès. Laisser vide pour aucun accès MCP.
- **`subAgents`** — une liste d'`agentId` auxquels cet agent peut déléguer. Chaque identifiant devient un outil `agent_<id>` appelable depuis le contexte de cet agent, selon la même règle de nommage que les agents de premier niveau.
- **`web_search`** — `true` envoie `web_search_options: {}` dans l'appel LiteLLM de cet agent, ce qui active la recherche côté fournisseur (le `web_search` d'OpenAI, par exemple). Omis (ou `false`), le paramètre n'est pas envoyé du tout.

Choisissez un agent depuis le CLI avec `podlet run "…" --agent <agentId>`, ou listez ceux qui sont configurés avec `podlet agents list`.

---

## Skills

Les skills sont des ensembles d'instructions situés dans `~/.podlet/skills/`, initialisés au premier lancement à partir de l'ensemble fourni dans `.podlet/skills/`. Un observateur de fichiers (file watcher) les recharge automatiquement — aucun redémarrage nécessaire.

Pour plus d'informations sur les skills, consultez [la documentation Claude](https://platform.claude.com/docs/en/agents-and-tools/agent-skills/best-practices).

---

## Supervision humaine (Human-in-the-Loop)

Avec `features.safemode: true`, les appels d'outils destructeurs (suppression de fichiers, commandes shell) sont mis en pause et demandent une approbation avant leur exécution. Dans l'interface web, ils apparaissent sous forme de carte d'approbation ; dans le CLI, sous forme d'invite sur stderr, ou d'événement `approval_requested` sur le flux d'exécution (répondez depuis l'UI avec **Copy CLI**, ou depuis un autre terminal avec `podlet runs attach`).

L'option `--approval-mode` du CLI décide de ce qui se passe quand personne ne répond :

| Mode | Comportement |
|---|---|
| `ask` | Demande l'approbation. Interactif uniquement si stdin et stdout/stderr sont un TTY (par défaut sur un TTY). |
| `auto-safe` | Autorise les outils en lecture seule / à faible risque ; refuse le reste. |
| `auto-all` | Autorise tous les appels d'outils sans demander. |
| `deny-all` | Refuse toutes les demandes d'approbation (par défaut hors TTY). |

> [!IMPORTANT]
> **Non supervisé = refus.** Sans client capable de répondre, une demande est
> refusée plutôt que laissée en attente : une exécution lancée depuis cron, la CI
> ou un pipe ne reste jamais bloquée à attendre un humain. Définissez le mode
> explicitement si vous voulez un autre résultat.

---

## Système de fichiers virtuel

Chaque exécution de conversation dispose de deux dossiers isolés (sandboxés) sous `~/.podlet/runs/<runId>/` :

| Dossier | Objectif | Accès |
|---|---|---|
| `runs/<runId>/workspace/` | Vos fichiers importés | Lecture seule pour les agents |
| `runs/<runId>/artifacts/` | Fichiers générés par les agents | Accessible en écriture, sous-dossiers par agent |

Les agents ne peuvent rien modifier en dehors de ces racines ou du dossier `~/.podlet/skills/`.

---

## Isolation (Sandboxing) et sécurité

Les commandes shell lancées par l'agent sont confinées par **Landlock**, un module de sécurité Linux appliqué par un petit processus auxiliaire éphémère qui `execvp` ensuite la commande réelle. La prison (jail) est **en écriture seule** :

1. **Écritures :** le shell ne peut écrire que dans le dossier `artifacts/` de l'exécution. Le noyau (Landlock) bloque toute autre écriture, y compris `workspace/`, `skills/` et le reste du dossier d'exécution.
2. **Lectures :** non confinées par le noyau. Le garde-fou des commandes (`shell_guard.ts`) rejette les tentatives évidentes avant l'exécution : `cd ..`, chemins absolus ou en `~` vers des fichiers hors du dossier d'exécution passés en arguments, vidages d'environnement, élévation de privilèges.
3. **Pas de Landlock, pas de shell :** si le confinement des écritures ne peut pas être appliqué, la commande est refusée et ne s'exécute jamais sans confinement.
4. **Fichiers temporaires et caches d'outils** (bun, npm, uv, pip, cargo, go) sont redirigés sous `artifacts/`, seul endroit inscriptible.
5. **Il n'existe aucune configuration de sandbox.**

Les clés d'API des fournisseurs vivent dans `~/.podlet/.env` et ne sont jamais chargées dans l'environnement du processus de la gateway ; elles sont injectées uniquement dans les appels LLM.

**Vérifier la prison :** Landlock ne fonctionne pas sur macOS, la vérification se fait donc dans le conteneur. Compilez l'image, puis :

```bash
docker compose run --rm gateway bun run scripts/verify-jail.ts /app/workspace
```

Le script applique le jeu de règles de production à lui-même et teste des écritures dans `artifacts/` et en dehors, en affichant un tableau PASS/FAIL et en sortant avec un code non nul en cas d'écart. La compilation de l'image Docker n'est **pas encore vérifiée** — cette commande est le moyen de la vérifier ; rien dans ce dépôt n'a confirmé une exécution réussie de la prison dans une image compilée.

---

## Pile technique

| Couche | Technologies |
|---|---|
| CLI | Bun ; client HTTP + SSE simple contre `/v1` |
| Gateway | Bun, Elysia, Drizzle ORM + SQLite, MCP TypeScript SDK, Zod |
| Agent Core | Python 3.12, FastAPI, litellm, uvicorn, python-dotenv |
| Frontend | SolidJS, Vite |
| Web → Gateway | Eden Treaty (`@elysiajs/eden`) sur l'export typé `App` — aucun client écrit à la main |
| Runtime | Bun de bout en bout : `bun --bun vite` pour le web, images de base `oven/bun`, `bunx` pour les serveurs MCP |

---

## Contribuer

Mode développement (rechargement à chaud) : `bun run start` lance le superviseur
de dev — agent core Python, gateway et le serveur de dev Vite sur
<http://localhost:3002>. `bun run dev:gateway` / `bun run dev:web` lancent un
service à la fois.

Respectez le style de commit : `feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:`. Consultez [AGENTS.md](AGENTS.md) pour les notes d'architecture.

---

## Licence

MIT — voir [LICENSE](LICENSE).
