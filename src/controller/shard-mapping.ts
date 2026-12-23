/** Which controller has which shard, when controllers find that out by themselves. */
import { timestamp } from '../duration.ts';
import { ArgoError, errorMessage, isArgoError, withContext } from '../errors.ts';
import { isObject, parseJson, setOwn, stringifyJson } from '../json/index.ts';
import type { ObjectSource } from '../settings/object-source.ts';

const CONFIG_MAP = 'argocd-app-controller-shard-cm';
const KEY = 'shardControllerMapping';
/** Attempts to write the ConfigMap when other controllers write it at the same time. */
const ATTEMPTS = 4;

/** One entry of the mapping, with the names of the original. */
interface Entry {
  ShardNumber: number;
  /** Host name of the controller; empty when nobody has the shard. */
  ControllerName: string;
  /** When the controller has last been seen. */
  HeartbeatTime: string | null;
}

/** Who asks for a shard. */
export interface ShardClaim {
  /** Number of all controllers. */
  replicas: number;
  /** Host name of this controller. */
  hostname: string;
  /** The shard that the controller has or must have, if that is known. */
  shard?: number | undefined;
  /** Time after which a controller that is not seen any more loses its shard. */
  timeoutMs: number;
}

/**
 * Renews the claim of a controller on its shard, or finds one for it. Returns the number of the shard, or `undefined`
 * when all are taken. Call this regularly, within `timeoutMs`.
 */
export async function claimShard(source: ObjectSource, claim: ShardClaim): Promise<number | undefined> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await tryClaim(source, claim);
    } catch (error) {
      if (!isArgoError(error, 'CONFLICT', 'ALREADY_EXISTS') || attempt === ATTEMPTS) throw error;
    }
  }
}

async function tryClaim(source: ObjectSource, claim: ShardClaim): Promise<number | undefined> {
  const stored = await source.get('ConfigMap', CONFIG_MAP).catch((error: unknown) => {
    if (isArgoError(error, 'NOT_FOUND')) return undefined;
    throw new ArgoError('INTERNAL', `error getting sharding config map: ${errorMessage(error)}`, {
      cause: error,
    });
  });
  const data: Record<string, unknown> = isObject(stored?.data) ? { ...stored.data } : {};
  const { entries, shard } = updateMapping(readMapping(data[KEY]), claim);
  setOwn(data, KEY, stringifyJson(entries));
  if (stored) await source.update({ ...stored, data });
  else
    await withContext(
      'error creating shard mapping configmap',
      source.create({
        apiVersion: 'v1',
        kind: 'ConfigMap',
        metadata: { name: CONFIG_MAP, namespace: source.namespace },
        data,
      }),
    );
  return shard;
}

function readMapping(text: unknown): Entry[] {
  if (typeof text !== 'string') return [];
  let entries: unknown;
  try {
    entries = parseJson(text);
  } catch (error) {
    throw new ArgoError(
      'CONFIG_INVALID',
      `error unmarshalling shard config map data: ${errorMessage(error)}`,
    );
  }
  if (!Array.isArray(entries)) return [];
  return entries.filter(isObject).map(({ ShardNumber, ControllerName, HeartbeatTime }) => ({
    ShardNumber: Number(ShardNumber) || 0,
    ControllerName: typeof ControllerName === 'string' ? ControllerName : '',
    HeartbeatTime: typeof HeartbeatTime === 'string' ? HeartbeatTime : null,
  }));
}

/** Enters a controller into the mapping. */
export function updateMapping(
  known: readonly Entry[],
  { replicas, hostname, shard: wanted, timeoutMs }: ShardClaim,
): { entries: Entry[]; shard: number | undefined } {
  // After a scale-down all controllers claim their shards anew.
  const kept = known.length > replicas ? [] : known;
  const entries = Array.from(
    { length: replicas },
    (_, index): Entry => kept[index] ?? { ShardNumber: index, ControllerName: '', HeartbeatTime: null },
  );
  const now = Date.now();
  const isFree = ({ ControllerName, HeartbeatTime }: Entry): boolean =>
    ControllerName === '' || !HeartbeatTime || now > Date.parse(HeartbeatTime) + timeoutMs;
  const isFixed = wanted !== undefined && wanted < replicas;
  const entry = isFixed
    ? entries.find(({ ShardNumber }) => ShardNumber === wanted)
    : (entries.find(({ ControllerName }) => ControllerName === hostname) ?? entries.find(isFree));
  if (!entry) return { entries, shard: isFixed ? wanted : undefined };
  entry.ControllerName = hostname;
  entry.HeartbeatTime = timestamp(now);
  return { entries, shard: entry.ShardNumber };
}

/** The number at the end of the host name, as pods of a StatefulSet have one; 0 without a number. */
export function shardOfHostname(hostname: string): number {
  const text = hostname.slice(hostname.lastIndexOf('-') + 1);
  return /^\d+$/.test(text) ? Number(text) : 0;
}
