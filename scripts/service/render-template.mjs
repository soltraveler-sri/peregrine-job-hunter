// Render a service template: replace {{NAME}} with the value of the
// environment variable RENDER_<NAME>. Values are XML-escaped for .plist
// output. Usage: node render-template.mjs <template> <output>
import { readFileSync, writeFileSync } from "node:fs";

const [template, output] = process.argv.slice(2);
if (!template || !output) {
  console.error("usage: node render-template.mjs <template> <output>");
  process.exit(2);
}
const xml = output.endsWith(".plist");
const escape = (value) =>
  xml ? value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;") : value;
const missing = new Set();
const text = readFileSync(template, "utf8").replace(/\{\{([A-Z_]+)\}\}/g, (_, name) => {
  const value = process.env[`RENDER_${name}`];
  if (value === undefined) {
    missing.add(name);
    return "";
  }
  return escape(value);
});
if (missing.size) {
  console.error(`render-template: missing values for ${[...missing].join(", ")}`);
  process.exit(1);
}
writeFileSync(output, text);
