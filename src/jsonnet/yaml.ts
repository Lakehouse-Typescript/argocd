/** `std.parseYaml` */
import { errorMessage } from '../errors.ts';
import { parseYaml } from '../yaml/index.ts';
import { fromPlain } from './json.ts';
import type { Machine } from './machine.ts';
import { formatVerbose } from './numbers.ts';
import { JArray, type Value } from './values.ts';

const DOCUMENT_START = /^---(?:[ \t]|$)/;

/** Estimated memory for a parsed document per character. */
const BYTES_PER_CHARACTER = 100;

/**
 * Splits a stream in front of the lines that begin with `---`. Such a line makes the text a stream even if
 * there is only one document.
 */
function splitDocuments(text: string): { documents: string[]; isStream: boolean } {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  const documents: string[] = [];
  let isStream = false;
  let start = 0;
  const finish = (end: number): void => {
    if (end > start) documents.push(`${lines.slice(start, end).join('\n')}\n`);
    start = end;
  };
  lines.forEach((line, i) => {
    if (!DOCUMENT_START.test(line)) return;
    isStream = true;
    finish(i);
  });
  finish(lines.length);
  return { documents, isStream };
}

function failParsing(machine: Machine, reason: string): never {
  machine.fail(`failed to parse YAML: error converting YAML to JSON: ${reason}`);
}

function parseDocument(machine: Machine, text: string): unknown {
  machine.chargeCells(text.length, BYTES_PER_CHARACTER);
  try {
    return parseYaml(text);
  } catch (error) {
    if (error instanceof RangeError) throw error;
    failParsing(machine, errorMessage(error));
  }
}

/** Parses a YAML document, or a stream of documents into an array. */
export function parseYamlText(machine: Machine, text: string): Value {
  const { documents, isStream } = splitDocuments(text);
  const values = documents.map((document) =>
    fromPlain(machine, parseDocument(machine, document), (number) =>
      failParsing(machine, `json: unsupported value: ${formatVerbose(number)}`),
    ),
  );
  return isStream ? new JArray(values) : (values[0] ?? null);
}
