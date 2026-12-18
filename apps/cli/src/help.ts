export const MAIN_HELP = `podlet — CLI for the Podlet gateway

Usage:
  podlet serve [--ui] [--port N] [--no-open]
                                      Boot the gateway + Python agent core
  podlet --start-ui [--no-open]       Alias for "serve --ui" (gateway + core + web UI;
                                      opens the browser unless --no-open)
  podlet run [prompt] [-p PROMPT]     Run one prompt to completion
  podlet sessions list [--json]       List sessions
  podlet sessions show <id>           Show a session summary
  podlet sessions export <id> [--out FILE]
  podlet sessions prune --older-than DAYS
  podlet runs list [--session ID] [--json]
  podlet runs show <id> [--json]
  podlet runs attach <id>             Tail a run's events live
  podlet agents list [--json]         List configured agents
  podlet skills list [--json]         List installed skills (~/.podlet/skills)
  podlet skills add <source> [--skill NAME] [--list] [--force] [--json]
                                      Install skills from a local dir/file or GitHub
  podlet help [command]               Show help

Run options:
  --output-format text|json|stream-json   stdout format (default: text)
  --approval-mode ask|auto-safe|auto-all|deny-all
                                          (default: ask on a TTY, deny-all otherwise)
  --agent ID                              Agent id (default: "default")
  --session ID                            Continue a specific session
  --resume ID                             Alias of --session
  --continue                              Continue the latest session
  --timeout SECS                          Interrupt the run after SECS
  --remote URL                            Talk to a gateway at URL instead of discovery

Gateway discovery:
  Client commands read ~/.podlet/gateway.json and health-check the URL. If no
  healthy gateway is found, a headless one is spawned and awaited (bounded).

Exit codes:
  0 ok   1 general error   2 usage   3 denied by policy   4 timeout
  5 interrupted   130 SIGINT

stdout carries only results/JSONL (for run/attach); logs and prompts go to stderr.
`;

export const SERVE_HELP = `Usage: podlet serve [--ui] [--port N]

Boot the gateway in the foreground and write ~/.podlet/gateway.json.
Also starts the Python agent core (uvicorn) unless one already answers on
its port, so every run works without a second terminal.
  --ui       Also serve the built web app (apps/web/dist) and open it
  --port N   Override the configured gateway port
  --no-core  Do not start the Python agent core (it runs elsewhere)
  --no-open  Do not open the browser automatically
`;

export const RUN_HELP = `Usage: podlet run [prompt] [-p PROMPT] [options]

  --output-format text|json|stream-json
  --approval-mode ask|auto-safe|auto-all|deny-all
  --agent ID
  --session ID | --resume ID | --continue
  --timeout SECS
  --remote URL
`;

export const SESSIONS_HELP = `Usage:
  podlet sessions list [--json]
  podlet sessions show <id>
  podlet sessions export <id> [--out FILE]
  podlet sessions prune --older-than DAYS

  --remote URL   Gateway URL override
`;

export const RUNS_HELP = `Usage:
  podlet runs list [--session ID] [--json]
  podlet runs show <id> [--json]
  podlet runs attach <id>

  --remote URL   Gateway URL override
`;

export const AGENTS_HELP = `Usage: podlet agents list [--json]

  --remote URL   Gateway URL override
`;

export const SKILLS_HELP = `Usage:
  podlet skills list [--json]
  podlet skills add <source> [--skill NAME] [--list] [--force] [--json]

Sources:
  <dir>              Local directory containing SKILL.md, <name>/SKILL.md,
                     skills/*/SKILL.md, or .claude/skills/*/SKILL.md
  <path>/SKILL.md    Local skill file
  owner/repo         GitHub shorthand (main, falling back to master)
  https://github.com/owner/repo[/tree/<ref>/<subdir>]

Options:
  --skill NAME   Install only the skill(s) matching NAME (simple * wildcard ok)
  --list         List candidate skills without installing
  --force        Overwrite an already installed skill
  --json         Machine-readable output
`;

export function helpFor(command: string | undefined): string {
  switch (command) {
    case 'serve':
      return SERVE_HELP;
    case 'run':
      return RUN_HELP;
    case 'sessions':
      return SESSIONS_HELP;
    case 'runs':
      return RUNS_HELP;
    case 'agents':
      return AGENTS_HELP;
    case 'skills':
      return SKILLS_HELP;
    default:
      return MAIN_HELP;
  }
}
