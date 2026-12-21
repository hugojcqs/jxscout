import { AnalyzerMatch, AnalyzerParams } from "../types";
import { Visitor } from "../walker";
import { flowInto, sanitizerOf } from "../flow";
import {
  N,
  bare,
  chain,
  constantOf,
  field,
  isConstant,
  isFunction,
  declared,
  propertyName,
  resolve,
  stringOf,
  unwrap,
} from "../scope";

export const SINK_ANALYZER_NAME = "sink";

/** Where a value becomes markup, code, a navigation or a merged object. */
export interface Sink {
  name: string;
  kind: string;
  /** What is written. Without one the sink is reported as it stands. */
  value?: N;
  /** Angular hands its sanitiser to the instruction that writes the property. */
  sanitizer?: string;
  /** Every application calls it: reported only for a value somebody else chooses. */
  quiet?: boolean;
}

const HTML_PROPERTY = /^(innerHTML|outerHTML|srcdoc|srcDoc)$/;
const LOCATION = /^(document\.)?location(\.href)?$/;
const OTHER_WINDOW = /(^|\.)(contentWindow|opener)\.location(\.href)?$/;
const URL_ATTRIBUTE = /^(href|src|action|formaction|data|xlink:href)$/i;
const ELEMENT_URL = ["href", "src", "action", "formAction", "data", "xlinkHref"];
const LOADS_URL = /^(a|area|base|iframe|script|form|object|embed|link)$/;

// A client-side router's navigation, and the history library's.
const ROUTER = /(^|\.)(\$?router|history|navigation)\.(push|replace|navigate|navigateByUrl)$|^navigate$/;
const ANGULAR_TEMPLATE = /\[(innerHTML|outerHTML|srcdoc)\]\s*=/;

// Called by name, with window. and the like taken off.
const CALLS: [RegExp, string, (args: N[]) => N, quiet?: boolean][] = [
  [/^(eval|execScript)$/, "code", (a) => a[0]],
  [/^Function$/, "code", (a) => a[a.length - 1]],
  [/^document\.(write|writeln)$/, "html", (a) => a[0]],
  [/^(document\.)?location\.(assign|replace)$/, "navigation", (a) => a[0]],
  [/^open$/, "navigation", (a) => a[0]],
  // A selector that starts with < is markup.
  [/^(\$|jQuery)$/, "html", (a) => a[0], true],
  [/^importScripts$/, "script-src", (a) => a[0], true],
  // Lit's directives that write a string as markup.
  [/^unsafe(HTML|SVG|Static)$/, "html", (a) => a[0]],
  [/^(\$|jQuery)\.globalEval$/, "code", (a) => a[0]],
  [/^(\$|jQuery)\.parseHTML$/, "html", (a) => a[0]],
  [/^(_|lodash)\.template$/, "template", (a) => a[0]],
  [/^(Handlebars|Vue|doT|ejs)\.(compile|template)$/, "template", (a) => a[0]],
  [/^(ejs|Mustache)\.render$/, "template", (a) => a[0]],
  [/^nunjucks\.renderString$/, "template", (a) => a[0]],
  [/^(_|lodash)\.(merge|mergeWith|defaultsDeep|set|setWith|zipObjectDeep)$/, "prototype-pollution", (a) => a[1]],
];

// Called on anything.
const METHODS: [RegExp, string, (args: N[]) => N][] = [
  [/^insertAdjacentHTML$/, "html", (a) => a[1]],
  [/^(createContextualFragment|setHTMLUnsafe)$/, "html", (a) => a[0]],
  [/^bypassSecurityTrust(Html|Script|Style|Url|ResourceUrl)$/, "trust-bypass", (a) => a[0]],
  [/^trustAs(Html|Js|Url|ResourceUrl)?$/, "trust-bypass", (a) => a[a.length - 1]],
];

// What is kept for a later read. A row when a visitor chooses the value, or when the key says a credential is kept.
const STORAGE_WRITE = /^(localStorage|sessionStorage)\.setItem$/;
const STORAGE_KEY = /^(?:localStorage|sessionStorage)\.([^.]+)$/;
const CREDENTIAL = /token|jwt|secret|passw|pwd|credential|api[_-]?key|auth(?!or)|session/i;

