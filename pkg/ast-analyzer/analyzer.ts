import fs from "fs";
import { ParseResult, parseSync } from "oxc-parser";
import { ancestors as traverse, positions, Visitor } from "./walker";
import { classifyFileName } from "./classifier";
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

  let best: ParseResult | undefined;
  for (const lang of langs) {
    for (const sourceType of ["module", "script"] as const) {
      const parsed = parseSync(filePath, code, {
        sourceType,
        astType: "ts",
        lang,
      });
      if (!best || parsed.errors.length < best.errors.length) {
        best = parsed;
      }
      if (parsed.errors.length === 0) {
        break;
      }
    }
    if (best?.errors.length === 0) {
      break;
    }
  }

  return {
    ast: best!.program,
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
      tags: {},
      extra: { errors: args.errors.length },
    });
  }

  // Every node goes to each analyzer that asked for its type.
  const visitors: Record<string, (node: any, ancestors: any[]) => void> = {};
  for (const [type, build] of Object.entries(ANALYZERS)) {
    if (analyzersToRun && !analyzersToRun.includes(type as AnalyzerType)) {
      continue;
    }
    for (const [node, visit] of Object.entries(build(args, results))) {
      const before = visitors[node];
      visitors[node] = before
        ? (n, ancestors) => {
            before(n, ancestors);
            visit(n, ancestors);
          }
        : visit;
    }
  }
  traverse(args.source, args.ast, visitors as Visitor, args.position);

  if (isComponent(filePath) && (!analyzersToRun || analyzersToRun.includes("sink"))) {
    results.push(...templateSinks(filePath, args.source, args.position));
  }

  // Every match carries the file's vendor/app/inline classification, so a
  // reader can leave third-party bundles out without reading the file name.
  const fileCategory = classifyFileName(filePath);
  for (const match of results) {
    match.tags[`file-category-${fileCategory}`] = true;
  }

  return results;
}
