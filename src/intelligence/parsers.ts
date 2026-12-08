import { createRequire } from "node:module";
import { extname } from "node:path";

import { sha256HexV1 } from "../evidence/cas-store.js";
import type {
  ApiRouteRecordV1,
  CallSiteRecordV1,
  EnvRefRecordV1,
  FileIndexRecordV1,
  ImportRecordV1,
  SchemaEntityRecordV1,
  SupportedIntelLanguageV1,
  SymbolKindV1,
  SymbolNodeV1,
  TypeRelationRecordV1,
} from "./types.js";

const EXTENSION_LANGUAGE_MAP: Readonly<Record<string, SupportedIntelLanguageV1>> = {
  ".ts": "typescript",
  ".tsx": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".py": "python",
  ".rs": "rust",
  ".go": "go",
  ".java": "java",
  ".sql": "sql",
  ".yml": "yaml",
  ".yaml": "yaml",
  ".json": "json",
};

const TEST_PATH_PATTERN =
  /(?:^(?:test|tests|__tests__)\/|\/(?:test|tests|__tests__)\/|(?:\.|_)(?:test|spec)\.[a-z0-9]+$|_test\.go$|Test\.java$)/iu;

export interface ParseFileIntelOptionsV1 {
  readonly useTsAst?: boolean;
  readonly loadModule?: (id: string) => unknown;
}

interface MinimalTsNode {
  readonly kind: number;
  readonly pos: number;
  readonly modifiers?: readonly { readonly kind: number }[];
  readonly name?: { readonly getText?: (sf: MinimalTsSourceFile) => string; readonly text?: string };
  readonly parent?: MinimalTsNode;
  readonly heritageClauses?: readonly {
    readonly token: number;
    readonly types: readonly { readonly expression: { readonly getText: (sf: MinimalTsSourceFile) => string } }[];
  }[];
  readonly moduleSpecifier?: { readonly text?: string };
  readonly importClause?: {
    readonly name?: { readonly text?: string };
    readonly namedBindings?: {
      readonly elements?: readonly { readonly name: { readonly text?: string } }[];
      readonly name?: { readonly text?: string };
    };
  };
  readonly expression?: MinimalTsNode & { readonly text?: string; readonly name?: { readonly text?: string } };
  readonly arguments?: readonly { readonly text?: string; readonly getText?: (sf: MinimalTsSourceFile) => string }[];
  readonly declarationList?: { readonly declarations: readonly MinimalTsNode[] };
  readonly exportClause?: { readonly elements?: readonly { readonly name: { readonly text?: string } }[] };
  readonly parameters?: readonly unknown[];
}

interface MinimalTsSourceFile {
  getLineAndCharacterOfPosition(pos: number): { readonly line: number; readonly character: number };
}

interface MinimalTsCompiler {
  readonly SyntaxKind: Readonly<Record<string, number>>;
  readonly ScriptTarget: { readonly ESNext: number };
  createSourceFile(fileName: string, text: string, languageVersion: number, setParentNodes?: boolean): MinimalTsNode & MinimalTsSourceFile;
  forEachChild(node: MinimalTsNode, cb: (child: MinimalTsNode) => void): void;
}

const defaultRequire = createRequire(import.meta.url);

/**
 * Optionally loads the host TypeScript compiler for fast syntactic `createSourceFile` AST extraction
 * without introducing any mandatory runtime dependency.
 */
export function tryLoadTypeScriptCompilerV1(
  loadModule: (id: string) => unknown = defaultRequire,
): MinimalTsCompiler | null {
  try {
    const loaded = loadModule("typescript") as Partial<MinimalTsCompiler> | null;
    if (
      loaded !== null &&
      typeof loaded === "object" &&
      typeof loaded.createSourceFile === "function" &&
      typeof loaded.forEachChild === "function" &&
      loaded.SyntaxKind !== undefined &&
      loaded.ScriptTarget !== undefined
    ) {
      return loaded as MinimalTsCompiler;
    }
    return null;
  } catch {
    return null;
  }
}

