/** The format of `~/.aws/config` and `~/.aws/credentials`, with the rules of the AWS SDK for Go. */

/** The settings of a section. A setting without a value can have settings of its own, on indented lines. */
export type IniSection = Map<string, string | Map<string, string>>;

/** Reads the sections of a file. There are no errors: lines that make no sense are ignored. */
export function parseIni(text: string): Map<string, IniSection> {
  const sections = new Map<string, IniSection>();
  let section: IniSection | undefined;
  let lastKey: string | undefined;
  for (const line of text.split('\n')) {
    if (/^\s*(?:[#;]|$)/.test(line)) continue;
    const name = sectionName(line);
    if (name !== undefined) {
      section = sections.get(name) ?? new Map();
      sections.set(name, section);
      lastKey = undefined;
      continue;
    }
    if (!section) continue;
    const last = lastKey === undefined ? undefined : section.get(lastKey);
    const isIndented = /^[ \t]/.test(line);
    const property = splitProperty(isIndented ? line : withoutComment(line));
    if (property && isIndented && lastKey !== undefined && typeof last !== 'string') {
      last?.set(...property);
    } else if (property && isIndented && lastKey !== undefined && last === '') {
      section.set(lastKey, new Map([property]));
    } else if (property) {
      const [key, value] = property;
      section.set(key, isIndented ? withoutComment(value).trim() : value);
      lastKey = key;
    } else if (isIndented && lastKey !== undefined && typeof last === 'string' && last !== '') {
      section.set(lastKey, `${last}\n${line.replace(/^[ \t]+/, '')}`);
    }
  }
  return sections;
}

/** The name in a line like `[profile guestbook] # comment`; `undefined` for other lines. */
function sectionName(line: string): string | undefined {
  const inner = /^\[(.*)\]$/s.exec(line.replace(/[#;].*$/s, '').trim())?.[1]?.trim();
  return inner?.replace(/^([^ \t]+)[ \t]+(?=[^ \t])/, '$1 ');
}

const withoutComment = (line: string): string => line.replace(/[ \t][#;].*$/s, '');

/** Splits `key = value`. A colon is also allowed, and quotes around the value are removed. */
function splitProperty(line: string): [key: string, value: string] | undefined {
  const separator = line.search(/[=:]/);
  if (separator < 0) return undefined;
  const value = line.slice(separator + 1).trim();
  return [
    line.slice(0, separator).trim().toLowerCase(),
    /^(?:".*"|'.*')$/s.test(value) ? value.slice(1, -1) : value,
  ];
}
