import assert from "node:assert/strict";
import { isBuiltin } from "node:module";
import { dirname, join, normalize, relative, resolve, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));
const sourceRoot = join(root, "src");
const tsconfig = ts.readConfigFile(join(root, "tsconfig.json"), ts.sys.readFile);
const { options } = ts.parseJsonConfigFileContent(tsconfig.config, ts.sys, root);

const platformPackages = new Set([
  "@larksuiteoapi/node-sdk", "openai", "better-sqlite3", "drizzle-orm", "croner", "pino", "zod",
]);
const learningPackages = new Set(["drizzle-orm", "ts-fsrs", "zod"]);
const catchBoundaries = new Set(["src/platform/runtime.ts", "src/platform/scheduler.ts", "src/platform/ai/llm.ts"]);
const parseMethods = new Set(["parse", "safeParse", "parseAsync", "safeParseAsync"]);

type Layer = "main" | "config" | "platform" | "learning" | `bot:${string}`;

function projectPath(path: string): string {
  return relative(root, path).split(sep).join("/");
}

function layerOf(file: string): Layer | undefined {
  if (file === "src/main.ts") return "main";
  if (file === "src/config.ts") return "config";
  if (file.startsWith("src/platform/")) return "platform";
  if (file.startsWith("src/capabilities/learning/")) return "learning";
  const bot = /^src\/bots\/([^/]+)\//.exec(file)?.[1];
  return bot === undefined ? undefined : `bot:${bot}`;
}

function canImport(from: Layer, file: string, specifier: string): boolean {
  if (from === "main") return true;
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    // Layer membership uses the normalized source path. The NodeNext .js suffix
    // therefore addresses the same layer as the corresponding .ts target.
    const target = layerOf(projectPath(resolve(dirname(file), specifier)));
    if (from === "config") return false;
    if (target === from) return true;
    if (from === "learning") return target === "platform";
    return from.startsWith("bot:") && (target === "platform" || target === "learning");
  }

  const packageName = specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
  if (from === "platform") return isBuiltin(specifier) || platformPackages.has(packageName);
  if (from === "learning") return learningPackages.has(packageName);
  return packageName === "zod" || (from === "config" && isBuiltin(specifier));
}

function importedModule(node: ts.Node): ts.Expression | undefined {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
  if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
    return node.moduleReference.expression;
  }
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return node.argument.literal;
  if (ts.isCallExpression(node)) {
    const callee = node.expression;
    if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "require")) {
      return node.arguments[0];
    }
  }
}

function isPromiseCatch(call: ts.CallExpression, checker: ts.TypeChecker): boolean {
  const callee = call.expression;
  if (ts.isPropertyAccessExpression(callee) && callee.name.text === "catch") {
    return checker.getTypeAtLocation(callee.expression).getProperty("then") !== undefined;
  }
  if (ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression)
    && callee.argumentExpression.text === "catch") {
    return checker.getTypeAtLocation(callee.expression).getProperty("then") !== undefined;
  }
  return false;
}

function isZodParse(call: ts.CallExpression, checker: ts.TypeChecker): boolean {
  const signature = checker.getResolvedSignature(call)?.declaration;
  if (!signature?.getSourceFile().fileName.replaceAll("\\", "/").includes("/node_modules/zod/")) return false;

  const declaration = ts.isFunctionTypeNode(signature) || ts.isArrowFunction(signature) ? signature.parent : signature;
  if (ts.isMethodSignature(declaration) || ts.isMethodDeclaration(declaration) || ts.isFunctionDeclaration(declaration)
    || ts.isPropertySignature(declaration) || ts.isVariableDeclaration(declaration)) {
    return declaration.name !== undefined && ts.isIdentifier(declaration.name) && parseMethods.has(declaration.name.text);
  }
  return false;
}

function checkArchitecture(program: ts.Program): string[] {
  const checker = program.getTypeChecker();
  const violations: string[] = [];

  for (const fileName of program.getRootFileNames()) {
    const source = program.getSourceFile(fileName);
    assert.ok(source, `Could not read ${fileName}`);
    const file = projectPath(fileName);
    const layer = layerOf(file);
    const allowsParse = file === "src/config.ts" || file.startsWith("src/platform/feishu/")
      || file === "src/platform/ai/llm.ts";

    const report = (node: ts.Node, rule: string, fix: string): void => {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
      violations.push(`${file}:${line + 1} [${rule}] ${fix}`);
    };

    if (layer === undefined) report(source, "layer", "Move this module into a declared architecture layer.");

    function visit(node: ts.Node): void {
      const specifier = importedModule(node);
      if (specifier && layer && layer !== "main") {
        if (!ts.isStringLiteralLike(specifier)) {
          report(specifier, "dependency", "Use a literal import path so the dependency can be checked.");
        } else if (!canImport(layer, fileName, specifier.text)) {
          report(specifier, "dependency", `Import ${JSON.stringify(specifier.text)} through an allowed layer or package.`);
        }
      }
      const call = ts.isCallExpression(node) ? node : undefined;
      if (!catchBoundaries.has(file) && (ts.isCatchClause(node) || (call && isPromiseCatch(call, checker)))) {
        report(node, "catch", "Let the error propagate to runtime or scheduler. Use try/finally for cleanup.");
      }
      if (!allowsParse && call && isZodParse(call, checker)) {
        report(call, "zod", "Move Zod parsing to config, Feishu ingress, or the LLM boundary.");
      }
      ts.forEachChild(node, visit);
    }

    visit(source);
  }

  return violations;
}

