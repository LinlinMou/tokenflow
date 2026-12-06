import { mkdirSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { dirname, relative } from 'node:path';
import { hostname, networkInterfaces } from 'node:os';
import { config, ROOT } from './config.js';
import { createDashboardHandler } from './dashboard.js';
import { EventHub } from './event-hub.js';
import { createProxyHandler } from './proxy.js';
import { Store } from './store.js';
import { lanAddresses } from './util.js';

mkdirSync(dirname(config.dbPath), { recursive: true });
const store = new Store(config.dbPath).init();
const hub = new EventHub();
const startedAt = Date.now();

function ownAddresses() {
  const machine = hostname().toLowerCase();
  const result = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0', machine, `${machine}.local`]);
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries || []) {
      result.add(entry.address.toLowerCase());
    }
  }
  return result;
}

const own = ownAddresses();

function logRecord(record) {
  const tokenSummary = record.usageFound
    ? `${record.input} in / ${record.output} out / ${record.cacheRead} cached`
    : 'no usage';
  const line = `[proxy] ${record.method} ${record.host}${record.path} -> ${record.status} · ${record.latencyMs}ms · ${tokenSummary}`;
  if (record.status >= 400 || record.usageNote) console.warn(`${line} · ${record.usageNote || 'error'}`);
  else console.log(line);
  hub.broadcast('usage', { id: record.id });
}

function guard(name, handler) {
  return (req, res) => {
    Promise.resolve()
      .then(() => handler(req, res))
      .catch((error) => {
        console.error(`[tokenflow] ${name} 未处理错误:`, error);
        if (res.headersSent) {
          res.destroy();
          return;
        }
        try {
          const body = Buffer.from(JSON.stringify({
            error: { type: 'internal_error', message: 'TokenFlow 内部错误，请查看控制台日志。' },
          }));
          res.writeHead(500, {
            'content-type': 'application/json; charset=utf-8',
            'content-length': body.length,
            'cache-control': 'no-store',
          });
          res.end(body);
        } catch {
          try { res.destroy(); } catch { /* ignore */ }
        }
      });
  };
}

const proxyHandler = createProxyHandler({
  config,
  store,
  onRecord: logRecord,
  ownAddresses: own,
});
const dashboardHandler = createDashboardHandler({
  config,
  store,
  hub,
  startedAt,
});

const proxyServer = createHttpServer(guard('proxy', proxyHandler));
proxyServer.keepAliveTimeout = 65_000;
proxyServer.headersTimeout = 70_000;
// Large audio/video multipart uploads can legitimately take longer than Node's
// default 5-minute request timeout. The upstream timeout still applies once the
// body has been handed to fetch.
proxyServer.requestTimeout = 0;
proxyServer.on('clientError', (error, socket) => {
  if (!socket.writable) return;
  socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
});

const dashboardServer = createHttpServer(guard('dashboard', dashboardHandler));
dashboardServer.keepAliveTimeout = 65_000;
// A dashboard request is tiny; a client that cannot deliver one in 30s is a
// slowloris, not a browser. This does not limit SSE responses, which stream
// after the request has been fully received.
dashboardServer.headersTimeout = 10_000;
dashboardServer.requestTimeout = 30_000;
dashboardServer.on('clientError', (_error, socket) => {
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
});

function listen(server, host, port, name) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      reject(new Error(`${name} 无法监听 ${host}:${port}：${error.message}`));
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

const prune = () => {
  try {
    const cutoff = Date.now() - config.retentionHours * 3_600_000;
    const removed = store.prune(cutoff);
    // Bound the visit table as well: it used to grow without limit, which a
    // public endpoint could exploit to inflate the database.
    const visitsRemoved = store.pruneVisits(cutoff, config.visitRowCap);
    const chatsRemoved = store.pruneChats(Date.now(), config.chatRowCap);
    if (removed > 0 || visitsRemoved > 0 || chatsRemoved > 0) {
      console.log(
        `[retention] 已清理 ${removed} 条超过 ${config.retentionHours}h 的明细，` +
        `${visitsRemoved} 条访问记录，${chatsRemoved} 条过期云端聊天记录`,
      );
    }
  } catch (error) {
    console.error('[retention] 清理失败:', error.message);
  }
};

try {
  await listen(proxyServer, config.proxyHost, config.proxyPort, 'Proxy');
  await listen(dashboardServer, config.dashHost, config.dashPort, 'Dashboard');
} catch (error) {
  console.error(error.message);
  store.close();
  process.exit(1);
}

prune();
const pruneTimer = setInterval(prune, 5 * 60_000);
pruneTimer.unref?.();

const dashboardUrls = [
  `http://localhost:${config.dashPort}/`,
  ...(config.dashHost === '0.0.0.0' || config.dashHost === '::' ? lanAddresses(config.dashPort) : []),
];
const proxyUrls = [
  `http://localhost:${config.proxyPort}/`,
  ...(config.proxyHost === '0.0.0.0' || config.proxyHost === '::' ? lanAddresses(config.proxyPort) : []),
];

console.log('');
console.log('  TOKENFLOW  ·  AI API 流水记录');
console.log('  ─────────────────────────────────────────────');
console.log(`  代理入口   ${proxyUrls[0]}`);
console.log(`  用量面板   ${dashboardUrls[0]}`);
console.log(`  监听地址   代理 ${config.proxyHost}:${config.proxyPort} · 面板 ${config.dashHost}:${config.dashPort}`);
console.log(`  明细保留   ${config.retentionHours} 小时（累计账本长期保留）`);
const dbDisplayPath = relative(ROOT, config.dbPath) || 'data/tokenflow.db';
console.log(`  数据库     .\\${dbDisplayPath}`);
if (dashboardUrls.length > 1) console.log(`  局域网     ${dashboardUrls.slice(1).join('  ')}`);
console.log('  ─────────────────────────────────────────────');
console.log(`  用法示例   curl ${proxyUrls[0]}https://api.openai.com/v1/models \\`);
console.log('                    -H "Authorization: Bearer $OPENAI_API_KEY"');
console.log('');

let closing = false;
function shutdown(signal) {
  if (closing) return;
  closing = true;
  console.log(`\n[tokenflow] 收到 ${signal}，正在收尾…`);
  clearInterval(pruneTimer);
  hub.close();
  proxyServer.close();
  dashboardServer.close();
  setTimeout(() => {
    try {
      store.close();
    } catch {
      // ignore
    }
    process.exit(0);
  }, 250);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGBREAK', () => shutdown('SIGBREAK'));
process.on('uncaughtException', (error) => {
  console.error('[tokenflow] 未捕获异常:', error);
});
process.on('unhandledRejection', (error) => {
  console.error('[tokenflow] 未处理 Promise:', error);
});