export function detectIntelLanguageV1(relPath: string): SupportedIntelLanguageV1 | null {
  const ext = extname(relPath).toLowerCase();
  return EXTENSION_LANGUAGE_MAP[ext] ?? null;
}

export function isTestFilePathV1(relPath: string): boolean {
  const normalized = relPath.replace(/\\/gu, "/");
  return TEST_PATH_PATTERN.test(normalized);
}

function sortByLine<T extends { readonly line: number }>(
  items: readonly T[],
  tieKey: (item: T) => string,
): readonly T[] {
  return [...items].sort((a, b) => a.line - b.line || tieKey(a).localeCompare(tieKey(b)));
}

class IntelBuilder {
  readonly symbols: SymbolNodeV1[] = [];
  readonly exportsSet = new Set<string>();
  readonly imports: ImportRecordV1[] = [];
  readonly calls: CallSiteRecordV1[] = [];
  readonly typeRelations: TypeRelationRecordV1[] = [];
  readonly envRefs: EnvRefRecordV1[] = [];
  readonly routes: ApiRouteRecordV1[] = [];
  readonly schemas: SchemaEntityRecordV1[] = [];

  addSymbol(name: string, kind: SymbolKindV1, exported: boolean, line: number, signatureHint?: string): void {
    this.symbols.push({
      name,
      kind,
      exported,
      line,
      ...(signatureHint === undefined ? {} : { signature_hint: signatureHint }),
    });
    if (exported) this.exportsSet.add(name);
  }

  build(
    relPath: string,
    language: SupportedIntelLanguageV1,
    sha256: string,
    byteSize: number,
  ): FileIndexRecordV1 {
    return {
      path: relPath,
      language,
      sha256,
      byte_size: byteSize,
      is_test: isTestFilePathV1(relPath),
      exports: [...this.exportsSet].sort(),
      symbols: sortByLine(this.symbols, (item) => item.name),
      imports: sortByLine(this.imports, (item) => item.specifier),
      calls: sortByLine(this.calls, (item) => item.callee),
      type_relations: sortByLine(this.typeRelations, (item) => item.subtype),
      env_refs: sortByLine(this.envRefs, (item) => item.name),
      routes: sortByLine(this.routes, (item) => item.path),
      schemas: sortByLine(this.schemas, (item) => item.name),
    };
  }
}

