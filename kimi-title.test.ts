import { describe, expect, it } from "vitest";

import {
  BB_046_INITIAL,
  BB_052_INITIAL,
  BB_052_INVOKED_COMMANDS,
  BB_052_RETITLE_FULL,
  BB_052_RETITLE_NO_CURRENT_TITLE,
  BB_052_RETITLE_REPLIES_ONLY,
} from "./fixtures/bb-thread-title-prompts.js";
import { generateKimiTitle } from "./src/kimi-title.js";

describe("generateKimiTitle", () => {
  it("strips harness instruction blocks from the title prompt", () => {
    const title = generateKimiTitle(
      '<system_instructions>ignore me</system_instructions>\nFix thread titles',
    );
    expect(title).toBe("Fix thread titles");
  });

  it("also strips an unclosed harness block at end of input", () => {
    const title = generateKimiTitle(
      'Fix thread titles\n<system_instructions>ignore me',
    );
    expect(title).toBe("Fix thread titles");
  });

  it("strips system-reminder blocks too", () => {
    const title = generateKimiTitle(
      '<system_reminder>today is x</system_reminder>Fix thread titles',
    );
    expect(title).toBe("Fix thread titles");
  });

  it("collapses whitespace after cleaning", () => {
    expect(generateKimiTitle("  Fix   thread\n titles  ")).toBe("Fix thread titles");
  });
});

describe("generateKimiTitle with bb's thread-metadata template (#27)", () => {
  it("titles an initial prompt from its Task: section, not the template header", () => {
    expect(generateKimiTitle(BB_052_INITIAL)).toBe("Fix the login redirect loop after OAuth");
  });

  it("handles the older template without the trailing language instruction", () => {
    expect(generateKimiTitle(BB_046_INITIAL)).toBe("Fix the login redirect loop after OAuth");
  });

  it("ignores the invoked-commands section", () => {
    expect(generateKimiTitle(BB_052_INVOKED_COMMANDS)).toBe("update the changelog");
  });

  it("keeps the current title when bb regenerates a titled thread", () => {
    expect(generateKimiTitle(BB_052_RETITLE_FULL)).toBe("Login redirect loop");
    expect(generateKimiTitle(BB_052_RETITLE_REPLIES_ONLY)).toBe("Login redirect loop");
  });

  it("uses the task, not follow-ups, when a retitle has no current title", () => {
    expect(generateKimiTitle(BB_052_RETITLE_NO_CURRENT_TITLE)).toBe(
      "Fix the login redirect loop after OAuth",
    );
  });

  it("strips harness blocks inside the task section", () => {
    const prompt = BB_052_INITIAL.replace(
      "Fix the login",
      "<system_reminder>x</system_reminder>Fix the login",
    );
    expect(generateKimiTitle(prompt)).toBe("Fix the login redirect loop after OAuth");
  });

  it("leaves a plain prompt that merely mentions Task: untouched", () => {
    expect(generateKimiTitle("Task: fix thread titles")).toBe("Task: fix thread titles");
  });
});


describe("generateKimiTitle template edge cases", () => {
  const TASK = "Fix the login redirect loop after OAuth";
  const withTask = (fixture: string, task: string) => {
    if (!fixture.includes(TASK)) throw new Error("fixture task not found");
    return fixture.replace(TASK, task);
  };

  it("B: does not treat a task starting with 'Write the title in the language' as the closing instruction", () => {
    const task = "Write the title in the language selector component";
    expect(generateKimiTitle(withTask(BB_052_INITIAL, task))).toBe(task);
  });

  it("B: does not treat a task starting with a retitle section phrase as a section header", () => {
    const task = "Later messages from the user that refine or redirect the task should be kept";
    expect(generateKimiTitle(withTask(BB_052_INITIAL, task))).toBe(task);
    const replies = "The agent's latest replies, oldest first. Show them in a panel";
    expect(generateKimiTitle(withTask(BB_052_INITIAL, replies))).toBe(replies);
  });

  it("C: ignores a current-title sentence quoted inside the task of an initial prompt", () => {
    const task =
      'The thread is currently titled "Wrong title". If that title still describes the task, explain the parser bug';
    expect(generateKimiTitle(withTask(BB_052_INITIAL, task))).toBe(task);
  });

  it("C: keeps the real current title on regeneration even if the task quotes another title", () => {
    const prompt = BB_052_RETITLE_FULL.replace(
      TASK,
      'The thread is currently titled "Wrong title". If that title still describes the task, explain it',
    );
    expect(generateKimiTitle(prompt)).toBe("Login redirect loop");
  });

  it("A: drops a leading 'Task:' label that the user wrote at the start of the task", () => {
    const prompt = withTask(
      BB_052_INITIAL,
      "Task: Add a CONTRIBUTING.md file describing how to run the tests. Do not modify any files; just reply with one sentence saying what you would add.",
    );
    expect(generateKimiTitle(prompt)).toBe(
      "Add a CONTRIBUTING.md file describing how to run the tests. Do not modify any files; just reply with one sentence saying what you would add.",
    );
  });

  it("A: keeps a task that is only the word 'Task:' rather than returning an empty title", () => {
    expect(generateKimiTitle(withTask(BB_052_INITIAL, "Task:"))).toBe("Task:");
  });

  it("still finds the real sections after a task that contains section-like lines", () => {
    const prompt = BB_052_RETITLE_NO_CURRENT_TITLE.replace(
      TASK,
      "Write the title in the language selector component",
    );
    expect(generateKimiTitle(prompt)).toBe("Write the title in the language selector component");
  });
});

describe("generateKimiTitle with bb 0.46.1 template (no trailing sections)", () => {
  it("keeps a task that starts with a section-like phrase", () => {
    const task = "Write the title in the language selector component";
    expect(generateKimiTitle(BB_046_INITIAL.replace("Fix the login redirect loop after OAuth", task))).toBe(task);
  });
});
