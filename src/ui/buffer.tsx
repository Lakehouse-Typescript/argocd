/** The two functions of Node's `Buffer` that the YAML printer and parser use, for browsers. */
export const Buffer = {
  byteLength: (text: string): number => new TextEncoder().encode(text).length,
  from: (text: string, _encoding: 'base64'): Uint8Array =>
    Uint8Array.from(atob(text), (character) => character.charCodeAt(0)),
};
