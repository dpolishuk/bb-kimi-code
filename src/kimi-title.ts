const HARNESS_BLOCK = /<system_(?:instructions|reminder)\b[^>]*>[\s\S]*?(?:<\/system_(?:instructions|reminder)>|$)/giu;

// bb renders its `generateThreadMetadata` template (generate-thread-metadata.md)
// and sends it to this AI service as the title prompt. Seen in bb-app 0.46.1
// through 0.52.0; see issue #27.
const METADATA_TEMPLATE_HEADER = "You create concise titles for coding tasks.";
const TASK_HEADER = /^Task:[ \t]*$/mu;
// Sections bb may render after the task body, plus the closing instruction.
const SECTION_AFTER_TASK =
  /^(?:Later messages from the user that refine or redirect the task|The agent's latest replies, oldest first\.|The thread is currently titled "|Write the title in the language)/mu;
const CURRENT_TITLE = /^The thread is currently titled "(.*)"\. If that title still describes the task/mu;

export function sanitizeThreadTitlePrompt(prompt: string): string {
  return prompt.replace(HARNESS_BLOCK, "").replace(/\s+/gu, " ").trim();
}

/**
 * Deterministic title for bb's title prompt (no model call). For bb's metadata
 * template, a regenerated thread keeps its current title and a new thread is
 * titled from the Task: section; any other prompt is sanitized as is.
 */
export function generateKimiTitle(prompt: string, _options?: { signal?: AbortSignal }): string {
  const template = parseThreadMetadataTemplate(prompt);
  if (template === null) return sanitizeThreadTitlePrompt(prompt);
  const currentTitle = template.currentTitle === null ? "" : sanitizeThreadTitlePrompt(template.currentTitle);
  return currentTitle.length > 0 ? currentTitle : sanitizeThreadTitlePrompt(template.task);
}

function parseThreadMetadataTemplate(
  prompt: string,
): { task: string; currentTitle: string | null } | null {
  if (!prompt.trimStart().startsWith(METADATA_TEMPLATE_HEADER)) return null;
  const taskHeader = TASK_HEADER.exec(prompt);
  if (taskHeader === null) return null;
  const rest = prompt.slice(taskHeader.index + taskHeader[0].length);
  const nextSection = SECTION_AFTER_TASK.exec(rest);
  const task = nextSection === null ? rest : rest.slice(0, nextSection.index);
  return { task, currentTitle: CURRENT_TITLE.exec(rest)?.[1] ?? null };
}
