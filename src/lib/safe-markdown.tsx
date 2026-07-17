import { createElement, Fragment, type ReactNode } from "react";
import { cx } from "@/components/ui";

export type SafeMarkdownInline =
  | { type: "text"; value: string }
  | { type: "strong"; children: SafeMarkdownInline[] }
  | { type: "link"; href: string | null; children: SafeMarkdownInline[] };

export type SafeMarkdownBlock =
  | { type: "heading"; depth: number; children: SafeMarkdownInline[] }
  | { type: "paragraph"; children: SafeMarkdownInline[] }
  | { type: "list"; ordered: boolean; items: SafeMarkdownInline[][] };

const HEADING = /^(#{1,6})\s+(.+)$/;
const UNORDERED_ITEM = /^(?:[-*+]|•)\s+(.+)$/;
const ORDERED_ITEM = /^\d+[.)]\s+(.+)$/;

export function safeMarkdownHref(rawHref: string): string | null {
  const href = rawHref.trim();
  if (/^https?:\/\//i.test(href) || /^mailto:/i.test(href)) return href;
  if (href.startsWith("#")) return href;
  if (href.startsWith("/") && !href.startsWith("//")) return href;
  return null;
}

export function parseSafeMarkdown(source: string): SafeMarkdownBlock[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: SafeMarkdownBlock[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index].trim();
    if (!line) {
      index += 1;
      continue;
    }

    const heading = line.match(HEADING);
    if (heading) {
      blocks.push({
        type: "heading",
        depth: heading[1].length,
        children: parseInlineMarkdown(heading[2]),
      });
      index += 1;
      continue;
    }

    const unordered = line.match(UNORDERED_ITEM);
    const ordered = line.match(ORDERED_ITEM);
    if (unordered || ordered) {
      const isOrdered = Boolean(ordered);
      const items: SafeMarkdownInline[][] = [];
      while (index < lines.length) {
        const candidate = lines[index].trim();
        const match = candidate.match(isOrdered ? ORDERED_ITEM : UNORDERED_ITEM);
        if (!match) break;
        items.push(parseInlineMarkdown(match[1]));
        index += 1;
      }
      blocks.push({ type: "list", ordered: isOrdered, items });
      continue;
    }

    const paragraph: string[] = [line];
    index += 1;
    while (index < lines.length) {
      const candidate = lines[index].trim();
      if (
        !candidate ||
        HEADING.test(candidate) ||
        UNORDERED_ITEM.test(candidate) ||
        ORDERED_ITEM.test(candidate)
      ) {
        break;
      }
      paragraph.push(candidate);
      index += 1;
    }
    blocks.push({ type: "paragraph", children: parseInlineMarkdown(paragraph.join(" ")) });
  }

  return blocks;
}

export function parseInlineMarkdown(rawSource: string): SafeMarkdownInline[] {
  // Some feeds emit doubled bold (`****text****`); CommonMark reads that as
  // nested strong, but this greedy-left parser would leak stray asterisks.
  // Collapse 3+ asterisk runs to one `**` pair before parsing.
  const source = rawSource.replace(/\*{3,}/g, "**");
  const nodes: SafeMarkdownInline[] = [];
  let plain = "";
  let index = 0;

  const flushPlain = () => {
    if (!plain) return;
    nodes.push({ type: "text", value: plain });
    plain = "";
  };

  while (index < source.length) {
    if (source.startsWith("**", index)) {
      const end = source.indexOf("**", index + 2);
      if (end > index + 2) {
        flushPlain();
        nodes.push({
          type: "strong",
          children: parseInlineMarkdown(source.slice(index + 2, end)),
        });
        index = end + 2;
        continue;
      }
    }

    if (source[index] === "[") {
      const labelEnd = source.indexOf("](", index + 1);
      const hrefEnd = labelEnd >= 0 ? source.indexOf(")", labelEnd + 2) : -1;
      if (labelEnd > index + 1 && hrefEnd > labelEnd + 2) {
        flushPlain();
        nodes.push({
          type: "link",
          href: safeMarkdownHref(source.slice(labelEnd + 2, hrefEnd)),
          children: parseInlineMarkdown(source.slice(index + 1, labelEnd)),
        });
        index = hrefEnd + 1;
        continue;
      }
    }

    plain += source[index];
    index += 1;
  }

  flushPlain();
  return nodes;
}

export function SafeMarkdown({ source, className }: { source: string; className?: string }) {
  const blocks = parseSafeMarkdown(source);
  if (blocks.length === 0) return <p className={className}>—</p>;

  return (
    <div className={cx("space-y-3", className)}>
      {blocks.map((block, index) => {
        if (block.type === "heading") {
          const depth = Math.min(6, Math.max(1, block.depth));
          return createElement(
            `h${depth}`,
            {
              key: index,
              className: cx(
                "font-serif font-medium leading-tight text-body",
                depth <= 2 ? "text-[19px]" : depth === 3 ? "text-[16px]" : "text-sm",
              ),
            },
            renderInline(block.children),
          );
        }

        if (block.type === "list") {
          const List = block.ordered ? "ol" : "ul";
          return (
            <List
              key={index}
              className={cx("space-y-1.5 pl-5", block.ordered ? "list-decimal" : "list-disc")}
            >
              {block.items.map((item, itemIndex) => (
                <li key={itemIndex}>{renderInline(item)}</li>
              ))}
            </List>
          );
        }

        return <p key={index}>{renderInline(block.children)}</p>;
      })}
    </div>
  );
}

function renderInline(nodes: SafeMarkdownInline[]): ReactNode[] {
  return nodes.map((node, index) => {
    if (node.type === "text") return <Fragment key={index}>{node.value}</Fragment>;
    if (node.type === "strong") {
      return (
        <strong key={index} className="font-semibold text-body">
          {renderInline(node.children)}
        </strong>
      );
    }
    if (!node.href) return <Fragment key={index}>{renderInline(node.children)}</Fragment>;

    const external = /^https?:\/\//i.test(node.href);
    return (
      <a
        key={index}
        href={node.href}
        target={external ? "_blank" : undefined}
        rel={external ? "noreferrer noopener" : undefined}
        className="text-body underline decoration-faint underline-offset-4 transition-colors hover:text-bone"
      >
        {renderInline(node.children)}
      </a>
    );
  });
}
