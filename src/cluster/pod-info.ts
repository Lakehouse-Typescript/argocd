/** Summaries of pods and nodes: the status text that `kubectl get pods` shows, and requested and offered resources. */
import type { InfoItem, NodeSystemInfo } from '../api/types.ts';
import { getArray, getNumber, getObject, getString, own } from '../json/index.ts';
import { quantityValue } from '../kube/quantity.ts';
import { labelsOf, nameOf } from '../kube/types.ts';

/** Resources that are added up per node. */
export const COUNTED_RESOURCES = ['cpu', 'memory', 'storage'] as const;

/** Amounts in thousandths, 0 when there is none. */
export type ResourceAmounts = Record<(typeof COUNTED_RESOURCES)[number], number>;

/** Where a pod runs and what it requests. */
export interface PodInfo {
  nodeName: string;
  phase: string;
  requests: ResourceAmounts;
}

/** What a node offers. */
export interface NodeInfo {
  name: string;
  capacity: ResourceAmounts;
  systemInfo: NodeSystemInfo;
  labels: Record<string, string>;
}

/** Everything the cache keeps about a pod. */
export interface PodSummary {
  pod: PodInfo;
  info: InfoItem[];
  images: string[];
}

/** One text to show. An empty value is left out, like in the answers of the original. */
export const infoItem = (name: string, value: string): InfoItem =>
  value === '' ? { name } : { name, value };

/** Summarizes a pod. */
export function summarizePod(object: object): PodSummary {
  const phase = getString(object, 'status', 'phase');
  const nodeName = getString(object, 'spec', 'nodeName');
  const state = podState(object, phase);
  const requests = podRequests(object);
  const info: InfoItem[] = [];
  const add = (name: string, value: string | number): number => info.push(infoItem(name, String(value)));
  if (state.reason !== '') add('Status Reason', state.reason);
  add('Node', nodeName);
  add('Containers', `${state.ready}/${state.total}`);
  if (state.restarts > 0) add('Restart Count', state.restarts);
  if (!isTerminal(phase)) {
    add('cpu', requests.cpu);
    add('memory', requests.memory);
  }
  const containers = [
    ...getArray(object, 'spec', 'initContainers'),
    ...getArray(object, 'spec', 'containers'),
  ];
  const images = [...new Set(containers.map((container) => getString(container, 'image')))];
  return { pod: { nodeName, phase, requests }, info, images };
}

const isTerminal = (phase: string): boolean => phase === 'Failed' || phase === 'Succeeded';

const isSidecar = (container: unknown): boolean => getString(container, 'restartPolicy') === 'Always';

const conditionsOf = (object: object): unknown[] => getArray(object, 'status', 'conditions');

/** Status of a pod in one word and counts of its containers, following the printer of kubectl. */
interface PodState {
  reason: string;
  ready: number;
  total: number;
  restarts: number;
}

function podState(object: object, phase: string): PodState {
  const initContainers = getArray(object, 'spec', 'initContainers');
  const statusReason = getString(object, 'status', 'reason');
  const isGated = conditionsOf(object).some(
    (condition) =>
      getString(condition, 'type') === 'PodScheduled' && getString(condition, 'reason') === 'SchedulingGated',
  );
  const state: PodState = {
    reason: isGated ? 'SchedulingGated' : statusReason || phase,
    ready: 0,
    total: getArray(object, 'spec', 'containers').length + initContainers.filter(isSidecar).length,
    restarts: 0,
  };
  const isInitializing = addInitContainers(state, initContainers, object);
  if (!isInitializing || isInitialized(object)) addContainers(state, object);

  if (own(own(object, 'metadata'), 'deletionTimestamp') !== undefined) {
    if (statusReason === 'NodeLost') state.reason = 'Unknown';
    else if (!isTerminal(phase)) state.reason = 'Terminating';
  }
  return state;
}

function isInitialized(object: object): boolean {
  const condition = conditionsOf(object).find((item) => getString(item, 'type') === 'Initialized');
  return getString(condition, 'status') === 'True';
}

/** Goes through the init containers up to the first that is not done. Returns true when there is one. */
function addInitContainers(state: PodState, containers: readonly unknown[], object: object): boolean {
  const sidecars = new Set(containers.filter(isSidecar).map((container) => getString(container, 'name')));
  for (const [index, status] of getArray(object, 'status', 'initContainerStatuses').entries()) {
    state.restarts += getNumber(status, 'restartCount') ?? 0;
    const terminated = getObject(status, 'state', 'terminated');
    if (terminated && (getNumber(terminated, 'exitCode') ?? 0) === 0) continue;
    if (sidecars.has(getString(status, 'name')) && own(status, 'started') === true) {
      if (own(status, 'ready') === true) state.ready++;
      continue;
    }
    const waiting = getString(status, 'state', 'waiting', 'reason');
    if (terminated) state.reason = `Init:${terminationReason(terminated)}`;
    else if (waiting !== '' && waiting !== 'PodInitializing') state.reason = `Init:${waiting}`;
    else state.reason = `Init:${index}/${containers.length}`;
    return true;
  }
  return false;
}

