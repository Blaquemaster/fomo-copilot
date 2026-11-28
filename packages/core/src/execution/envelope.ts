import { createHash } from "node:crypto";

import { decodeBase58, encodeBase58 } from "../ingest/base58.js";

export const ADDRESS_LOOKUP_PROGRAM = "AddressLookupTab1e1111111111111111111111111";

export interface LookupRef {
  account: string;
  writable: number[];
  readonly: number[];
}

export interface RawInstruction {
  programIndex: number;
  accountIndexes: number[];
  data: Uint8Array;
}

export interface ParsedEnvelope {
  version: "legacy" | "v0" | "v1";
  requiredSignatures: number;
  staticKeys: string[];
  lookups: LookupRef[];
  instructions: RawInstruction[];
  priorityFeeLamports: number;
  message: Uint8Array;
}

export interface LookupTableResolver {
  load(address: string): Promise<{ owner: string; data: Uint8Array } | null>;
}

export function hashBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function parseEnvelope(
  bytes: Uint8Array,
): { ok: true; envelope: ParsedEnvelope } | { ok: false; reason: string } {
  if (bytes.length === 0) return { ok: false, reason: "truncated_message" };
  const first = bytes[0] ?? 0;
  if ((first & 0x80) === 0) return parseLegacy(bytes);
  const version = first & 0x7f;
  if (version === 0) return parseV0(bytes);
  if (version === 1) return parseV1(bytes);
  return { ok: false, reason: "unsupported_version" };
}

export async function resolveAccountKeys(
  envelope: ParsedEnvelope,
  resolver: LookupTableResolver,
  slot: number,
): Promise<{ ok: true; keys: string[]; altPins: string[] } | { ok: false; reason: string }> {
  if (envelope.lookups.length === 0) return { ok: true, keys: envelope.staticKeys, altPins: [] };
  const writable: string[] = [];
  const readonly: string[] = [];
  const altPins: string[] = [];
  for (const lookup of envelope.lookups) {
    let loaded: { owner: string; data: Uint8Array } | null;
    try {
      loaded = await resolver.load(lookup.account);
    } catch {
      return { ok: false, reason: "address_lookup_unresolved" };
    }
    if (!loaded) return { ok: false, reason: "address_lookup_unresolved" };
    if (loaded.owner !== ADDRESS_LOOKUP_PROGRAM)
      return { ok: false, reason: "address_lookup_owner" };
    const table = readLookupTable(loaded.data, slot);
    if (!table.ok) return table;
    altPins.push(hashBytes(loaded.data));
    for (const index of lookup.writable) {
      const key = table.addresses[index];
      if (!key) return { ok: false, reason: "address_lookup_index" };
      writable.push(key);
    }
    for (const index of lookup.readonly) {
      const key = table.addresses[index];
      if (!key) return { ok: false, reason: "address_lookup_index" };
      readonly.push(key);
    }
  }
  return { ok: true, keys: [...envelope.staticKeys, ...writable, ...readonly], altPins };
}

function readLookupTable(
  data: Uint8Array,
  slot: number,
): { ok: true; addresses: string[] } | { ok: false; reason: string } {
  if (data.length < 56 || (data.length - 56) % 32 !== 0) {
    return { ok: false, reason: "address_lookup_data" };
  }
  const deactivation = readBig(data, 0);
  if (deactivation === null || deactivation <= BigInt(slot)) {
    return { ok: false, reason: "address_lookup_inactive" };
  }
  const addresses: string[] = [];
  for (let offset = 56; offset + 32 <= data.length; offset += 32) {
    addresses.push(encodeBase58(data.subarray(offset, offset + 32)));
  }
  return { ok: true, addresses };
}

function parseLegacy(
  bytes: Uint8Array,
): { ok: true; envelope: ParsedEnvelope } | { ok: false; reason: string } {
  return parseV0Body(bytes, 0, "legacy");
}

function parseV0(
  bytes: Uint8Array,
): { ok: true; envelope: ParsedEnvelope } | { ok: false; reason: string } {
  return parseV0Body(bytes, 1, "v0");
}

