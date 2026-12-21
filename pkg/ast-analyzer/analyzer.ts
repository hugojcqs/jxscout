import fs from "fs";
import { ParseResult } from "oxc-parser";
// @ts-expect-error the binding has no types of its own
import bindings from "oxc-parser/bindings.js";
import { ancestors as traverse, positions, Visitor } from "./walker";
import { classifyFileName, classifyModule } from "./classifier";
import { isComponent, scriptOf, templateSinks } from "./sfc";
import { AnalyzerParams, AnalyzerMatch } from "./types";
import { regexAnalyzerBuilder } from "./tree-analyzers/regex-pattern";
import { graphqlAnalyzerBuilder } from "./tree-analyzers/graphql";
import { secretsAnalyzerBuilder } from "./tree-analyzers/secrets";
import { addEventListenerAnalyzerBuilder } from "./tree-analyzers/add-event-listener";
import { hostnameAnalyzerBuilder } from "./tree-analyzers/hostname";
import { onhashchangeAnalyzerBuilder } from "./tree-analyzers/onhashchange";
import { postmessageAnalyzerBuilder } from "./tree-analyzers/postmessage";
import { regexMatchAnalyzerBuilder } from "./tree-analyzers/regex-match";
import { robustPathsAnalyzerBuilder } from "./tree-analyzers/robust-paths";
import { dependencyConfusionAnalyzerBuilder } from "./tree-analyzers/dependency-confusion";
import {
  sensitiveAssignmentAnalyzerBuilder,
  configObjectAnalyzerBuilder,
  envFallbackAnalyzerBuilder,
  authHeaderAnalyzerBuilder,
} from "./tree-analyzers/sensitive-data";
import { debugFlagsAnalyzerBuilder } from "./tree-analyzers/debug-flags";
import { sourceAnalyzerBuilder } from "./tree-analyzers/sources";
import { sinkAnalyzerBuilder } from "./tree-analyzers/sinks";
import { messageListenerAnalyzerBuilder } from "./tree-analyzers/listeners";
import { requestAnalyzerBuilder } from "./tree-analyzers/requests";
import { routeAnalyzerBuilder } from "./tree-analyzers/routes";
import { accessCheckAnalyzerBuilder } from "./tree-analyzers/access-checks";
import { cspAnalyzerBuilder } from "./tree-analyzers/csp";
import { moduleAnalyzerBuilder, placeInModules } from "./tree-analyzers/modules";

/**
 * Parses a file as what it most likely is, then as the rest. The parser does
 * not throw on a syntax error, it returns a partial tree: JavaScript read as
 * TypeScript loses `a < b > (c)`, and a script read as a module loses `with`
 * and `await` used as a name. The first parse without an error wins; with
 * none, the one with the fewest, and `errors` says the tree is partial.
 */
export function parseFile(
  filePath: string
): AnalyzerParams & { errors: ParseResult["errors"] } {
  const fileContent = fs.readFileSync(filePath, "utf-8");
  const component = isComponent(filePath) ? scriptOf(fileContent) : undefined;
  const code = component?.code ?? fileContent;

  const langs =
    component?.typescript || /\.[mc]?tsx?$/.test(filePath)
      ? (["ts", "tsx"] as const)
      : (["jsx", "tsx"] as const);

  // The binding is called without the package's wrapper, which reads the tree
  // through a callback on every key to give regular expression and BigInt
  // literals a `value` nothing here reads: on a large bundle that is four
  // times the time of the plain read and twice the memory.
  let best: { program: string; errors: ParseResult["errors"] } | undefined;
  for (const lang of langs) {
    for (const sourceType of ["module", "script"] as const) {
      const parsed = bindings.parseSync(filePath, code, {
        sourceType,
        // The TypeScript tree carries type fields on every node: a third more memory on a large bundle, for nothing in JavaScript.
        astType: lang === "jsx" ? "js" : "ts",
        lang,
      });
      const errors: ParseResult["errors"] = parsed.errors;
      if (!best || errors.length < best.errors.length) {
        best = { program: parsed.program, errors };
      }
      if (errors.length === 0) {
        break;
      }
    }
    if (best?.errors.length === 0) {
      break;
    }
  }

  return {
    ast: JSON.parse(best!.program),
    source: fileContent,
    filePath,
    position: positions(fileContent),
    errors: best!.errors,
  };
}

