import { Node } from "acorn";
import { Analyzer, AnalyzerMatch, AnalyzerParams } from "../types";
import { Visitor } from "../walker";

export const HOSTNAME_ANALYZER_NAME = "hostname";

// Regex pattern to match hostnames
// Matches:
// - Domain names with subdomains (e.g. sub.example.com)
// - Allows only letters, numbers, hyphens, and dots
// - Each label must start and end with a letter or number
// - Labels cannot start or end with hyphens
// shortcut: a fixed list of endings, since "input.type" and "move.line" have a host's shape; take the public suffix list when a real host is missed.
const HOSTNAME_REGEX = new RegExp(
  `^[a-zA-Z0-9][a-zA-Z0-9-]{0,61}[a-zA-Z0-9](?:\\.[a-zA-Z0-9][a-zA-Z0-9-]{0,61}[a-zA-Z0-9])*\\.(com|net|org|io|dev|app|co|ai|cloud|edu|gov|mil|info|biz|xyz|tech|site|online|store|shop|blog|uk|de|fr|nl|be|eu|us|ca|au|jp|cn|br|ru|es|it|ch|se|pl|internal|local|corp|lan|intranet)$`,
  "i"
);

const hostnameAnalyzerBuilder = (
  args: AnalyzerParams,
  matchesReturn: AnalyzerMatch[]
): Visitor => {
  return {
    Literal(node, ancestors) {
      if (typeof node.value !== "string") {
        return;
      }

      // Check if the string literal matches the hostname pattern
      if (HOSTNAME_REGEX.test(node.value)) {
        let parsedUrl: URL | null = null;

        try {
          parsedUrl = new URL(`https://${node.value}`);
        } catch {
          return;
        }

        const match: AnalyzerMatch = {
          filePath: args.filePath,
          analyzerName: HOSTNAME_ANALYZER_NAME,
          value: args.source.slice(node.start, node.end),
          start: args.position(node.start),
          end: args.position(node.end),
          tags: {
            "hostname-string": true,
          },
          extra: {
            hostname: parsedUrl.hostname,
          },
        };

        if (
          node.value.includes("www.w3.org") ||
          node.value.startsWith("react.")
        ) {
          return;
        }

        matchesReturn.push(match);
      }
    },
  };
};

export { hostnameAnalyzerBuilder };