function collectTsAstIntel(
  ts: MinimalTsCompiler,
  relPath: string,
  content: string,
  acc: IntelBuilder,
): void {
  const sk = ts.SyntaxKind;
  const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.ESNext, true);
  const lineAt = (node: MinimalTsNode): number => sf.getLineAndCharacterOfPosition(node.pos).line + 1;
  const hasExportMod = (node: MinimalTsNode): boolean =>
    node.modifiers?.some((m) => m.kind === sk.ExportKeyword) ?? false;

  const walk = (node: MinimalTsNode, enclosingFn?: string): void => {
    let nextEnclosing = enclosingFn;
    if (node.kind === sk.FunctionDeclaration && node.name?.text !== undefined) {
      nextEnclosing = node.name.text;
      acc.addSymbol(
        node.name.text,
        "function",
        hasExportMod(node),
        lineAt(node),
        `arity=${node.parameters?.length ?? 0}`,
      );
    } else if (
      (node.kind === sk.ClassDeclaration ||
        node.kind === sk.InterfaceDeclaration ||
        node.kind === sk.TypeAliasDeclaration) &&
      node.name?.text !== undefined
    ) {
      let symKind: SymbolKindV1 = "type";
      if (node.kind === sk.ClassDeclaration) symKind = "class";
      else if (node.kind === sk.InterfaceDeclaration) symKind = "interface";
      acc.addSymbol(node.name.text, symKind, hasExportMod(node), lineAt(node));
      if (node.heritageClauses !== undefined) {
        for (const clause of node.heritageClauses) {
          const rel = clause.token === sk.ImplementsKeyword ? "implements" : "extends";
          for (const ty of clause.types) {
            acc.typeRelations.push({
              subtype: node.name.text,
              relation: rel,
              target: ty.expression.getText(sf),
              line: lineAt(node),
            });
          }
        }
      }
    } else if (node.kind === sk.MethodDeclaration && node.name?.text !== undefined) {
      nextEnclosing = node.name.text;
      acc.addSymbol(node.name.text, "method", false, lineAt(node), `arity=${node.parameters?.length ?? 0}`);
    } else if (node.kind === sk.VariableStatement && hasExportMod(node) && node.declarationList !== undefined) {
      for (const decl of node.declarationList.declarations) {
        if (decl.name?.text !== undefined) acc.addSymbol(decl.name.text, "const", true, lineAt(decl));
      }
    } else if (node.kind === sk.ImportDeclaration && typeof node.moduleSpecifier?.text === "string") {
      const names: string[] = [];
      const clause = node.importClause;
      if (clause?.name?.text !== undefined) names.push(clause.name.text);
      if (clause?.namedBindings?.elements !== undefined) {
        for (const el of clause.namedBindings.elements) {
          if (el.name.text !== undefined) names.push(el.name.text);
        }
      } else if (clause?.namedBindings?.name?.text !== undefined) {
        names.push(clause.namedBindings.name.text);
      }
      acc.imports.push({ specifier: node.moduleSpecifier.text, names, line: lineAt(node) });
    } else if (node.kind === sk.ExportDeclaration && typeof node.moduleSpecifier?.text === "string") {
      const names = (node.exportClause?.elements ?? [])
        .map((e) => e.name.text)
        .filter((n): n is string => n !== undefined);
      acc.imports.push({ specifier: node.moduleSpecifier.text, names, line: lineAt(node) });
      for (const n of names) acc.exportsSet.add(n);
    } else if (node.kind === sk.CallExpression && node.expression !== undefined) {
      const line = lineAt(node);
      const expr = node.expression;
      const callee =
        expr.text ??
        (expr.expression?.text !== undefined && expr.name?.text !== undefined
          ? `${expr.expression.text}.${expr.name.text}`
          : expr.name?.text);
      if (callee !== undefined) {
        acc.calls.push({
          callee,
          line,
          ...(enclosingFn === undefined ? {} : { caller: enclosingFn }),
        });
        const httpMatch = /^(?:app|router|server)\.(get|post|put|patch|delete)$/iu.exec(callee);
        const routeArg = node.arguments?.[0]?.text;
        if (httpMatch !== null && typeof routeArg === "string") {
          acc.routes.push({
            method: httpMatch[1]!.toUpperCase(),
            path: routeArg,
            line,
          });
          acc.addSymbol(`${httpMatch[1]!.toUpperCase()} ${routeArg}`, "route", false, line);
        }
        if ((callee === "it" || callee === "test") && typeof routeArg === "string") {
          acc.addSymbol(routeArg, "test", false, line);
        }
      }
    } else if (
      node.kind === sk.PropertyAccessExpression &&
      node.expression?.expression?.text === "process" &&
      node.expression.name?.text === "env" &&
      node.name?.text !== undefined
    ) {
      acc.envRefs.push({ name: node.name.text, line: lineAt(node) });
    }
    ts.forEachChild(node, (child) => walk(child, nextEnclosing));
  };

  walk(sf);
}

