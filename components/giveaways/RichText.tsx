import { parseRichText } from "@/lib/giveaways/richText";

/**
 * Admin-written campaign copy, rendered as React text nodes only (never HTML):
 * paragraphs, line breaks and simple lists. See lib/giveaways/richText.ts.
 */
export default function RichText({ text, className = "" }: { text: string; className?: string }) {
  const blocks = parseRichText(text);
  if (blocks.length === 0) return null;
  return (
    <div className={`space-y-4 text-sm leading-relaxed text-krov-ash md:text-base ${className}`}>
      {blocks.map((block, i) =>
        block.type === "paragraph" ? (
          <p key={i}>
            {block.lines.map((line, j) => (
              <span key={j}>
                {j > 0 && <br />}
                {line}
              </span>
            ))}
          </p>
        ) : block.ordered ? (
          <ol key={i} className="list-decimal space-y-1 pl-6">
            {block.items.map((item, j) => (
              <li key={j}>{item}</li>
            ))}
          </ol>
        ) : (
          <ul key={i} className="list-disc space-y-1 pl-6 marker:text-krov-blood">
            {block.items.map((item, j) => (
              <li key={j}>{item}</li>
            ))}
          </ul>
        )
      )}
    </div>
  );
}
