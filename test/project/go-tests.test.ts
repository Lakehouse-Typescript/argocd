/** The unit tests of `pkg/apis/application/v1alpha1` about projects and sync windows, replayed from a recording. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  Application,
  AppProject,
  AppProjectSpec,
  Cluster,
  InlineSyncWindow,
  SourceIntegrity,
} from '../../src/api/types.ts';
import {
  activeWindows,
  addGroupToRole,
  addWindow,
  canSync,
  configuredIntegrityChecks,
  deleteWindow,
  effectiveSourceIntegrity,
  getRoleByName,
  inactiveAllowWindows,
  isAppNamespacePermitted,
  isDestinationPermitted,
  isGroupKindNamePermitted,
  isSourcePermitted,
  isWindowActive,
  matchingWindows,
  normalizeJwtTokens,
  removeGroupFromRole,
  updateWindow,
  validateGroupName,
  validateProject,
  validateRoleName,
  validateRolePolicy,
  validateWindow,
} from '../../src/project/index.ts';
import { outcome, type RecordedCall, recordedError, replayAll } from '../settings/recorded.ts';

const projectOf = (call: RecordedCall): AppProject => call.recv as AppProject;
const windowsOf = (call: RecordedCall): InlineSyncWindow[] | undefined =>
  (call.recv as InlineSyncWindow[] | null) ?? undefined;
const timeOf = (call: RecordedCall): Date => new Date(Number(BigInt(call.now) / 1_000_000n));
const dateOf = (value: unknown): Date => new Date(value as string);
const withoutHash = (message: string): string => message.replace(/hash=\d+/, 'hash=…');
const specProject = (spec: unknown): AppProject => ({ metadata: {}, spec: (spec ?? {}) as AppProjectSpec });

/** Compares a check that only throws. */
const check = (call: RecordedCall, work: () => void) =>
  [withoutHash(outcome(work)[1]), withoutHash(recordedError(call))] as const;

/** Compares a function that returns a changed copy with a Go method that changes its receiver. */
function change(call: RecordedCall, work: () => object) {
  const [result, message] = outcome(work);
  return [
    { result: result ?? call.recv, message },
    { result: call.after ?? call.recv, message: recordedError(call) },
  ] as const;
}

/** Compares windows and an error. */
const windows = (call: RecordedCall, work: () => InlineSyncWindow[]) =>
  [
    outcome(work),
    [recordedError(call) ? undefined : (call.results?.[0] ?? []), recordedError(call)],
  ] as const;