function collectJsTsFallbackIntel(content: string, acc: IntelBuilder): void {
  const lines = content.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const lineNum = i + 1;
    const line = lines[i]!;
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) {
      continue;
    }
    const imp = /^\s*import\s+(?:type\s+)?(?:(\w+)\s*,?\s*)?(?:\*\s+as\s+(\w+)|\{([^}]*)\})?\s*(?:from\s+)?['"]([^'"]+)['"]/u.exec(line);
    if (imp !== null) {
      const names = [
        ...(imp[1] !== undefined ? [imp[1]] : []),
        ...(imp[2] !== undefined ? [imp[2]] : []),
        ...(imp[3] !== undefined ? imp[3].split(",").map((s) => s.trim().split(/\s+as\s+/u)[0]!).filter(Boolean) : []),
      ];
      acc.imports.push({ specifier: imp[4]!, names, line: lineNum });
      continue;
    }
    const fnMatch = /^\s*(export\s+)?(?:async\s+)?function\s+(\w+)\s*\(([^)]*)\)/u.exec(line);
    if (fnMatch !== null) {
      acc.addSymbol(fnMatch[2]!, "function", fnMatch[1] !== undefined, lineNum);
    }
    const constMatch = /^\s*export\s+(?:const|let|var)\s+(\w+)/u.exec(line);
    if (constMatch !== null) {
      acc.addSymbol(constMatch[1]!, "const", true, lineNum);
    }
    const clsMatch = /^\s*(export\s+)?(class|interface|type)\s+(\w+)(?:\s+extends\s+([\w.]+))?(?:\s+implements\s+([\w.,\s]+))?/u.exec(line);
    if (clsMatch !== null) {
      const kind = clsMatch[2]! as "class" | "interface" | "type";
      acc.addSymbol(clsMatch[3]!, kind, clsMatch[1] !== undefined, lineNum);
      if (clsMatch[4] !== undefined) {
        acc.typeRelations.push({ subtype: clsMatch[3]!, relation: "extends", target: clsMatch[4], line: lineNum });
      }
      if (clsMatch[5] !== undefined) {
        for (const tgt of clsMatch[5].split(",").map((s) => s.trim()).filter(Boolean)) {
          acc.typeRelations.push({ subtype: clsMatch[3]!, relation: "implements", target: tgt, line: lineNum });
        }
      }
    }
    for (const m of line.matchAll(/\bprocess\.env\.([A-Z0-9_]+)\b/gu)) {
      acc.envRefs.push({ name: m[1]!, line: lineNum });
    }
    for (const r of line.matchAll(/\b(?:app|router|server)\.(get|post|put|patch|delete)\(\s*['"]([^'"]+)['"]/giu)) {
      acc.routes.push({ method: r[1]!.toUpperCase(), path: r[2]!, line: lineNum });
      acc.addSymbol(`${r[1]!.toUpperCase()} ${r[2]!}`, "route", false, lineNum);
    }
    for (const c of line.matchAll(/\b([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?)\s*\(/gu)) {
      const callee = c[1]!;
      if (!/^(?:if|for|while|switch|catch|function|return|typeof|import)$/u.test(callee)) {
        acc.calls.push({ callee, line: lineNum });
      }
    }
    const testMatch = /^\s*(?:it|test)\(\s*['"`]([^'"`]+)['"`]/u.exec(line);
    if (testMatch !== null) {
      acc.addSymbol(testMatch[1]!, "test", false, lineNum);
    }
  }
}

function collectPythonIntel(content: string, acc: IntelBuilder): void {
  const lines = content.split(/\r?\n/u);
  let pendingRoute: { readonly method: string; readonly path: string; readonly line: number } | undefined;
  for (let i = 0; i < lines.length; i += 1) {
    const lineNum = i + 1;
    const line = lines[i]!;
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;

    const fromImp = /^\s*from\s+([\w.]+)\s+import\s+(.+)$/u.exec(line);
    if (fromImp !== null) {
      const names = fromImp[2]!.split(",").map((s) => s.trim().split(/\s+as\s+/u)[0]!).filter(Boolean);
      acc.imports.push({ specifier: fromImp[1]!, names, line: lineNum });
      continue;
    }
    const imp = /^\s*import\s+([\w.,\s]+)$/u.exec(line);
    if (imp !== null) {
      for (const spec of imp[1]!.split(",").map((s) => s.trim().split(/\s+as\s+/u)[0]!).filter(Boolean)) {
        acc.imports.push({ specifier: spec, names: [], line: lineNum });
      }
      continue;
    }
    const dec = /^\s*@(?:app|router)\.(get|post|put|patch|delete)\(\s*['"]([^'"]+)['"]/iu.exec(line);
    if (dec !== null) {
      pendingRoute = { method: dec[1]!.toUpperCase(), path: dec[2]!, line: lineNum };
      continue;
    }
    const defMatch = /^(\s*)(?:async\s+)?def\s+(\w+)\s*\(/u.exec(line);
    if (defMatch !== null) {
      const topLevel = defMatch[1]!.length === 0;
      const fnName = defMatch[2]!;
      let pyKind: SymbolKindV1 = "method";
      if (fnName.startsWith("test_")) pyKind = "test";
      else if (topLevel) pyKind = "function";
      acc.addSymbol(fnName, pyKind, topLevel && !fnName.startsWith("_"), lineNum);
      if (pendingRoute !== undefined) {
        acc.routes.push({ ...pendingRoute, handler: fnName });
        acc.addSymbol(`${pendingRoute.method} ${pendingRoute.path}`, "route", false, pendingRoute.line);
        pendingRoute = undefined;
      }
      continue;
    }
    pendingRoute = undefined;
    const clsMatch = /^\s*class\s+(\w+)(?:\(([^)]+)\))?:/u.exec(line);
    if (clsMatch !== null) {
      acc.addSymbol(clsMatch[1]!, "class", !clsMatch[1]!.startsWith("_"), lineNum);
      if (clsMatch[2] !== undefined) {
        for (const base of clsMatch[2].split(",").map((s) => s.trim()).filter(Boolean)) {
          acc.typeRelations.push({ subtype: clsMatch[1]!, relation: "extends", target: base, line: lineNum });
        }
      }
    }
    for (const e of line.matchAll(/\bos\.(?:environ(?:\.get)?\(|environ\[|getenv\()\s*['"]([A-Z0-9_]+)['"]/gu)) {
      acc.envRefs.push({ name: e[1]!, line: lineNum });
    }
    for (const c of line.matchAll(/\b([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?)\s*\(/gu)) {
      acc.calls.push({ callee: c[1]!, line: lineNum });
    }
  }
}

function collectRustIntel(content: string, acc: IntelBuilder): void {
  const lines = content.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const lineNum = i + 1;
    const line = lines[i]!;
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("//")) continue;
    const useMatch = /^\s*(?:pub\s+)?use\s+([^;]+);/u.exec(line);
    if (useMatch !== null) {
      acc.imports.push({ specifier: useMatch[1]!.trim(), names: [], line: lineNum });
      continue;
    }
    const modMatch = /^\s*(?:pub\s+)?mod\s+(\w+)\s*;/u.exec(line);
    if (modMatch !== null) {
      acc.imports.push({ specifier: `./${modMatch[1]!}`, names: [modMatch[1]!], line: lineNum });
    }
    const fnMatch = /^\s*(pub\s+)?(?:async\s+)?fn\s+(\w+)\s*\(/u.exec(line);
    if (fnMatch !== null) {
      acc.addSymbol(fnMatch[2]!, "function", fnMatch[1] !== undefined, lineNum);
    }
    const typeMatch = /^\s*(pub\s+)?(struct|trait|enum)\s+(\w+)/u.exec(line);
    if (typeMatch !== null) {
      acc.addSymbol(typeMatch[3]!, typeMatch[2]! as "struct" | "trait" | "enum", typeMatch[1] !== undefined, lineNum);
    }
    const implMatch = /^\s*impl(?:<[^>]+>)?\s+(\w+)\s+for\s+(\w+)/u.exec(line);
    if (implMatch !== null) {
      acc.typeRelations.push({ subtype: implMatch[2]!, relation: "impl_trait", target: implMatch[1]!, line: lineNum });
    }
    for (const e of line.matchAll(/\bstd::env::var\(\s*"([A-Z0-9_]+)"\s*\)/gu)) {
      acc.envRefs.push({ name: e[1]!, line: lineNum });
    }
    for (const c of line.matchAll(/\b([a-zA-Z_]\w*(?:::[a-zA-Z_]\w*)?)\s*\(/gu)) {
      if (!/^(?:fn|if|for|while|match|return)$/u.test(c[1]!)) acc.calls.push({ callee: c[1]!, line: lineNum });
    }
  }
}

function collectGoIntel(content: string, acc: IntelBuilder): void {
  const lines = content.split(/\r?\n/u);
  let inImportBlock = false;
  for (let i = 0; i < lines.length; i += 1) {
    const lineNum = i + 1;
    const line = lines[i]!;
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("//")) continue;
    if (/^import\s*\($/u.test(trimmed)) {
      inImportBlock = true;
      continue;
    }
    if (inImportBlock) {
      if (trimmed === ")") {
        inImportBlock = false;
      } else {
        const quoted = /"([^"]+)"/u.exec(trimmed);
        if (quoted !== null) acc.imports.push({ specifier: quoted[1]!, names: [], line: lineNum });
      }
      continue;
    }
    const singleImp = /^import\s+"([^"]+)"/u.exec(trimmed);
    if (singleImp !== null) {
      acc.imports.push({ specifier: singleImp[1]!, names: [], line: lineNum });
      continue;
    }
    const fnMatch = /^func\s+(?:\([^)]+\)\s+)?(\w+)\s*\(/u.exec(trimmed);
    if (fnMatch !== null) {
      const name = fnMatch[1]!;
      const exported = /^[A-Z]/u.test(name);
      acc.addSymbol(name, name.startsWith("Test") ? "test" : "function", exported, lineNum);
    }
    const typeMatch = /^type\s+(\w+)\s+(struct|interface)\b/u.exec(trimmed);
    if (typeMatch !== null) {
      acc.addSymbol(typeMatch[1]!, typeMatch[2]! as "struct" | "interface", /^[A-Z]/u.test(typeMatch[1]!), lineNum);
    }
    for (const e of line.matchAll(/\bos\.Getenv\(\s*"([A-Z0-9_]+)"\s*\)/gu)) {
      acc.envRefs.push({ name: e[1]!, line: lineNum });
    }
    for (const c of line.matchAll(/\b([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?)\s*\(/gu)) {
      if (!/^(?:func|if|for|switch|select|return)$/u.test(c[1]!)) acc.calls.push({ callee: c[1]!, line: lineNum });
    }
  }
}

function collectJavaIntel(content: string, acc: IntelBuilder): void {
  const lines = content.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const lineNum = i + 1;
    const line = lines[i]!;
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("//")) continue;
    const imp = /^\s*import\s+([\w.*]+);/u.exec(line);
    if (imp !== null) {
      acc.imports.push({ specifier: imp[1]!, names: [], line: lineNum });
      continue;
    }
    const cls = /^\s*(public\s+)?(class|interface)\s+(\w+)(?:\s+extends\s+([\w.]+))?(?:\s+implements\s+([\w.,\s]+))?/u.exec(line);
    if (cls !== null) {
      acc.addSymbol(cls[3]!, cls[2]! as "class" | "interface", cls[1] !== undefined, lineNum);
      if (cls[4] !== undefined) acc.typeRelations.push({ subtype: cls[3]!, relation: "extends", target: cls[4], line: lineNum });
      if (cls[5] !== undefined) {
        for (const tgt of cls[5].split(",").map((s) => s.trim()).filter(Boolean)) {
          acc.typeRelations.push({ subtype: cls[3]!, relation: "implements", target: tgt, line: lineNum });
        }
      }
    }
    const route = /@(Get|Post|Put|Delete|Patch)Mapping\(\s*"([^"]+)"/iu.exec(line);
    if (route !== null) {
      acc.routes.push({ method: route[1]!.toUpperCase(), path: route[2]!, line: lineNum });
      acc.addSymbol(`${route[1]!.toUpperCase()} ${route[2]!}`, "route", false, lineNum);
    }
  }
}

function collectStructuredIntel(
  language: "sql" | "yaml" | "json",
  content: string,
  acc: IntelBuilder,
): void {
  if (language === "sql") {
    const lines = content.split(/\r?\n/u);
    for (let i = 0; i < lines.length; i += 1) {
      for (const stmt of lines[i]!.split(";")) {
        const m = /^\s*(CREATE\s+TABLE|ALTER\s+TABLE|DROP\s+TABLE|CREATE\s+(?:UNIQUE\s+)?INDEX)\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?([A-Za-z0-9_."`]+)/iu.exec(stmt);
        if (m !== null) {
          const kw = m[1]!.toLowerCase().replace(/\s+/gu, "_").replace("unique_", "");
          const name = m[2]!.replace(/["`]/gu, "");
          acc.schemas.push({ name, operation: kw as SchemaEntityRecordV1["operation"], line: i + 1 });
          acc.addSymbol(name, "table", true, i + 1);
        }
      }
    }
    return;
  }
  if (language === "yaml") {
    const lines = content.split(/\r?\n/u);
    let inPaths = false;
    for (let i = 0; i < lines.length; i += 1) {
      const lineNum = i + 1;
      const line = lines[i]!;
      const k8s = /^kind:\s*([A-Za-z0-9_-]+)/u.exec(line.trim());
      if (k8s !== null) acc.schemas.push({ name: k8s[1]!, operation: "k8s_kind", line: lineNum });
      if (/^paths:\s*$/u.test(line)) {
        inPaths = true;
        continue;
      }
      if (inPaths) {
        if (/^\S/u.test(line)) inPaths = false;
        const p = /^\s{2}(\/[^:\s]+):/u.exec(line);
        if (p !== null) acc.schemas.push({ name: p[1]!, operation: "openapi_path", line: lineNum });
      }
      for (const e of line.matchAll(/\$\{\{\s*env\.([A-Z0-9_]+)\s*\}\}/gu)) {
        acc.envRefs.push({ name: e[1]!, line: lineNum });
      }
    }
    return;
  }
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      for (const key of Object.keys(parsed)) {
        acc.addSymbol(key, "config_key", false, 1);
      }
    }
  } catch {
    // Malformed JSON contributes zero keys safely.
  }
}

