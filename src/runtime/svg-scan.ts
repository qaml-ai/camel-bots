import type { SvgPicture } from "../types.ts";

export const SVG_DECLARATION_ERROR = "svg must not contain DOCTYPE, ENTITY, or DTD declarations";

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'",
  colon: ":", tab: "\t", newline: "\n", nbsp: " ",
};

/** Decode XML numeric and common named character references (used to prevent entity-obfuscated URLs). */
export function decodeXmlEntities(value: string): string {
  return value.replace(/&(?:#x([0-9a-fA-F]+)|#([0-9]+)|([A-Za-z]+));/g, (whole, hex?: string, dec?: string, named?: string) => {
    if (hex !== undefined) {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : whole;
    }
    if (dec !== undefined) {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : whole;
    }
    return named && Object.hasOwn(NAMED_ENTITIES, named.toLowerCase()) ? NAMED_ENTITIES[named.toLowerCase()]! : whole;
  });
}

export interface SvgAttribute {
  /** The element's name as written (with any prefix). */
  tag: string;
  /** Its local name, lowercased: "image" for `<svg:image>`. */
  local: string;
  /** The attribute's name as written. */
  name: string;
  /** Its value as written, entities not decoded; "" when it has none. */
  value: string;
  /** The value's offsets in the SVG: inside the quotes when quoted. */
  start: number;
  end: number;
  quoted: boolean;
  /** Whether whitespace came before the attribute's name, as XML needs. */
  spaced: boolean;
}

type SvgToken =
  | { kind: "text" | "cdata" | "comment" | "instruction"; start: number; end: number }
  | { kind: "declaration" }
  | { kind: "open"; tag: string; local: string; start: number }
  | { kind: "attribute"; attribute: SvgAttribute }
  | { kind: "endOpen"; local: string; selfClosing: boolean; end: number }
  | { kind: "close"; local: string; end: number }
  | { kind: "error"; message: string };

function afterSpace(svg: string, pos: number): number {
  while (pos < svg.length && /\s/.test(svg[pos]!)) pos++;
  return pos;
}

function afterMarkup(svg: string, pos: number, declaration: boolean): number {
  let brackets = 0;
  while (pos < svg.length) {
    const ch = svg[pos++];
    if (ch === '"' || ch === "'") {
      const end = svg.indexOf(ch, pos);
      if (end < 0) break;
      pos = end + 1;
    } else if (declaration && ch === "[") brackets++;
    else if (declaration && ch === "]" && brackets) brackets--;
    else if (ch === ">" && !brackets) return pos;
  }
  return svg.length;
}

export function localName(name: string): string {
  return name.slice(name.lastIndexOf(":") + 1).toLowerCase();
}

