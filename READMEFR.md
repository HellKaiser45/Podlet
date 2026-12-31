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

### Une commande

**Jamais utilisé de terminal ?** C'est simplement une fenêtre où l'on tape (ou
colle) une commande. Choisissez votre système :

**Windows**

1. Appuyez sur la touche Windows du clavier et tapez `PowerShell`.
2. Ouvrez **Windows PowerShell** (pas *Windows PowerShell ISE*).
3. Cliquez dans la fenêtre, copiez la commande ci-dessous, faites un clic droit pour la coller, puis appuyez sur Entrée.
4. Si un bandeau bleu « Administrateur » apparaît, fermez-le — une fenêtre normale suffit.

**macOS**

1. Ouvrez Launchpad, puis le dossier **Autres** (ou Applications → Utilitaires).
2. Ouvrez **Terminal**.
3. Copiez la commande ci-dessous, collez-la, appuyez sur Entrée.

**Linux**

1. Ouvrez **Terminal** (souvent Ctrl+Alt+T).
2. Copiez la commande ci-dessous, collez-la, appuyez sur Entrée.

Ça tourne quelques minutes et affiche des lignes `[podlet] ...` pendant le
travail. Quand c'est terminé, une fenêtre de navigateur s'ouvre sur Podlet, et
le terminal affiche un QR code et un lien pour votre téléphone.

**Windows (PowerShell) :**

```powershell
irm https://raw.githubusercontent.com/HellKaiser45/Podlet/main/scripts/install.ps1 | iex
```

**macOS / Linux :**

```bash
curl -fsSL https://raw.githubusercontent.com/HellKaiser45/Podlet/main/scripts/install.sh | bash
```

- **Podlet déjà installé ?** Relancez la même commande — elle met Podlet à jour
  sur place.
- L'installeur installe aussi tout seul les petits outils dont les serveurs MCP
  ont besoin (uv/uvx et Node/npx) quand ils manquent — aucune étape manuelle.

C'est tout l'install. L'installeur télécharge tout ce qu'il faut — Bun, Python
et Podlet lui-même — prépare `~/.podlet`, compile l'interface web et ouvre
Podlet dans votre navigateur quand c'est prêt. Il n'y a rien à installer avant.

Quand le navigateur s'ouvre, ajoutez votre premier modèle : **Models → New**,
choisissez un fournisseur, collez une clé d'API. La clé est enregistrée pour
vous — aucun fichier à modifier.

<p align="center">
  <img src="docs/screenshots/ui-models.png" width="820" alt="Interface web Podlet — le panneau Models avec fournisseur, identifiant de modèle et champ clé d'API" />
</p>

<p align="center"><em>Le panneau Models — choisissez un fournisseur, le modèle, collez votre clé.</em></p>

Ensuite :

```bash
podlet --start-ui                  # gateway + agent core + interface web sur http://localhost:3000 (ouvre votre navigateur)
podlet run "résume README.md"      # exécution headless unique (démarre la pile au besoin)
```

`podlet --start-ui` (alias de `podlet serve --ui`) démarre la gateway, l'agent
core Python et sert l'application web précompilée — le tout sur un seul port —
et ouvre le navigateur (`--no-open` désactive ça). `podlet run` et les autres
commandes client démarrent automatiquement une pile headless si aucune n'est en
cours.

