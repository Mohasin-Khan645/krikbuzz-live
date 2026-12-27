import React, { useState } from 'react';
import { Check, Copy } from 'lucide-react';

function isSafeUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

const SUBSCRIPT_MAP: Record<string, string> = {
  '0': '₀',
  '1': '₁',
  '2': '₂',
  '3': '₃',
  '4': '₄',
  '5': '₅',
  '6': '₆',
  '7': '₇',
  '8': '₈',
  '9': '₉',
  n: 'ₙ',
};

/**
 * Safely converts common LaTeX math notation emitted by Gemini
 * (e.g. `\text{Target} = B \times \left( \frac{R_2}{R_1} \right)`, `$R_1$`, `$100\%$`)
 * into clean, readable plain text/Unicode without injecting HTML.
 */
export function formatMathExpression(raw: string): string {
  let out = raw.trim();
  // Unwrap \text{...}, \mathrm{...}, \textbf{...}
  out = out.replace(/\\(?:text|mathrm|textbf|mathit)\{([^{}]*)\}/g, '$1');
  // Convert \frac{a}{b} -> (a / b)
  out = out.replace(/\\frac\{([^{}]*)\}\{([^{}]*)\}/g, '($1 / $2)');
  // Remove sizing wrappers
  out = out.replace(/\\(?:left|right)\s*/g, '');
  // Replace common math commands
  out = out
    .replace(/\\times/g, '×')
    .replace(/\\cdot/g, '·')
    .replace(/\\div/g, '÷')
    .replace(/\\approx/g, '≈')
    .replace(/\\leq|\\le\b/g, '≤')
    .replace(/\\geq|\\ge\b/g, '≥')
    .replace(/\\neq|\\ne\b/g, '≠')
    .replace(/\\pm/g, '±')
    .replace(/\\%/g, '%')
    .replace(/\\,/g, ' ');
  // Convert simple subscripts like R_1, G_2, R_{10}
  out = out.replace(/_\{([0-9n]+)\}/g, (_m, g: string) =>
    g
      .split('')
      .map((ch) => SUBSCRIPT_MAP[ch] ?? ch)
      .join('')
  );
  out = out.replace(/_([0-9n])/g, (_m, g: string) => SUBSCRIPT_MAP[g] ?? `_${g}`);
  return out.replace(/\s+/g, ' ').trim();
}

function CodeBlock({ language, code }: { language?: string; code: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // clipboard unavailable
    }
  };

  return (
    <div className="rounded-sm border border-divider bg-elevated overflow-hidden">
      <div className="px-3 py-1.5 border-b border-divider/80 flex items-center justify-between text-[10px] font-mono text-dim bg-surface/60">
        <span className="uppercase">{language || 'code'}</span>
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="inline-flex items-center gap-1 hover:text-ink transition-colors"
          aria-label="Copy code block"
        >
          {copied ? (
            <>
              <Check className="h-3 w-3 text-success" />
              <span className="text-success">Copied</span>
            </>
          ) : (
            <>
              <Copy className="h-3 w-3" />
              <span>Copy</span>
            </>
          )}
        </button>
      </div>
      <pre className="overflow-x-auto p-3 text-xs font-mono text-ink leading-relaxed">
        <code>{code}</code>
      </pre>
    </div>
  );
}

/**
 * Renders inline markdown (**bold**, *italic*, `code`, $math$, [label](https://...))
 * strictly via React elements (zero dangerouslySetInnerHTML -> XSS-safe).
 */
