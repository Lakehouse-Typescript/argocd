/** The function library Sprig v3.3.0 for text templates. */

import type { FunctionMap } from '../functions.ts';
import { CRYPTO } from './crypto.ts';
import { DATES } from './dates.ts';
import { DICTS } from './dicts.ts';
import { ENCODINGS } from './encoding.ts';
import { LISTS } from './lists.ts';
import { NUMBERS } from './numbers.ts';
import { STRINGS } from './strings.ts';
import { VALUES } from './values.ts';

/**
 * All functions of sprig's `TxtFuncMap` except `env`, `expandenv` and `getHostByName`, which would let a template
 * read the environment or reach the network.
 */
export const SPRIG: FunctionMap = new Map([
  ...STRINGS,
  ...NUMBERS,
  ...VALUES,
  ...LISTS,
  ...DICTS,
  ...DATES,
  ...ENCODINGS,
  ...CRYPTO,
]);