function parseV0Body(
  bytes: Uint8Array,
  offset: number,
  version: "legacy" | "v0",
): { ok: true; envelope: ParsedEnvelope } | { ok: false; reason: string } {
  if (offset + 3 > bytes.length) return { ok: false, reason: "truncated_message" };
  const requiredSignatures = bytes[offset] ?? 0;
  offset += 3;
  if (requiredSignatures < 1) return { ok: false, reason: "fee_payer_missing" };
  const keyCount = readCompact(bytes, offset);
  if (!keyCount) return { ok: false, reason: "truncated_message" };
  offset = keyCount.next;
  const staticKeys: string[] = [];
  for (let index = 0; index < keyCount.value; index += 1) {
    if (offset + 32 > bytes.length) return { ok: false, reason: "truncated_message" };
    staticKeys.push(encodeBase58(bytes.subarray(offset, offset + 32)));
    offset += 32;
  }
  if (offset + 32 > bytes.length) return { ok: false, reason: "truncated_message" };
  offset += 32;
  const instructions = readCompact(bytes, offset);
  if (!instructions) return { ok: false, reason: "truncated_message" };
  offset = instructions.next;
  const decoded: RawInstruction[] = [];
  for (let index = 0; index < instructions.value; index += 1) {
    const programIndex = bytes[offset];
    if (programIndex === undefined) return { ok: false, reason: "truncated_message" };
    offset += 1;
    const accounts = readCompact(bytes, offset);
    if (!accounts) return { ok: false, reason: "truncated_message" };
    offset = accounts.next;
    if (offset + accounts.value > bytes.length) return { ok: false, reason: "truncated_message" };
    const accountIndexes = [...bytes.subarray(offset, offset + accounts.value)];
    offset += accounts.value;
    const dataLength = readCompact(bytes, offset);
    if (!dataLength) return { ok: false, reason: "truncated_message" };
    offset = dataLength.next;
    if (offset + dataLength.value > bytes.length) return { ok: false, reason: "truncated_message" };
    const data = bytes.subarray(offset, offset + dataLength.value);
    offset += dataLength.value;
    decoded.push({ programIndex, accountIndexes, data });
  }
  const lookups: LookupRef[] = [];
  if (version === "v0") {
    const count = readCompact(bytes, offset);
    if (!count) return { ok: false, reason: "truncated_message" };
    offset = count.next;
    for (let index = 0; index < count.value; index += 1) {
      if (offset + 32 > bytes.length) return { ok: false, reason: "truncated_message" };
      const account = encodeBase58(bytes.subarray(offset, offset + 32));
      offset += 32;
      const writable = readIndexList(bytes, offset);
      if (!writable) return { ok: false, reason: "truncated_message" };
      offset = writable.next;
      const readonly = readIndexList(bytes, offset);
      if (!readonly) return { ok: false, reason: "truncated_message" };
      offset = readonly.next;
      lookups.push({ account, writable: writable.indexes, readonly: readonly.indexes });
    }
  }
  if (offset !== bytes.length) return { ok: false, reason: "trailing_bytes" };
  return {
    ok: true,
    envelope: {
      version,
      requiredSignatures,
      staticKeys,
      lookups,
      instructions: decoded,
      priorityFeeLamports: 0,
      message: bytes,
    },
  };
}