const JQUERY_WRITE = /^(\$|jQuery)\(\)(\.[\w$]+\(\))*\.(append|prepend|after|before|replaceWith|wrap|wrapAll|wrapInner)$/;
const TIMERS = /^(setTimeout|setInterval|setImmediate)$/;

/** A string the code builds, which a timer would run as code. */
const stringy = (node: N): boolean => {
  node = unwrap(node);
  return (
    stringOf(node) !== undefined ||
    node?.type === "TemplateLiteral" ||
    (node?.type === "BinaryExpression" && node.operator === "+")
  );
};

/** The tag an element was created with: `const s = document.createElement("script")`. */
const createdAs = (node: N, around: N[]): string | undefined => {
  const created = constantOf(node, around)?.value;
  return created?.type === "CallExpression" &&
    /(^|\.)createElement$/.test(chain(created.callee) ?? "")
    ? stringOf(created.arguments[0])?.toLowerCase()
    : undefined;
};

const assigned = (node: N, around: N[]): Sink | null => {
  const left = unwrap(node.left);
  const value = node.right;
  if (left.type === "Identifier") {
    return left.name === "location" && !declared("location", around)
      ? { name: "location", kind: "navigation", value }
      : null;
  }
  if (left.type !== "MemberExpression") {
    return null;
  }
  // el[p] with p given once says as much as el.innerHTML.
  const property =
    propertyName(left) ??
    (left.computed ? stringOf(constantOf(left.property, around)?.value) : undefined);
  if (!property) {
    return null;
  }
  if (HTML_PROPERTY.test(property)) {
    return { name: property, kind: "html", value };
  }
  const name = bare(chain(left) ?? "");
  if (LOCATION.test(name) || OTHER_WINDOW.test(name)) {
    return { name, kind: "navigation", value };
  }
  if (name === "document.cookie") {
    return { name, kind: "cookie", value };
  }
  if (name === "document.domain") {
    return { name, kind: "document-domain", value };
  }
  const kept = name.match(STORAGE_KEY);
  if (kept) {
    return { name, kind: "storage", value, quiet: !CREDENTIAL.test(kept[1]) };
  }
  if (property === "href") {
    return /(^|\.)location\.href$/.test(name)
      ? { name, kind: "navigation", value }
      : { name: "href", kind: "url-attribute", value };
  }
  // What a property of a new element does depends on the element.
  const tag = createdAs(left.object, around);
  if (tag === "script" && property === "src") {
    return { name: "script.src", kind: "script-src", value };
  }
  if (tag === "script" && /^(text|textContent|innerText)$/.test(property)) {
    return { name: `script.${property}`, kind: "code", value };
  }
  if (/^(iframe|embed|object)$/.test(tag ?? "") && /^(src|data)$/.test(property)) {
    return { name: `${tag}.${property}`, kind: "url-attribute", value };
  }
  return null;
};

