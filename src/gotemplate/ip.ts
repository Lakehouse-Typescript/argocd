/** IP addresses in text form: Go's `net/netip.ParseAddr`. */

import { quote } from './strconv.ts';

/** Thrown for text that is not an IP address, with Go's message. */
export class AddressError extends Error {
  constructor(input: string, reason: string, at = '') {
    super(`ParseAddr(${quote(input)}): ${reason}${at === '' ? '' : ` (at ${quote(at)})`}`);
  }
}

/** The bytes of an address: 4 for IPv4, 16 for IPv6. A zone (`fe80::1%eth0`) is accepted and dropped. */
export function parseAddress(text: string): { bytes: number[]; hasZone: boolean } {
  const separator = /[.:%]/.exec(text)?.[0];
  if (separator === '.') return { bytes: parseIpv4(text, text), hasZone: false };
  if (separator === ':') return parseIpv6(text);
  throw new AddressError(text, separator === '%' ? 'missing IPv6 address' : 'unable to parse IP');
}

function parseIpv4(input: string, text: string): number[] {
  const fields: number[] = [];
  let value = 0;
  let digits = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (char >= '0' && char <= '9') {
      if (digits === 1 && value === 0)
        throw new AddressError(input, 'IPv4 field has octet with leading zero');
      value = value * 10 + Number(char);
      digits++;
      if (value > 255) throw new AddressError(input, 'IPv4 field has value >255');
    } else if (char === '.') {
      if (i === 0 || i === text.length - 1 || text[i - 1] === '.') {
        throw new AddressError(input, 'IPv4 field must have at least one digit', text.slice(i));
      }
      if (fields.length === 3) throw new AddressError(input, 'IPv4 address too long');
      fields.push(value);
      value = 0;
      digits = 0;
    } else {
      throw new AddressError(input, 'unexpected character', text.slice(i));
    }
  }
  if (fields.length < 3) throw new AddressError(input, 'IPv4 address too short');
  return [...fields, value];
}

function parseIpv6(input: string): { bytes: number[]; hasZone: boolean } {
  const zone = input.indexOf('%');
  const hasZone = zone >= 0;
  let rest = hasZone ? input.slice(0, zone) : input;
  if (zone === input.length - 1) throw new AddressError(input, 'zone must be a non-empty string');
  const bytes: number[] = [];
  let ellipsis = -1;
  if (rest.startsWith('::')) {
    ellipsis = 0;
    rest = rest.slice(2);
    if (rest === '') return { bytes: Array<number>(16).fill(0), hasZone };
  }
  while (bytes.length < 16) {
    const digits = /^[0-9a-fA-F]*/.exec(rest)![0];
    if (digits.length > 4) throw new AddressError(input, 'each group must have 4 or less digits', rest);
    if (digits === '') {
      throw new AddressError(input, 'each colon-separated field must have at least one digit', rest);
    }
    if (rest[digits.length] === '.') {
      if (ellipsis < 0 && bytes.length !== 12) {
        throw new AddressError(
          input,
          'embedded IPv4 address must replace the final 2 fields of the address',
          rest,
        );
      }
      if (bytes.length > 12) {
        throw new AddressError(
          input,
          'too many hex fields to fit an embedded IPv4 at the end of the address',
          rest,
        );
      }
      bytes.push(...parseIpv4(input, rest));
      rest = '';
      break;
    }
    const value = Number.parseInt(digits, 16);
    bytes.push(value >> 8, value & 255);
    rest = rest.slice(digits.length);
    if (rest === '') break;
    if (rest[0] !== ':') throw new AddressError(input, 'unexpected character, want colon', rest);
    if (rest.length === 1) throw new AddressError(input, 'colon must be followed by more characters', rest);
    rest = rest.slice(1);
    if (rest[0] === ':') {
      if (ellipsis >= 0) throw new AddressError(input, 'multiple :: in address', rest);
      ellipsis = bytes.length;
      rest = rest.slice(1);
      if (rest === '') break;
    }
  }
  if (rest !== '') throw new AddressError(input, 'trailing garbage after address', rest);
  if (bytes.length < 16) {
    if (ellipsis < 0) throw new AddressError(input, 'address string too short');
    bytes.splice(ellipsis, 0, ...Array<number>(16 - bytes.length).fill(0));
  } else if (ellipsis >= 0) {
    throw new AddressError(input, 'the :: must expand to at least one field of zeros');
  }
  return { bytes, hasZone };
}