/**
 * Extracts symbols, imports, calls, type inheritance, env bindings, API routes, and SQL/YAML
 * schema declarations cleanly in memory.
 */
export function parseFileIntelV1(
  relPath: string,
  content: string,
  options: ParseFileIntelOptionsV1 = {},
): FileIndexRecordV1 | null {
  const normalizedPath = relPath.replace(/\\/gu, "/");
  const language = detectIntelLanguageV1(normalizedPath);
  if (language === null) return null;

  const sha256 = sha256HexV1(content);
  const byteSize = Buffer.byteLength(content, "utf8");
  const acc = new IntelBuilder();

  if (language === "typescript" || language === "javascript") {
    const ts = options.useTsAst === false ? null : tryLoadTypeScriptCompilerV1(options.loadModule);
    if (ts !== null) {
      collectTsAstIntel(ts, normalizedPath, content, acc);
    } else {
      collectJsTsFallbackIntel(content, acc);
    }
  } else if (language === "python") {
    collectPythonIntel(content, acc);
  } else if (language === "rust") {
    collectRustIntel(content, acc);
  } else if (language === "go") {
    collectGoIntel(content, acc);
  } else if (language === "java") {
    collectJavaIntel(content, acc);
  } else {
    collectStructuredIntel(language, content, acc);
  }

  return acc.build(normalizedPath, language, sha256, byteSize);
}
