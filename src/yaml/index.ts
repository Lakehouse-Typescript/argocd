/**
 * YAML with the semantics of `sigs.k8s.io/yaml` (go-yaml v2), the library Argo CD and kubectl use: YAML 1.1
 * booleans and octal numbers on input, sorted keys and the same quoting on output.
 */
export { parseKubernetesYaml, parseYaml, parseYamlDocuments, splitYaml } from './documents.ts';
export { compareYamlKeys, stringifyYaml, stringifyYamlDocuments } from './emitter.ts';
