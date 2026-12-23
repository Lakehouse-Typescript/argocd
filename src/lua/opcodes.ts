/**
 * Instruction encoding, taken from gopher-lua: 6 bits opcode, 8 bits A, 9 bits C, 9 bits B; Bx is B and C together,
 * sBx is Bx with an offset. An operand marked "RK" is a register or, from 256 on, a constant.
 *
 * The interpreter loop in thread.ts repeats these numbers as literals, because V8 only compiles a switch to a jump
 * table when its labels are literals.
 */
export const OP = {
  MOVE: 0,
  MOVEN: 1,
  LOADK: 2,
  LOADBOOL: 3,
  LOADNIL: 4,
  GETUPVAL: 5,
  GETGLOBAL: 6,
  GETTABLE: 7,
  GETTABLEKS: 8,
  SETGLOBAL: 9,
  SETUPVAL: 10,
  SETTABLE: 11,
  SETTABLEKS: 12,
  NEWTABLE: 13,
  SELF: 14,
  ADD: 15,
  SUB: 16,
  MUL: 17,
  DIV: 18,
  MOD: 19,
  POW: 20,
  UNM: 21,
  NOT: 22,
  LEN: 23,
  CONCAT: 24,
  JMP: 25,
  EQ: 26,
  LT: 27,
  LE: 28,
  TEST: 29,
  TESTSET: 30,
  CALL: 31,
  TAILCALL: 32,
  RETURN: 33,
  FORLOOP: 34,
  FORPREP: 35,
  TFORLOOP: 36,
  SETLIST: 37,
  CLOSE: 38,
  CLOSURE: 39,
  VARARG: 40,
  NOP: 41,
} as const;

export const MAX_A = 255;
export const MAX_C = 511;
export const MAX_BX = 0x3ffff;
export const MAX_SBX = MAX_BX >> 1;
/** Marks an RK operand as a constant. */
export const RK = 256;
export const MAX_RK_INDEX = RK - 1;
/** Array elements stored by one SETLIST. */
export const FIELDS_PER_FLUSH = 50;

export const encodeABC = (op: number, a: number, b: number, c: number): number =>
  (op << 26) | ((a & 0xff) << 18) | ((c & 0x1ff) << 9) | (b & 0x1ff);
export const encodeABx = (op: number, a: number, bx: number): number =>
  (op << 26) | ((a & 0xff) << 18) | (bx & MAX_BX);

export const opcodeOf = (inst: number): number => inst >>> 26;
export const argA = (inst: number): number => (inst >>> 18) & 0xff;
export const argB = (inst: number): number => inst & 0x1ff;
export const argC = (inst: number): number => (inst >>> 9) & 0x1ff;
export const argBx = (inst: number): number => inst & MAX_BX;
export const argSbx = (inst: number): number => (inst & MAX_BX) - MAX_SBX;

export const withA = (inst: number, a: number): number => (inst & 0xfc03ffff) | ((a & 0xff) << 18);
export const withB = (inst: number, b: number): number => (inst & 0xfffffe00) | (b & 0x1ff);
export const withC = (inst: number, c: number): number => (inst & 0xfffc01ff) | ((c & 0x1ff) << 9);
export const withSbx = (inst: number, sbx: number): number =>
  (inst & 0xfffc0000) | ((sbx + MAX_SBX) & MAX_BX);
export const withOpcode = (inst: number, op: number): number => (inst & 0x03ffffff) | (op << 26);
