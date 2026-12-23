/** YAML with an indentation of four, which one command of the original writes with another library, `yaml.v3`. */
import { isObject } from '../json/index.ts';
import { compareYamlKeys, stringifyYaml } from '../yaml/index.ts';

const INDENT = 4;

/** Below a key, the text goes to the next column that is a multiple of the indentation. */
const nextColumn = (column: number): number => INDENT * Math.floor((column + INDENT) / INDENT);

const isBlock = (value: unknown): value is object =>
  typeof value === 'object' && value !== null && Object.keys(value).length > 0;

/** Writes a value of JSON as YAML that ends with a line break. */
export const stringifyIndentedYaml = (value: unknown): string =>
  isBlock(value) ? `${blockLines(value, 0).join('\n')}\n` : stringifyYaml(value);

function blockLines(value: object, column: number): string[] {
  const start = ' '.repeat(column);
  if (Array.isArray(value))
    return value.flatMap((item: unknown) => {
      const lines = isBlock(item) ? blockLines(item, column + 2) : scalarLines([item], column + 2);
      return [`${start}- ${(lines[0] ?? '').slice(column + 2)}`, ...lines.slice(1)];
    });
  if (!isObject(value)) return [];
  return Object.keys(value)
    .sort(compareYamlKeys)
    .flatMap((key) => {
      const item = value[key];
      const inner = nextColumn(column);
      if (isBlock(item))
        return [`${start}${stringifyYaml({ [key]: {} }).slice(0, -4)}`, ...blockLines(item, inner)];
      const [first = '', ...rest] = scalarLines({ [key]: item }, inner);
      return [`${start}${first.trimStart()}`, ...rest];
    });
}

/** The lines of a value in a container. Those after the first one belong to a text with several lines. */
function scalarLines(container: object, column: number): string[] {
  const start = ' '.repeat(column);
  const [first = '', ...rest] = stringifyYaml(container).trimEnd().split('\n');
  return [
    start + first.replace(/^- /, ''),
    ...rest.map((line) => (line === '' ? '' : start + line.slice(2))),
  ];
}