test('does what the Go tests expect', () => {
  const counts = replayAll(
    'project/go-tests',
    {
      'AppProject.IsSourcePermitted': (call) => [
        isSourcePermitted(projectOf(call), call.args[0] as { repoURL: string }),
        call.results?.[0],
      ],
      'AppProject.IsDestinationPermitted': (call) => {
        const [cluster, namespace, clusters] = call.args as [Cluster, string, Cluster[] | { error: string }];
        const [ours = false, message] = outcome(() =>
          isDestinationPermitted(projectOf(call), cluster ?? undefined, namespace, () => {
            if (Array.isArray(clusters)) return clusters;
            throw new Error(clusters.error);
          }),
        );
        return [
          [ours, message],
          [call.results?.[0], recordedError(call)],
        ];
      },
      'AppProject.IsGroupKindNamePermitted': (call) => {
        const [{ Group, Kind }, name, isNamespaced] = call.args as [
          { Group: string; Kind: string },
          string,
          boolean,
        ];
        return [
          isGroupKindNamePermitted(projectOf(call), { group: Group, kind: Kind }, name, isNamespaced),
          call.results?.[0],
        ];
      },
      'AppProject.IsAppNamespacePermitted': (call) => [
        isAppNamespacePermitted(projectOf(call), call.args[0] as Application, call.args[1] as string),
        call.results?.[0],
      ],
      'AppProject.GetRoleByName': (call) => {
        const [role, message] = outcome(() => getRoleByName(projectOf(call), call.args[0] as string));
        return [
          { role, message },
          { role: call.results?.[0], message: recordedError(call) },
        ];
      },
      'AppProject.AddGroupToRole': (call) =>
        change(call, () => addGroupToRole(projectOf(call), call.args[0] as string, call.args[1] as string)),
      'AppProject.RemoveGroupFromRole': (call) =>
        change(call, () =>
          removeGroupFromRole(projectOf(call), call.args[0] as string, call.args[1] as string),
        ),
      'AppProject.ValidateProject': (call) => {
        const [project, message] = outcome(() => validateProject(projectOf(call)));
        const isValid = recordedError(call) === '';
        return [
          { project, message: withoutHash(message) },
          {
            project: isValid ? (call.after ?? call.recv) : undefined,
            message: withoutHash(recordedError(call)).replace(/^rpc error: code = \w+ desc = /, ''),
          },
        ];
      },
      'AppProject.NormalizeJWTTokens': (call) => {
        const { project, isChanged } = normalizeJwtTokens(projectOf(call));
        return [
          { project, isChanged },
          { project: call.after ?? call.recv, isChanged: call.results?.[0] },
        ];
      },
      'AppProject.EffectiveSourceIntegrity': (call) => [
        effectiveSourceIntegrity(projectOf(call)),
        call.results?.[0],
      ],
      'SourceIntegrity.ConfiguredMethods': (call) => [
        configuredIntegrityChecks((call.recv as SourceIntegrity | null) ?? undefined),
        call.results?.[0],
      ],
      'AppProjectSpec.AddWindow': (call) => {
        const [
          kind,
          schedule,
          duration,
          applications,
          namespaces,
          clusters,
          manualSync,
          timeZone,
          andOperator,
          description,
          syncOverrun,
        ] = call.args as [
          string,
          string,
          string,
          string[],
          string[],
          string[],
          boolean,
          string,
          boolean,
          string,
          boolean,
        ];
        const window: InlineSyncWindow = {
          kind,
          schedule,
          duration,
          applications: applications ?? [],
          namespaces: namespaces ?? [],
          clusters: clusters ?? [],
          manualSync,
          timeZone,
          andOperator,
          description,
          syncOverrun,
        };
        return change(call, () => addWindow(specProject(call.recv), window).spec);
      },
      'AppProjectSpec.DeleteWindow': (call) =>
        change(call, () => deleteWindow(specProject(call.recv), call.args[0] as number).spec),
      'SyncWindows.active': (call) =>
        windows(call, () => activeWindows(windowsOf(call), { at: dateOf(call.args[0]), now: timeOf(call) })),
      'SyncWindows.inactiveAllows': (call) =>
        windows(call, () =>
          inactiveAllowWindows(windowsOf(call), { at: dateOf(call.args[0]), now: timeOf(call) }),
        ),
      'SyncWindows.Matches': (call) => [
        matchingWindows(windowsOf(call), call.args[0] as Application),
        call.results?.[0] ?? [],
      ],
      'SyncWindows.CanSync': (call) => {
        const [isManual, startedAt] = call.args as [boolean, string | null];
        const [ours = false, message] = outcome(() =>
          canSync(windowsOf(call), {
            isManual,
            startedAt: startedAt?.startsWith('0001') ? undefined : startedAt ? dateOf(startedAt) : undefined,
            now: timeOf(call),
          }),
        );
        return [
          [ours, message],
          [call.results?.[0], recordedError(call)],
        ];
      },
      'InlineSyncWindow.active': (call) => {
        const window = call.recv as InlineSyncWindow;
        const [ours = false, message] = outcome(() =>
          isWindowActive(window, { at: dateOf(call.args[0]), now: timeOf(call) }),
        );
        return [
          [ours, message],
          [call.results?.[0], recordedError(call)],
        ];
      },
      'InlineSyncWindow.Update': (call) => {
        const [schedule, duration, applications, namespaces, clusters, timeZone, description] = call.args as [
          string,
          string,
          string[],
          string[],
          string[],
          string,
          string,
        ];
        const update = {
          schedule,
          duration,
          applications: applications ?? [],
          namespaces: namespaces ?? [],
          clusters: clusters ?? [],
          timeZone,
          description,
        };
        return change(call, () => updateWindow(call.recv as InlineSyncWindow, update));
      },
      'InlineSyncWindow.Validate': (call) => {
        const [window, message] = outcome(() => validateWindow(call.recv as InlineSyncWindow));
        const isValid = recordedError(call) === '';
        return [
          [window, message],
          [isValid ? (call.after ?? call.recv) : undefined, recordedError(call)],
        ];
      },
      validateRoleName: (call) => status(call, () => validateRoleName(call.args[0] as string)),
      validateGroupName: (call) => status(call, () => validateGroupName(call.args[0] as string)),
      validatePolicy: (call) =>
        status(call, () => {
          const [project, role, policy] = call.args as [string, string, string];
          validateRolePolicy(project, role, policy);
        }),
    },
    [
      // Helpers that the functions above are made of.
      'AppProject.isDestinationMatched',
      'AppProjectSpec.DestinationClusters',
      'InlineSyncWindow.Active',
      'InlineSyncWindow.HashIdentity',
      'InlineSyncWindow.scheduleOffsetByTimeZone',
      'OrphanedResourcesMonitorSettings.IsWarn',
      'SyncWindows.Active',
      'SyncWindows.HasWindows',
      'SyncWindows.InactiveAllows',
      'SyncWindows.canSyncAtTime',
      'SyncWindows.denyAllowsOverrun',
      'SyncWindows.hasAllow',
      'SyncWindows.hasDeny',
      'SyncWindows.inactiveAllowsAllowOverrun',
      'SyncWindows.manualEnabled',
      'globMatch',
      'isValidAction',
      'isValidObject',
    ],
  );
  assert.ok((counts.get('AppProject.ValidateProject') ?? 0) > 50);
});

/** Compares a check of which the original's error is a gRPC status. */
function status(call: RecordedCall, work: () => void) {
  const [ours, theirs] = check(call, work);
  return [ours, theirs.replace(/^rpc error: code = \w+ desc = /, '')] as const;
}