/** Read markup in order so the sanitizer can refuse a tag before scanning its attributes. */
export function* scanSvg(svg: string): Generator<SvgToken> {
  let pos = 0;
  while (pos < svg.length) {
    const lt = svg.indexOf("<", pos);
    if (lt !== pos) {
      const end = lt < 0 ? svg.length : lt;
      yield { kind: "text", start: pos, end };
      pos = end;
      continue;
    }
    if (svg.startsWith("<!--", pos)) {
      const end = svg.indexOf("-->", pos + 4);
      if (end < 0) {
        yield { kind: "error", message: "svg contains an unclosed XML comment" };
        return;
      }
      yield { kind: "comment", start: pos, end: end + 3 };
      pos = end + 3;
      continue;
    }
    if (svg.startsWith("<![CDATA[", pos)) {
      const start = pos + 9;
      const end = svg.indexOf("]]>", start);
      if (end < 0) {
        yield { kind: "error", message: "svg contains an unclosed CDATA section" };
        return;
      }
      yield { kind: "cdata", start, end };
      pos = end + 3;
      continue;
    }
    if (svg.startsWith("<?", pos)) {
      const end = svg.indexOf("?>", pos + 2);
      if (end < 0) {
        yield { kind: "error", message: "svg contains an unclosed processing instruction" };
        return;
      }
      yield { kind: "instruction", start: pos + 2, end };
      pos = end + 2;
      continue;
    }
    if (svg.startsWith("<!", pos)) {
      yield { kind: "declaration" };
      pos = afterMarkup(svg, pos + 2, true);
      continue;
    }
    if (svg.startsWith("</", pos)) {
      const end = svg.indexOf(">", pos + 2);
      if (end < 0) {
        yield { kind: "error", message: "svg contains an unclosed closing tag" };
        return;
      }
      yield { kind: "close", local: localName(svg.slice(pos + 2, end).trim()), end: end + 1 };
      pos = end + 1;
      continue;
    }

    const tagStart = afterSpace(svg, pos + 1);
    pos = tagStart;
    while (pos < svg.length && /[A-Za-z0-9_.:-]/.test(svg[pos]!)) pos++;
    if (pos === tagStart) {
      yield { kind: "error", message: "svg contains malformed tag markup" };
      continue;
    }
    const tag = svg.slice(tagStart, pos);
    const local = localName(tag);
    yield { kind: "open", tag, local, start: lt };
    let selfClosing = false;
    let previousEnd = pos;
    while (pos < svg.length) {
      const nameStart = afterSpace(svg, pos);
      const spaced = nameStart > previousEnd;
      pos = nameStart;
      if (pos === svg.length) {
        yield { kind: "error", message: `svg tag <${tag}> is not closed` };
        return;
      }
      if (svg[pos] === ">") { pos++; break; }
      if (svg.startsWith("/>", pos)) { selfClosing = true; pos += 2; break; }

      while (pos < svg.length && /[^\s=/>"'<]/.test(svg[pos]!)) pos++;
      if (pos === nameStart) {
        yield { kind: "error", message: `svg tag <${tag}> has malformed attributes` };
        pos = afterMarkup(svg, pos, false);
        break;
      }
      const name = svg.slice(nameStart, pos);
      let start = pos;
      let end = pos;
      let quoted = false;
      pos = afterSpace(svg, pos);
      if (svg[pos] === "=") {
        pos = afterSpace(svg, pos + 1);
        if (pos === svg.length) {
          yield { kind: "error", message: `svg attribute ${name} is missing a value` };
          return;
        }
        const quote = svg[pos];
        if (quote === '"' || quote === "'") {
          quoted = true;
          start = pos + 1;
          end = svg.indexOf(quote, start);
          if (end < 0) {
            yield { kind: "error", message: `svg attribute ${name} has an unclosed quote` };
            return;
          }
          pos = end + 1;
        } else {
          start = pos;
          while (pos < svg.length && /[^\s/>]/.test(svg[pos]!)) pos++;
          end = pos;
        }
      }
      previousEnd = quoted ? end + 1 : end;
      yield { kind: "attribute", attribute: { tag, local, name, value: svg.slice(start, end), start, end, quoted, spaced } };
    }
    yield { kind: "endOpen", local, selfClosing, end: pos };
  }
}

/** Every attribute of every opening tag, read exactly as sanitizeSvg reads markup. Linear time. */
export function* svgAttributes(svg: string): Generator<SvgAttribute> {
  let styleDepth = 0;
  for (const token of scanSvg(svg)) {
    if (token.kind === "error") throw new TypeError(token.message);
    if (token.kind === "declaration") throw new TypeError(SVG_DECLARATION_ERROR);
    if (token.kind === "endOpen" && token.local === "style" && !token.selfClosing) styleDepth++;
    if (token.kind === "close" && token.local === "style" && styleDepth > 0) styleDepth--;
    if (token.kind === "attribute" && styleDepth === 0) yield token.attribute;
  }
}

/** The attributes named `href` or `<prefix>:href` (case-sensitive, as XML renderers read them). */
export function* svgHrefs(svg: string): Generator<SvgAttribute> {
  for (const attr of svgAttributes(svg)) {
    if (attr.name === "href" || attr.name.endsWith(":href")) yield attr;
  }
}

/** The service binding identifies an inline PNG or JPEG by its base64 data. */
export function inlineImageData(value: string): string | undefined {
  const data = /^data:image\/(?:png|jpeg|jpg);base64,([A-Za-z0-9+/=\s]+)$/i.exec(value)?.[1];
  return data?.replace(/\s+/g, "");
}

/** Local renderers read data URIs. Only expand keys in quoted image hrefs of the sanitized SVG. */
export function inlineSvgPictures(svg: string, pictures?: ReadonlyMap<string, SvgPicture>): string {
  if (!pictures?.size) return svg;
  const uris = new Map<string, string>();
  const parts: string[] = [];
  let pos = 0;
  for (const { local, value, start, end, quoted } of svgHrefs(svg)) {
    if (!quoted || local !== "image") continue;
    const key = decodeXmlEntities(value).trim();
    const picture = pictures.get(key);
    if (!picture) continue;
    let uri = uris.get(key);
    if (!uri) {
      const { buffer, byteOffset, byteLength } = picture.bytes;
      uri = `data:${picture.contentType};base64,${Buffer.from(buffer, byteOffset, byteLength).toString("base64")}`;
      uris.set(key, uri);
    }
    parts.push(svg.slice(pos, start), uri);
    pos = end;
  }
  parts.push(svg.slice(pos));
  return parts.join("");
}
