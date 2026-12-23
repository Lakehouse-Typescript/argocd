/** How commands end the program. */
import { ArgoError } from '../errors.ts';

/** Status for errors that commands do not handle themselves. */
export const GENERIC_ERROR = 20;

/** Ends the program with a status. Whatever there is to say has been printed. */
export class Exit extends ArgoError {
  readonly status: number;

  constructor(status: number) {
    super('ABORTED', `exit status ${status}`);
    this.name = 'Exit';
    this.status = status;
  }
}

/** Ends the program with a message in the log, by default with status 1. */
export class FatalError extends ArgoError {
  readonly status: number;

  constructor(message: string, status = 1, options?: ErrorOptions) {
    super('ABORTED', message, options);
    this.name = 'FatalError';
    this.status = status;
  }
}

/** An error in how a command was called: printed as `Error: ...` on standard output, with status 1. */
export class CommandError extends ArgoError {
  constructor(message: string, options?: ErrorOptions) {
    super('INVALID_ARGUMENT', message, options);
    this.name = 'CommandError';
  }
}
