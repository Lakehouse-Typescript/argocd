import type { Cli } from '../cli/cli.ts';

/** Traces are not supported; the flags are there so that existing installations start. */
export function warnAboutTracing(cli: Cli, flags: { 'otlp-address': string }): void {
  if (flags['otlp-address'] !== '')
    cli.log.warn('Traces are not supported. The settings for the OpenTelemetry collector have no effect.');
}
