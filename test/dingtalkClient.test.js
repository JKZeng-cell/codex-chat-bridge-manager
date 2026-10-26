import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import WebSocket, { WebSocketServer } from "ws";
import { TOPIC_ROBOT } from "dingtalk-stream";
import { DingTalkClient } from "../src/dingtalkClient.js";

const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

class Socket extends EventEmitter {
  readyState = WebSocket.CONNECTING;
  pings = 0;
  terminated = 0;
  writes = [];
  ping(_data, _mask, callback) {
    assert.equal(this.readyState, WebSocket.OPEN, "Never ping a connecting or closed socket");
    this.pings++;
    if (this.pingThrows) throw new Error("private-ticket");
    callback?.(this.pingError);
  }
  send(value) { assert.equal(this.readyState, WebSocket.OPEN); this.writes.push(JSON.parse(value)); }
  open() { this.readyState = WebSocket.OPEN; this.emit("open"); }
  close() { this.readyState = WebSocket.CLOSED; this.emit("close"); }
  terminate() { this.terminated++; this.readyState = WebSocket.CLOSED; }
}

function fixture(t, options = {}) {
  let id = 0;
  const timeouts = new Map();
  const intervals = new Map();
  const timers = {
    setTimeout(fn, ms) { const key = ++id; timeouts.set(key, { fn, ms }); return key; },
    clearTimeout(key) { timeouts.delete(key); },
    setInterval(fn, ms) { const key = ++id; intervals.set(key, { fn, ms }); return key; },
    clearInterval(key) { intervals.delete(key); }
  };
  const states = [], errors = [], sockets = [], requests = [];
  const client = new DingTalkClient({ clientId: "test-id", clientSecret: "private-secret" }, {
    timers,
    async fetch(url, init) {
      requests.push({ url, init });
      if (options.fetch) return options.fetch(url, init);
      return { ok: true, json: async () => ({ endpoint: "wss://example.test/connect", ticket: "private-ticket" }) };
    },
    socketFactory() { const socket = new Socket(); sockets.push(socket); return socket; },
    onState(...args) { states.push(args); }, onError(error) { errors.push(error.message); }
  });
  t.after(() => client.disconnect());
  async function open() { const pending = client.connect(); await flush(); sockets.at(-1).open(); await pending; }
  function timeout() {
    const entry = [...timeouts.entries()].sort((a, b) => a[1].ms - b[1].ms)[0];
    assert.ok(entry, "Expected a pending timeout");
    timeouts.delete(entry[0]); entry[1].fn();
  }
  return { client, states, errors, sockets, requests, timeouts, intervals, open, timeout,
    beat() { for (const { fn } of [...intervals.values()]) fn(); } };
}

test("DingTalk replacement transport disables SDK timers and coalesces concurrent connects", async (t) => {
  const f = fixture(t);
  assert.equal(f.client.config.keepAlive, false);
  assert.equal(f.client.config.autoReconnect, false);
  const first = f.client.connect();
  assert.equal(f.client.connect(), first);
  await flush();
  assert.equal(f.sockets.length, 1);
  assert.equal(f.requests[0].init.headers.Accept, "application/json");
  assert.equal(f.intervals.size, 0);
  f.sockets[0].open(); await first;
  await f.client.connect();
  assert.equal(f.sockets.length, 1);
  assert.equal(f.intervals.size, 1);
  assert.equal(f.client.connected, true);
});

test("DingTalk closed-socket heartbeats cannot ping a CONNECTING replacement or leak across reconnects", async (t) => {
  const f = fixture(t);
  await f.open();
  for (let i = 0; i < 10; i++) {
    const old = f.sockets.at(-1);
    const retiredTick = [...f.intervals.values()][0].fn;
    const retiredClose = old.listeners("close")[0];
    old.close();
    assert.equal(f.intervals.size, 0);
    assert.equal(f.client.connected, false);
    await flush();
    f.timeout(); await flush();
    const next = f.sockets.at(-1);
    assert.notEqual(next, old);
    assert.equal(next.readyState, WebSocket.CONNECTING);
    retiredTick(); retiredClose(); old.emit("error", new Error("late error"));
    assert.equal(next.pings, 0);
    assert.equal(next.terminated, 0);
    next.open(); await flush();
    f.beat(); next.emit("pong");
    assert.equal(next.pings, 1);
    assert.equal(f.intervals.size, 1);
    assert.equal(f.timeouts.size, 0);
  }
  f.client.disconnect();
  assert.equal(f.intervals.size, 0);
  assert.equal(f.timeouts.size, 0);
});

test("DingTalk missing pong, ping throw and async ping failure become one retry, not uncaught exceptions", async (t) => {
  for (const scenario of ["missing-pong", "throw", "callback", "closing"]) {
    const f = fixture(t); await f.open();
    const socket = f.sockets[0];
    if (scenario === "throw") socket.pingThrows = true;
    if (scenario === "callback") socket.pingError = new Error("private-ticket");
    if (scenario === "closing") socket.readyState = WebSocket.CLOSING;
    f.beat();
    if (scenario === "missing-pong") f.beat();
    await flush();
    assert.equal(f.client.connected, false, scenario);
    assert.equal(f.intervals.size, 0, scenario);
    assert.equal(f.timeouts.size, 1, scenario);
    assert.equal(f.errors.length, 1, scenario);
    assert.ok(!f.errors.join().includes("private"));
    f.client.disconnect();
  }
});

