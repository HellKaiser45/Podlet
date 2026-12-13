import { splitProps, type JSX } from 'solid-js';
import { RESOURCE_TYPES, typeColorClass, type ResourceType } from './resource-types';

export { RESOURCE_TYPES, typeColorClass };
export type { ResourceType };

export type IconProps = JSX.SvgSVGAttributes<SVGSVGElement> & { class?: string };

/** Shared 24×24 / 1.5px / currentColor chassis. Geometry never changes here. */
function Svg(props: IconProps & { children: JSX.Element }) {
  const [local, rest] = splitProps(props, ['class', 'children']);
  return (
    <svg
      viewBox="0 0 24 24"
      width="1em"
      height="1em"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
      class={local.class}
      {...rest}
    >
      {local.children}
    </svg>
  );
}

/** chip: square die, inner core, 8 pins. */
export function ModelIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="6.75" y="6.75" width="10.5" height="10.5" rx="1.5" />
      <rect x="10.25" y="10.25" width="3.5" height="3.5" rx="0.5" />
      <path d="M9.5 6.75V3.5M14.5 6.75V3.5M9.5 20.5v-3.25M14.5 20.5v-3.25M6.75 9.5H3.5M6.75 14.5H3.5M20.5 9.5h-3.25M20.5 14.5h-3.25" />
    </Svg>
  );
}

/** document with folded corner and two ruled lines. */
export function PromptIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M13.75 3.5H6.5a1 1 0 0 0-1 1v15a1 1 0 0 0 1 1h11a1 1 0 0 0 1-1V8.25z" />
      <path d="M13.75 3.5v4.75h4.75" />
      <path d="M8.5 12.5h7M8.5 16h4.5" />
    </Svg>
  );
}

/** open book: two pages and a spine. */
export function SkillIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 6.6C10.2 5.2 7.9 4.6 4.6 4.6v13.8c3.3 0 5.6.6 7.4 2 1.8-1.4 4.1-2 7.4-2V4.6c-3.3 0-5.6.6-7.4 2z" />
      <path d="M12 6.6v13.8" />
    </Svg>
  );
}

/** network node: one server branching to two. */
export function McpIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="5.25" r="2.5" />
      <circle cx="5.25" cy="18.25" r="2.5" />
      <circle cx="18.75" cy="18.25" r="2.5" />
      <path d="M12 7.75V12M12 12 7.1 16.55M12 12l4.9 4.55" />
    </Svg>
  );
}

/** two figures, one behind the other. */
export function SubagentIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="7.6" cy="7.6" r="2.9" />
      <path d="M2.7 19.9c0-3.4 2.2-5.4 4.9-5.4s4.9 2 4.9 5.4" />
      <circle cx="18.5" cy="10.6" r="2.1" />
      <path d="M15.5 20.4c0-2.5 1.3-3.9 3-3.9s3 1.4 3 3.9" />
    </Svg>
  );
}

/** one figure: the single-figure counterpart of the Sub-agent icon. */
export function AgentsIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="8" r="3.5" />
      <path d="M5 20c0-3.6 3.1-5.9 7-5.9s7 2.3 7 5.9" />
    </Svg>
  );
}

/** three books on a shelf. */
export function LibraryIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="3" y="5" width="4.5" height="13.5" />
      <rect x="9.75" y="3.5" width="4.5" height="15" />
      <rect x="16.5" y="7" width="4.5" height="11.5" />
      <path d="M2.5 20.75h19" />
    </Svg>
  );
}

/** pencil. */
export function EditIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M4.5 19.5l4.6-1.1L19.6 7.9a1.6 1.6 0 0 0 0-2.3l-1.2-1.2a1.6 1.6 0 0 0-2.3 0L5.6 14.9l-1.1 4.6z" />
      <path d="M14.9 6.4l2.7 2.7" />
    </Svg>
  );
}

/** x: removes an item from an agent, or closes a dialog. */
export function RemoveIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />
    </Svg>
  );
}

/** plus: the + in + ADD and + NEW. */
export function PlusIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 5v14M5 12h14" />
    </Svg>
  );
}

const ICONS: Record<ResourceType, (props: IconProps) => JSX.Element> = {
  model: ModelIcon,
  prompt: PromptIcon,
  skill: SkillIcon,
  mcp: McpIcon,
  subagent: SubagentIcon,
};

/** Picks the icon for a resource type. */
export function ResourceIcon(props: IconProps & { type: ResourceType }) {
  const [local, rest] = splitProps(props, ['type']);
  return ICONS[local.type](rest);
}

/** Same thing, always decorative. */
export function TypeIcon(props: IconProps & { type: ResourceType }) {
  const [local, rest] = splitProps(props, ['type']);
  return ICONS[local.type]({ 'aria-hidden': 'true', ...rest });
}