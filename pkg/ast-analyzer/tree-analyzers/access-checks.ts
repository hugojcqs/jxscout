import { AnalyzerMatch, AnalyzerParams } from "../types";
import { Visitor } from "../walker";
import { N, chain, propertyName, stringOf, unwrap } from "../scope";

export const ACCESS_CHECK_ANALYZER_NAME = "access-check";

// What a client-side check of a user's rights reads. A minifier keeps property names.
const SUBJECT =
  /(^|\.)(role|roles|userRole|permission|permissions|scope|scopes|plan|tier|userType|accountType|authorities|groups)$/i;
const ASKS = /(^|\.)(hasRole|hasAnyRole|hasPermission|hasAuthority|hasScope|isInRole|checkPermission)$/;
// An element's ARIA role is read the same way and says nothing of an account.
const ARIA_ROLE =
  /^(alert|alertdialog|application|article|banner|button|cell|checkbox|columnheader|combobox|complementary|contentinfo|definition|dialog|directory|document|feed|figure|form|grid|gridcell|group|heading|img|link|list|listbox|listitem|log|main|marquee|math|menu|menubar|menuitem|menuitemcheckbox|menuitemradio|navigation|none|note|option|presentation|progressbar|radio|radiogroup|region|row|rowgroup|rowheader|scrollbar|search|searchbox|separator|slider|spinbutton|status|switch|tab|table|tablist|tabpanel|term|textbox|timer|toolbar|tooltip|tree|treegrid|treeitem)$/;

/**
 * The roles and permissions the client code knows by name. The check itself
 * protects nothing: the names say which accounts exist and what the server
 * should refuse.
 */
const accessCheckAnalyzerBuilder = (
  args: AnalyzerParams,
  matchesReturn: AnalyzerMatch[]
): Visitor => {
  const push = (node: N, name: string, subject: string) => {
    if (/role$/i.test(subject) && ARIA_ROLE.test(name)) {
      return;
    }
    matchesReturn.push({
      filePath: args.filePath,
      analyzerName: ACCESS_CHECK_ANALYZER_NAME,
      value: name,
      start: args.position(node.start),
      end: args.position(node.end),
      tags: {},
      extra: { subject, check: args.source.slice(node.start, node.end).slice(0, 200) },
    });
  };

  return {
    // user.role === "admin"
    BinaryExpression(node: N) {
      if (!/^[!=]==?$/.test(node.operator)) {
        return;
      }
      for (const [read, literal] of [
        [node.left, node.right],
        [node.right, node.left],
      ]) {
        const name = stringOf(literal);
        const subject = chain(read);
        if (name && subject && SUBJECT.test(subject)) {
          push(node, name, subject);
        }
      }
    },
    // roles.includes("admin"), hasPermission("billing:write")
    CallExpression(node: N) {
      const callee = unwrap(node.callee);
      const name = stringOf(node.arguments[0]);
      const called = chain(callee);
      if (!name || !called) {
        return;
      }
      if (ASKS.test(called)) {
        push(node, name, called);
        return;
      }
      const subject = callee.type === "MemberExpression" ? chain(callee.object) : null;
      if (
        subject &&
        SUBJECT.test(subject) &&
        /^(includes|indexOf|has|some)$/.test(propertyName(callee) ?? "")
      ) {
        push(node, name, subject);
      }
    },
  } as Visitor;
};

export { accessCheckAnalyzerBuilder };
