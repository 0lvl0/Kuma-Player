// @vitest-environment node
import { readFileSync } from "node:fs";
import { matchesGlob, relative, sep } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

it("includes all server sources, including type-only imports, in the Docker build context", () => {
  const [exclude, ...allow] = readFileSync(".dockerignore", "utf8")
    .split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("#"));
  expect(exclude).toBe("**");
  expect(allow.every(rule => rule.startsWith("!"))).toBe(true);

  const program = ts.createProgram(["server/main.ts"], {
    module: ts.ModuleKind.NodeNext, noLib: true, types: [],
  });
  const sources = program.getSourceFiles().map(file => relative(process.cwd(), file.fileName).split(sep).join("/"));
  expect(sources).toContain("server/main.ts");
  expect(sources.filter(file => !allow.some(rule => matchesGlob(file, rule.slice(1))))).toEqual([]);
});