const ANALYZERS = {
  postmessage: postmessageAnalyzerBuilder,
  "message-listener": messageListenerAnalyzerBuilder,
  source: sourceAnalyzerBuilder,
  sink: sinkAnalyzerBuilder,
  request: requestAnalyzerBuilder,
  route: routeAnalyzerBuilder,
  "access-check": accessCheckAnalyzerBuilder,
  csp: cspAnalyzerBuilder,
  module: moduleAnalyzerBuilder,
  "robust-paths": robustPathsAnalyzerBuilder,
  regex: regexAnalyzerBuilder,
  graphql: graphqlAnalyzerBuilder,
  secrets: secretsAnalyzerBuilder,
  "add-event-listener": addEventListenerAnalyzerBuilder,
  hostname: hostnameAnalyzerBuilder,
  onhashchange: onhashchangeAnalyzerBuilder,
  "regex-match": regexMatchAnalyzerBuilder,
  "dependency-confusion": dependencyConfusionAnalyzerBuilder,
  "sensitive-assignment": sensitiveAssignmentAnalyzerBuilder,
  "config-object": configObjectAnalyzerBuilder,
  "env-fallback": envFallbackAnalyzerBuilder,
  "auth-header": authHeaderAnalyzerBuilder,
  "debug-flags": debugFlagsAnalyzerBuilder,
} satisfies Record<
  string,
  (args: AnalyzerParams, results: AnalyzerMatch[]) => Visitor
>;

export type AnalyzerType = keyof typeof ANALYZERS;

/**
 * One visitor for several analyzers: every node goes to each that asked for
 * its type. One that throws on a file must not cost the file the others'
 * matches: it stops there, and the file says so.
 */
export function together(
  analyzers: Record<string, Visitor>,
  args: AnalyzerParams,
  results: AnalyzerMatch[]
): Visitor {
  const visitors: Record<string, (node: any, ancestors: any[]) => void> = {};
  for (const [type, visitor] of Object.entries(analyzers)) {
    let failed = false;
    for (const [node, visit] of Object.entries(visitor)) {
      const before = visitors[node];
      visitors[node] = (n, ancestors) => {
        before?.(n, ancestors);
        if (failed) {
          return;
        }
        try {
          (visit as (node: any, ancestors: any[]) => void)(n, ancestors);
        } catch (error) {
          failed = true;
          results.push({
            filePath: args.filePath,
            analyzerName: "analyzer-error",
            value: `${type}: ${error instanceof Error ? error.message : String(error)}`,
            start: args.position(n.start),
            end: args.position(n.start),
            tags: {},
            extra: { analyzer: type },
          });
        }
      };
    }
  }
  return visitors as Visitor;
}

