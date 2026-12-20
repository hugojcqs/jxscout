import fs from "fs";
import { ParseResult, parseSync } from "oxc-parser";
import { ancestors as traverse } from "./walker";
import { classifyFileName } from "./classifier";
import { AnalyzerParams, AnalyzerMatch } from "./types";
import { regexAnalyzerBuilder } from "./tree-analyzers/regex-pattern";
import { graphqlAnalyzerBuilder } from "./tree-analyzers/graphql";
import { secretsAnalyzerBuilder } from "./tree-analyzers/secrets";
import { addEventListenerAnalyzerBuilder } from "./tree-analyzers/add-event-listener";
import { cookieAnalyzerBuilder } from "./tree-analyzers/cookie";
import { documentDomainAnalyzerBuilder } from "./tree-analyzers/document-domain";
import { evalAnalyzerBuilder } from "./tree-analyzers/eval";
import { fetchOptionsAnalyzerBuilder } from "./tree-analyzers/fetch-options";
import { fetchAnalyzerBuilder } from "./tree-analyzers/fetch";
import { hostnameAnalyzerBuilder } from "./tree-analyzers/hostname";
import { innerHtmlAnalyzerBuilder } from "./tree-analyzers/inner-html";
import { localStorageAnalyzerBuilder } from "./tree-analyzers/local-storage";
import { locationAnalyzerBuilder } from "./tree-analyzers/location";
import { onhashchangeAnalyzerBuilder } from "./tree-analyzers/onhashchange";
import { onmessageAnalyzerBuilder } from "./tree-analyzers/onmessage";
import { postmessageAnalyzerBuilder } from "./tree-analyzers/postmessage";
import { regexMatchAnalyzerBuilder } from "./tree-analyzers/regex-match";
import { sessionStorageAnalyzerBuilder } from "./tree-analyzers/session-storage";
import { urlSearchParamsAnalyzerBuilder } from "./tree-analyzers/url-search-params";
import { robustPathsAnalyzerBuilder } from "./tree-analyzers/robust-paths";
import { windowNameAnalyzerBuilder } from "./tree-analyzers/window-name";
import { windowOpenAnalyzerBuilder } from "./tree-analyzers/window-open";
import { dangerousHtmlAnalyzerBuilder } from "./tree-analyzers/react-dangerously-set-inner-html";
import { httpMethodsAnalyzerBuilder } from "./tree-analyzers/http-methods";
import { dependencyConfusionAnalyzerBuilder } from "./tree-analyzers/dependency-confusion";
import {
  sensitiveAssignmentAnalyzerBuilder,
  configObjectAnalyzerBuilder,
  envFallbackAnalyzerBuilder,
  authHeaderAnalyzerBuilder,
} from "./tree-analyzers/sensitive-data";
import { originReadAnalyzerBuilder } from "./tree-analyzers/origin-reader";
import { debugFlagsAnalyzerBuilder } from "./tree-analyzers/debug-flags";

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

  const langs = /\.[mc]?tsx?$/.test(filePath)
    ? (["ts", "tsx"] as const)
    : (["jsx", "tsx"] as const);

  let best: ParseResult | undefined;
  for (const lang of langs) {
    for (const sourceType of ["module", "script"] as const) {
      const parsed = parseSync(filePath, fileContent, {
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
    errors: best!.errors,
  };
}

export type AnalyzerType =
  | "emails"
  | "postmessage"
  | "message-listener"
  | "regex-match"
  | "hash-change"
  | "regex"
  | "dom-xss"
  | "graphql"
  | "urls"
  | "jquery-dom-xss"
  | "open-redirection"
  | "cookie-manipulation"
  | "javascript-injection"
  | "document-domain-manipulation"
  | "websocket-url-poisoning"
  | "link-manipulation"
  | "ajax-request-header-manipulation"
  | "local-file-path-manipulation"
  | "html5-storage-manipulation"
  | "xpath-injection"
  | "dom-data-manipulation"
  | "common-sources"
  | "secrets"
  | "pii"
  | "extensions"
  | "add-event-listener"
  | "cookie"
  | "document-domain"
  | "eval"
  | "fetch-options"
  | "fetch"
  | "hostname"
  | "inner-html"
  | "local-storage"
  | "session-storage"
  | "location"
  | "onhashchange"
  | "onmessage"
  | "regex-pattern"
  | "url-search-params"
  | "paths"
  | "robust-paths"
  | "window-name"
  | "window-open"
  | "dangerous-html"
  | "http-methods"
  | "dependency-confusion"
  | "sensitive-assignment"
  | "config-object"
  | "env-fallback"
  | "auth-header"
  | "origin-read"
  | "debug-flags";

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
    const offset = args.errors[0].labels[0]?.start ?? 0;
    const before = args.source.slice(0, offset).split("\n");
    const position = {
      line: before.length,
      column: before[before.length - 1].length,
      offset,
    };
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

  // Every match carries the file's vendor/app/inline classification so
  // consumers (VSCode tree, MCP, agents) can filter first-party code
  // vs third-party bundles without re-reading the file name.
  const fileCategory = classifyFileName(filePath);

  const createAnalyzer = <T extends { [key: string]: any }>(
    type: AnalyzerType,
    builder: (args: AnalyzerParams, results: AnalyzerMatch[]) => T
  ): T | null => {
    if (analyzersToRun && !analyzersToRun.includes(type)) {
      return null;
    }
    return builder(args, results);
  };

  const postMessageAnalyzer = createAnalyzer(
    "postmessage",
    postmessageAnalyzerBuilder
  );
  const regexAnalyzer = createAnalyzer("regex", regexAnalyzerBuilder);
  const graphqlAnalyzer = createAnalyzer("graphql", graphqlAnalyzerBuilder);
  const secretsAnalyzer = createAnalyzer("secrets", secretsAnalyzerBuilder);
  const addEventListenerAnalyzer = createAnalyzer(
    "add-event-listener",
    addEventListenerAnalyzerBuilder
  );
  const cookieAnalyzer = createAnalyzer("cookie", cookieAnalyzerBuilder);
  const documentDomainAnalyzer = createAnalyzer(
    "document-domain",
    documentDomainAnalyzerBuilder
  );
  const evalAnalyzer = createAnalyzer("eval", evalAnalyzerBuilder);
  const fetchOptionsAnalyzer = createAnalyzer(
    "fetch-options",
    fetchOptionsAnalyzerBuilder
  );
  const fetchAnalyzer = createAnalyzer("fetch", fetchAnalyzerBuilder);
  const hostnameAnalyzer = createAnalyzer("hostname", hostnameAnalyzerBuilder);
  const innerHtmlAnalyzer = createAnalyzer(
    "inner-html",
    innerHtmlAnalyzerBuilder
  );
  const localStorageAnalyzer = createAnalyzer(
    "local-storage",
    localStorageAnalyzerBuilder
  );
  const sessionStorageAnalyzer = createAnalyzer(
    "session-storage",
    sessionStorageAnalyzerBuilder
  );
  const locationAnalyzer = createAnalyzer("location", locationAnalyzerBuilder);
  const onhashchangeAnalyzer = createAnalyzer(
    "onhashchange",
    onhashchangeAnalyzerBuilder
  );
  const onmessageAnalyzer = createAnalyzer(
    "onmessage",
    onmessageAnalyzerBuilder
  );
  const regexMatchAnalyzer = createAnalyzer(
    "regex-match",
    regexMatchAnalyzerBuilder
  );

  const urlSearchParamsAnalyzer = createAnalyzer(
    "url-search-params",
    urlSearchParamsAnalyzerBuilder
  );
  const robustPathsAnalyzer = createAnalyzer(
    "robust-paths",
    robustPathsAnalyzerBuilder
  );
  const windowNameAnalyzer = createAnalyzer(
    "window-name",
    windowNameAnalyzerBuilder
  );
  const windowOpenAnalyzer = createAnalyzer(
    "window-open",
    windowOpenAnalyzerBuilder
  );
  const dangerousHtmlAnalyzer = createAnalyzer(
    "dangerous-html",
    dangerousHtmlAnalyzerBuilder
  );
  const httpMethodsAnalyzer = createAnalyzer(
    "http-methods",
    httpMethodsAnalyzerBuilder
  );
  const dependencyConfusionAnalyzer = createAnalyzer(
    "dependency-confusion",
    dependencyConfusionAnalyzerBuilder
  );
  const sensitiveAssignmentAnalyzer = createAnalyzer(
    "sensitive-assignment",
    sensitiveAssignmentAnalyzerBuilder
  );
  const configObjectAnalyzer = createAnalyzer(
    "config-object",
    configObjectAnalyzerBuilder
  );
  const envFallbackAnalyzer = createAnalyzer(
    "env-fallback",
    envFallbackAnalyzerBuilder
  );
  const authHeaderAnalyzer = createAnalyzer(
    "auth-header",
    authHeaderAnalyzerBuilder
  );
  const originReadAnalyzer = createAnalyzer(
    "origin-read",
    originReadAnalyzerBuilder
  );
  const debugFlagsAnalyzer = createAnalyzer(
    "debug-flags",
    debugFlagsAnalyzerBuilder
  );

  traverse(args.source, args.ast, {
    Literal(node, ancestors) {
      regexAnalyzer?.Literal?.(node, ancestors);
      graphqlAnalyzer?.Literal?.(node, ancestors);
      secretsAnalyzer?.Literal?.(node, ancestors);
      hostnameAnalyzer?.Literal?.(node, ancestors);
      robustPathsAnalyzer?.Literal?.(node, ancestors);
    },
    NewExpression(node, ancestors) {
      regexAnalyzer?.NewExpression?.(node, ancestors);
      urlSearchParamsAnalyzer?.NewExpression?.(node, ancestors);
    },
    TemplateLiteral(node, ancestors) {
      robustPathsAnalyzer?.TemplateLiteral?.(node, ancestors);
      graphqlAnalyzer?.TemplateLiteral?.(node, ancestors);
    },
    CallExpression(node, ancestors) {
      postMessageAnalyzer?.CallExpression?.(node, ancestors);
      addEventListenerAnalyzer?.CallExpression?.(node, ancestors);
      cookieAnalyzer?.CallExpression?.(node, ancestors);
      documentDomainAnalyzer?.CallExpression?.(node, ancestors);
      evalAnalyzer?.CallExpression?.(node, ancestors);
      fetchOptionsAnalyzer?.CallExpression?.(node, ancestors);
      fetchAnalyzer?.CallExpression?.(node, ancestors);
      hostnameAnalyzer?.CallExpression?.(node, ancestors);
      innerHtmlAnalyzer?.CallExpression?.(node, ancestors);
      localStorageAnalyzer?.CallExpression?.(node, ancestors);
      sessionStorageAnalyzer?.CallExpression?.(node, ancestors);
      locationAnalyzer?.CallExpression?.(node, ancestors);
      onhashchangeAnalyzer?.CallExpression?.(node, ancestors);
      onmessageAnalyzer?.CallExpression?.(node, ancestors);
      regexMatchAnalyzer?.CallExpression?.(node, ancestors);
      windowOpenAnalyzer?.CallExpression?.(node, ancestors);
      robustPathsAnalyzer?.CallExpression?.(node, ancestors);
      httpMethodsAnalyzer?.CallExpression?.(node, ancestors);
      dependencyConfusionAnalyzer?.CallExpression?.(node, ancestors);
    },
    AssignmentExpression(node, ancestors) {
      postMessageAnalyzer?.AssignmentExpression?.(node, ancestors);
      addEventListenerAnalyzer?.AssignmentExpression?.(node, ancestors);
      cookieAnalyzer?.AssignmentExpression?.(node, ancestors);
      documentDomainAnalyzer?.AssignmentExpression?.(node, ancestors);
      fetchOptionsAnalyzer?.AssignmentExpression?.(node, ancestors);
      fetchAnalyzer?.AssignmentExpression?.(node, ancestors);
      hostnameAnalyzer?.AssignmentExpression?.(node, ancestors);
      innerHtmlAnalyzer?.AssignmentExpression?.(node, ancestors);
      localStorageAnalyzer?.AssignmentExpression?.(node, ancestors);
      sessionStorageAnalyzer?.AssignmentExpression?.(node, ancestors);
      locationAnalyzer?.AssignmentExpression?.(node, ancestors);
      onhashchangeAnalyzer?.AssignmentExpression?.(node, ancestors);
      onmessageAnalyzer?.AssignmentExpression?.(node, ancestors);
      windowNameAnalyzer?.AssignmentExpression?.(node, ancestors);
    },
    MemberExpression(node, ancestors) {
      postMessageAnalyzer?.MemberExpression?.(node, ancestors);
      addEventListenerAnalyzer?.MemberExpression?.(node, ancestors);
      cookieAnalyzer?.MemberExpression?.(node, ancestors);
      documentDomainAnalyzer?.MemberExpression?.(node, ancestors);
      fetchOptionsAnalyzer?.MemberExpression?.(node, ancestors);
      fetchAnalyzer?.MemberExpression?.(node, ancestors);
      hostnameAnalyzer?.MemberExpression?.(node, ancestors);
      innerHtmlAnalyzer?.MemberExpression?.(node, ancestors);
      localStorageAnalyzer?.MemberExpression?.(node, ancestors);
      sessionStorageAnalyzer?.MemberExpression?.(node, ancestors);
      locationAnalyzer?.MemberExpression?.(node, ancestors);
      windowNameAnalyzer?.MemberExpression?.(node, ancestors);
      originReadAnalyzer?.MemberExpression?.(node, ancestors);
    },
    Identifier(node, ancestors) {
      debugFlagsAnalyzer?.Identifier?.(node, ancestors);
    },
    VariableDeclarator(node, ancestors) {
      documentDomainAnalyzer?.VariableDeclarator?.(node, ancestors);
      sensitiveAssignmentAnalyzer?.VariableDeclarator?.(node, ancestors);
      envFallbackAnalyzer?.VariableDeclarator?.(node, ancestors);
    },
    ObjectExpression(node, ancestors) {
      fetchOptionsAnalyzer?.ObjectExpression?.(node, ancestors);
      dangerousHtmlAnalyzer?.ObjectExpression?.(node, ancestors);
    },
    Property(node, ancestors) {
      configObjectAnalyzer?.Property?.(node, ancestors);
      authHeaderAnalyzer?.Property?.(node, ancestors);
      debugFlagsAnalyzer?.Property?.(node, ancestors);
    },
    LogicalExpression(node, ancestors) {
      envFallbackAnalyzer?.LogicalExpression?.(node, ancestors);
    },
    JSXElement(node, ancestors) {
      dangerousHtmlAnalyzer?.JSXElement?.(node, ancestors);
    },
    BinaryExpression(node, ancestors) {
      robustPathsAnalyzer?.BinaryExpression?.(node, ancestors);
    },
    ImportDeclaration(node, ancestors) {
      dependencyConfusionAnalyzer?.ImportDeclaration?.(node, ancestors);
    },
  });

  for (const match of results) {
    match.tags[`file-category-${fileCategory}`] = true;
  }

  return results;
}
