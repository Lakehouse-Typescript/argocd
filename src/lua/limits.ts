/**
 * Resource limits of a script. A script runs synchronously, so one module-level meter describes the script that is
 * executing now; {@link enterMeter} saves and restores the outer one when a print hook runs another script.
 */

/** Limits for one script execution. Every limit is always on; there is no "unlimited". */
export interface LuaLimits {
  /** Wall-clock budget in milliseconds. Argo CD uses 1000. */
  timeoutMs?: number;
  /** Maximum number of VM instructions (library functions add to it in proportion to their work). */
  maxSteps?: number;
  /**
   * Maximum number of bytes a script may allocate for strings, tables and closures. The count is cumulative and
   * approximate: memory that the script no longer uses still counts.
   */
  maxMemoryBytes?: number;
  /** Maximum length of one string in bytes. */
  maxStringBytes?: number;
}

export const DEFAULT_LIMITS: Required<LuaLimits> = {
  timeoutMs: 1000,
  maxSteps: 200_000_000,
  maxMemoryBytes: 256 * 1024 * 1024,
  maxStringBytes: 32 * 1024 * 1024,
};

/** Memory charged for compiling one character of source text. */
export const BYTES_PER_CHARACTER = 40;

/** Instructions between two looks at the clock. */
export const STEP_SLICE = 4096;

/**
 * Thrown when a script exceeds a limit. `pcall` does not catch it. The interpreter adds the position of the running
 * instruction to the message.
 */
export class LuaAbort {
  message: string;
  positioned = false;

  constructor(message: string) {
    this.message = message;
  }
}

interface Meter {
  /** Instructions left in the current slice. The interpreter loop keeps a copy in a local variable. */
  fuel: number;
  stepsLeft: number;
  bytesLeft: number;
  deadline: number;
  maxString: number;
  /** Interpreter loops running inside each other. */
  nesting: number;
}

/** The meter of the running script. */
export const meter: Meter = {
  fuel: 0,
  stepsLeft: 0,
  bytesLeft: Number.POSITIVE_INFINITY,
  deadline: 0,
  maxString: DEFAULT_LIMITS.maxStringBytes,
  nesting: 0,
};

/** Starts metering a script and returns the function that restores the previous state. */
export function enterMeter(limits: LuaLimits): () => void {
  const saved = { ...meter };
  meter.fuel = STEP_SLICE;
  meter.stepsLeft = limits.maxSteps ?? DEFAULT_LIMITS.maxSteps;
  meter.bytesLeft = limits.maxMemoryBytes ?? DEFAULT_LIMITS.maxMemoryBytes;
  meter.maxString = limits.maxStringBytes ?? DEFAULT_LIMITS.maxStringBytes;
  meter.deadline = performance.now() + (limits.timeoutMs ?? DEFAULT_LIMITS.timeoutMs);
  return () => {
    Object.assign(meter, saved);
  };
}

/** Accounts for a used-up slice and checks the clock. */
export function refuel(): number {
  meter.stepsLeft -= STEP_SLICE - Math.min(meter.fuel, 0);
  meter.fuel = STEP_SLICE;
  checkLimits();
  return STEP_SLICE;
}

/** Throws when the step budget or the deadline is exceeded. */
export function checkLimits(): void {
  if (meter.stepsLeft < 0) {
    throw new LuaAbort('step limit exceeded');
  }
  if (performance.now() > meter.deadline) {
    // The text gopher-lua reports when the context that Argo CD attaches expires.
    throw new LuaAbort('context deadline exceeded');
  }
}

/** Charges work done by a library function, in units of roughly one VM instruction. */
export function chargeSteps(count: number): void {
  meter.fuel -= count;
  if (meter.fuel < 0) {
    refuel();
  }
}

/** Strings from this length on are charged when they are compared or used as a key. */
export const LONG_STRING = 1024;

/** Charges an allocation. */
export function chargeBytes(count: number): void {
  meter.bytesLeft -= count;
  if (meter.bytesLeft < 0) {
    throw new LuaAbort('memory limit exceeded');
  }
}

/** Charges a string that is about to be built, before the memory is used. */
export function chargeString(length: number): void {
  if (length > meter.maxString) {
    throw new LuaAbort('string length limit exceeded');
  }
  meter.bytesLeft -= length + 16;
  if (meter.bytesLeft < 0) {
    throw new LuaAbort('memory limit exceeded');
  }
}
