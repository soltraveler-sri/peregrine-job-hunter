/**
 * Edit one KEY=value line of a dotenv file without ever printing the value,
 * so a coding agent can store a secret the user copied (or one it generated)
 * without the secret entering the conversation.
 */

export const ENV_KEY_PATTERN = /^[A-Z][A-Z0-9_]*$/;

function quote(value: string): string {
  return /[\s#"'\\]/.test(value) ? `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : value;
}

/**
 * Set `key` in dotenv text: replace its line, else fill a commented
 * `# KEY=` placeholder, else append. Returns the new text.
 */
export function setEnvValue(text: string, key: string, value: string): string {
  if (!ENV_KEY_PATTERN.test(key)) throw new Error(`"${key}" is not an environment variable name`);
  if (/[\r\n]/.test(value)) throw new Error("the value contains a line break");
  const line = `${key}=${quote(value)}`;
  const lines = text.length ? text.replace(/\n$/, "").split("\n") : [];
  const active = lines.findIndex((candidate) => new RegExp(`^\\s*(export\\s+)?${key}\\s*=`).test(candidate));
  if (active !== -1) {
    lines[active] = line;
  } else {
    const placeholder = lines.findIndex((candidate) => new RegExp(`^\\s*#\\s*${key}\\s*=`).test(candidate));
    if (placeholder !== -1) lines[placeholder] = line;
    else lines.push(line);
  }
  return `${lines.join("\n")}\n`;
}
