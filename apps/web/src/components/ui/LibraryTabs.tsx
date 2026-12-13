import { For, type JSX } from 'solid-js';
import { Dynamic } from 'solid-js/web';
import { useLocation, useNavigate } from '@solidjs/router';
import { McpIcon, ModelIcon, PromptIcon, SkillIcon, type IconProps } from './icons/resource-icons';
import { typeColorClass, type ResourceType } from './icons/resource-types';

interface LibraryTab {
  label: string;
  path: string;
  type: ResourceType;
  icon: (props: IconProps) => JSX.Element;
}

const TABS: LibraryTab[] = [
  { label: 'Models', path: '/models', type: 'model', icon: ModelIcon },
  { label: 'MCPs', path: '/mcps', type: 'mcp', icon: McpIcon },
  { label: 'Skills', path: '/skills', type: 'skill', icon: SkillIcon },
  { label: 'System prompts', path: '/prompts', type: 'prompt', icon: PromptIcon },
];

/** Shared flat tab bar for the four Library sections. */
export function LibraryTabs() {
  const navigate = useNavigate();
  const location = useLocation();

  const isActive = (path: string) => location.pathname === path;

  return (
    <nav
      class="flex flex-wrap gap-1 border-b border-base-content/10 px-3"
      aria-label="Library sections"
    >
      <For each={TABS}>
        {(tab) => {
          const active = () => isActive(tab.path);
          return (
            <button
              type="button"
              class={`-mb-px inline-flex items-center gap-1.5 border-b-2 px-2 py-1.5 font-mono text-[10px] font-bold uppercase tracking-[0.14em] transition-colors ${
                active()
                  ? 'border-primary text-base-content'
                  : 'border-transparent text-base-content/50 hover:text-base-content/80'
              }`}
              aria-current={active() ? 'page' : undefined}
              onClick={() => navigate(tab.path)}
            >
              <Dynamic
                component={tab.icon}
                class={`size-3.5 shrink-0 ${typeColorClass(tab.type)} ${
                  active() ? 'opacity-100' : 'opacity-70'
                }`}
                aria-hidden="true"
              />
              <span>{tab.label}</span>
            </button>
          );
        }}
      </For>
    </nav>
  );
}