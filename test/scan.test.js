'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

// The agent port is read when the server file loads: a free one is picked first.
const agent = http.createServer((req, res) => answer(req, res));
let answer;
let asked = 0;
let scanHello;
test.before(async () => {
  await new Promise(resolve => agent.listen(0, '127.0.0.1', resolve));
  process.env.PI_BAY_API_PORT = String(agent.address().port);
  scanHello = require('../pi-bay')._test.scanHello;
});
test.after(() => { agent.closeAllConnections(); agent.close(); });
const hello = res => { res.setHeader('Connection', 'close'); res.end('{"name": "pi0e"}'); };
const scan = async ssh => { asked = 0; return (await scanHello('127.0.0.1', Promise.resolve(ssh))).hello; };

test('scan: an agent that answers is asked once', async () => {
  answer = (req, res) => { asked++; hello(res); };
  assert.deepEqual(await scan(true), { ctrlpi: true, name: 'pi0e' });
  assert.equal(asked, 1);
});

test('scan: an agent with a late or lost first answer is found on the second ask', async () => {
  answer = (req, res) => { if (++asked > 1) setTimeout(hello, 1800, res); };
  assert.equal((await scan(true)).ctrlpi, true);
  assert.equal(asked, 2);
  answer = (req, res) => { if (++asked > 1) hello(res); else req.socket.destroy(); };
  assert.equal((await scan(true)).ctrlpi, true);
  assert.equal(asked, 2);
});

test('scan: no second ask without SSH, or when the connection is refused', async () => {
  answer = () => { asked++; };
  assert.equal((await scan(false)).ctrlpi, false);
  assert.equal(asked, 1);
  agent.closeAllConnections();
  await new Promise(resolve => agent.close(resolve));
  const start = Date.now();
  assert.equal((await scan(true)).ctrlpi, false);
  assert.ok(Date.now() - start < 1000);
});
