import { AnalyzerMatch, AnalyzerParams } from "../types";
import { Visitor } from "../walker";
import { N, bare, chain, constantOf, propertyName, stringOf, unwrap } from "../scope";

export const SOURCE_ANALYZER_NAME = "source";

/** Where a page reads something its visitor, or another page, chooses. */
export interface Source {
  name: string;
  kind: string;
}

// Read by name, with window., self. and the like taken off.
const MEMBERS: [RegExp, string][] = [
  [/^(document\.)?location$/, "url"],
  // A router's location object reads the same as the window's.
  [/(^|\.)location\.(href|hash|search|pathname)$/, "url"],
  [/^document\.(URL|documentURI|baseURI)$/, "url"],
  [/^document\.referrer$/, "referrer"],
  [/^document\.cookie$/, "cookie"],
  [/^history\.state$/, "history"],
  [/^opener$/, "opener"],
  [/^(localStorage|sessionStorage)\.(?!(getItem|setItem|removeItem|clear|key|length)$)[^.]+$/, "storage"],
  // Vue Router, Next.js, AngularJS.
  [/(^|\.)\$?route\.(query|params|hash|fullPath)$/, "route"],
  [/(^|\.)router\.(query|asPath)$/, "route"],
  [/(^|\.)use(Router|Route)\(\)\.(query|params|asPath|hash|fullPath)$/, "route"],
  [/(^|\.)\$(routeParams|stateParams)$/, "route"],
];

// Read whatever holds them: a URL's parameters, Angular's ActivatedRoute.
const PROPERTIES = /^(searchParams|queryParams|queryParamMap|paramMap)$/;

const CALLS: [RegExp, string][] = [
  [/^(localStorage|sessionStorage)\.getItem$/, "storage"],
  [/(^|\.)\$location\.(search|hash|url|path|absUrl)$/, "route"],
  [/^use(SearchParams|Params|Location|Pathname|Route)$/, "route"],
  [/(^|\.)(clipboardData|dataTransfer)\.getData$/, "clipboard"],
  [/(^|\.)clipboard\.(readText|read)$/, "clipboard"],
];

const first = (table: [RegExp, string][], name: string): Source | null => {
  for (const [pattern, kind] of table) {
    if (pattern.test(name)) {
      return { name, kind };
    }
  }
  return null;
};

/** Whether this very node reads a source, not something inside it. */
export const sourceOf = (node: N): Source | null => {
  switch (node?.type) {
    case "MemberExpression": {
      const name = chain(node);
      if (name && /^(window|self|top|parent)\.name$/.test(name)) {
        return { name: "window.name", kind: "window-name" };
      }
      const property = propertyName(node);
      if (property && PROPERTIES.test(property)) {
        return { name: property, kind: "route" };
      }
      return name ? first(MEMBERS, bare(name)) : null;
    }
    case "CallExpression": {
      const name = chain(node.callee);
      return name ? first(CALLS, bare(name)) : null;
    }
    case "NewExpression":
      return chain(node.callee) === "BroadcastChannel"
        ? { name: "BroadcastChannel", kind: "message" }
        : null;
  }
  return null;
};

/** `location` on its own, read as a value: passed, joined or assigned from. */
export const readsLocation = (node: N, parent: N): boolean => {
  if (node.type !== "Identifier" || node.name !== "location") {
    return false;
  }
  switch (parent?.type) {
    case "CallExpression":
    case "NewExpression":
      return parent.arguments.includes(node);
    case "BinaryExpression":
    case "LogicalExpression":
    case "TemplateLiteral":
    case "ArrayExpression":
    case "ReturnStatement":
    case "ConditionalExpression":
    case "SpreadElement":
      return true;
    case "AssignmentExpression":
      return parent.right === node;
    case "VariableDeclarator":
      return parent.init === node;
    case "Property":
      return parent.value === node && !parent.shorthand;
  }
  return false;
};

const PARAMETER_READERS = /^(get|getAll|has)$/;
const NOT_A_PARAMETER =
  /^(get|getAll|has|entries|keys|values|forEach|toString|subscribe|pipe|snapshot|then|map|size|length)$/;

/** What a name stands for when it is bound once: `const p = new URLSearchParams(…)`. */
const behind = (node: N, around: N[]): N =>
  constantOf(node, around)?.value ?? unwrap(node);

const sourceAnalyzerBuilder = (
  args: AnalyzerParams,
  matchesReturn: AnalyzerMatch[]
): Visitor => {
  const push = (node: N, source: Source, param?: string) => {
    matchesReturn.push({
      filePath: args.filePath,
      analyzerName: SOURCE_ANALYZER_NAME,
      value: args.source.slice(node.start, node.end),
      start: args.position(node.start),
      end: args.position(node.end),
      tags: { [`source-${source.kind}`]: true },
      extra: { source: source.name, kind: source.kind, ...(param && { param }) },
    });
  };

  const visit = (node: N, ancestors: N[]) => {
    const source = sourceOf(node);
    if (!source) {
      return;
    }
    const parent = ancestors[ancestors.length - 2];
    const grand = ancestors[ancestors.length - 3];
    const read = parent?.type === "MemberExpression" && parent.object === node;
    // The longer name is the source, and a name written to is a sink.
    if (read && sourceOf(parent)) {
      return;
    }
    if (parent?.type === "AssignmentExpression" && parent.left === node) {
      return;
    }
    // url.searchParams.set(…) builds a URL, it reads nothing.
    if (read && /^(set|append|delete|sort)$/.test(propertyName(parent) ?? "")) {
      return;
    }

    // Which parameter is read says more than that one is: router.query.next, searchParams.get("next").
    let param: string | undefined;
    if (source.kind === "route" && read) {
      const property = propertyName(parent);
      if (
        property &&
        PARAMETER_READERS.test(property) &&
        grand?.type === "CallExpression" &&
        grand.callee === parent
      ) {
        param = stringOf(grand.arguments[0]);
      } else if (property && !NOT_A_PARAMETER.test(property)) {
        param = property;
      }
    }
    push(node, source, param);
  };

  return {
    MemberExpression: visit,
    NewExpression: visit,
    CallExpression(node: N, ancestors: N[]) {
      visit(node, ancestors);

      // new URLSearchParams(location.search).get("next"), or the same through a name.
      const callee = unwrap(node.callee);
      const param = stringOf(node.arguments[0]);
      if (
        !param ||
        callee.type !== "MemberExpression" ||
        !PARAMETER_READERS.test(propertyName(callee) ?? "")
      ) {
        return;
      }
      const held = behind(callee.object, ancestors);
      if (
        held.type === "NewExpression" &&
        chain(held.callee) === "URLSearchParams"
      ) {
        push(node, { name: "URLSearchParams", kind: "url-param" }, param);
      }
    },
    Identifier(node: N, ancestors: N[]) {
      if (readsLocation(node, ancestors[ancestors.length - 2])) {
        push(node, { name: "location", kind: "url" });
      }
    },
  } as Visitor;
};

export { sourceAnalyzerBuilder };
