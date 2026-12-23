/** Lets one loop sleep until others have something for it. */
export class Flag {
  #isRaised = false;
  #wake: () => void = () => undefined;

  /** Wakes the loop, or keeps it from sleeping the next time. */
  raise(): void {
    this.#isRaised = true;
    this.#wake();
  }

  /** Waits until the flag is raised and takes it down again. */
  async wait(): Promise<void> {
    if (!this.#isRaised)
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
      });
    this.#isRaised = false;
  }
}
