/**
 * The shell command that resumes a conversation from the terminal. The id is
 * the conversation's gateway id — the same value the web app sends as `runId`
 * on /chat — so the CLI attaches to the very session on screen.
 */
export function buildResumeCommand(sessionId: string): string {
  return `podlet run --resume ${sessionId}`;
}
