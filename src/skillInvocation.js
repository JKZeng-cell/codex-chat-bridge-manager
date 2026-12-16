import { listSkills } from "./skillRegistry.js";

// An explicit invocation resolves only registered, operator-selected SKILL.md files.
export async function resolveSkillInvocation(prompt, config) {
  if (!/^\/skill(?:\s|$)/i.test(prompt)) return prompt;
  const match = /^\/skill\s+([\w.-]+(?::[\w.-]+)?)\s+([\s\S]+)$/i.exec(prompt);
  if (!match || !match[2].trim()) throw new Error("用法：/skill 技能名 任务描述");
  const paths = config.bot?.preferredSkills || [];
  const skills = paths.length ? await listSkills(config.skills?.roots || [], { bundledRoots: config.skills?.bundledRoots }) : [];
  const found = skills.filter((s) => paths.includes(s.path) && [s.name, s.source + ":" + s.name].includes(match[1]));
  if (found.length !== 1) throw new Error("技能未分配、已移除或名称不唯一，请在 Codex 桥接插件中检查该机器人的技能。");
  return `Use the explicitly requested local skill $${found[0].name}. Read its instructions at ${found[0].path}.\n\nTask:\n${match[2].trim()}`;
}
