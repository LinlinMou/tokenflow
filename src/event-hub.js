/**
 * Tiny in-process fan-out for dashboard live updates.
 * Only metadata events are broadcast; no prompts or credentials ever reach this class.
 */
export class EventHub {
  constructor() {
    this.clients = new Set();
    this.heartbeat = setInterval(() => {
      for (const client of this.clients) {
        try {
          if (!client.write(': heartbeat\n\n')) {
            client.destroy();
            this.clients.delete(client);
          }
        } catch {
          this.clients.delete(client);
        }
      }
    }, 25_000);
    this.heartbeat.unref?.();
  }

  add(res) {
    // A stalled EventSource should not be allowed to grow memory forever.
    if (this.clients.size >= 50) {
      try { res.destroy(); } catch { /* ignore */ }
      return;
    }
    this.clients.add(res);
    res.on('close', () => this.clients.delete(res));
  }

  broadcast(kind, extra = {}) {
    const payload = `event: update\ndata: ${JSON.stringify({ kind, at: Date.now(), ...extra })}\n\n`;
    for (const client of this.clients) {
      try {
        if (!client.write(payload)) {
          client.destroy();
          this.clients.delete(client);
        }
      } catch {
        this.clients.delete(client);
      }
    }
  }

  close() {
    clearInterval(this.heartbeat);
    for (const client of this.clients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    this.clients.clear();
  }
}