test("src follows the architecture boundaries", () => {
  const files = ts.sys.readDirectory(sourceRoot, [".ts", ".tsx", ".mts", ".cts"]);
  assert.ok(files.length > 0, "Expected TypeScript sources under src/");
  const violations = checkArchitecture(ts.createProgram(files, options));
  assert.equal(violations.length, 0, violations.join("\n"));
});

test("architecture diagnostics locate import, catch and Zod violations and allow valid boundary patterns", () => {
  const fixtures = {
    "src/platform/gate-fixture.ts": [
      'import type { Config } from "../config.js";',
      'export { learning } from "../capabilities/learning/gate-fixture.js";',
      'try {} catch {}',
      'Promise.resolve().catch(() => {});',
      'try {} finally {}',
      'JSON.parse("{}");',
    ],
    "src/capabilities/learning/gate-fixture.ts": [
      'export const learning = true;',
      'type Client = import("@larksuiteoapi/node-sdk").Client;',
    ],
    "src/bots/history/gate-fixture.ts": [
      'import { z } from "zod/v4";',
      'import { schema } from "./fixture-schema.js";',
      'void import("../english/gate-fixture.js");',
      'const target = "../english/gate-fixture.js"; void import(target);',
      'schema.parse("value");',
      'z.object({}).strict().safeParse({});',
      'void schema.parseAsync("value");',
      'void schema["safeParseAsync"]("value");',
      'z.toJSONSchema(schema);',
      'const unrelated = { parse: (value: string) => value, catch: () => {} };',
      'unrelated.parse("value"); unrelated.catch();',
    ],
    "src/bots/history/fixture-schema.ts": ['import { z } from "zod"; export const schema = z.string();'],
    "src/bots/english/gate-fixture.ts": ['export {};'],
    "src/platform/feishu/gate-fixture.ts": ['import { z } from "zod"; z.string().parse("value");'],
    "src/platform/ai/llm.ts": ['import { z } from "zod"; try { z.string().parse("value"); } catch {}'],
    "src/platform/runtime.ts": ['Promise.resolve()["catch"](() => {});'],
    "src/config.ts": ['import { z } from "zod"; z.string().parse("value"); export type Config = string;'],
    "src/main.ts": ['import "./config.js"; import "./bots/history/gate-fixture.js";'],
  };
  const contents = new Map(Object.entries(fixtures).map(([path, lines]) => [join(root, path), lines.join("\n")]));
  const host = ts.createCompilerHost(options);
  const { fileExists, directoryExists, getSourceFile } = host;
  const paths = [...contents.keys()];
  host.fileExists = (path) => contents.has(normalize(path)) || fileExists(path);
  host.directoryExists = (path) => paths.some((file) => file.startsWith(normalize(path) + sep)) || directoryExists?.(path) === true;
  host.getSourceFile = (path, version, onError, newFile) => {
    const content = contents.get(normalize(path));
    return content === undefined
      ? getSourceFile(path, version, onError, newFile)
      : ts.createSourceFile(path, content, version, true);
  };

  const violations = checkArchitecture(ts.createProgram(paths, options, host));
  assert.deepEqual(violations.map((message) => message.slice(0, message.indexOf("]") + 1)), [
    "src/platform/gate-fixture.ts:1 [dependency]",
    "src/platform/gate-fixture.ts:2 [dependency]",
    "src/platform/gate-fixture.ts:3 [catch]",
    "src/platform/gate-fixture.ts:4 [catch]",
    "src/capabilities/learning/gate-fixture.ts:2 [dependency]",
    "src/bots/history/gate-fixture.ts:3 [dependency]",
    "src/bots/history/gate-fixture.ts:4 [dependency]",
    "src/bots/history/gate-fixture.ts:5 [zod]",
    "src/bots/history/gate-fixture.ts:6 [zod]",
    "src/bots/history/gate-fixture.ts:7 [zod]",
    "src/bots/history/gate-fixture.ts:8 [zod]",
  ], violations.join("\n"));
});
