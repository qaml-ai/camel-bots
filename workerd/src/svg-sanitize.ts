// Hardened SVG sanitizer & PNG filename validator ported from src/runtime/image-render.ts
// Zero Node.js dependencies (uses standard Web TextEncoder for Cloudflare workerd).

export const IMAGE_RENDER_LIMITS = Object.freeze({
  /** Maximum UTF-8 byte length of an SVG input string (256 KiB). */
  svgBytes: 256 * 1024,
  /** Maximum width or height in pixels for rendered/encoded PNGs. */
  maxDimension: 2048,
  /** Maximum pixel count (2048 * 2048). */
  maxPixels: 4_194_304,
  /** Maximum encoded PNG size in bytes (8 MiB, readable via ctx.files.read). */
  maxOutputBytes: 8 * 1024 * 1024,
  /** Maximum local renders/encodes per event (shared between renderSvg and encodePng). */
  perEvent: 16,
  /** Maximum length of a CSS background color string. */
  maxBackgroundChars: 64,
  /** Maximum PNG filename length (matches FILE_LIMITS.name in src/discord/files.ts). */
  maxNameChars: 100,
});

const PNG_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
const TEXT_ENCODER = new TextEncoder();

/** Validate and normalize an optional output `.png` file name (matches src/discord/files.ts rules). */
export function normalizePngName(name: unknown, fallback: string): string {
  if (name === undefined || name === null) return fallback;
  if (typeof name !== "string") throw new TypeError("name must be a string");
  const trimmed = name.trim();
  if (!trimmed) throw new TypeError("name must not be empty");
  const withExt = trimmed.includes(".") ? trimmed : `${trimmed}.png`;
  if (withExt.length > IMAGE_RENDER_LIMITS.maxNameChars || !PNG_NAME.test(withExt)) {
    throw new TypeError(
      `name must be up to ${IMAGE_RENDER_LIMITS.maxNameChars} letters, digits, ".", "_" or "-", ending in .png`,
    );
  }
  if (!withExt.toLowerCase().endsWith(".png")) {
    throw new TypeError("name must end with .png");
  }
  return withExt;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  colon: ":",
  tab: "\t",
  newline: "\n",
  nbsp: " ",
};

