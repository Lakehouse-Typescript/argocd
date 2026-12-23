/** Things that have to be closed. */

/** Closes what was handed to {@link use}, the last one first. Like `AsyncDisposableStack`, which Node 22 lacks. */
export class Resources implements AsyncDisposable {
  readonly #items: (AsyncDisposable | Disposable)[] = [];

  /** Takes over a resource and returns it. */
  use<T extends AsyncDisposable | Disposable>(item: T): T {
    this.#items.push(item);
    return item;
  }

  /** Closes everything, also when something cannot be closed. Then the first of the errors is thrown at the end. */
  async [Symbol.asyncDispose](): Promise<void> {
    const errors: unknown[] = [];
    for (let item = this.#items.pop(); item !== undefined; item = this.#items.pop())
      try {
        await (Symbol.asyncDispose in item ? item[Symbol.asyncDispose]() : item[Symbol.dispose]());
      } catch (error) {
        errors.push(error);
      }
    if (errors.length > 0) throw errors[0];
  }
}
