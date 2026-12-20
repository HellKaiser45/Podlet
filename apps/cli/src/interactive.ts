import { createInterface } from 'node:readline';

/**
 * Interactive approvals require someone who can both read a prompt and type an
 * answer: stdin and at least one output stream must be a TTY.
 */
export function isInteractiveTTY(
  stdout: { isTTY?: boolean } = process.stdout,
  stderr: { isTTY?: boolean } = process.stderr,
  stdin: { isTTY?: boolean } = process.stdin,
): boolean {
  return Boolean(stdin.isTTY && (stdout.isTTY || stderr.isTTY));
}

function askQuestion(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    let answered = false;
    rl.once('close', () => {
      if (!answered) {
        answered = true;
        resolve('');
      }
    });
    rl.question(question, (answer) => {
      if (answered) return;
      answered = true;
      rl.close();
      resolve(answer);
    });
  });
}

export interface ApprovalPromptEvent {
  toolCallId: string;
  toolName?: string;
  description?: string;
}

export async function promptApproval(
  event: ApprovalPromptEvent,
): Promise<{ approved: boolean; feedback?: string }> {
  const label = event.toolName ?? event.toolCallId;
  process.stderr.write(
    `\nApproval requested: ${label}${event.description ? ` — ${event.description}` : ''}\n`,
  );
  const answer = await askQuestion('Approve? [y/N] ');
  const trimmed = answer.trim().toLowerCase();
  const approved = trimmed === 'y' || trimmed === 'yes';
  return approved ? { approved: true } : { approved: false, feedback: 'denied by user' };
}
