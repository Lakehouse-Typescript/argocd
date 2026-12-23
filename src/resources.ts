/** Things that have to be closed. */
import { ArgoError } from './errors.ts';

/** Closes what was handed to {@link use}, the last one first. Like `AsyncDisposableStack`, which Node 22 lacks. */
export class Resources implements AsyncDisposable {
  readonly #items: (AsyncDisposable | Disposable)[] = [];
  readonly #late: Promise<unknown>[] = [];
  #isClosed = false;

  /**
   * Takes over a resource and returns it. Something that was still being opened when everything was closed is closed at
   * once, and ABORTED is thrown.
   */
  use<T extends AsyncDisposable | Disposable>(item: T): T {
    if (this.#isClosed) {
      this.#late.push(dispose(item).catch(() => undefined));
      throw new ArgoError('ABORTED', 'this is already closed');
    }
    this.#items.push(item);
    return item;
  }

  /** Closes everything, also when something cannot be closed. Then the first of the errors is thrown at the end. */
  async [Symbol.asyncDispose](): Promise<void> {
    this.#isClosed = true;
    const errors: unknown[] = [];
    for (let item = this.#items.pop(); item !== undefined; item = this.#items.pop())
      await dispose(item).catch((error: unknown) => errors.push(error));
    await Promise.all(this.#late);
    if (errors.length > 0) throw errors[0];
  }
}

async function dispose(item: AsyncDisposable | Disposable): Promise<void> {
  if (Symbol.asyncDispose in item) await item[Symbol.asyncDispose]();
  else item[Symbol.dispose]();
}
