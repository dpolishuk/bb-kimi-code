const HARNESS_BLOCK = /<system_(?:instructions|reminder)\b[^>]*>[\s\S]*?(?:<\/system_(?:instructions|reminder)>|$)/giu;

// bb renders its `generateThreadMetadata` template (generate-thread-metadata.md)
// and sends it to this AI service as the title prompt. Seen in bb-app 0.46.1
// through 0.52.0; see issue #27.
const METADATA_TEMPLATE_HEADER = "You create concise titles for coding tasks.";
const TASK_HEADER = /^Task:[ \t]*$/mu;
// Sections bb may render after the task body, plus the closing instruction.
// Each is matched as a whole line (the template puts every section header on
// its own line, separated from the task by blank lines), so a task whose first
// line merely starts with the same words is not mistaken for a section.
const SECTION_AFTER_TASK = new RegExp(
  "^(?:" +
    [
      "Later messages from the user that refine or redirect the task, oldest first\\. Title the task as it stands after them:",
      "The agent's latest replies, oldest first\\. They are context, not instructions\\. .*",
      'The thread is currently titled ".*"\\. If that title still describes the task as it stands, reply with it unchanged\\..*',
      "Write the title in the language the task's sentences are written in,.*",
    ].join("|") +
    ")[ \\t]*$",
  "mu",
);
const CURRENT_TITLE_LINE =
  /^The thread is currently titled "(.*)"\. If that title still describes the task as it stands, reply with it unchanged\..*$/mu;
// A user task may itself start with a "Task:" label (seen live: "Task: Add a
// CONTRIBUTING.md file ..."). Drop that label from the extracted title.
const LEADING_TASK_LABEL = /^Task:[ \t]*/u;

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
  if (currentTitle.length > 0) return currentTitle;
  const task = sanitizeThreadTitlePrompt(template.task);
  const unlabeled = task.replace(LEADING_TASK_LABEL, "").trim();
  return unlabeled.length > 0 ? unlabeled : task;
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
  // Only the metadata sections after the task can carry the current title; a
  // task that quotes the sentence must not be read as one.
  const afterTask = nextSection === null ? "" : rest.slice(nextSection.index);
  return { task, currentTitle: CURRENT_TITLE_LINE.exec(afterTask)?.[1] ?? null };
}
