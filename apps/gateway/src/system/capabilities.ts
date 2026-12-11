import type AppContainer from '../runtime';
import type { ModelCapabilities, ResolvedCapabilities } from '../types';

/** All four flags default to false: nothing is discovered, the user sets what the model accepts. */
const ALL_FALSE: ResolvedCapabilities = { image: false, video: false, audio: false, file: false };

/** Read the user-set flags for one model. A model without `capabilities` is all false. */
export function modelCapabilities(container: AppContainer, modelName: string | undefined): ResolvedCapabilities {
  if (!modelName) return { ...ALL_FALSE };
  const config = container.modelManager.load(modelName);
  const stored: ModelCapabilities | undefined = config?.capabilities;
  return {
    image: stored?.image === true,
    video: stored?.video === true,
    audio: stored?.audio === true,
    file: stored?.file === true,
  };
}