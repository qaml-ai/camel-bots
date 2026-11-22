import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
vi.mock("@/i18n", async original => {
  const actual = await original<typeof import("@/i18n")>();
  return { ...actual, useI18n: () => ({ locale: "en", t: actual.formatMessage }) };
});
import { COMMON_TIME_ZONES } from "@shared/bot-config";
import { Checkbox, CheckboxGroup, Combobox, RadioGroup, SearchField, Select, Switch, looseText, matchOptions } from "./controls";

const html = (element: React.ReactElement) => renderToStaticMarkup(element).replaceAll("&#x27;", "'");
/** Each input's attributes, whatever order React writes them in. */
const inputs = (markup: string) => [...markup.matchAll(/<input([^>]*)\/>/g)].map(([, attrs]) => Object.fromEntries([...attrs!.matchAll(/([a-z-]+)="([^"]*)"/g)].map(([, name, value]) => [name, value])));
const ZONES = COMMON_TIME_ZONES.map(([value, places]) => ({ value, label: value, detail: places }));
const TONES = [{ value: "friendly", label: "Friendly" }, { value: "formal", label: "Formal" }];

describe("Select", () => {
  it("is a field showing the chosen label, named and described as given, with no browser select to see", () => {
    const field = html(<Select id="tone" value="formal" choices={TONES} onChange={() => {}} describedBy="tone-help" required invalid />);
    expect(field).toMatch(/<button type="button" role="combobox"[^>]*id="tone"/);
    expect(field).toContain('class="dc-field dc-select"');
    expect(field).toContain('aria-describedby="tone-help"');
    expect(field).toContain('aria-required="true"');
    expect(field).toContain('aria-invalid="true"');
    expect(field).toContain("<span>Formal</span>");
    expect(field).toContain("dc-select-arrow");
    // Radix keeps a hidden select for forms; nobody sees it or reaches it.
    expect(field).not.toMatch(/<select(?! aria-hidden="true" tabindex="-1")/);
  });

  it("takes an empty value as a choice, and shows its placeholder while nothing is chosen", () => {
    expect(html(<Select value="" choices={[{ value: "", label: "Bot defaults" }, ...TONES]} onChange={() => {}} aria-label="Server" />)).toContain("<span>Bot defaults</span>");
    const empty = html(<Select value="" choices={TONES} placeholder="Pick a tone" onChange={() => {}} aria-label="Tone" />);
    expect(empty).toContain('<span class="dc-select-empty">Pick a tone</span>');
    expect(html(<Select value="gone" choices={TONES} onChange={() => {}} aria-label="Tone" size="sm" />)).toMatch(/class="dc-field dc-select is-sm".*<span>gone<\/span>/);
  });

  it("shows the chosen choice's icon before its words in the field", () => {
    const field = html(<Select value="idle" choices={[{ value: "idle", label: "Idle", icon: <svg aria-hidden="true" /> }]} onChange={() => {}} aria-label="Status" />);
    expect(field).toContain('<span><span class="dc-field-icon"><svg aria-hidden="true"></svg></span>Idle</span>');
  });

  it("with multiple, is a field listing the chosen labels, its list one of several", () => {
    const GAMES = [{ value: "gamer", label: "Gamer" }, { value: "reader", label: "Reader" }, { value: "artist", label: "Artist" }];
    const field = html(<Select multiple id="roles" value={["artist", "gamer"]} choices={GAMES} onChange={() => {}} placeholder="Make a selection" required describedBy="roles-note" aria-labelledby="roles-label" />);
    expect(field).toMatch(/^<button type="button" id="roles" role="combobox" aria-haspopup="listbox"/);
    expect(field).toContain('class="dc-field dc-select"');
    expect(field).toContain('aria-required="true"');
    expect(field).toContain('aria-describedby="roles-note"');
    expect(field).toContain('aria-labelledby="roles-label"');
    // In the choices' order, whatever order they were ticked in.
    expect(field).toContain("<span>Gamer, Artist</span>");
    const none = html(<Select multiple value={[]} choices={GAMES} onChange={() => {}} placeholder="Make a selection" aria-label="Roles" disabled />);
    expect(none).toContain('<span class="dc-select-empty">Make a selection</span>');
    expect(none).toMatch(/<button [^>]*disabled=""/);
  });
});

describe("Combobox", () => {
  it("finds options the way people type them", () => {
    expect(looseText("  América/New_York ")).toBe("america new york");
    expect(matchOptions(ZONES, "new york").map(zone => zone.value)).toEqual(["America/New_York"]);
    expect(matchOptions(ZONES, "sao paulo").map(zone => zone.value)).toEqual(["America/Sao_Paulo"]);
    expect(matchOptions(ZONES, "LISBON").map(zone => zone.value)).toEqual(["Europe/London"]);
    expect(matchOptions(ZONES, "").length).toBe(ZONES.length);
    expect(matchOptions(ZONES, "atlantis")).toEqual([]);
  });

  it("is a text box with a list: free shows what is typed, otherwise the chosen label", () => {
    const free = html(<Combobox free id="zone" value="tokyo" options={ZONES} onChange={() => {}} describedBy="zone-now" />);
    // Other props are the text box's.
    expect(inputs(html(<Combobox free id="zone" name="zone" value="UTC" options={ZONES} onChange={() => {}} onBlur={() => {}} />))[0]).toMatchObject({ id: "zone", name: "zone", role: "combobox" });
    expect(free).toMatch(/<input id="zone" type="text" role="combobox"/);
    expect(free).toContain('value="tokyo"');
    expect(free).toContain('aria-expanded="false"');
    expect(free).toContain('aria-autocomplete="list"');
    expect(free).toContain('aria-describedby="zone-now"');
    expect(free).not.toContain("<datalist");
    expect(html(<Combobox value="formal" options={TONES} onChange={() => {}} aria-label="Tone" />)).toContain('value="Formal"');
    expect(html(<Combobox value="x" options={TONES} onChange={() => {}} aria-label="Tone" invalid disabled />)).toMatch(/class="dc-field dc-combo is-off" data-invalid="true"/);
  });
});

describe("Checkbox and Switch", () => {
  it("draw their own box and switch on a real check box, the row a label", () => {
    const row = html(<Checkbox id="terms" label="I agree" description="Read them first." checked onCheckedChange={() => {}} />);
    expect(row).toMatch(/^<label class="dc-check-row"><input [^>]*\/><span class="dc-choice-words">/);
    // Named by its words alone; the description is said after the name.
    expect(inputs(row)).toEqual([{ id: "terms", type: "checkbox", class: "dc-checkbox", checked: "", "aria-labelledby": "terms-label", "aria-describedby": "terms-note" }]);
    expect(row).toContain('<span id="terms-label" class="dc-choice-label">I agree</span>');
    expect(inputs(html(<Checkbox label="Change for this server" aria-label="Change Greeting for this server" description="x" checked={false} />))[0]).not.toHaveProperty("aria-labelledby");
    // Said once, as the description: the words on screen are hidden from a screen reader.
    expect(row).toContain('<span id="terms-note" class="dc-choice-note" aria-hidden="true">Read them first.</span>');
    const alone = html(<Checkbox aria-label="Pick" className="m-1" checked={false} onCheckedChange={() => {}} />);
    expect(inputs(alone)).toEqual([{ "aria-label": "Pick", type: "checkbox", class: "dc-checkbox m-1" }]);
    expect(html(<Checkbox label="Off" checked={false} disabled />)).toContain('class="dc-check-row is-off"');

    expect(inputs(html(<Switch id="on" aria-describedby="on-help" checked onCheckedChange={() => {}} />))).toEqual([{ "aria-describedby": "on-help", id: "on", type: "checkbox", role: "switch", class: "dash-switch", checked: "" }]);
    const labelled = html(<Switch label="Welcome new members" description="Says hello." checked={false} />);
    expect(labelled).toMatch(/^<label class="dc-switch-row"><span class="dc-choice-words"><span id="[^"]+-label" class="dc-choice-label">Welcome new members<\/span>/);
    expect(labelled).toMatch(/<\/span><input [^>]*\/><\/label>$/);
    expect(inputs(labelled)[0]).toMatchObject({ role: "switch", class: "dash-switch", "aria-labelledby": expect.stringMatching(/-label$/), "aria-describedby": expect.stringMatching(/-note$/) });
  });
});

describe("Combobox with several", () => {
  const ROLES = [{ value: "mods", label: "@Mods" }, { value: "regs", label: "@Regulars" }, { value: "dm", label: "@DM" }];
  it("shows the chosen ones as chips with a cross each, named, and no placeholder once there are some", () => {
    const field = html(<Combobox multiple id="ping" value={["regs", "gone"]} options={ROLES} onChange={() => {}} chosenLabel="Chosen for Roles to ping" placeholder="Pick roles" />);
    expect(field).toMatch(/class="dc-field dc-combo is-many has-chips"/);
    expect(field).toContain('<ul class="dc-chips" aria-label="Chosen for Roles to ping">');
    expect([...field.matchAll(/<span class="dc-chip-name">([^<]*)<\/span>/g)].map(match => match[1])).toEqual(["@Regulars", "gone"]);
    expect(field).toContain('aria-label="Remove @Regulars"');
    expect(field).not.toContain("placeholder=");
    expect(inputs(field)[0]).toMatchObject({ id: "ping", role: "combobox", value: "" });
    expect(html(<Combobox multiple value={[]} options={ROLES} onChange={() => {}} placeholder="Pick roles" aria-label="Roles" />)).toContain('placeholder="Pick roles"');
  });
});

describe("RadioGroup", () => {
  it("is one group of real radios, the chosen one checked, a choice off by itself", () => {
    const rows = html(<RadioGroup aria-label="Look" name="look" value="compact" onChange={() => {}} choices={[
      { value: "cozy", label: "Cozy", description: "Pictures by every message." },
      { value: "compact", label: "Compact" },
      { value: "off", label: "Off", disabled: true },
    ]} />);
    expect(rows).toMatch(/^<div role="radiogroup" class="dc-radios" aria-label="Look">/);
    expect(inputs(rows).map(radio => [radio.type, radio.class, radio.name, radio.value, "checked" in radio, "disabled" in radio])).toEqual([
      ["radio", "dc-radio", "look", "cozy", false, false], ["radio", "dc-radio", "look", "compact", true, false], ["radio", "dc-radio", "look", "off", false, true],
    ]);
    expect(rows).toContain('<label class="dc-radio-row is-off">');
    expect(inputs(rows)[0]!["aria-describedby"]).toMatch(/-0-note$/);
    expect(inputs(rows)[0]!["aria-labelledby"]).toMatch(/-0-label$/);
    expect(rows).toContain('class="dc-choice-note" aria-hidden="true">Pictures by every message.</span>');
    expect(html(<RadioGroup aria-label="Often" variant="compact" value="a" onChange={() => {}} choices={[{ value: "a", label: "A" }]} />)).toContain('class="dc-radios is-compact"');
    expect(html(<RadioGroup aria-label="Often" variant="boxed" value="a" onChange={() => {}} choices={[{ value: "a", label: "A" }]} />)).toContain('class="dc-radios is-boxed"');
  });

  it("puts a choice's end beside its label, so pressing it doesn't pick", () => {
    const rows = html(<RadioGroup aria-label="Voice" value="rachel" onChange={() => {}} choices={[
      { value: "rachel", label: "Rachel", description: "Calm", end: <button type="button" aria-label="Play Rachel" /> },
      { value: "george", label: "George" },
    ]} />);
    expect(rows).toMatch(/<div class="dc-radio-row has-end"><label class="dc-radio-pick"><input [^>]*\/><span class="dc-choice-words">.*<\/label><div class="dc-radio-end"><button type="button" aria-label="Play Rachel"><\/button><\/div><\/div>/);
    expect(rows).toContain('<label class="dc-radio-row"><input');
  });
});

describe("CheckboxGroup", () => {
  it("is a named group of check boxes, the ticked ones checked, boxed as Discord's modals draw them", () => {
    const group = html(<CheckboxGroup aria-labelledby="days-label" aria-describedby="days-note" variant="boxed" value={["eve"]} onChange={() => {}} choices={[
      { value: "morn", label: "Mornings" }, { value: "eve", label: "Evenings", description: "After 6pm." }, { value: "off", label: "Never", disabled: true },
    ]} />);
    expect(group).toMatch(/^<div role="group" class="dc-checks is-boxed" aria-labelledby="days-label" aria-describedby="days-note"><label class="dc-check-row">/);
    expect(inputs(group).map(box => ["checked" in box, "disabled" in box])).toEqual([[false, false], [true, false], [false, true]]);
    expect(group).toContain('class="dc-choice-note" aria-hidden="true">After 6pm.</span>');
    expect(html(<CheckboxGroup aria-label="Days" value={[]} onChange={() => {}} choices={[{ value: "a", label: "A" }]} />)).toContain('class="dc-checks"');
  });
});

describe("SearchField", () => {
  it("has a magnifier while empty and a cross to clear once typed in, never the browser's", () => {
    const empty = html(<SearchField aria-label="Search members" placeholder="Search members" value="" onChange={() => {}} />);
    expect(empty).toContain('type="search"');
    expect(empty).toContain("dc-search-icon");
    expect(empty).not.toContain("Clear search");
    const typed = html(<SearchField id="find" size="sm" value="mochi" onChange={() => {}} />);
    expect(typed).toContain('class="dc-field dc-search is-sm"');
    expect(typed).toContain('aria-label="Clear search"');
    expect(html(<SearchField value="mochi" onChange={() => {}} disabled aria-label="Search" />)).not.toContain("Clear search");
  });
});
