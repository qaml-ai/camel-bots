/** Only image/media slots, never ordinary text, links or arbitrary object properties. */
const object = (value: unknown): value is Record<string, any> => !!value && typeof value === "object" && !Array.isArray(value);

export function mapPictureMedia(value: unknown, image: (url: unknown) => unknown): unknown {
  if (!object(value)) return value;
  const media = (value: unknown): unknown => {
    if (!object(value)) return value;
    const url = image(value.url);
    return url === undefined ? undefined : { ...value, url };
  };
  const icon = (value: unknown): unknown => {
    if (!object(value)) return value;
    const out = { ...value };
    for (const key of ["icon_url", "iconUrl"]) if (key in out) {
      const url = image(out[key]);
      if (url === undefined) delete out[key]; else out[key] = url;
    }
    return out;
  };
  const layout = (value: unknown): unknown[] => {
    if (!object(value)) return [value];
    if (value.type === "container" && Array.isArray(value.components)) {
      const components = value.components.flatMap(layout);
      return components.length || !value.components.length ? [{ ...value, components }] : [];
    }
    if (value.type === "section" && value.accessory?.type === "thumbnail") {
      const accessory = media(value.accessory);
      return accessory ? [{ ...value, accessory }] : (Array.isArray(value.text) ? value.text : [value.text]).map(text => ({ type: "text", content: text }));
    }
    if (value.type === "gallery" && Array.isArray(value.items)) {
      const items = value.items.map(media).filter(item => item !== undefined);
      return items.length || !value.items.length ? [{ ...value, items }] : [];
    }
    if (value.type === "file" || value.type === "thumbnail") {
      const item = media(value);
      return item === undefined ? [] : [item];
    }
    return [value];
  };
  const out = { ...value };
  if (Array.isArray(value.embeds)) out.embeds = value.embeds.flatMap(embed => {
    if (!object(embed)) return [embed];
    const out = { ...embed };
    for (const key of ["image", "thumbnail"]) if (key in out) {
      const shown = media(out[key]);
      if (shown === undefined) delete out[key]; else out[key] = shown;
    }
    for (const key of ["author", "footer"]) if (key in out) out[key] = icon(out[key]);
    return !Object.keys(out).length && Object.keys(embed).length ? [] : [out];
  });
  if (Array.isArray(value.layout)) out.layout = value.layout.flatMap(layout);
  return out;
}