/** Decode XML numeric and common named character references (used to prevent entity-obfuscated URLs). */
function decodeXmlEntities(value: string): string {
  return value.replace(
    /&(?:#x([0-9a-fA-F]+)|#([0-9]+)|([A-Za-z]+));/g,
    (whole, hex?: string, dec?: string, named?: string) => {
      if (hex !== undefined) {
        const cp = Number.parseInt(hex, 16);
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : whole;
      }
      if (dec !== undefined) {
        const cp = Number.parseInt(dec, 10);
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : whole;
      }
      return named && Object.hasOwn(NAMED_ENTITIES, named.toLowerCase())
        ? NAMED_ENTITIES[named.toLowerCase()]!
        : whole;
    },
  );
}

/** Strip CSS comments and decode CSS backslash escapes so `u\72l(...)` or `@\69mport` cannot bypass checks. */
function normalizeCss(css: string): string {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  return withoutComments
    .replace(/\\(?:\r\n|[\r\n\f])/g, "")
    .replace(/\\([0-9a-fA-F]{1,6})[ \t\r\n\f]?|\\([\s\S])/g, (_whole, hex?: string, literal?: string) => {
      if (hex !== undefined) {
        const cp = Number.parseInt(hex, 16);
        return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "\ufffd";
      }
      return literal ?? "";
    });
}

const SAFE_FRAGMENT = /^#[A-Za-z0-9_.:-]+$/;
const SAFE_DATA_IMAGE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;

/**
 * Strict allowlist for SVG resource references (`href`, `*:href`, `src`, CSS `url(...)`).
 * Only local `#fragment` references and inline base64 raster images (`png`, `jpeg`, `webp`, `gif`) are permitted.
 * Everything else (`http:`, `https:`, `file:`, `ftp:`, `//`, relative paths, `data:image/svg+xml`, etc.) is rejected.
 */
export function isSafeSvgRef(raw: string): boolean {
  const decoded = decodeXmlEntities(raw).trim();
  if (!decoded || /[\x00-\x1f\x7f]/.test(decoded)) return false;
  if (SAFE_FRAGMENT.test(decoded)) return true;
  if (SAFE_DATA_IMAGE.test(decoded)) return true;
  return false;
}

const FORBIDDEN_ELEMENTS = new Set([
  "script",
  "foreignobject",
  "iframe",
  "embed",
  "object",
  "audio",
  "video",
  "include",
]);

function checkCssBlock(rawCss: string, where: string): void {
  const css = normalizeCss(decodeXmlEntities(rawCss));
  if (/@import\b/i.test(css)) {
    throw new TypeError(`${where} must not use @import`);
  }
  const urlRe = /\burl\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi;
  let match: RegExpExecArray | null;
  while ((match = urlRe.exec(css)) !== null) {
    const target = match[1] ?? match[2] ?? match[3] ?? "";
    if (!isSafeSvgRef(target)) {
      throw new TypeError(
        `${where} must not reference external resources: only #fragment and inline data:image/(png|jpeg|webp|gif);base64,... are allowed`,
      );
    }
  }
}

function checkAttribute(rawName: string, rawValue: string): void {
  const lower = rawName.toLowerCase();
  const colon = lower.lastIndexOf(":");
  const local = colon >= 0 ? lower.slice(colon + 1) : lower;

  // XML namespace declarations (`xmlns` / `xmlns:*`) are identifiers, never fetched.
  if (lower === "xmlns" || lower.startsWith("xmlns:")) return;

  if (lower === "xml:base") {
    throw new TypeError("svg must not use xml:base");
  }

  if (local === "href" || local === "src") {
    if (!isSafeSvgRef(rawValue)) {
      throw new TypeError(
        `svg ${rawName} must only reference #fragment or inline data:image/(png|jpeg|webp|gif);base64,... data URIs`,
      );
    }
    return;
  }

  if (local === "style") {
    checkCssBlock(rawValue, "svg style attribute");
    return;
  }

  // Presentation attributes like fill="url(#grad)", clip-path="url(#c)", filter="url(#f)".
  if (rawValue.includes("(") || rawValue.includes("\\") || rawValue.includes("&#")) {
    const normalized = normalizeCss(decodeXmlEntities(rawValue));
    const urlRe = /\burl\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi;
    let match: RegExpExecArray | null;
    while ((match = urlRe.exec(normalized)) !== null) {
      const target = match[1] ?? match[2] ?? match[3] ?? "";
      if (!isSafeSvgRef(target)) {
        throw new TypeError(
          `svg ${rawName} must not reference external resources: only #fragment and inline data:image/(png|jpeg|webp|gif);base64,... are allowed`,
        );
      }
    }
  }
}

/**
 * Validate and sanitize an SVG string before handing it to resvg.
 * Uses a quote-aware scanner (no naive regex tag matching) to prevent SSRF, LFI, XXE, and DoS.
 * Returns the sanitized SVG string with XML comments stripped.
 */
export function sanitizeSvg(svg: string): string {
  if (typeof svg !== "string") throw new TypeError("svg must be a string");
  if (svg.includes("\0")) throw new TypeError("svg must not contain null bytes");
  if (!svg.trim()) throw new TypeError("svg must not be empty");
  const rawBytes = TEXT_ENCODER.encode(svg).byteLength;
  if (rawBytes > IMAGE_RENDER_LIMITS.svgBytes) {
    throw new RangeError(
      `svg is ${rawBytes} bytes; at most ${IMAGE_RENDER_LIMITS.svgBytes} bytes (256 KiB)`,
    );
  }

  const out: string[] = [];
  const len = svg.length;
  let i = 0;
  let hasSvgRoot = false;
  let inStyle = false;
  let styleBuf = "";

  const push = (chunk: string) => {
    out.push(chunk);
    if (inStyle) styleBuf += chunk;
  };

  while (i < len) {
    const lt = svg.indexOf("<", i);
    if (lt === -1) {
      push(svg.slice(i));
      break;
    }
    if (lt > i) push(svg.slice(i, lt));
    i = lt;

    // Comment: <!-- ... -->
    if (svg.startsWith("<!--", i)) {
      const end = svg.indexOf("-->", i + 4);
      if (end === -1) throw new TypeError("svg contains an unclosed XML comment");
      i = end + 3;
      continue;
    }

    // CDATA: <![CDATA[ ... ]]>
    if (svg.startsWith("<![CDATA[", i)) {
      const end = svg.indexOf("]]>", i + 9);
      if (end === -1) throw new TypeError("svg contains an unclosed CDATA section");
      const content = svg.slice(i + 9, end);
      out.push(svg.slice(i, end + 3));
      if (inStyle) styleBuf += content;
      i = end + 3;
      continue;
    }

    // DTD / ENTITY / other `<!...` declarations: always refused (prevents XXE & billion-laughs).
    if (svg.startsWith("<!", i)) {
      throw new TypeError("svg must not contain DOCTYPE, ENTITY, or DTD declarations");
    }

    // Processing instructions: only `<?xml ...?>` is permitted (reject `<?xml-stylesheet ...?>` etc.).
    if (svg.startsWith("<?", i)) {
      const end = svg.indexOf("?>", i + 2);
      if (end === -1) throw new TypeError("svg contains an unclosed processing instruction");
      const body = svg.slice(i + 2, end);
      if (!/^xml(?:\s|$)/i.test(body)) {
        throw new TypeError(
          "svg must not contain XML processing instructions (such as xml-stylesheet)",
        );
      }
      out.push(svg.slice(i, end + 2));
      i = end + 2;
      continue;
    }

    // Closing tag: </name>
    if (svg.startsWith("</", i)) {
      const end = svg.indexOf(">", i + 2);
      if (end === -1) throw new TypeError("svg contains an unclosed closing tag");
      const closeName = svg.slice(i + 2, end).trim().toLowerCase();
      const colon = closeName.lastIndexOf(":");
      const local = colon >= 0 ? closeName.slice(colon + 1) : closeName;
      if (inStyle && local === "style") {
        checkCssBlock(styleBuf, "svg <style>");
        inStyle = false;
        styleBuf = "";
      }
      out.push(svg.slice(i, end + 1));
      i = end + 1;
      continue;
    }

    // Opening or self-closing tag: scan quote-aware to its closing `>`.
    let cursor = i + 1;
    while (cursor < len && /\s/.test(svg[cursor]!)) cursor++;
    const nameStart = cursor;
    while (cursor < len && /[A-Za-z0-9_.:-]/.test(svg[cursor]!)) cursor++;
    const tagName = svg.slice(nameStart, cursor);
    if (!tagName) throw new TypeError("svg contains malformed tag markup");

    const lowerTag = tagName.toLowerCase();
    const colon = lowerTag.lastIndexOf(":");
    const localTag = colon >= 0 ? lowerTag.slice(colon + 1) : lowerTag;
    if (FORBIDDEN_ELEMENTS.has(localTag)) {
      throw new TypeError(`svg element <${tagName}> is not allowed`);
    }
    if (localTag === "svg") hasSvgRoot = true;

    let selfClosing = false;
    while (cursor < len) {
      while (cursor < len && /\s/.test(svg[cursor]!)) cursor++;
      if (cursor >= len) throw new TypeError(`svg tag <${tagName}> is not closed`);
      if (svg[cursor] === ">") {
        cursor++;
        break;
      }
      if (svg[cursor] === "/" && svg[cursor + 1] === ">") {
        selfClosing = true;
        cursor += 2;
        break;
      }

      // Attribute name
      const attrStart = cursor;
      while (cursor < len && /[^\s=/>"'<]/.test(svg[cursor]!)) cursor++;
      const attrName = svg.slice(attrStart, cursor);
      if (!attrName) throw new TypeError(`svg tag <${tagName}> has malformed attributes`);

      while (cursor < len && /\s/.test(svg[cursor]!)) cursor++;
      let attrValue = "";
      if (svg[cursor] === "=") {
        cursor++;
        while (cursor < len && /\s/.test(svg[cursor]!)) cursor++;
        if (cursor >= len) throw new TypeError(`svg attribute ${attrName} is missing a value`);
        const quote = svg[cursor];
        if (quote === '"' || quote === "'") {
          cursor++;
          const valStart = cursor;
          const valEnd = svg.indexOf(quote, cursor);
          if (valEnd === -1) throw new TypeError(`svg attribute ${attrName} has an unclosed quote`);
          attrValue = svg.slice(valStart, valEnd);
          cursor = valEnd + 1;
        } else {
          const valStart = cursor;
          while (cursor < len && /[^\s/>]/.test(svg[cursor]!)) cursor++;
          attrValue = svg.slice(valStart, cursor);
        }
      }
      checkAttribute(attrName, attrValue);
    }

    if (inStyle) {
      // Nested tag inside <style> shouldn't happen in valid SVG; check any accumulated CSS.
      checkCssBlock(styleBuf, "svg <style>");
    }
    if (localTag === "style" && !selfClosing) {
      inStyle = true;
      styleBuf = "";
    }
    out.push(svg.slice(i, cursor));
    i = cursor;
  }

  if (inStyle) checkCssBlock(styleBuf, "svg <style>");
  if (!hasSvgRoot) throw new TypeError("svg must contain an <svg> root element");
  return out.join("");
}

export function checkDimension(value: unknown, name: string): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > IMAGE_RENDER_LIMITS.maxDimension
  ) {
    throw new RangeError(`${name} must be an integer from 1 to ${IMAGE_RENDER_LIMITS.maxDimension}`);
  }
  return value;
}
