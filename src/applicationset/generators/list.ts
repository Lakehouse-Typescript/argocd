/** Parameters written down in the ApplicationSet itself. */
import type { ListGenerator } from '../../api/types.ts';
import { ArgoError, errorMessage } from '../../errors.ts';
import { isObject, type JsonObject, setOwn } from '../../json/index.ts';
import type { Params } from '../params.ts';
import { decodeObject, decodeYamlObjects } from './decode.ts';
import type { GeneratorType } from './types.ts';

/** The list generator. */
export const listGenerator: GeneratorType<ListGenerator> = {
  async generate({ elements, elementsYaml = '' }, { appSet }) {
    const objects = (elements ?? []).map((element) => {
      try {
        return decodeObject(element);
      } catch (error) {
        throw invalid(`error unmarshling list element ${errorMessage(error)}`);
      }
    });
    const params = appSet.spec.goTemplate ? objects : objects.map(flatElement);
    if (elementsYaml === '') return params;
    try {
      return [...params, ...decodeYamlObjects(elementsYaml)];
    } catch (error) {
      throw invalid(`error unmarshling decoded ElementsYaml ${errorMessage(error)}`);
    }
  },
  requeueAfterMs: () => 0,
};

const invalid = (message: string): ArgoError => new ArgoError('INVALID_ARGUMENT', message);

/** Without Go templates an element has only texts, and `values` with more of them. */
function flatElement(element: JsonObject): Params {
  const params: Params = {};
  // The original formats an error that is not there.
  const add = (name: string, value: unknown): void => {
    if (typeof value !== 'string') throw invalid('error parsing value as string %!w(<nil>)');
    setOwn(params, name, value);
  };
  for (const [key, value] of Object.entries(element)) {
    if (key !== 'values') add(key, value);
    else if (isObject(value)) for (const [name, item] of Object.entries(value)) add(`values.${name}`, item);
    else throw invalid('error parsing values map');
  }
  return params;
}
