import type { GameStatus } from "../types.ts";

export const MAX_BYTES = 65_536;
export const MAGIC = Buffer.from("00ffff00fefefefefdfdfdfd12345678", "hex");
export const text = (value: unknown): string => typeof value === "string" ? value.slice(0, 1024) : "";
export const count = (value: unknown): number => Number.isSafeInteger(Number(value)) && Number(value) >= 0 ? Math.min(Number(value), 1_000_000) : 0;
const object = (value: unknown): Record<string, any> => value && typeof value === "object" && !Array.isArray(value) ? value : {};
export function rawFields(value: Record<string, unknown>): Record<string, unknown> {
  // Only explicitly selected protocol fields reach here. Bound nesting, strings, lists and total JSON too.
  const trim = (v: unknown, depth: number): unknown => {
    if (typeof v === "string") return text(v);
    if (v === null || typeof v === "boolean" || typeof v === "number") return v;
    if (!depth) return null;
    if (Array.isArray(v)) return v.slice(0, 20).map(x => trim(x, depth - 1));
    return Object.fromEntries(Object.entries(object(v)).slice(0, 32).map(([k, x]) => [k.slice(0, 64), trim(x, depth - 1)]));
  };
  const result: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value)) {
    if (val === undefined) continue;
    result[key] = trim(val, 3);
    if (Buffer.byteLength(JSON.stringify(result)) > 8192) delete result[key];
  }
  return result;
}
export function varint(value: number): Buffer {
  const bytes = []; let n = value >>> 0;
  do { let b = n & 127; n >>>= 7; if (n) b |= 128; bytes.push(b); } while (n);
  return Buffer.from(bytes);
}
/** Undefined means a fragmented prefix, not a malformed packet. */
export function readVarint(bytes: Buffer, start = 0): { value: number; end: number } | undefined {
  let value = 0;
  for (let i = 0; i < 5; i++) {
    if (start + i >= bytes.length) return undefined;
    const b = bytes[start + i];
    if (i === 4 && (b & 0xf0)) throw new Error("Invalid VarInt");
    value += (b & 127) * 2 ** (7 * i);
    if (!(b & 128)) return { value, end: start + i + 1 };
  }
  throw new Error("Invalid VarInt");
}
export const frame = (bytes: Buffer) => Buffer.concat([varint(bytes.length), bytes]);
export function minecraftRequest(host: string, port: number): Buffer {
  const name = Buffer.from(host); const p = Buffer.alloc(2); p.writeUInt16BE(port);
  const ping = Buffer.alloc(9); ping[0] = 1; ping.writeBigInt64BE(BigInt(Date.now()), 1);
  return Buffer.concat([frame(Buffer.concat([Buffer.from([0]), varint(-1), varint(name.length), name, p, Buffer.from([1])])), Buffer.from([1, 0]), frame(ping)]);
}
function motd(v: unknown, depth = 0): string {
  if (depth > 8) return "";
  if (typeof v === "string") return text(v);
  if (Array.isArray(v)) return v.slice(0, 32).map(x => motd(x, depth + 1)).join("").slice(0, 1024);
  const o = object(v);
  return (text(o.text) + motd(o.extra, depth + 1)).slice(0, 1024);
}
export function parseMinecraft(bytes: Buffer): GameStatus | undefined {
  const packet = readVarint(bytes); if (!packet) return;
  if (packet.value > MAX_BYTES || packet.value < 2) throw new Error("Invalid Minecraft packet size");
  if (bytes.length < packet.end + packet.value) return;
  const end = packet.end + packet.value;
  if (bytes[packet.end] !== 0) throw new Error("Expected Minecraft status");
  const length = readVarint(bytes, packet.end + 1);
  if (!length || length.end + length.value !== end) throw new Error("Invalid Minecraft JSON length");
  const v = object(JSON.parse(bytes.toString("utf8", length.end, end)));
  if (!v.players || !v.version) throw new Error("Invalid Minecraft status");
  const p = object(v.players), version = object(v.version);
  const sample = Array.isArray(p.sample) ? p.sample.slice(0, 20).map(x => ({ name: text(object(x).name), id: text(object(x).id) })) : undefined;
  return { online: true, motd: motd(v.description), players: { online: count(p.online), max: count(p.max), ...(sample ? { sample } : {}) }, version: text(version.name), latencyMs: 0,
    raw: rawFields({ version, description: v.description, enforcesSecureChat: v.enforcesSecureChat }) };
}
export function bedrockRequest(nonce: Buffer): Buffer {
  return Buffer.concat([Buffer.from([1]), nonce, MAGIC, Buffer.alloc(8)]);
}
export function parseBedrock(bytes: Buffer, nonce?: Buffer): GameStatus {
  if (bytes.length < 35 || bytes[0] !== 0x1c || !bytes.subarray(17, 33).equals(MAGIC) || (nonce && !bytes.subarray(1, 9).equals(nonce))) throw new Error("Invalid Bedrock pong");
  const length = bytes.readUInt16BE(33);
  if (35 + length !== bytes.length) throw new Error("Invalid Bedrock MOTD length");
  const fields = bytes.toString("utf8", 35).split(";");
  if (!["MCPE", "MCEE"].includes(fields[0]) || fields.length < 6) throw new Error("Invalid Bedrock status");
  return { online: true, name: text(fields[1]), motd: text(fields[1]), version: text(fields[3]), players: { online: count(fields[4]), max: count(fields[5]) }, map: text(fields[7]), latencyMs: 0,
    raw: rawFields({ edition: fields[0], protocol: fields[2], serverId: fields[6], gameMode: fields[8] }) };
}
class Reader {
  pos = 0;
  readonly bytes: Buffer;
  constructor(bytes: Buffer) { this.bytes = bytes; }
  take(n: number): Buffer { if (this.pos + n > this.bytes.length) throw new Error("Truncated Source response"); const b = this.bytes.subarray(this.pos, this.pos + n); this.pos += n; return b; }
  byte() { return this.take(1)[0]; }
  string() { const end = this.bytes.indexOf(0, this.pos); if (end < 0) throw new Error("Unterminated Source string"); const s = this.bytes.toString("utf8", this.pos, end); this.pos = end + 1; return text(s); }
}
export function parseSource(bytes: Buffer): GameStatus {
  const r = new Reader(bytes);
  if (r.take(4).readInt32LE() !== -1 || r.byte() !== 0x49) throw new Error("Expected A2S_INFO");
  const protocol = r.byte(), name = r.string(), map = r.string(), folder = r.string(), game = r.string(), appId = r.take(2).readUInt16LE();
  const online = r.byte(), max = r.byte(), bots = r.byte(), serverType = r.byte(), environment = r.byte(), password = r.byte(), vac = r.byte();
  // The Ship has three bytes before the version; its modern app ID is 2400.
  if (appId === 2400) r.take(3);
  const version = r.string();
  const extra: Record<string, unknown> = {};
  if (r.pos < bytes.length) {
    const flags = r.byte();
    if (flags & 0x80) extra.port = r.take(2).readUInt16LE();
    if (flags & 0x10) extra.steamId = r.take(8).readBigUInt64LE().toString();
    if (flags & 0x40) { extra.spectatorPort = r.take(2).readUInt16LE(); extra.spectatorName = r.string(); }
    if (flags & 0x20) extra.keywords = r.string();
    if (flags & 0x01) extra.gameId = r.take(8).readBigUInt64LE().toString();
  }
  return { online: true, name, map, version, players: { online, max }, latencyMs: 0, raw: rawFields({ protocol, folder, game, appId, bots, serverType, environment, password: !!password, vac: !!vac, ...extra }) };
}
export function parseSourcePlayers(bytes: Buffer): Array<{ name: string }> {
  const r = new Reader(bytes);
  if (r.take(4).readInt32LE() !== -1 || r.byte() !== 0x44) throw new Error("Expected A2S_PLAYER");
  const n = r.byte(), result = [];
  for (let i = 0; i < n; i++) { r.byte(); const name = r.string(); r.take(8); if (i < 20) result.push({ name }); }
  return result;
}
/** Uncompressed Source split packets, at most 16 pieces and 64 KiB after joining. */
export class SourcePackets {
  private id?: number;
  private total?: number;
  private parts = new Map<number, Buffer>();
  private bytes = 0;
  add(b: Buffer): Buffer | undefined {
    if (b.length < 5) throw new Error("Truncated Source packet");
    if (b.readInt32LE() === -1) return b;
    if (b.length < 12 || b.readInt32LE() !== -2) throw new Error("Invalid Source packet");
    const id = b.readUInt32LE(4), total = b[8], index = b[9];
    if (id & 0x80000000) throw new Error("Compressed Source responses are not supported");
    if (!total || total > 16 || index >= total || (this.id !== undefined && (id !== this.id || total !== this.total))) throw new Error("Invalid Source fragments");
    this.id = id; this.total = total;
    if (!this.parts.has(index)) { this.bytes += b.length - 12; this.parts.set(index, b.subarray(12)); }
    if (this.bytes > MAX_BYTES) throw new Error("Source response too large");
    if (this.parts.size !== total) return;
    return Buffer.concat(Array.from({ length: total }, (_, i) => this.parts.get(i)!));
  }
}
export function parseFivem(info: unknown, people: unknown): GameStatus {
  const i = object(info), vars = object(i.vars);
  if (!Array.isArray(people) || !i.vars) throw new Error("Invalid FiveM status");
  return { online: true, name: text(vars.sv_projectName || vars.sv_hostname), motd: text(vars.sv_projectDesc), version: text(i.server),
    players: { online: people.length, max: count(vars.sv_maxClients || vars.sv_maxclients), sample: people.slice(0, 20).map(p => ({ name: text(object(p).name) })) }, latencyMs: 0,
    raw: rawFields({ server: i.server, version: i.version, resources: i.resources, projectName: vars.sv_projectName, projectDesc: vars.sv_projectDesc, gameName: vars.gamename }) };
}
