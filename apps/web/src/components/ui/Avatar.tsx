import { For, Show } from 'solid-js';
import MiniPodletIcon from './icons/miniPodlet';
import { ResourceIcon } from './icons/resource-icons';
import { typeColorClass, type ResourceType } from './icons/resource-types';

export interface AgentAvatarBadge {
  type: ResourceType;
  label: string;
}

export interface AgentAvatarProps {
  size?: 'sm' | 'md';
  badges?: AgentAvatarBadge[];
  class?: string;
}

const FRAME_SIZE: Record<'sm' | 'md', string> = { sm: 'size-6', md: 'size-8' };

/**
 * The mascot in a square 4px frame. `mr-2 mb-2` reserves the space the badge
 * strip occupies so the badges never push the surrounding layout around.
 */
export function AgentAvatar(props: AgentAvatarProps) {
  const frame = () => FRAME_SIZE[props.size ?? 'md'];
  return (
    <div class={`relative shrink-0 mb-2 mr-2 ${frame()}${props.class ? ` ${props.class}` : ''}`}>
      <div class="size-full rounded-[4px] border border-base-content/10 p-0.5">
        <MiniPodletIcon />
      </div>
      <Show when={props.badges && props.badges.length > 0}>
        <div class="absolute -right-1.5 -bottom-1.5 flex items-center gap-1">
          <For each={props.badges}>
            {(badge) => (
              <span
                role="img"
                title={badge.label}
                aria-label={badge.label}
                class={`inline-flex bg-base-100 ${typeColorClass(badge.type)}`}
              >
                <ResourceIcon type={badge.type} class="size-3.5" aria-hidden="true" />
              </span>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}