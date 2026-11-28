// Service alerts whose text is HTML (Calgary Transit's description_text: a `<b>` title, `<p>`
// paragraphs, `<ul>` lists, and its effect in a `<div data-effect="DETOUR">`), turned into plain
// text, which is all the site ever shows: alert text is never rendered as HTML.
// See packages/transit-core/DESIGN.md#buses (Service changes).

/** GTFS-RT Alert.Effect values by name. */
const EFFECTS: Readonly<Record<string, number>> = {
  NO_SERVICE: 1,
  REDUCED_SERVICE: 2,
  SIGNIFICANT_DELAYS: 3,
  DETOUR: 4,
  ADDITIONAL_SERVICE: 5,
  MODIFIED_SERVICE: 6,
  OTHER_EFFECT: 7,
  UNKNOWN_EFFECT: 8,
  STOP_MOVED: 9,
  NO_EFFECT: 10,
  ACCESSIBILITY_ISSUE: 11,
};

/** Whether alert text looks like HTML (a tag), rather than plain text that may contain "<". */
export const isHtml = (text: string): boolean =>
  /<\/?(p|div|b|strong|br|ul|ol|li|span|a|i|em)\b[^>]*>/i.test(text);

const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  rsquo: "’",
  lsquo: "‘",
  rdquo: "”",
  ldquo: "“",
};

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n =
        e[1] === "x" || e[1] === "X" ?
          parseInt(e.slice(2), 16)
        : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ?
          String.fromCodePoint(n)
        : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** HTML as plain text: a line per paragraph, list item ("• ") or line break, spaces collapsed. */
export function htmlToText(html: string): string {
  const text = html
    .replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n• ")
    .replace(/<\/?(p|div|ul|ol|li|h[1-6]|tr|table)\b[^>]*>/gi, "\n")
    .replace(/<[^>]*>/g, "");
  return decodeEntities(text)
    .split("\n")
    .map((l) => l.replace(/[ \t ]+/g, " ").trim())
    .filter((l) => l && l !== "•")
    .join("\n");
}

export interface AlertText {
  header: string;
  description: string;
  /** The effect the HTML names (`data-effect`), as a GTFS-RT Alert.Effect value. */
  effect?: number;
}

/**
 * An alert's header and description as plain text, from a description that may be HTML. Without a
 * header of its own, the header is the description's title (bold text before anything else), else
 * its first paragraph, and that's taken out of the description.
 */
export function alertText(header: string, description: string): AlertText {
  if (!isHtml(description)) return { header, description };
  const out: AlertText = { header: htmlToText(header), description: "" };
  const effect = /data-effect\s*=\s*["']?([A-Z_]+)/.exec(description)?.[1];
  if (effect && EFFECTS[effect] !== undefined) out.effect = EFFECTS[effect];
  let body = description;
  if (!out.header) {
    const title = /<(b|strong)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi;
    for (let m = title.exec(body); m; m = title.exec(body)) {
      const text = htmlToText(m[2]!);
      if (!text) continue;
      // Only a title: bold text with nothing before it.
      if (!htmlToText(body.slice(0, m.index))) {
        out.header = text.replace(/\n/g, " ");
        body = body.slice(0, m.index) + body.slice(m.index + m[0].length);
      }
      break;
    }
  }
  const lines = htmlToText(body).split("\n").filter(Boolean);
  if (!out.header && lines.length) out.header = lines.shift()!;
  out.description = lines.join("\n");
  return out;
}
