import { Elysia, t } from 'elysia';
import { join, dirname } from 'node:path';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { isApprovalMode } from '@podlet/config';
import AppContainer from '../runtime';

function configPath(container: AppContainer): string {
  return join(container.initConfig.podletDir, 'config.json');
}

async function readExistingConfig(path: string): Promise<Record<string, any>> {
  try {
    const text = await readFile(path, 'utf8');
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Write via a sibling temp file + rename so a reader never sees a partial file. */
async function writeConfigAtomic(path: string, data: unknown): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true });
  const tmpPath = join(dir, `.config.${randomUUID()}.tmp`);
  await writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  await rename(tmpPath, path);
}

function featuresView(container: AppContainer) {
  return {
    features: {
      approvals: container.initConfig.approvals,
      vision: container.initConfig.vision,
    },
  };
}

export default function configRoutes(container: AppContainer) {
  return new Elysia({ prefix: '/config' })
    .get('/', () => featuresView(container))
    .patch(
      '/',
      async ({ body, set }) => {
        const approvals = body?.features?.approvals;
        if (!isApprovalMode(approvals)) {
          set.status = 400;
          return { error: `Invalid approvals mode: ${String(approvals)}` };
        }

        const path = configPath(container);
        const existing = await readExistingConfig(path);
        const existingFeatures =
          existing.features && typeof existing.features === 'object' && !Array.isArray(existing.features)
            ? existing.features
            : {};
        const next = {
          ...existing,
          features: {
            ...existingFeatures,
            approvals,
          },
        };
        await writeConfigAtomic(path, next);

        // Live update: the next run reads this without a restart.
        container.initConfig.approvals = approvals;

        return featuresView(container);
      },
      {
        body: t.Object({
          features: t.Object({
            approvals: t.String(),
          }),
        }),
      },
    );
}
