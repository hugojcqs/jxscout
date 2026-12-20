import { AnalyzerMatch, AnalyzerParams } from "../types";
import { Visitor } from "../walker";
import { N, chain, field, keysOf, propertyName, stringOf, unwrap, walkPath } from "../scope";

export const ROUTE_ANALYZER_NAME = "route";

// What a route table's entry has beside its path, in React Router, Vue Router and Angular.
const ROUTE_KEYS =
  /^(component|components|Component|element|lazy|loadChildren|loadComponent|children|redirect|redirectTo|canActivate|canActivateChild|canMatch|canLoad|beforeEnter|loader)$/;
const GUARD_KEYS = /^(canActivate|canActivateChild|canMatch|canLoad|beforeEnter)$/;
const ACCESS = /auth|role|permission|admin|login|scope|private|protected/i;
// A route's path, not an SVG's or a file system's.
const ROUTE_PATH = /^[\w\-/:*.[\]()?@~+,=%$!]*$/;
// Next.js's own pages, which every application has.
const NEXT_INTERNAL = /^\/(_app|_error|_document|404|500)$/;

const join = (parts: string[]): string =>
  `/${parts.join("/")}`.replace(/\/{2,}/g, "/").replace(/(.)\/$/, "$1");

/** The path of a route table's entry, or nothing when the object is not one. */
const routePath = (node: N): string | undefined => {
  if (node?.type !== "ObjectExpression") {
    return undefined;
  }
  const path = stringOf(field(node, "path"));
  return path !== undefined &&
    path.length < 200 &&
    ROUTE_PATH.test(path) &&
    keysOf(node)!.some((key) => ROUTE_KEYS.test(key))
    ? path
    : undefined;
};

/** The module a route loads when it is opened: `() => import("./Admin")`. */
const lazyOf = (node: N): string | undefined => {
  let found: string | undefined;
  for (const key of ["component", "Component", "lazy", "loadChildren", "loadComponent", "element"]) {
    const value = field(node, key);
    if (!value || found) {
      continue;
    }
    walkPath(value, [], (inner) => {
      if (inner.type === "ImportExpression") {
        found ??= stringOf(inner.source);
      }
      return found === undefined ? undefined : false;
    });
  }
  return found;
};

/**
 * The pages an application has, from its route tables: every one of them is a
 * page to open, and each loads chunks the landing page does not.
 */
const routeAnalyzerBuilder = (
  args: AnalyzerParams,
  matchesReturn: AnalyzerMatch[]
): Visitor => {
  const push = (node: N, path: string, framework: string, extra: Record<string, unknown> = {}, guarded = false) => {
    matchesReturn.push({
      filePath: args.filePath,
      analyzerName: ROUTE_ANALYZER_NAME,
      value: path,
      start: args.position(node.start),
      end: args.position(node.end),
      tags: {
        [`route-${framework}`]: true,
        ...(/[:*[]/.test(path) && { "route-dynamic": true }),
        ...(guarded && { guarded: true }),
      },
      extra: { path, ...extra },
    });
  };

  return {
    ObjectExpression(node: N, ancestors: N[]) {
      const own = routePath(node);
      if (own === undefined) {
        return;
      }
      // A child's path is under its parents': { path: "admin", children: [{ path: "users" }] }.
      const parents: string[] = [];
      for (let i = ancestors.length - 2; i > 0; i--) {
        const above = ancestors[i - 1];
        if (
          ancestors[i].type === "Property" &&
          propertyName(ancestors[i]) === "children" &&
          routePath(above) !== undefined
        ) {
          parents.unshift(routePath(above)!);
        }
      }
      const guards = keysOf(node)!.filter((key) => GUARD_KEYS.test(key));
      const meta = keysOf(unwrap(field(node, "meta") ?? field(node, "data"))) ?? [];
      const lazy = lazyOf(node);
      const text = (key: string) => {
        const value = field(node, key);
        return args.source.slice(value.start, value.end).slice(0, 120);
      };
      push(
        node,
        own.startsWith("/") ? join([own]) : join([...parents, own]),
        "table",
        {
          ...(guards.length > 0 && { guards: Object.fromEntries(guards.map((key) => [key, text(key)])) }),
          ...(meta.length > 0 && { meta }),
          ...(lazy && { lazy }),
          ...(stringOf(field(node, "redirectTo") ?? field(node, "redirect")) !== undefined && {
            redirect: stringOf(field(node, "redirectTo") ?? field(node, "redirect")),
          }),
        },
        guards.length > 0 || meta.some((key) => ACCESS.test(key))
      );
    },

    // <Route path="/admin" element={...} />, in a file a source map gave back.
    JSXOpeningElement(node: N) {
      if (!/(^|\.)Route$/.test(node.name?.name ?? chain(node.name) ?? "")) {
        return;
      }
      const attribute = node.attributes.find((a: N) => a.name?.name === "path");
      const path = stringOf(attribute?.value?.expression ?? attribute?.value);
      if (path !== undefined && ROUTE_PATH.test(path)) {
        push(node, join([path]), "jsx");
      }
    },

    // Next.js's build manifest lists every page: sortedPages: ["/", "/blog/[slug]"].
    Property(node: N) {
      const pages = unwrap(node.value);
      if (propertyName(node) !== "sortedPages" || pages?.type !== "ArrayExpression") {
        return;
      }
      for (const element of pages.elements) {
        const page = stringOf(element);
        if (page?.startsWith("/") && !NEXT_INTERNAL.test(page)) {
          push(element, page, "next");
        }
      }
    },
  } as Visitor;
};

export { routeAnalyzerBuilder };
