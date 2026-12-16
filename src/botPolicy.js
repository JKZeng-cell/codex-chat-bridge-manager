export const BOT_SANDBOXES = ["read-only", "workspace-write"];
export const BOT_EFFORTS = ["low", "medium", "high", "xhigh"];

export function policyChoice(value, choices, label) {
  if (value == null || value === "") return "";
  if (!choices.includes(value)) throw new Error(`不支持的${label}`);
  return value;
}
