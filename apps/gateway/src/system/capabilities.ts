import type AppContainer from '../runtime';
import type { Capabilities } from '../types';

// ===========================
// Capabilities (litellm registry discovery, cached 10 min)
// ===========================
const CAPABILITIES_TTL_MS = 10 * 60 * 1000;

const unknownCapabilities = (modelId: string): Capabilities => ({
  model: modelId,
  provider: 'unknown',
  max_input_tokens: null,
  max_output_tokens: null,
  supports_vision: false,
  supports_audio_input: false,
  supports_audio_output: false,
  supports_pdf_input: false,
  supports_video_input: false,
  supports_reasoning: false,
  supported_modalities: ['text'],
  supported_endpoints: [],
  source: 'unknown',
  builtin_tools: [],
  generation: { image: false, speech: false, video: false },
});

export async function fetchCapabilities(
  container: AppContainer,
  modelId: string,
): Promise<Capabilities> {
  // Same base-URL convention as AgentClient: llmApiUrl points at the Python service.
  const baseUrl = (container.initConfig.llmApiUrl ?? '').replace(/\/$/, '');
  try {
    const res = await fetch(
      `${baseUrl}/capabilities?model=${encodeURIComponent(modelId)}`,
      { headers: { Accept: 'application/json' } },
    );
    if (!res.ok) return unknownCapabilities(modelId);
    return (await res.json()) as Capabilities;
  } catch {
    return unknownCapabilities(modelId);
  }
}

/** litellm-prefixed id for a configured model (e.g. `openai/gpt-4o`). */
export function litellmModelId(container: AppContainer, name: string): string {
  const config = container.modelManager.load(name);
  if (!config) return name;
  return `${config.provider}/${config.model}`;
}

function capabilitiesCache(container: AppContainer) {
  const cache = new Map<string, { at: number; value: Capabilities }>();
  const owner = container as AppContainer & { __capabilitiesCache?: typeof cache };
  if (!owner.__capabilitiesCache) owner.__capabilitiesCache = cache;
  return owner.__capabilitiesCache;
}

export async function getAllCapabilities(
  container: AppContainer,
  refresh: boolean,
): Promise<Record<string, Capabilities>> {
  const cache = capabilitiesCache(container);
  const now = Date.now();
  const result: Record<string, Capabilities> = {};

  await Promise.all(
    Object.keys(container.modelManager.models).map(async (name) => {
      const cached = cache.get(name);
      if (!refresh && cached && now - cached.at < CAPABILITIES_TTL_MS) {
        result[name] = cached.value;
        return;
      }
      const value = await fetchCapabilities(container, litellmModelId(container, name));
      cache.set(name, { at: Date.now(), value });
      result[name] = value;
    }),
  );

  return result;
}

/**
 * Capabilities for one CONFIG MODEL NAME, served from the same cache/TTL as the
 * list route. Null means "this model is not configured" — never "we could not
 * reach the Python service", which comes back as unknownCapabilities so callers
 * can tell the two apart.
 */
export async function getCapabilities(
  container: AppContainer,
  modelName: string | undefined,
): Promise<Capabilities | null> {
  if (!modelName) return null;
  if (!container.modelManager.load(modelName)) return null;

  const cache = capabilitiesCache(container);
  const cached = cache.get(modelName);
  if (cached && Date.now() - cached.at < CAPABILITIES_TTL_MS) return cached.value;

  const value = await fetchCapabilities(container, litellmModelId(container, modelName));
  cache.set(modelName, { at: Date.now(), value });
  return value;
}

/** Configured model names (config names, not litellm ids) able to generate `kind`. */
export async function generationModels(
  container: AppContainer,
  kind: 'image' | 'speech' | 'video',
): Promise<string[]> {
  const all = await getAllCapabilities(container, false);
  return Object.entries(all)
    .filter(([, caps]) => caps.generation?.[kind] === true)
    .map(([name]) => name);
}