function renderInline(text: string, keyPrefix: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const pattern = /(\*\*\*[^*\n]+\*\*\*|\*\*[^*\n]+\*\*|`[^`]+`|\$(?!\s)[^$\n]+?(?<!\s)\$|\*[^*\n]+\*|\[[^\]]+\]\([^)]+\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    const key = `${keyPrefix}-${idx++}`;

    if (token.startsWith('***') && token.endsWith('***')) {
      nodes.push(
        <strong key={key} className="font-semibold italic text-ink">
          {token.slice(3, -3)}
        </strong>
      );
    } else if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push(
        <strong key={key} className="font-semibold text-ink">
          {token.slice(2, -2)}
        </strong>
      );
    } else if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(
        <code
          key={key}
          className="font-mono text-[12px] px-1 py-0.5 rounded-sm bg-elevated border border-divider text-ink"
        >
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.startsWith('$') && token.endsWith('$')) {
      nodes.push(
        <span
          key={key}
          className="font-mono text-[12px] px-1 py-0.5 rounded-sm bg-elevated/70 text-ink"
        >
          {formatMathExpression(token.slice(1, -1))}
        </span>
      );
    } else if (token.startsWith('*') && token.endsWith('*')) {
      nodes.push(
        <em key={key} className="italic">
          {token.slice(1, -1)}
        </em>
      );
    } else if (token.startsWith('[')) {
      const linkMatch = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      if (linkMatch && isSafeUrl(linkMatch[2])) {
        nodes.push(
          <a
            key={key}
            href={linkMatch[2]}
            target="_blank"
            rel="noopener noreferrer"
            className="text-accent underline hover:opacity-85"
          >
            {linkMatch[1]}
          </a>
        );
      } else {
        nodes.push(linkMatch ? linkMatch[1] : token);
      }
    }
    lastIndex = pattern.lastIndex;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

function isTableSeparator(line: string): boolean {
  return /^\s*\|?[\s:-]+\|[\s|:-]+\|?\s*$/.test(line);
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
}

function isHorizontalRule(line: string): boolean {
  return /^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line);
}

interface ParsedListItem {
  indent: number;
  ordered: boolean;
  text: string;
  children: ParsedListItem[];
}

function parseListBlock(lines: string[], startIndex: number): { items: ParsedListItem[]; nextIndex: number; ordered: boolean } {
  const flat: Array<{ indent: number; ordered: boolean; text: string }> = [];
  let i = startIndex;

  while (i < lines.length) {
    const line = lines[i];
    const ulMatch = line.match(/^(\s*)[-*]\s+(.*)$/);
    const olMatch = line.match(/^(\s*)\d+\.\s+(.*)$/);
    if (ulMatch) {
      flat.push({ indent: ulMatch[1].length, ordered: false, text: ulMatch[2] });
      i += 1;
    } else if (olMatch) {
      flat.push({ indent: olMatch[1].length, ordered: true, text: olMatch[2] });
      i += 1;
    } else {
      break;
    }
  }

  const rootItems: ParsedListItem[] = [];
  const stack: ParsedListItem[] = [];

  for (const entry of flat) {
    const node: ParsedListItem = { ...entry, children: [] };
    while (stack.length > 0 && stack[stack.length - 1].indent >= node.indent) {
      stack.pop();
    }
    if (stack.length === 0) {
      rootItems.push(node);
    } else {
      stack[stack.length - 1].children.push(node);
    }
    stack.push(node);
  }

  return { items: rootItems, nextIndex: i, ordered: flat[0]?.ordered ?? false };
}

function renderListItems(items: ParsedListItem[], ordered: boolean, keyPrefix: string): React.ReactNode {
  const ListTag = ordered ? 'ol' : 'ul';
  const listClass = ordered
    ? 'list-decimal pl-5 space-y-1 text-sm text-ink/90'
    : 'list-disc pl-5 space-y-1 text-sm text-ink/90';

  return (
    <ListTag key={keyPrefix} className={listClass}>
      {items.map((item, idx) => {
        const key = `${keyPrefix}-${idx}`;
        return (
          <li key={key} className="leading-relaxed">
            <span>{renderInline(item.text, key)}</span>
            {item.children.length > 0 && (
              <div className="mt-1">
                {renderListItems(item.children, item.children[0].ordered, `${key}-sub`)}
              </div>
            )}
          </li>
        );
      })}
    </ListTag>
  );
}

export function MarkdownContent({ content }: { content: string }) {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const blocks: React.ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block with copy button
    if (line.trim().startsWith('```')) {
      const language = line.trim().slice(3).trim();
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      i += 1;
      blocks.push(<CodeBlock key={`code-${i}`} language={language} code={codeLines.join('\n')} />);
      continue;
    }

    // Display LaTeX math block ($$...$$)
    if (line.trim().startsWith('$$')) {
      let expr = line.trim().slice(2);
      if (expr.endsWith('$$')) {
        expr = expr.slice(0, -2);
        i += 1;
      } else {
        const mathLines: string[] = [expr];
        i += 1;
        while (i < lines.length) {
          const cur = lines[i].trim();
          if (cur.endsWith('$$')) {
            mathLines.push(cur.slice(0, -2));
            i += 1;
            break;
          }
          mathLines.push(cur);
          i += 1;
        }
        expr = mathLines.join(' ');
      }
      blocks.push(
        <div
          key={`math-${i}`}
          className="overflow-x-auto bg-elevated/70 border border-divider rounded-sm px-4 py-2.5 text-center font-mono text-sm text-ink"
        >
          {formatMathExpression(expr)}
        </div>
      );
      continue;
    }

    // Horizontal rule (---, ***, ___)
    if (isHorizontalRule(line)) {
      blocks.push(<hr key={`hr-${i}`} className="border-0 border-t border-divider my-2" />);
      i += 1;
      continue;
    }

    // Blockquote (> ...)
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      blocks.push(
        <blockquote
          key={`bq-${i}`}
          className="border-l-2 border-accent pl-3 py-1 bg-elevated/40 rounded-r-sm text-sm text-muted italic space-y-1"
        >
          {quoteLines.map((ql, qi) => (
            <p key={qi}>{renderInline(ql, `bq-${i}-${qi}`)}</p>
          ))}
        </blockquote>
      );
      continue;
    }

    // Markdown table (responsive mobile scroll)
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim().length > 0) {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      blocks.push(
        <div key={`tbl-${i}`} className="overflow-x-auto border border-divider rounded-sm -mx-1 px-1 sm:mx-0 sm:px-0">
          <table className="w-full min-w-[340px] text-xs text-left border-collapse">
            <thead className="bg-elevated border-b border-divider">
              <tr>
                {headers.map((h, ci) => (
                  <th
                    key={ci}
                    className="px-2.5 sm:px-3 py-2 font-semibold text-ink whitespace-nowrap border-r border-divider last:border-r-0"
                  >
                    {renderInline(h, `th-${i}-${ci}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-divider">
              {rows.map((r, ri) => (
                <tr key={ri} className="hover:bg-elevated/40">
                  {headers.map((_, ci) => (
                    <td
                      key={ci}
                      className="px-2.5 sm:px-3 py-1.5 text-ink/90 font-mono tabular-nums border-r border-divider last:border-r-0"
                    >
                      {renderInline(r[ci] ?? '', `td-${i}-${ri}-${ci}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }

    // Headings H1–H4
    const headingMatch = line.match(/^(#{1,4})\s+(.*)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const text = headingMatch[2];
      const cls =
        level === 1
          ? 'text-lg font-bold text-ink mt-1.5'
          : level === 2
            ? 'text-base font-bold text-ink mt-1.5'
            : level === 3
              ? 'text-sm font-bold text-ink mt-1'
              : 'text-[13px] font-semibold text-ink mt-1';
      blocks.push(
        <h4 key={`h-${i}`} className={cls}>
          {renderInline(text, `h-${i}`)}
        </h4>
      );
      i += 1;
      continue;
    }

    // Unordered or ordered lists (with nested list support)
    if (/^\s*[-*]\s+/.test(line) || /^\s*\d+\.\s+/.test(line)) {
      const { items, nextIndex, ordered } = parseListBlock(lines, i);
      blocks.push(renderListItems(items, ordered, `list-${i}`));
      i = nextIndex;
      continue;
    }

    // Blank line
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Paragraph
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,4})\s+/.test(lines[i]) &&
      !/^\s*[-*]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !isHorizontalRule(lines[i]) &&
      !lines[i].trim().startsWith('```') &&
      !lines[i].trim().startsWith('$$') &&
      !(lines[i].includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    blocks.push(
      <p key={`p-${i}`} className="text-sm text-ink/90 leading-relaxed whitespace-pre-wrap">
        {renderInline(paraLines.join('\n'), `p-${i}`)}
      </p>
    );
  }

  return <div className="space-y-2.5 break-words">{blocks}</div>;
}
