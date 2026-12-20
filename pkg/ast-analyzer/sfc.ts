import { Position } from "acorn";
import { AnalyzerMatch } from "./types";

/** A Vue or Svelte component: markup with code in its script blocks. */
export const isComponent = (filePath: string): boolean =>
  /\.(vue|svelte)$/i.test(filePath);

const blank = (text: string): string => text.replace(/[^\n]/g, " ");

/**
 * The code of a component, with everything around its script blocks blanked
 * out: a parser reads it as one file, and every position is still the
 * component's own.
 */
export const scriptOf = (content: string): { code: string; typescript: boolean } => {
  let code = "";
  let last = 0;
  let typescript = false;
  for (const block of content.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    const start = block.index! + block[0].indexOf(">") + 1;
    code += blank(content.slice(last, start)) + block[2];
    last = start + block[2].length;
    typescript ||= /\blang\s*=\s*["']?(ts|typescript)/i.test(block[1]);
  }
  return { code: code + blank(content.slice(last)), typescript };
};

// What a template writes as markup or as a link, from an expression: no parser reads the template itself.
const TEMPLATE_SINKS: [RegExp, string, string][] = [
  [/\bv-html\s*=\s*"([^"]*)"/g, "v-html", "html"],
  [/\{@html\s+([^}]*)\}/g, "{@html}", "html"],
  [/(?:\s:|\bv-bind:)srcdoc\s*=\s*"([^"]*)"/g, ":srcdoc", "html"],
  [/(?:\s:|\bv-bind:)href\s*=\s*"([^"]*)"/g, ":href", "url-attribute"],
  [/\bhref\s*=\s*\{([^}]*)\}/g, "href={}", "url-attribute"],
];

/** The sinks of a component's template. */
export const templateSinks = (
  filePath: string,
  content: string,
  position: (offset: number) => Position
): AnalyzerMatch[] => {
  const template = content.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, blank);
  const matches: AnalyzerMatch[] = [];
  for (const [pattern, sink, kind] of TEMPLATE_SINKS) {
    for (const found of template.matchAll(pattern)) {
      matches.push({
        filePath,
        analyzerName: "sink",
        value: found[0].trim(),
        start: position(found.index!),
        end: position(found.index! + found[0].length),
        tags: { [`sink-${kind}`]: true, template: true },
        extra: { sink, kind, expression: found[1].trim() },
      });
    }
  }
  return matches;
};
