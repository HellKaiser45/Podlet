export type ApprovalSetting = {
  value: "auto-all" | "ask" | "auto-safe" | "deny-all";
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
    value: "auto-safe",
    label: "Auto-approve safe tools only",
    description: "Only safe, read-only tools are allowed; risky actions are denied.",
  },
  {
    value: "deny-all",
    label: "Never allow risky actions",
    description: "Tools that write files or run commands are always denied.",
  },
];

export function isApprovalSetting(value: unknown): value is ApprovalSetting["value"] {
  return APPROVAL_SETTINGS.some((setting) => setting.value === value);
}
