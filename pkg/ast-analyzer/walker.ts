import { walk, Node as OxcNode } from "oxc-walker";

export interface Position {
  /** 1-based */
  line: number;
  /** 0-based */
  column: number;
}

type NodeType = OxcNode["type"];

export type Visitor = {
  [K in NodeType]?: (
    node: Extract<OxcNode, { type: K }>,
    ancestors: OxcNode[]
  ) => void;
};

/**
 * Line and column of an offset. A node carries offsets alone: a `loc` on
 * each is three objects a node, a third of the memory of a large bundle.
 */
export function positions(sourceCode: string): (pos: number) => Position {
  const lineOffsets: number[] = [0]; // First line starts at position 0
  for (let i = sourceCode.indexOf("\n"); i !== -1; i = sourceCode.indexOf("\n", i + 1)) {
    lineOffsets.push(i + 1);
  }
  lineOffsets.push(sourceCode.length + 1); // Add sentinel value
  return (pos) => getPosition(pos, lineOffsets);
}

function getPosition(pos: number, lineOffsets: number[]): Position {
  // Binary search to find the line number
  let low = 0;
  let high = lineOffsets.length - 1;

  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (lineOffsets[mid] <= pos) {
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  const line = low;
  const column = pos - lineOffsets[line - 1];
  return { line, column };
}

/**
 * Walks the AST with ancestor tracking, similar to acorn-walk's ancestors
 * @param node The root node to start walking from
 * @param visitors Object containing visitor methods for different node types
 */
export function ancestors(node: OxcNode, visitors: Visitor) {
  const ancestors: OxcNode[] = [];

  walk(node, {
    enter(node) {
      const type = node.type as string;
      const isNew = node !== ancestors[ancestors.length - 1];

      if (isNew) {
        ancestors.push(node);
      }

      // Call specific visitor if provided
      if (visitors[type]) {
        visitors[type](
          node as Extract<OxcNode, { type: typeof type }>,
          ancestors
        );
      }
    },
    leave(node) {
      const isNew = node === ancestors[ancestors.length - 1];
      if (isNew) {
        ancestors.pop();
      }
    },
  });
}
