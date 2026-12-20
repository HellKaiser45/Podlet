export type ApprovalSetting = {
  value: "auto-all" | "ask" | "deny-all";
  label: string;
  description: string;
};

export const APPROVAL_SETTINGS: ApprovalSetting[] = [
  {
    value: "auto-all",
    label: "Accept everything (default)",
    description: "Agents work without asking. Recommended for normal use.",
  },
  {
    value: "ask",
    label: "Ask me in the UI",
    description: "Risky actions pause the chat and show an approval card.",
  },
  {
    value: "deny-all",
    label: "Never allow risky actions",
    description: "File writes, shell commands and other mutating tools are always denied; read-only tools still run.",
  },
];

export function isApprovalSetting(value: unknown): value is ApprovalSetting["value"] {
  return APPROVAL_SETTINGS.some((setting) => setting.value === value);
}
