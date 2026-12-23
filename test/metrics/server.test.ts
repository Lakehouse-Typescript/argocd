/** The HTTP server for metrics and health checks. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect } from 'node:net';
import { test } from 'node:test';
import { ControllerMetricsRecorder } from '../../src/controller/metrics.ts';
import { MetricsRegistry, metricLabels } from '../../src/metrics/registry.ts';
import { MetricsServer } from '../../src/metrics/server.ts';

test('metrics come in the text format of Prometheus, sorted, with escaped labels', () => {
  const registry = new MetricsRegistry();
  const syncs = registry.counter({ name: 'syncs_total', help: 'Number of\nsyncs.', labels: ['name', 'app'] });
  syncs.add(['b', 'say "hi"\\\n']);
  syncs.add(['a', ''], 2.5);
  const pending = registry.gauge({ name: 'pending', help: 'Pending.', labels: [] });
  pending.add([], 2);
  pending.add([], -1);
  registry.histogram({ name: 'seconds', help: 'Time.', labels: ['server'] }, [0.5, 1]).observe(['x'], 0.75);
  registry.gauge({ name: 'unused', help: 'Has no value.', labels: [] });
  assert.equal(
    registry.render(),
    [
      '# HELP pending Pending.\n# TYPE pending gauge\npending 1\n',
      '# HELP seconds Time.\n# TYPE seconds histogram\n',
      'seconds_bucket{server="x",le="0.5"} 0\nseconds_bucket{server="x",le="1"} 1\n',
      'seconds_bucket{server="x",le="+Inf"} 1\nseconds_sum{server="x"} 0.75\nseconds_count{server="x"} 1\n',
      '# HELP syncs_total Number of\\nsyncs.\n# TYPE syncs_total counter\n',
      'syncs_total{app="",name="a"} 2.5\nsyncs_total{app="say \\"hi\\"\\\\\\n",name="b"} 1\n',
    ].join(''),
  );
  assert.deepEqual(metricLabels('label', ['team-name', 'a.b/c']), ['label_team_name', 'label_a_b_c']);
});

test('metrics of the controller can expire', () => {
  const metrics = new ControllerMetricsRecorder({ version: '1.2.3' });
  const info = metrics.registry.render();
  assert.match(info, /^argocd_info\{version="1.2.3"\} 1$/m);
  metrics.countCommand('apply');
  metrics.countClusterEvent('https://example.com', 'apps', 'Deployment');
  metrics.redisRequest('get', false, 3);
  const request = { method: 'GET', path: '/api/v1/pods', query: {}, body: undefined, statusCode: 200 };
  metrics.clients.sent('example.com', request, 5, 0);
  assert.match(metrics.registry.render(), /^argocd_kubectl_requests_total\{.*\} 1$/m);
  metrics.expire();
  assert.equal(metrics.registry.render(), info);
});

test('the server answers with metrics and health, and survives odd requests', async (t) => {
  const registry = new MetricsRegistry();
  registry.gauge({ name: 'up', help: 'Up.', labels: [] }).set([], 1);
  const checks: boolean[] = [];
  const server = await MetricsServer.start({
    registry,
    port: 0,
    host: '127.0.0.1',
    checkHealth(full) {
      checks.push(full);
      if (full) throw new Error('the secret database is down');
    },
  });
  t.after(() => server.close());
  const get = async (path: string): Promise<[number, string]> => {
    const response = await fetch(`http://127.0.0.1:${server.port}${path}`);
    return [response.status, await response.text()];
  };
  for (const text of [
    'GET // HTTP/1.1\r\nHost: a\r\n\r\n',
    'nonsense\r\n\r\n',
    'GET / HTTP/1.1\r\nHost: a\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n',
  ]) {
    const socket = connect(server.port, '127.0.0.1');
    socket.on('error', () => undefined);
    socket.end(text);
    socket.resume();
    await once(socket, 'close');
  }
  assert.deepEqual(await get('/metrics'), [200, '# HELP up Up.\n# TYPE up gauge\nup 1\n']);
  assert.deepEqual(await get('/healthz'), [200, 'ok\n']);
  assert.deepEqual(await get('/healthz?full=true'), [503, '']);
  assert.equal((await get('/readyz'))[0], 404);
  assert.equal((await get('/other'))[0], 404);
  assert.deepEqual(checks, [false, true]);
});

test('a server only for health checks tells when the component is ready', async (t) => {
  let isReady = false;
  const server = await MetricsServer.start({
    port: 0,
    host: '127.0.0.1',
    checkReady() {
      if (!isReady) throw new Error('not ready');
    },
  });
  t.after(() => server.close());
  const status = async (path: string): Promise<number> =>
    (await fetch(`http://127.0.0.1:${server.port}${path}`)).status;
  assert.equal(await status('/healthz'), 200);
  assert.equal(await status('/readyz'), 503);
  isReady = true;
  assert.equal(await status('/readyz'), 200);
  assert.equal(await status('/metrics'), 404);
});
