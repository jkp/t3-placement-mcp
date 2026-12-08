import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fetchNicelyStatus, validateNicelyUrl } from '../src/nicely.mjs';

test('unit: validateNicelyUrl permits loopback http and https, rejects remote cleartext http', () => {
  assert.equal(validateNicelyUrl('http://127.0.0.1:9448/v1/status').hostname, '127.0.0.1');
  assert.equal(validateNicelyUrl('https://server.example.ts.net:9448/v1/status').protocol, 'https:');
  assert.throws(() => validateNicelyUrl('http://orchestra.home:9448/v1/status'), /https: or a loopback http:/);
});

test('integration: fetchNicelyStatus reads and validates a live loopback HTTP status server', async t => {
  let payload = {
    schema_version: 1,
    host: 'orchestra',
    ts_ms: Date.now(),
    cpus_nominal: 24,
    cpus_pool: 20,
    cpus_used: 4,
    cores_busy: 6.2,
    mem_budget_mb: 23873,
    mem_reserved_mb: 4096,
    mem_avail_mb: 16000,
    mem_pressure: 'psi 0.10%',
    mem_backstop: false,
    running: 2,
    queued: 0,
    queue_oldest_age_s: 0,
    active_threads: ['thread:abc'],
  };
  const server = createServer((req, res) => {
    if (req.url !== '/v1/status') { res.writeHead(404); res.end(); return; }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(payload));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const url = `http://127.0.0.1:${server.address().port}/v1/status`;
  const status = await fetchNicelyStatus(url);
  assert.equal(status.cpus_pool, 20);
  assert.deepEqual(status.active_threads, ['thread:abc']);

  payload = { bad: true };
  await assert.rejects(fetchNicelyStatus(url));
});
