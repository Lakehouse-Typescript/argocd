/** Characters that mean something in YAML. Each constant is the UTF-16 code of the character it is named after. */

export const NUL = 0;
export const TAB = 9;
export const LF = 10;
export const CR = 13;
export const SPACE = 32;
export const EXCLAMATION_MARK = 33;
export const DOUBLE_QUOTE = 34;
export const HASH = 35;
export const PERCENT = 37;
export const AMPERSAND = 38;
export const SINGLE_QUOTE = 39;
export const ASTERISK = 42;
export const PLUS = 43;
export const COMMA = 44;
export const MINUS = 45;
export const DOT = 46;
export const DIGIT_0 = 48;
export const DIGIT_9 = 57;
export const COLON = 58;
export const LESS_THAN = 60;
export const GREATER_THAN = 62;
export const QUESTION_MARK = 63;
export const OPEN_BRACKET = 91;
export const BACKSLASH = 92;
export const CLOSE_BRACKET = 93;
export const OPEN_BRACE = 123;
export const PIPE = 124;
export const CLOSE_BRACE = 125;

const isWideBreak = (c: number): boolean => c === 0x85 || c === 0x2028 || c === 0x2029;
/** A line break. */
export const isBreak = (c: number): boolean => c === LF || c === CR || (c >= 0x85 && isWideBreak(c));
/** A space or tab. */
export const isBlank = (c: number): boolean => c === SPACE || c === TAB;
/** Space, tab, line break or the end. Other characters up to the space are not allowed in YAML at all. */
export const isBlankOrEnd = (c: number): boolean => c <= SPACE || (c >= 0x85 && isWideBreak(c));
/** A character that ends a word in a flow collection. */
export const isFlowIndicator = (c: number): boolean =>
  c === COMMA ||
  c === QUESTION_MARK ||
  c === OPEN_BRACKET ||
  c === CLOSE_BRACKET ||
  c === OPEN_BRACE ||
  c === CLOSE_BRACE;
/** An ASCII digit. */
export const isDigit = (c: number): boolean => c >= DIGIT_0 && c <= DIGIT_9;
/** The first half of a character that takes two UTF-16 units. */
export const isHighSurrogate = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;
