/** What the controller does when somebody else changes an application at the same time. */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Application, OperationPhase, OperationState } from '../../src/api/types.ts';
import { REFRESH_ANNOTATION, REFRESH_TIME_ANNOTATION } from '../../src/application/index.ts';
import { ResourceStore } from '../../src/application/store.ts';
import { ApplicationWriter } from '../../src/controller/application-writer.ts';
import type { AuditEvent } from '../../src/project/audit-log.ts';
import { FakeApplications } from '../support/fake-applications.ts';

const KEY = 'argocd/web';

/** The controller knows the application as it was before the changes. */
function setUp(changes: object = {}): {
  application: Application;
  client: FakeApplications;
  store: ResourceStore<Application>;
  writer: ApplicationWriter;
  events: AuditEvent[];
  stored: () => Application;
} {
  const application: Application = {
    metadata: {
      namespace: 'argocd',
      name: 'web',
      uid: 'uid-web',
      annotations: { [REFRESH_ANNOTATION]: 'normal', [REFRESH_TIME_ANNOTATION]: 'first' },
    },
    spec: { project: 'default', destination: {} },
    status: { operationState: { operation: { sync: {} }, phase: 'Running', startedAt: '' } },
    operation: { sync: {} },
  };
  const client = new FakeApplications();
  client.applications.set(KEY, structuredClone(application));
  const store = new ResourceStore<Application>();
  store.apply({ type: 'SYNC', objects: [application] });
  client.write(KEY, 'merge', changes);
  const events: AuditEvent[] = [];
  const writer = new ApplicationWriter({ client, store, recordEvent: (_, event) => void events.push(event) });
  return { application, client, store, writer, events, stored: () => client.applications.get(KEY)! };
}

const phaseChange = (phase: OperationPhase): object => ({ status: { operationState: { phase } } });

const waiting: OperationState = {
  operation: { sync: {} },
  phase: 'Running',
  message: 'waiting for completion of hook /Pod/hook',
  startedAt: '',
};

describe('saving the state of an operation', { concurrency: true }, () => {
  test('replaces the state that is expected', async () => {
    const { application, writer, stored, client } = setUp();
    assert.deepEqual(await writer.saveOperation(application, waiting, 'Running'), waiting);
    assert.deepEqual(stored().status?.operationState, waiting);
    assert.equal(client.requests.get, 0);
  });

  test('keeps the wish to terminate', async () => {
    const { application, writer, stored, client, events } = setUp(phaseChange('Terminating'));
    const completed: OperationState = { ...waiting, phase: 'Succeeded', message: 'done' };
    const saved = await writer.saveOperation(application, completed, 'Running');
    const { message: _, ...state } = waiting;
    const expected = { ...state, phase: 'Terminating', message: 'operation is terminating' };
    assert.deepEqual([saved, stored().status?.operationState], [expected, expected]);
    assert.ok(stored().operation, 'the operation goes on');
    assert.deepEqual([client.requests.get, client.requests.patch, events], [1, 2, []]);
  });

  test('replaces a state that was removed', async () => {
    const { application, writer, stored } = setUp({ status: { operationState: null } });
    await writer.saveOperation(application, waiting, 'Running');
    assert.deepEqual(stored().status?.operationState, waiting);
  });

  test('tries again when the server fails', async () => {
    const { application, writer, stored, client, events } = setUp();
    client.failing = { verb: 'patch', codes: [500] };
    const completed: OperationState = { ...waiting, phase: 'Failed', message: 'no luck' };
    const saved = await writer.saveOperation(application, completed, 'Running');
    assert.deepEqual([client.requests.get, client.requests.patch], [0, 2]);
    assert.deepEqual([stored().status?.operationState, stored().operation], [saved, undefined]);
    assert.ok(saved?.finishedAt);
    assert.deepEqual(events, [
      { type: 'Warning', reason: 'OperationCompleted', message: 'Sync operation failed: no luck' },
    ]);
  });

  test('gives up when the application is gone', async () => {
    const { application, writer, client, store } = setUp();
    client.applications.clear();
    assert.equal(await writer.saveOperation(application, waiting, 'Running'), undefined);
    assert.equal(store.size, 0);
  });
});

describe('answering a request', () => {
  const consume = async (changes: object): Promise<object | undefined> => {
    const { application, writer, stored } = setUp({ metadata: { annotations: changes } });
    await writer.consumeRequest(application, REFRESH_ANNOTATION, REFRESH_TIME_ANNOTATION);
    return stored().metadata.annotations;
  };

  test('removes it', async () => assert.deepEqual(await consume({}), {}));

  test('keeps a new one that came in the meantime', async () => {
    const changes = { [REFRESH_ANNOTATION]: 'hard', [REFRESH_TIME_ANNOTATION]: 'second' };
    assert.deepEqual(await consume(changes), changes);
  });

  test('removes what is left of one that somebody else has removed', async () => {
    assert.deepEqual(await consume({ [REFRESH_ANNOTATION]: null }), {});
    assert.deepEqual(await consume({ [REFRESH_TIME_ANNOTATION]: null }), {});
    assert.deepEqual(await consume({ [REFRESH_ANNOTATION]: null, [REFRESH_TIME_ANNOTATION]: null }), {});
  });
});
