import { AnalyzerMatch, AnalyzerParams } from "../types";
import { Visitor } from "../walker";
import {
  N,
  bare,
  callsOf,
  chain,
  constantOf,
  field,
  isFunction,
  keysOf,
  lookup,
  declared,
  propertyName,
  resolve,
  stringOf,
  unwrap,
  walkPath,
} from "../scope";

export const REQUEST_ANALYZER_NAME = "request";

const HTTP_METHOD = /^(get|post|put|patch|delete|head|options)$/i;
const WITH_BODY = /^(post|put|patch)$/i;
const MIME = /^(application|text|image|audio|video|font|multipart|model|message)\//;
// A path, a URL, or a base the file does not give followed by a path.
const PATH = /^(?:[a-z][a-z0-9+.-]*:)?\/\/|^\.{0,2}\/|^\{[^}]*\}\/|^[\w-]+\/[\w{-]/i;

interface Parts {
  body?: N;
  headers?: N;
  query?: N;
  /** Header names found by other means than an object. */
  named?: string[];
  /** The base a client was created with: axios.create({ baseURL }). */
  base?: { node: N; around: N[] };
  /** fetch's second argument, whose method, body and headers a wrapper's caller may hand in. */
  init?: N;
}

type Given = (identifier: N, around: N[]) => { node: N; around: N[] } | undefined;

/** What one call hands to the parameters of the function it calls. */
const handedBy = (fn: N, call?: { node: N; path: N[] }, read?: () => void): Given =>
  (identifier, at) => {
    const index = fn.params.findIndex(
      (param: N) => (param.type === "AssignmentPattern" ? param.left : param).name === identifier.name
    );
    const found = index >= 0 ? lookup(identifier.name, at) : undefined;
    if (!found || found.around[found.around.length - 1] !== fn) {
      return undefined;
    }
    read?.();
    const argument = call?.node.arguments[index];
    return argument && argument.type !== "SpreadElement"
      ? { node: argument, around: call!.path }
      : undefined;
  };

/** An object the code writes out, in place or under a name bound once. */
const objectOf = (node: N, around: N[]): N | undefined => {
  node = unwrap(node);
  if (node?.type === "ObjectExpression") {
    return node;
  }
  const constant = constantOf(node, around);
  return constant?.value?.type === "ObjectExpression" ? constant.value : undefined;
};

/** The keys a body, a header set or a query is built with. */
const keys = (node: N, around: N[], given?: Given, depth = 0): string[] | undefined => {
  node = unwrap(node);
  if (!node || depth > 3) {
    return undefined;
  }
  if (
    (node.type === "CallExpression" && chain(node.callee) === "JSON.stringify") ||
    (node.type === "NewExpression" &&
      /^(URLSearchParams|FormData|Headers)$/.test(chain(node.callee) ?? ""))
  ) {
    return keys(node.arguments[0], around, given, depth + 1);
  }
  if (node.type === "Identifier") {
    const constant = given?.(node, around) ?? constantOf(node, around);
    const value = constant && ("node" in constant ? constant.node : constant.value);
    return constant && keys(value, constant.around, undefined, depth + 1);
  }
  return keysOf(node);
};

const requestAnalyzerBuilder = (
  args: AnalyzerParams,
  matchesReturn: AnalyzerMatch[]
): Visitor => {
  /** One request, as written, or as one call of the function around it makes it. */
  const row = (
    node: N,
    around: N[],
    api: string,
    verb: string | N,
    target: N,
    parts: Parts,
    given?: Given,
    site?: N,
    /** Whether a row without a path is wanted, for the method the call writes. */
    open = false
  ): AnalyzerMatch | null => {
    let url = resolve(target, around, undefined, 0, given);
    const base = parts.base && resolve(parts.base.node, parts.base.around);
    if (base?.literal && !/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(url.text)) {
      url = {
        text: `${base.text.replace(/\/$/, "")}/${url.text.replace(/^\//, "")}`,
        literal: true,
        resolved: true,
      };
    }
    // A wrapper that passes its argument on names no endpoint.
    const known = url.literal && PATH.test(url.text) && !MIME.test(url.text);
    if (!known && !open) {
      return null;
    }
    if (!url.literal) {
      const written = args.source.slice(target.start, target.end).replace(/\s+/g, " ");
      url = { ...url, text: `{${written.length > 200 ? `${written.slice(0, 200)}…` : written}}` };
    }
    const handed = (part: N) => {
      const inner = unwrap(part);
      return (inner?.type === "Identifier" && given?.(inner, around)?.node) || part;
    };
    if (parts.init) {
      const from = unwrap(parts.init);
      const call = from?.type === "Identifier" ? given?.(from, around) : undefined;
      const init = call ? objectOf(call.node, call.around) : objectOf(parts.init, around);
      verb = field(init, "method", "type");
      parts = {
        ...parts,
        body: field(init, "body", "data"),
        headers: field(init, "headers"),
        query: field(init, "params"),
      };
      // What the caller's object holds is read where the caller wrote it.
      around = call?.around ?? around;
      given = call ? undefined : given;
    }
    const method = (
      typeof verb === "string" ? verb : verb ? stringOf(handed(verb)) ?? "?" : "GET"
    ).toUpperCase();
    // fetch(url, { method: "DELETE" }) with a URL from another file says what is done, if not where.
    if (!known && (!verb || typeof verb === "string" || !HTTP_METHOD.test(method))) {
      return null;
    }
    const [path, search] = url.text.split(/\?(.*)/s);
    const query = [
      ...(search ?? "").split("&").map((pair) => pair.split("=")[0]),
      ...(keys(parts.query, around, given) ?? []),
    ].filter((key) => key && !key.startsWith("{"));
    const body = keys(parts.body, around, given);
    const headers = [...(keys(parts.headers, around, given) ?? []), ...(parts.named ?? [])];
    const sent = objectOf(
      unwrap(parts.body)?.type === "CallExpression"
        ? unwrap(parts.body).arguments[0]
        : parts.body,
      around
    );
    const operation = stringOf(field(sent, "operationName"));
    const at = site ?? node;

    return {
      filePath: args.filePath,
      analyzerName: REQUEST_ANALYZER_NAME,
      value: `${method} ${url.text}`,
      start: args.position(at.start),
      end: args.position(at.end),
      tags: {
        [`method-${method.toLowerCase()}`]: true,
        [`api-${api}`]: true,
        ...(url.resolved && { resolved: true }),
        ...(site && { "via-wrapper": true }),
        ...(!known && { "url-unknown": true }),
      },
      extra: {
        method,
        url: url.text,
        ...(known && { path }),
        host: url.text.match(/^(?:[a-z][a-z0-9+.-]*:)?\/\/([^/?#]+)/i)?.[1],
        ...(query.length > 0 && { query: [...new Set(query)] }),
        ...(body && { body }),
        ...(headers.length > 0 && { headers: [...new Set(headers)] }),
        ...(operation && { operation }),
        // Where the wrapper sends it.
        ...(site && { wrapper: args.position(node.start).line }),
      },
    };
  };

  const push = (
    node: N,
    around: N[],
    api: string,
    verb: string | N,
    target: N,
    parts: Parts = {}
  ): boolean => {
    const fn = [...around].reverse().find((n) => isFunction(n));
    // A request built from its function's parameters is one request per call of that function.
    let wrapper = false;
    const written = row(
      node, around, api, verb, target, parts,
      fn && handedBy(fn, undefined, () => (wrapper = true))
    );
    const rows = wrapper
      ? callsOf(args.ast, fn)
          .slice(0, 50)
          .map((call) => row(node, around, api, verb, target, parts, handedBy(fn, call), call.node))
          .filter((match) => match !== null)
      : [];
    // The row without a path comes last, and once: no caller of the wrapper named one either.
    const one = rows.length > 0 ? null : written ?? row(node, around, api, verb, target, parts, undefined, undefined, true);
    matchesReturn.push(...rows, ...(one ? [one] : []));
    return rows.length > 0 || written !== null;
  };

  /** fetch(url, { method, body, headers }) and what is shaped like it. */
  const withOptions = (node: N, around: N[], api: string, target: N, options: N) =>
    push(node, around, api, "GET", target, { init: options });

  return {
    NewExpression(node: N, around: N[]) {
      const name = chain(node.callee);
      if (name === "Request") {
        withOptions(node, around, "fetch", node.arguments[0], node.arguments[1]);
      } else if (name === "WebSocket" || name === "EventSource") {
        push(node, around, name.toLowerCase(), name === "WebSocket" ? "WS" : "GET", node.arguments[0]);
      }
    },
    CallExpression(node: N, around: N[]) {
      const callee = unwrap(node.callee);
      const list: N[] = node.arguments;
      const written = chain(callee);
      const name = written === null ? "" : bare(written);
      const method = callee.type === "MemberExpression" ? propertyName(callee) ?? "" : "";

      if (name === "fetch") {
        if (!declared("fetch", around) && unwrap(list[0])?.type !== "NewExpression") {
          withOptions(node, around, "fetch", list[0], list[1]);
        }
        return;
      }
      if (name === "navigator.sendBeacon") {
        push(node, around, "beacon", "POST", list[0], { body: list[1] });
        return;
      }
      // SWR's key is the URL its fetcher is given.
      if (/^useSWR(Immutable|Infinite|Mutation)?$/.test(name)) {
        push(node, around, "swr", "GET", list[0]);
        return;
      }
      if (name === "htmx.ajax" && list[1]) {
        push(node, around, "htmx", list[0], list[1]);
        return;
      }
      const jquery = name.match(/^(?:\$|jQuery)\.(ajax|get|post|getJSON|getScript)$/)?.[1];
      if (jquery === "ajax") {
        const settings = objectOf(list[0], around) ?? objectOf(list[1], around);
        withOptions(node, around, "jquery", field(settings, "url") ?? list[0], settings);
        return;
      }
      if (jquery) {
        push(node, around, "jquery", jquery === "post" ? "POST" : "GET", list[0], {
          [jquery === "post" ? "body" : "query"]: list[1],
        });
        return;
      }
      // xhr.open("POST", url): its headers and its body are set by the calls that follow, in the same function.
      if (method === "open" && HTTP_METHOD.test(stringOf(list[0]) ?? "") && list[1]) {
        const headers: string[] = [];
        let body: N;
        const within = [...around].reverse().find((n) => isFunction(n)) ?? around[0];
        walkPath(within, [], (inner) => {
          if (inner.type !== "CallExpression" || unwrap(inner.callee).type !== "MemberExpression") {
            return;
          }
          const called = propertyName(unwrap(inner.callee));
          const header = called === "setRequestHeader" && stringOf(inner.arguments[0]);
          if (header) {
            headers.push(header);
          } else if (called === "send") {
            body ??= inner.arguments[0];
          }
        });
        push(node, around, "xhr", list[0], list[1], { body, named: headers });
        return;
      }
      // axios({ url, method, data }), and any client configured the same way.
      const settings = objectOf(list[0], around);
      if (field(settings, "url")) {
        withOptions(node, around, "config", field(settings, "url"), settings);
        return;
      }
      // axios.post(url, data, config), http.get(url, { params }): a path is what tells them from map.get(key).
      if (HTTP_METHOD.test(method) && list[0]) {
        const config = objectOf(list[WITH_BODY.test(method) ? 2 : 1], around);
        // const api = axios.create({ baseURL }), ky.extend({ prefixUrl }).
        const client = constantOf(callee.object, around);
        const made =
          client?.value.type === "CallExpression" &&
          /(^|\.)(create|extend)$/.test(chain(client.value.callee) ?? "")
            ? objectOf(client.value.arguments[0], client.around)
            : undefined;
        const base = field(made, "baseURL", "baseUrl", "prefixUrl");
        push(node, around, "client", method, list[0], {
          body: WITH_BODY.test(method) ? list[1] : field(config, "data", "body"),
          headers: field(config, "headers"),
          query: field(config, "params"),
          named: made && keys(field(made, "headers"), client!.around),
          ...(base && { base: { node: base, around: client!.around } }),
        });
      }
    },
  } as Visitor;
};

export { requestAnalyzerBuilder };
