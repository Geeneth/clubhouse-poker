// CLB-107: one font stack, in brand.css, for the table and the phone pages, so every bold piece of text
// gets a real bold face. The browser tests (packages/e2e/tests/bold-text.e2e.ts) check the faces drawn.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

const src = __dirname;
const brand = readFileSync(join(src, "brand.css"), "utf8");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sourceFiles(join(dir, e.name)) : /\.(svelte|css)$/.test(e.name) ? [join(dir, e.name)] : [],
  );
}

test("brand.css has one text font stack, set on body, without the system-ui alias", () => {
  const stacks = [...brand.matchAll(/--font[\w-]*\s*:\s*([^;]+);/g)];
  expect(stacks.map((m) => m[0].split(":")[0]!.trim())).toEqual(["--font"]);
  const stack = stacks[0]![1]!;
  expect(stack).not.toMatch(/system-ui/);
  expect(stack).toMatch(/"Liberation Sans"/);
  expect(stack.trim().endsWith("sans-serif")).toBe(true);
  expect(brand).toMatch(/body\s*\{[^}]*font-family:\s*var\(--font\);/);
});

test("no page or component picks its own text font (the room code's monospace is the one exception)", () => {
  const families = sourceFiles(src).flatMap((file) =>
    [...readFileSync(file, "utf8").matchAll(/font-family:\s*([^;]+);/g)].map((m) => ({ file, value: m[1]!.trim() })),
  );
  const others = families.filter((f) => f.value !== "var(--font)" && !f.value.startsWith("ui-monospace"));
  expect(others).toEqual([]);
  for (const file of sourceFiles(src)) expect(readFileSync(file, "utf8"), file).not.toMatch(/--font-heavy/);
});