Vous avez déjà le dépôt ? `bun run setup` fait la même préparation depuis les
sources (`--reset` réinitialise `~/.podlet`, `--no-build` saute le build web,
`--no-link` ne met pas `podlet` sur le `PATH`, `--open-ui` ouvre l'UI à la fin).

**Déjà cloné ?** Lancez `bun run setup` une fois, puis `podlet --start-ui` — `--ui` est une option de `podlet serve` (`podlet serve --ui`) ; l'alias de premier niveau est `--start-ui`.

> [!NOTE]
> `podlet --start-ui` sert le bundle frontend *compilé* (`apps/web/dist`, compilé
> par l'installeur) ; relancez `bun run build` après tout changement du code web.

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
| `podlet serve [--ui] [--port N] [--no-core] [--no-open]` | Démarre la gateway et l'agent core Python au premier plan. `--ui` sert aussi l'application web compilée (`apps/web/dist`) et ouvre le navigateur (`--no-open` désactive ça) ; `serve` seul est headless. `--no-core` saute l'agent core (quand il tourne ailleurs). Écrit `~/.podlet/gateway.json`. |
| `podlet --start-ui [--no-open]` | Alias de `podlet serve --ui` — gateway + agent core + interface web en un seul processus. |
| `podlet run [prompt] [-p PROMPT]` | Exécution unique jusqu'à la fin. |
| `podlet sessions list [--json]` | Liste les sessions (id, état, date de création, aperçu). |
| `podlet sessions show <id>` | Résumé lisible d'une session et de son historique. |
| `podlet sessions export <id> [--out FILE]` | Export JSON complet de la session (stdout, ou écrit dans `FILE`). |
| `podlet sessions prune --older-than DAYS` | Supprime les sessions plus anciennes que `DAYS` (409 refusé tant qu'une exécution est `working`/`blocked`). |
| `podlet runs list [--session ID] [--json]` | Liste les exécutions. |
| `podlet runs show <id> [--json]` | Affiche une exécution (statut + résultat). |
| `podlet runs attach <id>` | Suit en direct les événements d'une exécution, lisible sur stderr ; demande les approbations sur un TTY. |
| `podlet agents list [--json]` | Liste les agents configurés. |
| `podlet skills list [--json]` | Liste les skills installés. |
| `podlet skills add <source> [--skill NAME] [--list] [--force] [--json]` | Installe un skill en une ligne depuis un dépôt, un dossier ou un fichier `SKILL.md`. |
| `podlet mcps list [--json]` | Liste les serveurs MCP configurés : transport, état (running/stopped/invalid), nombre d'outils. |
| `podlet mcps show <name> [--json]` | Un serveur : la config stockée (placeholders jamais résolus), son état, ses outils et ses surfaces. |
| `podlet mcps add <name> ...` | Ajoute un serveur : `--url URL [--transport sse\|http] [--header K=V]...` (distant) ou `--command CMD [--arg VALUE]... [--env K=V]...` (stdio). |
| `podlet mcps remove <name> [--yes] [--cascade]` | Supprime un serveur (un 409 nomme les agents qui l'utilisent ; `--cascade` les détache). |
| `podlet mcps start\|stop <name>`, `podlet mcps auth <name>` | Connecte, déconnecte ou autorise (OAuth) un serveur. |
| `podlet mcps resources <name> [--json]` | Ressources, modèles de ressources et prompts d'un serveur en cours d'exécution. |
| `podlet --help`, `podlet help [cmd]`, `podlet <cmd> --help` | Aide. |

### Options de `run`

| Option | Signification |
|---|---|
| `--output-format text\|json\|stream-json` | Format de stdout. Par défaut `text`. |
| `--approval-mode ask\|auto-all\|deny-all` | Remplace le réglage [Approbations](#approbations) de la gateway pour cette exécution. Par défaut : le réglage de la page Settings / `config.json` (par défaut : tout accepter). |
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

### Serveurs MCP

`mcp.json` se pilote depuis le terminal avec `podlet mcps` — la même API de la
gateway que le panneau MCP. Un placeholder `${VAR}` dans un en-tête est affiché
tel quel, jamais résolu.

```bash
podlet mcps list                              # nom, transport, état, nombre d'outils, url/commande
podlet mcps list --json                       # { name, config, running?, error? } par serveur
podlet mcps show linear                       # config stockée, état, outils et surfaces
podlet mcps add linear --url https://mcp.linear.app/mcp --transport http
podlet mcps add internal --url https://mcp.internal.example/sse \
  --header "Authorization=Bearer ${INTERNAL_MCP_TOKEN}" --header X-Tenant=acme
podlet mcps add context7 --command bunx --arg @upstash/context7-mcp --env LOG_LEVEL=warn
podlet mcps start linear                      # un 401 affiche : podlet mcps auth linear
podlet mcps auth linear                       # OAuth ; ouvre le navigateur sur une gateway loopback
podlet mcps resources linear [--json]         # ressources, modèles de ressources, prompts
podlet mcps stop linear
podlet mcps remove linear --yes               # un 409 nomme les agents ; --cascade les détache
```

`--transport` vaut `sse` par défaut (une simple `url` signifie HTTP+SSE) ; `http`
est Streamable HTTP et doit être demandé, exactement comme dans `mcp.json`.

`podlet mcps auth` affiche l'URL d'autorisation et n'ouvre un navigateur que si
la gateway est en loopback : le callback OAuth est une route de la gateway, donc
avec `--remote URL` le navigateur doit pouvoir joindre cet hôte.

### Découverte de la gateway et démarrage automatique

Les commandes client (`run`, `sessions`, `runs`, `agents`, `skills`, `mcps`) résolvent
la gateway dans cet ordre :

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
podlet run "lance la suite de tests" --approval-mode auto-all --output-format json \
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
  et `artifacts/`, et les commandes shell passent par un garde-fou de commandes
  multi-plateforme (voir [Isolation (Sandboxing) et sécurité](#isolation-sandboxing-et-sécurité)).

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

**Comment la configuration arrive là :** le dépôt fournit un dossier `.podlet/` germe (« seed ») — `config.json`, `models.json`, `mcp.json`, les agents, les skills, et un modèle `.env` vide par défaut. Au premier `bun run setup` (ou au premier lancement de l'installeur), ce dossier germe est copié vers `~/.podlet/`, qui devient le dossier de configuration actif que l'application lit ensuite.

Vous n'avez normalement pas à toucher ces fichiers — l'interface web les modifie
pour vous (Models, MCPs, Skills, Agents, Settings). Vous pouvez toujours les
modifier à la main :

- **Avant le premier setup :** modifiez le dossier germe `.podlet/` du dépôt — vos modifications seront reprises dans la copie.
- **Après :** modifiez directement `~/.podlet/` à tout moment — c'est ce que l'application en cours d'exécution lit.

**Où sont mes données ?** Tout vit dans `~/.podlet` sur votre machine : la
configuration, les agents, les skills, l'historique des conversations et les
fichiers générés.
Sur Windows : `C:\Users\<user>\.podlet`. Sur Linux : `/home/<user>/.podlet`.
Sur macOS : `/Users/<user>/.podlet`. Le dossier est caché — affichez les
fichiers cachés dans votre explorateur pour le voir.

### `config.json`

<details>
<summary>Configuration par défaut complète (cliquer pour développer)</summary>

```json
{
  "server": {
    "port": 3000,
    "host": "0.0.0.0",
    "pythonPort": 8000,
    "webPort": 3002,
    "https": true
  },
  "database": {
    "path": "podlet.db"
  },
  "features": {
    "approvals": "auto-all"
  }
}
```

</details>

| Champ | Type | Valeur par défaut | Effet |
|---|---|---|---|
| `server.port` | nombre | `3000` | Port de l'API de la gateway. |
| `server.host` | chaîne | `"0.0.0.0"` | Adresse d'écoute. Par défaut la gateway écoute sur votre réseau ; `127.0.0.1` la restreint à cette machine. Les requêtes venant d'autres appareils exigent le jeton d'appairage. |
| `server.pythonPort` | nombre | `8000` | Port du backend Python. |
| `server.webPort` | nombre | `3002` | Port de dev de l'interface web (serveur de dev Vite uniquement ; l'application servie ne l'utilise pas). |
| `server.https` | booléen | `true` | Sert aussi HTTPS sur port+1 avec un certificat auto-signé, pour que le micro du téléphone fonctionne. `"https": false` désactive l'écouteur TLS ; `podlet serve --https` / `PODLET_HTTPS=1` le force. |
| `server.publicUrl` | chaîne | (aucune) | URL annoncée que le téléphone doit ouvrir, par ex. `http://podlet.local:3000`. Remplace l'adresse LAN détectée dans l'URL/QR d'appairage et dans le SAN du certificat. À utiliser sur un serveur avec DHCP. |
| `database.path` | chaîne | `"podlet.db"` | Nom du fichier SQLite dans `~/.podlet`. |
| `features.approvals` | chaîne | `"auto-all"` | Ce qui se passe avant qu'un agent modifie un fichier ou lance une commande. Voir [Approbations](#approbations). Modifiable dans la page **Settings**. |

### `.env`

Les clés d'API se trouvent dans `~/.podlet/.env`, une par fournisseur (`OPENAI_API_KEY=...`, `ANTHROPIC_API_KEY=...`, ...). Le nom de la variable est dérivé du fournisseur — `openrouter` → `OPENROUTER_API_KEY` — l'éditeur de modèles y écrit donc la valeur que vous collez. Vous pouvez aussi modifier le fichier à la main ; le core Python le lit à chaque requête, les modifications s'appliquent sans redémarrage.

### `models.json`

Fait correspondre les identifiants de modèles utilisés par les agents aux modèles réels des fournisseurs. Le panneau Models de l'UI est la façon la plus simple de le faire ; voici le fichier qu'il modifie :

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

Déclare les serveurs MCP ; l'ensemble par défaut inclut `context7` (recherche documentaire) et `ddg-search` (recherche web). Le panneau **MCPs** de l'UI modifie le même fichier :

<p align="center">
  <img src="docs/screenshots/ui-mcps.png" width="820" alt="Interface web Podlet — le panneau MCPs montrant la configuration du serveur ddg-search" />
</p>

<p align="center"><em>Le panneau MCPs — ajoutez un serveur avec un nom, une commande et des arguments ; <code>Start</code> le lance.</em></p>

Une entrée appartient à l'une de deux familles — un serveur **stdio** local,
lancé comme processus enfant, ou un serveur **distant** joint par HTTP :

```jsonc
{
  "mcpServers": {
    // stdio — un processus enfant sur cette machine
    "context7": {
      "command": "bunx",
      "args": ["@upstash/context7-mcp"]
    },

    // distant — Streamable HTTP ; `type: "http"` doit être écrit explicitement
    "linear": {
      "type": "http",
      "url": "https://mcp.linear.app/mcp",
      "auth": { "method": "oauth" }
    },

    // distant — pas de `type` : un `url` seul implique le transport HTTP+SSE historique
    "internal": {
      "url": "https://mcp.internal.example/sse",
      "headers": { "Authorization": "Bearer ${INTERNAL_MCP_TOKEN}", "X-Tenant": "acme" }
    }
  }
}
```

| `type` | Transport | Comment il s'écrit |
|---|---|---|
| omis, avec `command` | stdio | `command` seul l'implique. |
| omis, avec `url` | `sse` (HTTP+SSE historique) | Le défaut pour un `url` seul. |
| `"sse"` | HTTP+SSE historique | Identique à son omission. |
| `"http"` | Streamable HTTP | Doit être écrit explicitement ; `streamable-http`, `streamableHttp` et `streamable_http` sont acceptés comme alias. |

Chaque champ est validé au chargement du fichier : une entrée portant à la fois
un `command` et un `url`, un `type` qui contredit l'entrée ou une clé inconnue
est rejetée en nommant le serveur et la clé fautive — jamais une valeur de
`headers` ni d'`env`.

**Un serveur stdio a besoin d'`uv`/`uvx` ou de Node/`npx` sur cette machine** — la
commande est cherchée sur le `PATH` (plus les dossiers d'outils locaux à
l'utilisateur utilisés par l'installeur). Un serveur distant n'a besoin de rien
de tout ça : ce n'est qu'un `url`.

Un serveur qui annonce `tools.listChanged` puis envoie
`notifications/tools/list_changed` voit sa liste d'outils relue et remplacée sans
redémarrage. Les ressources, les modèles de ressources et les prompts qu'un
serveur annonce sont découverts à la connexion, en même temps que ses outils, et
listés en lecture seule dans le panneau MCPs — un serveur qui n'annonce aucun des
trois ne coûte aucune requête supplémentaire, et un échec à ce moment-là ne fait
jamais échouer le démarrage.

Une connexion est abandonnée au bout de 30 s. Un échec nomme le serveur et ce
qu'il cherchait à joindre — l'hôte pour un serveur distant, la commande pour un
serveur stdio — et n'affiche jamais la valeur d'un en-tête.

#### Serveurs distants

Une entrée distante est `{ url, type?, headers?, auth? }`. Ses identifiants ne
vivent jamais dans `mcp.json` :

- **`headers`** — envoyés à chaque requête. Une valeur est soit littérale, soit un
  espace réservé `${SECRET_NAME}`, résolu depuis `<podletDir>/.env` au moment de
  la connexion (voir [`.env`](#env)) ; les noms de secrets sont des majuscules,
  des chiffres et des tirets bas, commençant par une lettre. C'est donc l'espace
  réservé qui se trouve dans `mcp.json` et dans l'API, jamais le jeton lui-même,
  et un espace réservé dont le secret n'est pas défini fait échouer la connexion
  en nommant ce secret.
- **`auth`** — soit `{ "method": "oauth" }`, soit
  `{ "method": "client_credentials", "clientId": "...", "clientSecret": "..." }`.

`{ "method": "oauth" }` déroule le flux navigateur : la gateway découvre le
serveur d'autorisation, s'enregistre dynamiquement et utilise PKCE, puis conserve
cet enregistrement et ses jetons dans `~/.podlet/mcp-auth/`, un fichier par
serveur. Quand un serveur refuse un démarrage avec un 401, le panneau MCPs
propose un bouton
**Authorize** qui ouvre la page d'autorisation. Les serveurs machine à machine
utilisent plutôt `client_credentials`, dont les deux valeurs peuvent elles aussi
être des espaces réservés `${...}` :

```json
{
  "mcpServers": {
    "billing": {
      "type": "http",
      "url": "https://mcp.billing.example/mcp",
      "auth": {
        "method": "client_credentials",
        "clientId": "${BILLING_CLIENT_ID}",
        "clientSecret": "${BILLING_CLIENT_SECRET}"
      }
    }
  }
}
```

Les serveurs distants se connectent en Streamable HTTP ou en SSE. Si le transport
configuré n'est pas le bon pour l'endpoint — une réponse 400, 404 ou 405 — la
gateway réessaie une fois avec l'autre, si bien qu'un `url` seul fonctionne aussi
contre un endpoint Streamable HTTP ; le transport réellement connecté est affiché
à côté du statut du serveur dans le panneau MCPs.

---

## Configuration des agents

Les agents sont des fichiers JSON dans `~/.podlet/agents/`, chargés au démarrage de la gateway. La page **Agents** de l'interface web est leur éditeur :

<p align="center">
  <img src="docs/screenshots/ui-agent-config.png" width="820" alt="Interface web Podlet — le panneau de configuration de l'agent coder" />
</p>

<p align="center"><em>La configuration d'un agent — modèle, niveau de réflexion, system prompt, skills et serveurs MCP, tout dans un panneau.</em></p>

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

Choisissez un agent depuis le CLI avec `podlet run "…" --agent <agentId>`, ou listez ceux qui sont configurés avec `podlet agents list`.

---

## Skills

Les skills sont des ensembles d'instructions situés dans `~/.podlet/skills/`, initialisés au premier lancement à partir de l'ensemble fourni dans `.podlet/skills/`. Un observateur de fichiers (file watcher) les recharge automatiquement — aucun redémarrage nécessaire.

Le panneau **Skills** de l'UI les affiche et les modifie :

<p align="center">
  <img src="docs/screenshots/ui-skills.png" width="820" alt="Interface web Podlet — le panneau Skills montrant le skill code-simplification" />
</p>

Installez-en un en une ligne depuis le CLI — un dépôt GitHub/skill, un dossier ou un fichier `SKILL.md` :

```bash
podlet skills add anthropics/skills                 # un dépôt (owner/repo) ou une URL github
podlet skills add https://github.com/org/repo/tree/main/skills/pdf
podlet skills add ./my-skill/                        # ou un dossier local / un fichier SKILL.md
podlet skills add anthropics/skills --skill pdf --list   # voir les candidats, puis en choisir un
podlet skills list                                   # ce qui est installé
```

Les skills installés arrivent dans `~/.podlet/skills/<name>/` et apparaissent immédiatement dans le panneau Skills.

Pour plus d'informations sur les skills, consultez [la documentation Claude](https://platform.claude.com/docs/en/agents-and-tools/agent-skills/best-practices).

---

## Approbations

Un seul réglage simple décide de ce qui se passe quand un agent veut modifier un
fichier ou lancer une commande :

<p align="center">
  <img src="docs/screenshots/ui-settings.png" width="820" alt="Interface web Podlet — la page Settings avec le sélecteur Approvals" />
</p>

<p align="center"><em>Settings → Approbations — choisissez une des trois options ; ça s'applique immédiatement, sans redémarrage.</em></p>

| Option | Ce qui se passe |
|---|---|
| **Tout accepter** (`auto-all`) — **par défaut** | Les agents travaillent sans demander. Recommandé pour un usage normal. |
| **Me demander dans l'UI** (`ask`) | Les actions risquées mettent la conversation en pause et affichent une carte d'approbation. |
| **Ne jamais autoriser les actions risquées** (`deny-all`) | Tous les outils modifiants (écritures de fichiers, commandes shell, …) sont refusés ; les outils en lecture seule continuent de fonctionner. |

Où ça se règle : la page **Settings** de l'interface web, ou
`features.approvals` dans `~/.podlet/config.json`. Les deux modifient la même
valeur.

Pour les scripts : `podlet run --approval-mode <mode>` remplace le réglage pour
cette exécution. Quand une exécution est lancée avec `ask` mais que personne ne
peut répondre (cron, CI, un pipe sans UI attachée), la demande est refusée
immédiatement plutôt que laissée en attente — une exécution non interactive ne
reste jamais bloquée à attendre un humain absent.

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

L'isolation fonctionne de la même façon sur **Windows, macOS et Linux**. Il n'y
a pas de prison (jail) propre à un système d'exploitation : chaque commande
shell lancée par un agent passe par un garde-fou de commandes multi-plateforme
(`shell_guard.ts`) *avant* son exécution.

**Ce que le garde-fou bloque :**

1. **Chemins hors racine** — chemins POSIX absolus (`/etc/passwd`, `/usr/bin/…`),
   chemins Windows avec lecteur (`C:\…`), chemins UNC (`\\server\share`) et
   changements de lecteur (`cd D:`).
2. **Références au dossier personnel** — `~/…`, `$HOME`, `${HOME}`, `%USERPROFILE%`.
3. **Remontée d'arborescence** — `cd ..`, `../..`, `foo/../../bar` sortant de l'exécution.
4. **Écritures hors de `artifacts/`** — redirections (`>`, `>>`, `2>`), `tee`,
   cibles de `cp`/`mv`/`ln`/`dd of=`/`rm`/`mkdir`/`chmod` qui résolvent en
   dehors du dossier `artifacts/` de l'exécution (`workspace/` et `skills/` sont
   en lecture seule).
5. **Vidages d'environnement et élévation de privilèges** (`env`, `printenv`,
   `sudo`, `su`, …).

Les commandes qui restent dans le dossier de l'exécution (`cat workspace/foo`,
`ls artifacts`, `git status`, `echo hi > artifacts/out.txt`) sont autorisées.

**Soyons honnêtes sur ce que c'est :** le garde-fou est une liste de refus
déterministe, pas une prison noyau. Une commande habilement obfusquée peut
contourner un contrôle sur le texte. C'est la première couche ; le réglage
[Approbations](#approbations) est la seconde — passez-le à **Me demander dans
l'UI** si vous voulez confirmer chaque action risquée.

**Fichiers temporaires et caches d'outils** (bun, npm, uv, pip, cargo, go) sont
redirigés sous `artifacts/`. Les clés d'API des fournisseurs vivent dans
`~/.podlet/.env` et ne sont jamais chargées dans l'environnement du processus de
la gateway ; elles sont injectées uniquement dans les appels LLM.

---

## Pile technique

| Couche | Technologies |
|---|---|
| CLI | Bun ; client HTTP + SSE simple contre `/v1` |
| Gateway | Bun, Elysia, Drizzle ORM + SQLite, MCP TypeScript SDK, Zod |
| Agent Core | Python 3.12, FastAPI, litellm, uvicorn, python-dotenv |
| Frontend | SolidJS, Vite |
| Web → Gateway | Eden Treaty (`@elysiajs/eden`) sur l'export typé `App` — aucun client écrit à la main |
| Runtime | Bun de bout en bout : `bun --bun vite` pour le web, `bunx` pour les serveurs MCP |

---

## Contribuer

Toute contribution est la bienvenue — issues, idées, correctifs. Le feedback sera
considéré.

---

## Licence

MIT — voir [LICENSE](LICENSE).