function addContainers(state: PodState, object: object): void {
  let hasRunning = false;
  for (const status of getArray(object, 'status', 'containerStatuses').toReversed()) {
    state.restarts += getNumber(status, 'restartCount') ?? 0;
    const waiting = getString(status, 'state', 'waiting', 'reason');
    const terminated = getObject(status, 'state', 'terminated');
    if (waiting !== '') state.reason = waiting;
    else if (terminated) state.reason = terminationReason(terminated);
    else if (own(status, 'ready') === true && getObject(status, 'state', 'running')) {
      hasRunning = true;
      state.ready++;
    }
  }
  if (state.reason === 'Completed' && hasRunning) state.reason = 'Running';
}

function terminationReason(terminated: object): string {
  const reason = getString(terminated, 'reason');
  if (reason !== '') return reason;
  const signal = getNumber(terminated, 'signal') ?? 0;
  return signal === 0 ? `ExitCode:${getNumber(terminated, 'exitCode') ?? 0}` : `Signal:${signal}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Requests, from k8s.io/component-helpers/resource

/** Reads the requests of one container, `undefined` when nothing is known. */
type RequestReader = (container: unknown, status: unknown, isInfeasible: boolean) => unknown;

const fromSpec: RequestReader = (container) => getObject(container, 'resources', 'requests');

const fromAllocation: RequestReader = (container, status, isInfeasible) =>
  getObject(status, 'allocatedResources') ?? (isInfeasible ? undefined : fromSpec(container, status, false));

const fromActualState: RequestReader = (container, status, isInfeasible) =>
  getObject(status, 'resources', 'requests') ?? fromAllocation(container, status, isInfeasible);

/**
 * What a pod requests. While a pod is being resized, the largest of the wanted, granted and actual requests counts; a
 * wanted size that does not fit the node does not count.
 */
function podRequests(object: object): ResourceAmounts {
  const resize = conditionsOf(object).find((item) => getString(item, 'type') === 'PodResizePending');
  const isInfeasible = getString(resize, 'reason') === 'Infeasible';
  const readers = isInfeasible
    ? [fromAllocation, fromActualState]
    : [fromSpec, fromAllocation, fromActualState];
  const total = readers.map((read) => sumContainers(object, read, isInfeasible)).reduce(maximum);
  // Only these two can be set for a pod as a whole.
  const podLevel = getObject(object, 'spec', 'resources', 'requests');
  for (const name of ['cpu', 'memory'] as const)
    if (podLevel && Object.hasOwn(podLevel, name)) total[name] = milliValue(podLevel[name]);
  return sum(total, amountsOf(getObject(object, 'spec', 'overhead')));
}

/** Containers run together; init containers run before them one by one, except for sidecars, which keep running. */
function sumContainers(object: object, read: RequestReader, isInfeasible: boolean): ResourceAmounts {
  const statuses = new Map<string, unknown>();
  for (const field of ['initContainerStatuses', 'containerStatuses'])
    for (const status of getArray(object, 'status', field)) statuses.set(getString(status, 'name'), status);
  const requestsOf = (container: unknown): ResourceAmounts =>
    amountsOf(read(container, statuses.get(getString(container, 'name')), isInfeasible));

  let total = getArray(object, 'spec', 'containers').map(requestsOf).reduce(sum, amountsOf(undefined));
  let sidecars = amountsOf(undefined);
  let initial = amountsOf(undefined);
  for (const container of getArray(object, 'spec', 'initContainers')) {
    const requests = requestsOf(container);
    const withSidecars = sum(sidecars, requests);
    if (isSidecar(container)) {
      total = sum(total, requests);
      sidecars = withSidecars;
    }
    initial = maximum(initial, withSidecars);
  }
  return maximum(total, initial);
}

const combine = (combineTwo: (a: number, b: number) => number) => {
  return (a: ResourceAmounts, b: ResourceAmounts): ResourceAmounts => ({
    cpu: combineTwo(a.cpu, b.cpu),
    memory: combineTwo(a.memory, b.memory),
    storage: combineTwo(a.storage, b.storage),
  });
};
const sum = combine((a, b) => a + b);
const maximum = combine((a, b) => Math.max(a, b));

const amountsOf = (list: unknown): ResourceAmounts => ({
  cpu: milliValue(own(list, 'cpu')),
  memory: milliValue(own(list, 'memory')),
  storage: milliValue(own(list, 'storage')),
});

/** A quantity in thousandths, rounded up. Less than a millionth of them is a rounding error of the number. */
function milliValue(quantity: unknown): number {
  if (typeof quantity !== 'string' && typeof quantity !== 'number') return 0;
  return Math.ceil(quantityValue(String(quantity)) * 1000 - 1e-6);
}

/** The original always answers with these fields. */
const EMPTY_SYSTEM_INFO: NodeSystemInfo = {
  machineID: '',
  systemUUID: '',
  bootID: '',
  kernelVersion: '',
  osImage: '',
  containerRuntimeVersion: '',
  kubeletVersion: '',
  kubeProxyVersion: '',
  operatingSystem: '',
  architecture: '',
};

/** Summarizes a node. */
export function nodeInfoOf(object: object): NodeInfo {
  return {
    name: nameOf(object),
    capacity: amountsOf(getObject(object, 'status', 'capacity')),
    systemInfo: { ...EMPTY_SYSTEM_INFO, ...getObject(object, 'status', 'nodeInfo') } as NodeSystemInfo,
    labels: labelsOf(object),
  };
}
