import { Program } from "acorn";
import { is, traverse } from "estree-toolkit";
import { Node } from "estree-toolkit/dist/generated/types";

// Cheap test before the traverse, which costs seconds on a multi-MB bundle.
const MARKERS =
  /\bimport\b|\bexport\b|Worker\s*\(|importScripts|serviceWorker|revision/;

const SCRIPT = /\.[mc]?js(\?|$)/;

// A string the code holds as it is: a literal, or a template without holes.
const text = (node: Node | null | undefined): string | undefined => {
  if (is.literal(node)) {
    return typeof node.value === "string" ? node.value : undefined;
  }
  if (is.templateLiteral(node) && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? undefined;
  }
  // new URL("./worker.js", import.meta.url), as bundlers ask workers to be written.
  if (
    is.newExpression(node) &&
    is.identifier(node.callee) &&
    node.callee.name === "URL"
  ) {
    return text(node.arguments[0]);
  }
  return undefined;
};

/**
 * The script URLs a script names in a way no bundler table holds: import()
 * and static imports, workers, importScripts, a service worker and its
 * precache list. They are returned as written, for the caller to resolve
 * against the script's own URL as a browser does.
 */
export const discoverReferences = (code: string, ast: Program): string[] => {
  if (!MARKERS.test(code)) {
    return [];
  }

  const found = new Set<string>();

  // A module specifier is a URL only when it says so: "react" is a package.
  const addSpecifier = (node: Node | null | undefined) => {
    const value = text(node);
    if (value && /^(\.{0,2}\/|https?:\/\/)/.test(value)) {
      found.add(value);
    }
  };
  // These take a URL, relative to the script even with no ./ in front.
  const addURL = (node: Node | null | undefined) => {
    const value = text(node);
    if (value) {
      found.add(value);
    }
  };

  traverse(ast, {
    ImportExpression(path) {
      addSpecifier(path.node?.source);
    },
    ImportDeclaration(path) {
      addSpecifier(path.node?.source);
    },
    ExportAllDeclaration(path) {
      addSpecifier(path.node?.source);
    },
    ExportNamedDeclaration(path) {
      addSpecifier(path.node?.source);
    },
    NewExpression(path) {
      const callee = path.node?.callee;
      if (
        is.identifier(callee) &&
        (callee.name === "Worker" || callee.name === "SharedWorker")
      ) {
        addURL(path.node?.arguments[0]);
      }
    },
    CallExpression(path) {
      const callee = path.node?.callee;
      if (is.identifier(callee) && callee.name === "importScripts") {
        path.node?.arguments.forEach(addURL);
      }
      if (
        is.memberExpression(callee) &&
        is.identifier(callee.property) &&
        callee.property.name === "register" &&
        is.memberExpression(callee.object) &&
        is.identifier(callee.object.property) &&
        callee.object.property.name === "serviceWorker"
      ) {
        addURL(path.node?.arguments[0]);
      }
    },
    // Workbox's precache list: [{url: "/static/a.js", revision: "…"}, …].
    ObjectExpression(path) {
      let url: string | undefined;
      let revision = false;
      for (const property of path.node?.properties ?? []) {
        if (!is.property(property) || property.computed) {
          continue;
        }
        const key = is.identifier(property.key)
          ? property.key.name
          : text(property.key);
        if (key === "url") {
          url = text(property.value);
        }
        revision ||= key === "revision";
      }
      if (url && revision && SCRIPT.test(url)) {
        found.add(url);
      }
    },
  });

  return [...found];
};
