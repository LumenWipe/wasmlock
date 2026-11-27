const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const CONTRACT_VERSION_BYTE = 2 << 3;

function crc16Xmodem(bytes: Uint8Array): number {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

function base32Decode(text: string): Uint8Array | null {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of text) {
    const index = ALPHABET.indexOf(char);
    if (index < 0) return null;
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  // Canonical encodings leave only zero padding bits.
  if ((value & ((1 << bits) - 1)) !== 0) return null;
  return Uint8Array.from(out);
}

/** True for a well-formed contract address (C...): 56 characters, version byte and checksum valid. */
export function isContractAddress(text: string): boolean {
  if (text.length !== 56) return false;
  const bytes = base32Decode(text);
  if (bytes?.length !== 35 || bytes[0] !== CONTRACT_VERSION_BYTE) return false;
  const body = bytes.subarray(0, 33);
  const checksum = (bytes[33] ?? 0) | ((bytes[34] ?? 0) << 8);
  return crc16Xmodem(body) === checksum;
}
