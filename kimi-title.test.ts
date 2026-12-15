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

