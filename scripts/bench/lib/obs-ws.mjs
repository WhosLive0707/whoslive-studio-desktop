// obs-websocket v5 client, enough to build the bench scene and read GetStats. No auth.
import { WebSocket } from "ws";

export class ObsWs {
  constructor(url) {
    this.url = url;
    this.ws = null;
    this.pending = new Map();
    this.seq = 0;
  }

  connect(timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error(`OBS websocket did not identify within ${timeoutMs} ms`));
      }, timeoutMs);
      const fail = (e) => {
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      };
      ws.on("error", fail);
      ws.on("message", (data) => {
        let msg;
        try {
          msg = JSON.parse(String(data));
        } catch {
          return;
        }
        if (msg.op === 0) {
          if (msg.d?.authentication) return fail(new Error("OBS websocket is asking for a password"));
          ws.send(JSON.stringify({ op: 1, d: { rpcVersion: 1, eventSubscriptions: 0 } }));
        } else if (msg.op === 2) {
          clearTimeout(timer);
          resolve(msg.d ?? {});
        } else if (msg.op === 7) {
          const p = this.pending.get(msg.d?.requestId);
          if (!p) return;
          this.pending.delete(msg.d.requestId);
          if (msg.d.requestStatus?.result) p.resolve(msg.d.responseData ?? {});
          else p.reject(new Error(`${msg.d.requestType}: ${msg.d.requestStatus?.comment || msg.d.requestStatus?.code || "failed"}`));
        }
      });
      ws.on("close", () => {
        for (const p of this.pending.values()) p.reject(new Error("OBS websocket closed"));
        this.pending.clear();
      });
    });
  }

  call(requestType, requestData = {}, timeoutMs = 20000) {
    const requestId = String(++this.seq);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`OBS ${requestType} timed out`));
      }, timeoutMs);
      this.pending.set(requestId, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ op: 6, d: { requestType, requestId, requestData } }));
    });
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      /* already gone */
    }
  }
}
