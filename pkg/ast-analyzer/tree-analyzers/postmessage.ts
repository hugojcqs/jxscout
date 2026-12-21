import { Node } from "acorn";
import { Analyzer, AnalyzerMatch, AnalyzerParams } from "../types";
import { Visitor } from "../walker";

export const POSTMESSAGE_ANALYZER_NAME = "postmessage";

const postmessageAnalyzerBuilder = (
  args: AnalyzerParams,
  matchesReturn: AnalyzerMatch[]
): Visitor => {
  return {
    CallExpression(node, ancestors) {
      // Check if this is a postMessage call
      if (
        node.callee.type === "MemberExpression" &&
        node.callee.property.type === "Identifier" &&
        node.callee.property.name === "postMessage" &&
        node.arguments.length >= 1
      ) {
        const match: AnalyzerMatch = {
          filePath: args.filePath,
          analyzerName: POSTMESSAGE_ANALYZER_NAME,
          value: args.source.slice(node.start, node.end),
          start: args.position(node.start),
          end: args.position(node.end),
          tags: {
            postMessage: true,
            // Any window that holds a reference to this one reads the message.
            ...(node.arguments[1]?.type === "Literal" &&
              node.arguments[1].value === "*" && {
                "target-origin-wildcard": true,
              }),
          },
        };

        matchesReturn.push(match);
      }
    },
  };
};

export { postmessageAnalyzerBuilder };