const called = (node: N, around: N[]): Sink | null => {
  const callee = unwrap(node.callee);
  const args: N[] = node.arguments;
  const written = chain(callee);
  const name = written === null ? null : bare(written);
  // A name the file binds is the file's own function, whatever it is called.
  const global = callee.type !== "Identifier" || !declared(callee.name, around);

  if (name !== null && global) {
    for (const [pattern, kind, value, quiet] of CALLS) {
      if (pattern.test(name)) {
        return { name, kind, value: value(args), ...(quiet && { quiet }) };
      }
    }
    if (ROUTER.test(name)) {
      return { name, kind: "navigation", value: args[0], quiet: true };
    }
    if (STORAGE_WRITE.test(name)) {
      const key = args[0] ? resolve(args[0], around).text : "";
      return { name, kind: "storage", value: args[1], quiet: !CREDENTIAL.test(key) };
    }
    if (TIMERS.test(name)) {
      return stringy(args[0]) ? { name, kind: "code", value: args[0] } : null;
    }
    // A Trusted Types policy that hands its input back turns the protection off for every sink.
    if (/(^|\.)trustedTypes\.createPolicy$/.test(name)) {
      const passes = ["createHTML", "createScript", "createScriptURL"].filter((key) => {
        const fn = unwrap(field(args[1], key));
        const body = isFunction(fn) && unwrap(fn.body);
        const returned =
          body && body.type === "BlockStatement"
            ? body.body.length === 1 && unwrap(body.body[0].argument)
            : body;
        return returned?.type === "Identifier" && returned.name === fn.params[0]?.name;
      });
      return passes.length > 0
        ? { name: `trustedTypes.createPolicy:${passes.join(",")}`, kind: "trust-bypass" }
        : null;
    }
    if (/^(\$|jQuery)\.extend$/.test(name) && unwrap(args[0])?.value === true) {
      return { name, kind: "prototype-pollution", value: args[2] };
    }
    if (name === "Object.assign") {
      // A parsed "__proto__" key is an own property, and assign writes it as the target's prototype.
      const parsed = args
        .slice(1)
        .find((a) => chain(unwrap(a)?.callee) === "JSON.parse");
      return parsed ? { name, kind: "prototype-pollution", value: parsed } : null;
    }
  }

  // Angular's compiled templates, and Renderer2.setProperty: the property is named by a string, the value follows it.
  const at = args.findIndex((a) => HTML_PROPERTY.test(stringOf(a) ?? ""));
  if (at >= 0 && args[at + 1]) {
    const sanitizer = args[at + 2];
    return {
      name: `${stringOf(args[at])}`,
      kind: "html",
      value: args[at + 1],
      ...(sanitizer && { sanitizer: chain(sanitizer) ?? "?" }),
    };
  }

  // React's compiled JSX: jsx("a", { href: x }).
  const tag = stringOf(args[0]);
  if (tag && LOADS_URL.test(tag)) {
    for (const key of ELEMENT_URL) {
      const value = field(args[1], key);
      if (value) {
        return { name: `${tag}.${key}`, kind: "url-attribute", value };
      }
    }
  }

  if (callee.type !== "MemberExpression") {
    return null;
  }
  const method = propertyName(callee);
  if (!method) {
    return null;
  }
  for (const [pattern, kind, value] of METHODS) {
    if (pattern.test(method)) {
      return { name: method, kind, value: value(args) };
    }
  }
  if (method === "parseFromString") {
    const type = stringOf(args[1]);
    return type === undefined || type === "text/html"
      ? { name: method, kind: "html", value: args[0] }
      : null;
  }
  if (method === "setAttribute" || method === "setAttributeNS") {
    const [attribute, value] = method === "setAttribute" ? args : args.slice(1);
    const named = stringOf(attribute)?.toLowerCase();
    if (!named) {
      return null;
    }
    const kind = URL_ATTRIBUTE.test(named)
      ? "url-attribute"
      : named === "srcdoc"
        ? "html"
        : named.startsWith("on")
          ? "code"
          : null;
    return kind && { name: `setAttribute:${named}`, kind, value };
  }
  if (method === "html") {
    // Svelte 5 compiles {@html x} to $.html(anchor, () => x).
    if (isFunction(unwrap(args[1]))) {
      return { name: "html", kind: "html", value: unwrap(args[1]).body };
    }
    return args.length === 1 ? { name: "html", kind: "html", value: args[0] } : null;
  }
  if (written && JQUERY_WRITE.test(written)) {
    return { name: `$().${method}`, kind: "html", value: args[0] };
  }
  return null;
};

/** Whether this very node writes to a sink. `around` is the path down to it. */
export const sinkOf = (node: N, around: N[]): Sink | null => {
  switch (node?.type) {
    case "AssignmentExpression":
      return assigned(node, around);
    case "CallExpression":
      return called(node, around);
    case "NewExpression": {
      const name = chain(node.callee);
      if (name === "Function" && !declared(name, around)) {
        return { name, kind: "code", value: node.arguments[node.arguments.length - 1] };
      }
      if (name && /^(Shared)?Worker$/.test(name) && !declared(name, around)) {
        return { name, kind: "script-src", value: node.arguments[0], quiet: true };
      }
      // Svelte 4 compiles {@html x} to an HtmlTag, filled in somewhere else.
      return name && /^HtmlTag(Hydration)?$/.test(name) ? { name, kind: "html" } : null;
    }
    case "ImportExpression":
      return { name: "import()", kind: "script-src", value: node.source, quiet: true };
    case "Property": {
      // Vue's render functions and React's props: { innerHTML: x }, { dangerouslySetInnerHTML: { __html: x } }.
      if (around[around.length - 2]?.type !== "ObjectExpression") {
        return null;
      }
      const key = propertyName(node);
      if (key === "dangerouslySetInnerHTML") {
        return { name: key, kind: "html", value: field(node.value, "__html") ?? node.value };
      }
      // An Angular component's template, kept as a string in the original file.
      const bound = key === "template" && stringOf(node.value)?.match(ANGULAR_TEMPLATE);
      if (bound) {
        return { name: `[${bound[1]}]`, kind: "html" };
      }
      return key && HTML_PROPERTY.test(key) ? { name: key, kind: "html", value: node.value } : null;
    }
    case "JSXAttribute": {
      const key = node.name?.name;
      const value = node.value?.expression;
      if (key === "dangerouslySetInnerHTML") {
        return { name: key, kind: "html", value: field(value, "__html") ?? value };
      }
      const tag = around[around.length - 2]?.name?.name;
      return value && LOADS_URL.test(tag ?? "") && ELEMENT_URL.includes(key)
        ? { name: `${tag}.${key}`, kind: "url-attribute", value }
        : null;
    }
  }
  return null;
};

