// Reusing a real ~/.kimi-code/config.toml for an isolated test home must never
// duplicate secrets: providers can carry `api_key` (and similar) inline. A
// line is dropped when its assignment key — the text before the first `=` —
// names a secret-bearing field. Section headers and comments have no `=` and
// survive; values merely mentioning "token" survive because only the key is
// inspected. Single-line values only: kimi's config writer emits `api_key` on
// its own line, and multiline TOML strings are not produced for these fields.
const SECRET_KEY_PATTERN = /api[-_]?key|secret|token|password/i;

export function sanitizeKimiConfigToml(configToml: string): string {
  return configToml
    .split("\n")
    .filter((line) => {
      const assignment = line.indexOf("=");
      if (assignment === -1) return true;
      return !SECRET_KEY_PATTERN.test(line.slice(0, assignment));
    })
    .join("\n");
}