export function analyzeFile(
  filePath: string,
  analyzersToRun?: AnalyzerType[]
): AnalyzerMatch[] {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Error: File not found: ${filePath}`);
  }

  const results: AnalyzerMatch[] = [];
  const args = parseFile(filePath);

  // A file that did not parse cleanly has matches missing: said as a match, so a reader of the matches sees it.
  if (args.errors.length > 0) {
    const position = args.position(args.errors[0].labels[0]?.start ?? 0);
    results.push({
      filePath,
      analyzerName: "parse-error",
      value: args.errors[0].message,
      start: position,
      end: position,
      // Control bytes are no source text: a body saved still compressed, or another format.
      tags: /[\x00-\x08\x0e-\x1f]/.test(args.source.slice(0, 1024)) ? { binary: true } : {},
      extra: { errors: args.errors.length },
    });
  }

  const built: Record<string, Visitor> = {};
  for (const [type, build] of Object.entries(ANALYZERS)) {
    if (!analyzersToRun || analyzersToRun.includes(type as AnalyzerType)) {
      built[type] = build(args, results);
    }
  }
  traverse(args.ast, together(built, args, results));

  if (isComponent(filePath) && (!analyzersToRun || analyzersToRun.includes("sink"))) {
    results.push(...templateSinks(filePath, args.source, args.position));
  }

  // The Go module writes this line above a file it had webcrack decode, and reads the tag to do it once.
  const decoded = args.source.startsWith("// jxscout: decoded by webcrack");
  const obfuscation = obfuscationOf(args.source) ?? (decoded ? { kind: "string-array", count: 0 } : null);
  if (obfuscation) {
    // Few matches in such a file say little: its names and strings are hidden from every analyzer.
    const top = args.position(0);
    results.push({
      filePath,
      analyzerName: "obfuscation",
      value: obfuscation.kind,
      start: top,
      end: top,
      tags: { obfuscated: true, ...(decoded && { deobfuscated: true }) },
      extra: obfuscation,
    });
  }

  placeInModules(results);

  // Every match carries the file's vendor/app/inline classification, so a
  // reader can leave third-party bundles out without reading the file name.
  // A module the bundler left its path on says it better than the file does.
  const fileCategory = classifyFileName(filePath, args.source);
  for (const match of results) {
    const module = match.analyzerName === "module" ? match.value : match.extra?.module;
    match.tags[`file-category-${(module && classifyModule(module)) || fileCategory}`] = true;
    if (CLOUD_STORAGE.test(match.value)) {
      match.tags["cloud-storage"] = true;
    }
    if (INTERNAL_HOST.test(match.value)) {
      match.tags["internal-host"] = true;
    }
    // A whole handler or a whole bundle is no value to read in a list: the line says where the rest is.
    if (match.value.length > MAX_VALUE) {
      match.value = `${match.value.slice(0, MAX_VALUE)}…`;
    }
  }

  return results;
}

const MAX_VALUE = 400;

// A bucket or a store a page reads from or writes to, by its host.
const CLOUD_STORAGE =
  /\b[\w.-]+\.s3[.-][\w.-]*amazonaws\.com|\bs3:\/\/[\w.-]+|\bstorage\.googleapis\.com\/[\w.-]+|\b[\w-]+\.storage\.googleapis\.com|\bgs:\/\/[\w.-]+|\b[\w-]+\.blob\.core\.windows\.net|\b[\w-]+\.firebaseio\.com|\b[\w-]+\.firebasestorage\.app|\bfirebasestorage\.googleapis\.com|\b[\w-]+\.digitaloceanspaces\.com|\b[\w-]+\.r2\.cloudflarestorage\.com/i;
// An address or a name that only resolves inside somebody's network.
const INTERNAL_HOST =
  /\/\/(10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|169\.254\.\d+\.\d+|localhost|127\.0\.0\.1|[\w.-]+\.(internal|local|corp|lan|intranet))(?=[:/"'`]|$)/i;

/** How a file hides its code, when it does. */
const obfuscationOf = (source: string): { kind: string; count: number } | null => {
  const count = (pattern: RegExp) => source.match(pattern)?.length ?? 0;
  const hexNames = count(/\b_0x[0-9a-f]{4,}\b/g);
  if (hexNames >= 20) {
    return { kind: "string-array", count: hexNames };
  }
  const packed = count(/eval\(function\(p,\s*a,\s*c,\s*k,\s*e,\s*[dr]\)/g);
  if (packed > 0) {
    return { kind: "packer", count: packed };
  }
  const jsfuck = count(/[[\]()!+]{200,}/g);
  if (jsfuck > 0) {
    return { kind: "jsfuck", count: jsfuck };
  }
  // Printable ASCII alone: a minifier writes `\xe5` for a letter outside it, in any translation file.
  const escapes = count(/\\x[2-7][0-9a-f]/gi);
  return escapes >= 300 && escapes * 40 > source.length
    ? { kind: "escaped-strings", count: escapes }
    : null;
};
