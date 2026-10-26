import WebSocket from "ws";
import { DWClient, GATEWAY_URL } from "dingtalk-stream";
import { requestJson } from "./platforms.js";

// Keep the SDK's protocol handlers, but own transport timers and socket lifetime.
export class DingTalkClient extends DWClient {
  #stopped = true;
  #generation = 0;
  #pending;
  #connection;
  #controller;
  #retry;
  #attempts = 0;

  constructor(config, options = {}) {
    super({ ...config, subscriptions: [{ type: "EVENT", topic: "*" }], keepAlive: false, autoReconnect: false });
    this.transport = {
      fetch: globalThis.fetch,
      socketFactory: (url, settings) => new WebSocket(url, settings),
      timers: { setTimeout, clearTimeout, setInterval, clearInterval },
      heartbeatMs: 8000, reconnectMs: 1000, maxReconnectMs: 30000, connectTimeoutMs: 15000,
      onState() {}, onError() {}, ...options
    };
  }

  connect() {
    if (this.#pending) return this.#pending;
    if (!this.#stopped && this.connected) return Promise.resolve();
    this.#stopped = false;
    return this.#start();
  }

  #current(generation) {
    return !this.#stopped && generation === this.#generation;
  }

  #owns(connection) {
    return this.#current(connection.generation) && this.#connection === connection;
  }

  #start() {
    this.transport.timers.clearTimeout(this.#retry);
    this.#retry = undefined;
    const generation = ++this.#generation;
    this.transport.onState("starting");
    const pending = this.#open(generation).catch(() => {
      if (!this.#current(generation)) return;
      this.#retryLater();
    }).finally(() => {
      if (this.#pending === pending) this.#pending = undefined;
    });
    this.#pending = pending;
    return pending;
  }

  async #open(generation) {
    const controller = new AbortController();
    this.#controller = controller;
    const { connectTimeoutMs, socketFactory, timers } = this.transport;
    const endpoint = await requestJson(GATEWAY_URL, {
      method: "POST", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(connectTimeoutMs)]),
      headers: { Accept: "application/json" },
      body: JSON.stringify({ clientId: this.config.clientId, clientSecret: this.config.clientSecret,
        ua: this.config.ua, subscriptions: this.config.subscriptions })
    }, this.transport.fetch);
    if (!this.#current(generation)) return;
    const url = new URL(endpoint.endpoint);
    if (url.protocol !== "wss:" || url.username || url.password || !endpoint.ticket) throw new Error("Invalid DingTalk endpoint");
    url.searchParams.set("ticket", endpoint.ticket);
    const socket = socketFactory(url.href, { rejectUnauthorized: true, handshakeTimeout: connectTimeoutMs });
    const connection = { socket, generation, alive: true };
    this.#connection = connection;
    this.socket = socket;
    await new Promise((resolve, reject) => {
      const finish = (error) => {
        timers.clearTimeout(connection.openTimer);
        connection.reject = undefined;
        if (error) reject(error); else resolve();
      };
      connection.reject = (error) => finish(error);
      connection.openTimer = timers.setTimeout(() => this.#lost(connection), connectTimeoutMs);
      connection.openTimer.unref?.();
      socket.on("open", () => {
        if (!this.#owns(connection) || this.connected) return;
        this.connected = true;
        this.reconnecting = false;
        this.#attempts = 0;
        connection.heartbeat = timers.setInterval(() => this.#ping(connection), this.transport.heartbeatMs);
        connection.heartbeat.unref?.();
        finish();
        this.transport.onState("running");
      });
      socket.on("pong", () => { if (this.#owns(connection)) connection.alive = true; });
      socket.on("message", (data) => {
        if (!this.#owns(connection) || socket.readyState !== WebSocket.OPEN) return;
        try { this.onDownStream(data.toString()); }
        catch { this.transport.onError(new Error("钉钉消息处理失败，请查看连接状态后重试")); }
      });
      socket.on("close", () => this.#lost(connection));
      socket.on("error", () => this.#lost(connection));
    });
  }

  #ping(connection) {
    const { socket } = connection;
    if (!this.#owns(connection)) return;
    if (socket.readyState !== WebSocket.OPEN || !connection.alive) return this.#lost(connection);
    connection.alive = false;
    try {
      socket.ping("", true, (error) => { if (error) this.#lost(connection); });
    } catch { this.#lost(connection); }
  }

  #dispose(connection) {
    if (!connection) return;
    this.transport.timers.clearInterval(connection.heartbeat);
    this.transport.timers.clearTimeout(connection.openTimer);
    connection.reject?.(new Error("DingTalk connection ended"));
    // Aborting a CONNECTING ws emits an asynchronous error; keep a sink installed.
    connection.socket.removeAllListeners();
    connection.socket.on("error", () => {});
    if ([WebSocket.CONNECTING, WebSocket.OPEN].includes(connection.socket.readyState)) {
      try { connection.socket.terminate(); } catch { /* Already closing. */ }
    }
  }

  #lost(connection) {
    if (!this.#owns(connection)) return;
    this.#connection = undefined;
    this.socket = undefined;
    this.connected = false;
    this.registered = false;
    this.#dispose(connection);
    this.#retryLater();
  }

  #retryLater() {
    if (this.#stopped || this.#retry) return;
    this.reconnecting = true;
    this.transport.onState("starting", "钉钉连接中断，正在自动重连");
    this.transport.onError(new Error("钉钉连接中断，正在自动重连"));
    const delay = Math.min(this.transport.reconnectMs * 2 ** Math.min(this.#attempts++, 10), this.transport.maxReconnectMs);
    this.#retry = this.transport.timers.setTimeout(() => {
      this.#retry = undefined;
      if (!this.#stopped) void this.#start();
    }, delay);
    this.#retry.unref?.();
  }

  heartbeat() {
    if (this.#connection) this.#connection.alive = true;
  }

  onSystem(message) {
    if (message.headers?.topic === "disconnect") {
      if (this.#connection) this.#lost(this.#connection);
      return;
    }
    super.onSystem(message);
  }

  disconnect() {
    this.#stopped = true;
    this.#generation += 1;
    this.transport.timers.clearTimeout(this.#retry);
    this.#retry = undefined;
    this.#controller?.abort();
    const connection = this.#connection;
    this.#connection = undefined;
    this.socket = undefined;
    this.connected = false;
    this.registered = false;
    this.reconnecting = false;
    this.#pending = undefined;
    this.#attempts = 0;
    this.#dispose(connection);
  }
}
