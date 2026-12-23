/** Locks by name, so that changes of a project and of the applications in it do not get in each other's way. */

/** A queue for one name. */
interface Queue {
  /** Ends when the last exclusive work is done. */
  previous: Promise<unknown>;
  /** Shared work that came after it. */
  readers: Promise<unknown>[];
  /** How many users are waiting or working. */
  users: number;
}

/** Work with the same key runs one after the other; work that only reads may overlap with other reads. */
export class KeyLock {
  readonly #queues = new Map<string, Queue>();

  /** Runs `work` while nobody else has the key. */
  exclusive<T>(key: string, work: () => Promise<T>): Promise<T> {
    const queue = this.#enter(key);
    const before = Promise.all([queue.previous, ...queue.readers]);
    const result = before.then(work);
    queue.previous = settled(result);
    queue.readers = [];
    return this.#leave(key, queue, result);
  }

  /** Runs `work` together with other `shared` work, but never with `exclusive` work. */
  shared<T>(key: string, work: () => Promise<T>): Promise<T> {
    const queue = this.#enter(key);
    const result = queue.previous.then(work);
    queue.readers.push(settled(result));
    return this.#leave(key, queue, result);
  }

  #enter(key: string): Queue {
    const queue = this.#queues.get(key) ?? { previous: Promise.resolve(), readers: [], users: 0 };
    queue.users++;
    this.#queues.set(key, queue);
    return queue;
  }

  #leave<T>(key: string, queue: Queue, result: Promise<T>): Promise<T> {
    return result.finally(() => {
      queue.users--;
      if (queue.users === 0) this.#queues.delete(key);
    });
  }
}

const settled = (work: Promise<unknown>): Promise<unknown> => work.catch(() => undefined);
