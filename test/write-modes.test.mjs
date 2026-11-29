// Integration tests for BILLY_WRITE_MODE: spawns the built server over stdio against a
// local mock Billy API and checks which tools are exposed and what actually reaches Billy.
// Run with `npm test` (builds first).
import { spawn } from 'node:child_process';
import http from 'node:http';
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('../dist/index.js', import.meta.url));

const WRITE_TOOLS = [
  'create_contact', 'update_contact', 'create_contact_person',
  'create_product', 'update_product',
  'create_invoice', 'approve_invoice', 'delete_invoice',
  'create_bill', 'create_bank_payment',
  'create_daybook_transaction', 'void_daybook_transaction', 'batch_void_daybook_transactions',
  'upload_file', 'attach_file'
];

let mock;
let baseUrl;
const hits = [];

before(async () => {
  mock = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    hits.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : undefined });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ invoices: [{ id: 'inv1', state: 'draft' }] }));
  });
  await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${mock.address().port}/v2`;
});

after(() => mock.close());

/** Minimal MCP stdio client. Elicitation is NOT advertised, so confirm mode must fail closed. */
function startServer(writeMode) {
  const env = {
    ...process.env,
    BILLY_ACCESS_TOKEN: 'test-token',
    BILLY_ORGANIZATION_ID: 'org1',
    BILLY_BASE_URL: baseUrl,
    BILLY_WRITE_MODE: writeMode
  };
  if (writeMode === undefined) delete env.BILLY_WRITE_MODE; // exercise the built-in default
  const child = spawn(process.execPath, [SERVER], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  let nextId = 0;
  const pending = new Map();
  const serverRequests = [];
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.method && msg.id !== undefined) {
        serverRequests.push(msg.method);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'unsupported' } }) + '\n');
      } else if (pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });
  const rpc = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      setTimeout(() => reject(new Error(`timeout: ${method}`)), 10000).unref();
    });
  return {
    child,
    serverRequests,
    async init() {
      await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    },
    async tools() {
      return (await rpc('tools/list', {})).result.tools;
    },
    async call(name, args) {
      return (await rpc('tools/call', { name, arguments: args })).result;
    },
    stop() {
      child.kill();
    }
  };
}

const invoiceArgs = {
  contactId: 'c1',
  entryDate: '2026-11-30',
  currencyId: 'DKK',
  lines: [{ productId: 'p1', unitPrice: 1000, quantity: 2 }]
};

describe('read-only', () => {
  let s;
  before(async () => { s = startServer('read-only'); await s.init(); });
  after(() => s.stop());

  test('exposes no write tools and no execute_script', async () => {
    const names = (await s.tools()).map((t) => t.name);
    assert.deepEqual(names.filter((n) => WRITE_TOOLS.includes(n)), []);
    assert.ok(!names.includes('execute_script'));
    assert.ok(names.includes('list_invoices'));
  });

  test('billy_raw_request rejects non-GET without contacting Billy', async () => {
    hits.length = 0;
    const r = await s.call('billy_raw_request', { method: 'POST', path: '/invoices', body: { invoice: {} } });
    assert.equal(r.isError, true);
    assert.equal(hits.length, 0);
  });
});

describe('draft', () => {
  let s;
  before(async () => { s = startServer('draft'); await s.init(); });
  after(() => s.stop());

  test('create_invoice is the only write tool, without state/invoiceNo', async () => {
    const tools = await s.tools();
    const names = tools.map((t) => t.name);
    assert.deepEqual(names.filter((n) => WRITE_TOOLS.includes(n)), ['create_invoice']);
    assert.ok(!names.includes('execute_script'));
    const props = Object.keys(tools.find((t) => t.name === 'create_invoice').inputSchema.properties);
    assert.ok(!props.includes('state'));
    assert.ok(!props.includes('invoiceNo'));
  });

  test('create_invoice always posts a draft without invoiceNo, even if asked otherwise', async () => {
    hits.length = 0;
    const r = await s.call('create_invoice', { ...invoiceArgs, state: 'approved', invoiceNo: '999' });
    assert.notEqual(r.isError, true, JSON.stringify(r));
    const posts = hits.filter((h) => h.method === 'POST');
    assert.equal(posts.length, 1);
    assert.equal(posts[0].url, '/v2/invoices');
    assert.equal(posts[0].body.invoice.state, 'draft');
    assert.ok(!('invoiceNo' in posts[0].body.invoice));
    assert.equal(posts[0].body.invoice.lines.length, 1);
    assert.ok(!s.serverRequests.includes('elicitation/create'));
  });

  test('billy_raw_request rejects non-GET without contacting Billy', async () => {
    hits.length = 0;
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const r = await s.call('billy_raw_request', { method, path: '/invoices/inv1' });
      assert.equal(r.isError, true, method);
    }
    assert.equal(hits.length, 0);
  });
});

describe('default (BILLY_WRITE_MODE unset)', () => {
  let s;
  before(async () => { s = startServer(undefined); await s.init(); });
  after(() => s.stop());

  test('behaves as draft: create_invoice is the only write tool', async () => {
    const tools = await s.tools();
    const names = tools.map((t) => t.name);
    assert.deepEqual(names.filter((n) => WRITE_TOOLS.includes(n)), ['create_invoice']);
    const props = Object.keys(tools.find((t) => t.name === 'create_invoice').inputSchema.properties);
    assert.ok(!props.includes('state'));
  });
});

describe('confirm', () => {
  let s;
  before(async () => { s = startServer('confirm'); await s.init(); });
  after(() => s.stop());

  test('exposes write tools but not execute_script', async () => {
    const names = (await s.tools()).map((t) => t.name);
    assert.ok(names.includes('approve_invoice'));
    assert.ok(!names.includes('execute_script'));
  });

  test('fails closed when the client does not support elicitation', async () => {
    hits.length = 0;
    const r = await s.call('create_invoice', invoiceArgs);
    assert.equal(r.isError, true);
    assert.equal(hits.filter((h) => h.method !== 'GET').length, 0);
  });
});

test('invalid BILLY_WRITE_MODE refuses to start', async () => {
  const s = startServer('drafts');
  const code = await new Promise((resolve) => s.child.on('exit', resolve));
  assert.notEqual(code, 0);
});
