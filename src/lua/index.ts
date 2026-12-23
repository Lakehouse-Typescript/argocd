/** Lua scripts as Argo CD uses them: health checks, resource actions and the discovery of actions. */

export type { LuaOptions } from './engine.ts';
export { DEFAULT_LIMITS, type LuaLimits } from './limits.ts';
export {
  executeHealthLua,
  executeResourceAction,
  executeResourceActionDiscovery,
  getHealthScript,
  getResourceAction,
  getResourceActionDiscovery,
  getResourceHealth,
  type HealthScript,
  type ImpactedResource,
  type LuaHealthStatus,
  type LuaHealthStatusCode,
  overrideKey,
  type ResourceAction,
  type ResourceActionDefinition,
  type ResourceActions,
  type ResourceOverride,
  type ResourceOverrides,
  type ScriptOptions,
} from './vm.ts';
