/** Protects a server from clients that send too many pings, by the rules of grpc-go. */

/** How many pings may come too early before the connection is closed. */
const MAX_STRIKES = 2;
/** The smallest interval between pings while there is no call. */
const IDLE_INTERVAL = 2 * 3_600_000;

/** Judges the pings of one connection. */
export class PingPolicy {
  readonly #minIntervalMs: number;
  #last = 0;
  #strikes = 0;
  #hasSent = false;
  /** Number of running calls. */
  calls = 0;

  constructor(minIntervalMs: number) {
    this.#minIntervalMs = minIntervalMs;
  }

  /** Notes that the server has sent something. The next ping is then in order. */
  sent(): void {
    this.#hasSent = true;
  }

  /** Counts a ping. False when there were too many. */
  accepts(now: number): boolean {
    const interval = this.calls > 0 ? this.#minIntervalMs : IDLE_INTERVAL;
    const isEarly = now < this.#last + interval;
    this.#last = now;
    if (this.#hasSent) this.#strikes = 0;
    else if (isEarly) this.#strikes++;
    this.#hasSent = false;
    return this.#strikes <= MAX_STRIKES;
  }
}