// A start that leaves a URL on its origin whatever follows: a path of more
// than `/` ("/" + x is //evil.example when x says so), a query, a fragment, or
// a whole origin with what ends it.
const FIXED_ORIGIN = /^(\/[^/\\]|\.{1,2}\/|[#?]|https?:\/\/[^/?#\\@]+[/?#])/;
const URL_KIND = /^(navigation|url-attribute|script-src)$/;

/** The text a value always starts with, as far as one expression says it. */
const startOf = (node: N): string => {
  node = unwrap(node);
  if (node?.type === "TemplateLiteral") {
    return node.quasis[0]?.value.cooked ?? "";
  }
  if (node?.type === "BinaryExpression" && node.operator === "+") {
    return startOf(node.left);
  }
  // "#".concat(x), as a compiler writes a template
  const callee = node?.type === "CallExpression" && unwrap(node.callee);
  if (callee && callee.type === "MemberExpression" && propertyName(callee) === "concat") {
    return startOf(callee.object);
  }
  return stringOf(node) ?? "";
};

/** A sink worth a row: one whose value the code does not fix. */
export const openSinkOf = (node: N, around: N[]): Sink | null => {
  const sink = sinkOf(node, around);
  if (!sink || !("value" in sink)) {
    return sink;
  }
  return sink.value && !isConstant(sink.value) ? sink : null;
};

const sinkAnalyzerBuilder = (
  args: AnalyzerParams,
  matchesReturn: AnalyzerMatch[]
): Visitor => {
  const visit = (node: N, ancestors: N[]) => {
    const sink = openSinkOf(node, ancestors);
    if (!sink) {
      return;
    }
    let flow = sink.value ? flowInto(args.ast, sink.value, ancestors) : null;
    // What is read from storage and written back is nobody's new choice.
    if (sink.kind === "storage" && /Storage\./.test(flow?.from ?? "")) {
      flow = null;
    }
    if (!flow && sink.quiet) {
      return;
    }
    const sanitizer =
      sink.sanitizer ?? (sink.value ? sanitizerOf(sink.value, ancestors) : null);
    // Tagged and still reported: the rest of the URL is the visitor's, and a reader may want it.
    const start = sink.value && URL_KIND.test(sink.kind) ? startOf(sink.value) : "";
    const fixed = FIXED_ORIGIN.test(start);
    matchesReturn.push({
      filePath: args.filePath,
      analyzerName: SINK_ANALYZER_NAME,
      value: args.source.slice(node.start, node.end),
      start: args.position(node.start),
      end: args.position(node.end),
      tags: {
        [`sink-${sink.kind}`]: true,
        ...(flow && { tainted: true }),
        ...(sanitizer && { sanitized: true }),
        ...(fixed && { "fixed-origin": true }),
      },
      extra: {
        sink: sink.name,
        kind: sink.kind,
        ...(flow && { from: flow.from, via: flow.via }),
        // The caller that hands the value to this function.
        ...(flow?.call && {
          call: {
            line: args.position(flow.call.start).line,
            text: args.source.slice(flow.call.start, flow.call.end).slice(0, 200),
          },
        }),
        ...(sanitizer && { sanitizer }),
        ...(fixed && { starts: start.slice(0, 100) }),
      },
    });
  };

  return {
    AssignmentExpression: visit,
    CallExpression: visit,
    NewExpression: visit,
    ImportExpression: visit,
    Property: visit,
    JSXAttribute: visit,
  } as Visitor;
};

export { sinkAnalyzerBuilder };