test("DingTalk stop cancels scheduled retry and connecting handshake without resurrection", async (t) => {
  const f = fixture(t); await f.open();
  f.sockets[0].close(); await flush();
  const lateRetry = [...f.timeouts.values()][0].fn;
  f.client.disconnect(); lateRetry(); await flush();
  assert.equal(f.sockets.length, 1);
  assert.equal(f.timeouts.size, 0);
  const pending = f.client.connect(); await flush();
  const connecting = f.sockets.at(-1);
  f.client.disconnect(); await pending;
  connecting.emit("open"); connecting.emit("error", new Error("late abort"));
  assert.equal(connecting.terminated, 1);
  assert.equal(f.client.connected, false);
  assert.equal(f.intervals.size, 0);
  assert.equal(f.timeouts.size, 0);
});

test("DingTalk stopping during endpoint lookup aborts HTTP and ignores a late response", async (t) => {
  let reply;
  const f = fixture(t, { fetch: () => new Promise((resolve) => { reply = resolve; }) });
  const pending = f.client.connect(); await flush();
  f.client.disconnect();
  assert.equal(f.requests[0].init.signal.aborted, true);
  reply({ ok: true, json: async () => ({ endpoint: "wss://example.test", ticket: "private-ticket" }) });
  await pending;
  assert.equal(f.sockets.length, 0);
  assert.equal(f.timeouts.size, 0);
});

test("DingTalk failed and timed out handshakes release pending connect and use bounded retries", async (t) => {
  const f = fixture(t);
  const pending = f.client.connect(); await flush();
  f.timeout(); await pending;
  assert.equal(f.sockets[0].terminated, 1);
  assert.equal(f.timeouts.size, 1);
  f.timeout(); await flush();
  f.sockets.at(-1).close(); await flush();
  assert.equal(f.timeouts.size, 1);
  f.timeout(); await flush();
  f.sockets.at(-1).open(); await flush();
  assert.equal(f.client.connected, true);
  assert.equal(f.intervals.size, 1);
  assert.equal(f.timeouts.size, 0);
  const denied = fixture(t, { async fetch() { throw new Error("private-secret private-ticket"); } });
  await denied.client.connect();
  assert.equal(denied.timeouts.size, 1);
  assert.ok(!denied.errors.join().includes("private"));
});

test("DingTalk keeps callback acknowledgements, system pong and reconnect requests working", async (t) => {
  const f = fixture(t); await f.open();
  const socket = f.sockets[0];
  let text;
  f.client.registerCallbackListener(TOPIC_ROBOT, (message) => {
    text = JSON.parse(message.data).text.content;
    f.client.socketCallBackResponse(message.headers.messageId, { success: true });
  });
  socket.emit("message", Buffer.from(JSON.stringify({ type: "CALLBACK", headers: { topic: TOPIC_ROBOT, messageId: "one" }, data: JSON.stringify({ text: { content: "hello" } }) })));
  assert.equal(text, "hello");
  assert.equal(socket.writes[0].headers.messageId, "one");
  f.beat();
  socket.emit("message", JSON.stringify({ type: "SYSTEM", headers: { topic: "KEEPALIVE" } }));
  f.beat(); assert.equal(socket.pings, 2);
  socket.emit("message", "invalid json");
  assert.equal(f.errors.length, 1);
  socket.emit("message", JSON.stringify({ type: "SYSTEM", headers: { topic: "ping" } }));
  assert.equal(socket.writes.at(-1).code, 200);
  socket.emit("message", JSON.stringify({ type: "SYSTEM", headers: { topic: "disconnect" } }));
  await flush();
  assert.equal(f.client.connected, false);
  assert.equal(f.intervals.size, 0);
  assert.equal(f.timeouts.size, 1);
});

test("DingTalk heartbeat/retry state is isolated between bots", async (t) => {
  const a = fixture(t), b = fixture(t);
  await a.open(); await b.open();
  a.sockets[0].close(); await flush();
  b.beat(); b.sockets[0].emit("pong");
  assert.equal(b.client.connected, true);
  assert.equal(b.sockets[0].pings, 1);
  assert.equal(b.timeouts.size, 0);
  assert.equal(a.timeouts.size, 1);
});

test("DingTalk transport survives real local ws disconnect/reconnect with active pings", { timeout: 10000 }, async (t) => {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  let opens = 0;
  const twoConnections = new Promise((resolve) => server.on("connection", (socket) => {
    opens++;
    if (opens === 1) socket.once("ping", () => socket.terminate());
    if (opens === 2) socket.once("ping", resolve);
  }));
  const client = new DingTalkClient({ clientId: "local-test", clientSecret: "local-secret" }, {
    heartbeatMs: 20, reconnectMs: 10, connectTimeoutMs: 2000,
    async fetch() { return { ok: true, json: async () => ({ endpoint: "wss://example.test", ticket: "local-ticket" }) }; },
    socketFactory(_url, options) { return new WebSocket(`ws://127.0.0.1:${server.address().port}`, options); }
  });
  t.after(async () => {
    client.disconnect();
    for (const socket of server.clients) socket.terminate();
    await new Promise((resolve) => server.close(resolve));
  });
  await client.connect();
  await twoConnections;
  assert.equal(client.connected, true);
  assert.equal(opens, 2);
});