function parseV1(
  bytes: Uint8Array,
): { ok: true; envelope: ParsedEnvelope } | { ok: false; reason: string } {
  if (bytes.length < 4 || bytes[0] !== 0x81) return { ok: false, reason: "truncated_message" };
  const requiredSignatures = bytes[1] ?? 0;
  if (requiredSignatures < 1) return { ok: false, reason: "fee_payer_missing" };
  const mask = readU32(bytes, 4);
  if (mask === null) return { ok: false, reason: "truncated_message" };
  if ((mask & ~0b11111) !== 0) return { ok: false, reason: "unsupported_config" };
  if ((mask & 0b11) !== 0 && (mask & 0b11) !== 0b11) return { ok: false, reason: "fee_incomplete" };
  let offset = 8 + 32;
  if (offset + 2 > bytes.length) return { ok: false, reason: "truncated_message" };
  const instructionCount = bytes[offset] ?? 0;
  const addressCount = bytes[offset + 1] ?? 0;
  offset += 2;
  if (addressCount < 1 || offset + addressCount * 32 > bytes.length) {
    return { ok: false, reason: "truncated_message" };
  }
  const staticKeys: string[] = [];
  for (let index = 0; index < addressCount; index += 1) {
    staticKeys.push(encodeBase58(bytes.subarray(offset, offset + 32)));
    offset += 32;
  }
  let priorityFeeLamports = 0;
  if ((mask & 0b11) === 0b11) {
    const fee = readU64(bytes, offset);
    if (fee === null) return { ok: false, reason: "fee_unreadable" };
    priorityFeeLamports = fee;
    offset += 8;
  }
  if ((mask & 0b100) !== 0) {
    if (readU32(bytes, offset) === null) return { ok: false, reason: "truncated_message" };
    offset += 4;
  }
  if ((mask & 0b1000) !== 0) {
    if (readU32(bytes, offset) === null) return { ok: false, reason: "truncated_message" };
    offset += 4;
  }
  if ((mask & 0b10000) !== 0) {
    if (readU32(bytes, offset) === null) return { ok: false, reason: "truncated_message" };
    offset += 4;
  }
  if (offset + instructionCount * 4 > bytes.length)
    return { ok: false, reason: "truncated_message" };
  const headers: { programIndex: number; accounts: number; data: number }[] = [];
  for (let index = 0; index < instructionCount; index += 1) {
    const programIndex = bytes[offset] ?? 0;
    const accounts = bytes[offset + 1] ?? 0;
    const data = readU16(bytes, offset + 2);
    if (data === null) return { ok: false, reason: "truncated_message" };
    headers.push({ programIndex, accounts, data });
    offset += 4;
  }
  const instructions: RawInstruction[] = [];
  for (const header of headers) {
    if (offset + header.accounts + header.data > bytes.length) {
      return { ok: false, reason: "truncated_message" };
    }
    const accountIndexes = [...bytes.subarray(offset, offset + header.accounts)];
    offset += header.accounts;
    const data = bytes.subarray(offset, offset + header.data);
    offset += header.data;
    instructions.push({ programIndex: header.programIndex, accountIndexes, data });
  }
  const signatureBytes = requiredSignatures * 64;
  let message = bytes;
  if (offset + signatureBytes === bytes.length) message = bytes.subarray(0, offset);
  else if (offset !== bytes.length) return { ok: false, reason: "trailing_bytes" };
  return {
    ok: true,
    envelope: {
      version: "v1",
      requiredSignatures,
      staticKeys,
      lookups: [],
      instructions,
      priorityFeeLamports,
      message,
    },
  };
}

function readIndexList(
  bytes: Uint8Array,
  offset: number,
): { indexes: number[]; next: number } | null {
  const count = readCompact(bytes, offset);
  if (!count) return null;
  const start = count.next;
  if (start + count.value > bytes.length) return null;
  return { indexes: [...bytes.subarray(start, start + count.value)], next: start + count.value };
}

function readCompact(bytes: Uint8Array, offset: number): { value: number; next: number } | null {
  let value = 0;
  let shift = 0;
  let cursor = offset;
  for (let i = 0; i < 3; i += 1) {
    const byte = bytes[cursor];
    if (byte === undefined) return null;
    cursor += 1;
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) {
      if (value > 65_535) return null;
      return { value, next: cursor };
    }
    shift += 7;
  }
  return null;
}

function readU16(bytes: Uint8Array, offset: number): number | null {
  if (offset + 2 > bytes.length) return null;
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 2).getUint16(0, true);
}

function readU32(bytes: Uint8Array, offset: number): number | null {
  if (offset + 4 > bytes.length) return null;
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0, true);
}

function readBig(bytes: Uint8Array, offset: number): bigint | null {
  if (offset + 8 > bytes.length) return null;
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 8).getBigUint64(0, true);
}

function readU64(bytes: Uint8Array, offset: number): number | null {
  if (offset + 8 > bytes.length) return null;
  const value = new DataView(bytes.buffer, bytes.byteOffset + offset, 8).getBigUint64(0, true);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(value);
}

export function rpcLookupResolver(rpcUrl: string | undefined): LookupTableResolver {
  return {
    async load(address) {
      if (!rpcUrl) return null;
      const response = await fetch(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "getAccountInfo",
          params: [address, { encoding: "base64" }],
        }),
      });
      const body = (await response.json()) as {
        result?: { value?: { owner?: string; data?: [string, string] } | null };
      };
      const value = body.result?.value;
      const data = value?.data?.[0];
      if (!value?.owner || !data) return null;
      return { owner: value.owner, data: Buffer.from(data, "base64") };
    },
  };
}

export function pubkeyBytes(value: string): Uint8Array | null {
  try {
    const bytes = decodeBase58(value);
    return bytes.length === 32 ? bytes : null;
  } catch {
    return null;
  }
}
