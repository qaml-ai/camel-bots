// read_sdk_reference's parts (src/api/sdk-reference.ts): camelRun cuts a tool's result at 32,000 characters, so the
// bot SDK's types go in parts that each fit, and that together are the .d.ts check typechecks against.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SDK_BODIES, SDK_DECLARATION_CHARACTERS, SDK_DECLARATIONS, SDK_PART_CHARACTERS, SDK_PARTS, sdkReference, searchSdkReference } from "../src/api/sdk-reference.ts";
import { BOT_SDK } from "../src/runtime/index.ts";

/** camelRun's SANDBOX_LIMITS.outputCharacters: a direct tool call's text past it is cut. */
const CAMELRUN_CUT = 32_000;

test("the SDK's types in parts: each fits camelRun's 32,000 characters, header included, and together they are the .d.ts", () => {
  // Answered whole (about 60,000), camel-builder saw ctx.voice and the Manifest's listen and speak cut off (2026-10-18).
  assert.ok(BOT_SDK.length > CAMELRUN_CUT, "the .d.ts outgrew one result: why it is in parts");
  assert.ok(SDK_PARTS >= 2);
  assert.ok(SDK_PART_CHARACTERS < CAMELRUN_CUT);
  for (let part = 1; part <= SDK_PARTS; part++) {
    const text = sdkReference(part);
    assert.ok(text.length <= SDK_PART_CHARACTERS, `part ${part}: ${text.length} characters`);
    assert.ok(text.startsWith(`// The "camel-bots" module's types, part ${part} of ${SDK_PARTS}. Read only the part(s) relevant to the APIs your bot uses`), text.slice(0, 140));
    assert.ok(text.includes(SDK_BODIES[part - 1]!));
  }
  assert.equal(SDK_BODIES.join("\n"), BOT_SDK);
  assert.equal(sdkReference(), sdkReference(1));
  assert.equal(sdkReference(SDK_PARTS + 1), `No part ${SDK_PARTS + 1}: the bot SDK's types are in parts 1 to ${SDK_PARTS}.`);
  assert.match(sdkReference(0), /^No part 0/);
});

test("every part's header says where ctx, ctx.discord, ctx.voice and the Manifest are, and each is whole in one part", () => {
  const header = sdkReference(1).split("\n\n")[0]!;
  const where = (name: string) => [...header.matchAll(/^\/\/ {3}part (\d+): (.*)$/gm)].find(([, , names]) => names!.split(", ").includes(name))?.[1];
  for (const name of ["Ctx", "Discord", "DiscordMessages", "DiscordChannels", "DiscordMembers", "DiscordServers", "Voice", "VoiceOutput", "VoiceAudio", "VoiceRecording", "Manifest", "SpeechEvent", "Bot", "CommandOption"]) assert.ok(where(name), name);
  assert.match(header, /ctx\.discord \(the Discord interface and the four it extends: DiscordMessages, DiscordChannels, DiscordMembers, DiscordServers\), ctx\.voice \(Voice\)/);
  const holds = (pattern: RegExp) => SDK_BODIES.filter(body => pattern.test(body)).length;
  assert.equal(holds(/^ {2}export interface Voice extends VoiceOutput \{\n {4}join\(/m), 1, "ctx.voice is in one part");
  assert.ok(SDK_BODIES[Number(where("Ctx")) - 1]!.includes("    discord: Discord;\n"));
  assert.ok(SDK_BODIES[Number(where("Ctx")) - 1]!.includes("    voice: Voice;\n"));
  assert.ok(SDK_BODIES[Number(where("Manifest")) - 1]!.includes("listen?: boolean;"));
  assert.ok(SDK_BODIES[Number(where("Ctx")) - 1]!.includes("export interface Ctx {"));
  // No declaration is cut: each part starts at one of the module's top-level lines.
  for (const body of SDK_BODIES.slice(1)) assert.match(body, /^ {2}(export |\/\*\*|interface |type |const |function )/);
});

test("no declaration outgrows a part: Ctx, ctx.discord's interfaces and the rest each fit with room", () => {
  // Ctx was one declaration of 27,000 characters (ctx.discord inside it) on 2026-10-29: a part can't split it.
  for (const declaration of SDK_DECLARATIONS) {
    const name = /^  export (?:interface|type|const|function) (\w+)/m.exec(declaration)?.[1] ?? declaration.slice(0, 60);
    assert.ok(declaration.length <= SDK_DECLARATION_CHARACTERS, `${name} is ${declaration.length} characters: split it (an interface it extends, or a member typed by one)`);
  }
});

test("page handlers and every @camel/ui component are discoverable in the SDK reference", () => {
  const reference = Array.from({ length: SDK_PARTS }, (_, i) => sdkReference(i + 1)).join("\n");
  for (const name of ["PageCall", "PageHandler", "Ui", "Page", "Section", "Text", "Stat", "Table", "List", "Chart", "Form", "Field", "Button", "Tabs", "Tab", "Image", "Settings", "Person", "Tag", "DiscordLink", "Window"]) {
    assert.match(reference, new RegExp(`export (?:interface|function) ${name}[<( ]`), name);
    assert.match(sdkReference(1).split("\n\n")[0]!, new RegExp(`\\b${name}\\b`), name);
  }
  assert.match(reference, /page compiler checks ui\/\*\.tsx/);
});

test("searchSdkReference returns only matching declarations under SDK_PART_CHARACTERS and falls back cleanly", () => {
  const voice = searchSdkReference("Voice");
  assert.ok(voice.length <= SDK_PART_CHARACTERS, `Voice search: ${voice.length}`);
  assert.match(voice, /^\/\/ SDK declarations matching "Voice" \(\d+ of \d+\):/);
  assert.match(voice, /export interface Voice extends VoiceOutput/);

  const images = searchSdkReference("renderSvg");
  assert.ok(images.length <= SDK_PART_CHARACTERS, `renderSvg search: ${images.length}`);
  assert.match(images, /renderSvg/);
  assert.ok(images.length < sdkReference(1).length, "keyword search is much smaller than a full part");

  // Case-insensitive match
  const discordMessages = searchSdkReference("discordmessages");
  assert.match(discordMessages, /export interface DiscordMessages/);

  // Very broad query stays strictly within SDK_PART_CHARACTERS and includes the part index when truncated
  const broad = searchSdkReference("string");
  assert.ok(broad.length <= SDK_PART_CHARACTERS, `broad search: ${broad.length}`);
  assert.match(broad, /more matching declarations omitted/);
  assert.match(broad, /\/\/   part 1:/);

  // Unknown keyword returns a helpful no-match header with the part index
  const missing = searchSdkReference("definitelyNotAnSdkSymbol12345");
  assert.match(missing, /No SDK declarations matched "definitelyNotAnSdkSymbol12345"/);
  assert.match(missing, /\/\/   part 1:/);

  // Blank query falls back to part 1
  assert.equal(searchSdkReference("   "), sdkReference(1));
});
