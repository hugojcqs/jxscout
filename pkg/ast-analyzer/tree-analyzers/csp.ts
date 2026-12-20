import { AnalyzerMatch, AnalyzerParams } from "../types";
import { Visitor } from "../walker";
import { N, field, stringOf } from "../scope";

export const CSP_ANALYZER_NAME = "csp";

/**
 * A page's Content-Security-Policy, which jxscout saves beside the page's
 * inline scripts, and what it leaves open: whether a sink found in the page's
 * scripts can run what reaches it.
 */
const cspAnalyzerBuilder = (
  args: AnalyzerParams,
  matchesReturn: AnalyzerMatch[]
): Visitor => {
  return {
    ObjectExpression(node: N) {
      const policy = stringOf(field(node, "content-security-policy"));
      const from = stringOf(field(node, "from"));
      if (policy === undefined || !from) {
        return;
      }
      const directives: Record<string, string[]> = {};
      for (const directive of policy.split(";")) {
        const [name, ...values] = directive.trim().split(/\s+/);
        if (name) {
          directives[name.toLowerCase()] ??= values;
        }
      }
      const scripts = directives["script-src"] ?? directives["default-src"];
      const has = (value: RegExp) => scripts?.some((source) => value.test(source)) ?? false;
      // A nonce, a hash or strict-dynamic makes a browser ignore 'unsafe-inline'.
      const strict = has(/^'(nonce-|sha(256|384|512)-|strict-dynamic')/);

      matchesReturn.push({
        filePath: args.filePath,
        analyzerName: CSP_ANALYZER_NAME,
        value: policy || "none",
        start: args.position(node.start),
        end: args.position(node.end),
        tags: {
          ...(from === "none" && { "csp-none": true }),
          // Reported, never blocked.
          ...(from === "report-only header" && { "csp-report-only": true }),
          ...(from !== "none" && !scripts && { "csp-no-script-src": true }),
          ...(has(/^'unsafe-inline'$/) && !strict && { "csp-unsafe-inline": true }),
          ...(has(/^'unsafe-eval'$/) && { "csp-unsafe-eval": true }),
          ...(has(/^(\*|https?:|data:|blob:)$/) && !has(/^'strict-dynamic'$/) && { "csp-wildcard": true }),
          ...(directives["require-trusted-types-for"] && { "csp-trusted-types": true }),
        },
        extra: { from, ...(scripts && { script_src: scripts }), directives: Object.keys(directives) },
      });
    },
  } as Visitor;
};

export { cspAnalyzerBuilder };
