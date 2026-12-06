import { DatabaseSync } from 'node:sqlite';
import {
  addDecimalStrings,
  decimalRatio,
  decimalString,
} from './decimal.js';
import { dbSizeBytes, localDay, localHourKey, localHourStart } from './util.js';

const SCHEMA = `
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA busy_timeout = 5000;
  PRAGMA foreign_keys = ON;
  -- 20 MB page cache, memory temp tables and a 256 MB read-only mmap keep the
  -- dashboard aggregates off the disk without changing durability semantics.
  PRAGMA cache_size = -20000;
  PRAGMA temp_store = MEMORY;
  PRAGMA mmap_size = 268435456;

  CREATE TABLE IF NOT EXISTS usage_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    day TEXT NOT NULL,
    provider TEXT NOT NULL,
    model TEXT,
    method TEXT NOT NULL,
    host TEXT NOT NULL,
    path TEXT NOT NULL,
    status INTEGER NOT NULL,
    stream INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read INTEGER NOT NULL DEFAULT 0,
    cache_write INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    image_count INTEGER NOT NULL DEFAULT 0,
    audio_ms INTEGER NOT NULL DEFAULT 0,
    video_ms INTEGER NOT NULL DEFAULT 0,
    characters INTEGER NOT NULL DEFAULT 0,
    latency_ms INTEGER,
    ttfb_ms INTEGER,
    bytes_out INTEGER NOT NULL DEFAULT 0,
    usage_found INTEGER NOT NULL DEFAULT 0,
    raw_usage TEXT,
    usage_note TEXT,
    error TEXT,
    client_ip TEXT,
    user_agent TEXT,
    request_id TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_usage_ts ON usage_records(ts);
  CREATE INDEX IF NOT EXISTS idx_usage_provider_ts ON usage_records(provider, ts);
  CREATE INDEX IF NOT EXISTS idx_usage_status_ts ON usage_records(status, ts);

  CREATE TABLE IF NOT EXISTS daily_stats (
    day TEXT PRIMARY KEY,
    requests TEXT NOT NULL DEFAULT '0',
    errors TEXT NOT NULL DEFAULT '0',
    usage_requests TEXT NOT NULL DEFAULT '0',
    input_tokens TEXT NOT NULL DEFAULT '0',
    output_tokens TEXT NOT NULL DEFAULT '0',
    cache_read TEXT NOT NULL DEFAULT '0',
    cache_write TEXT NOT NULL DEFAULT '0',
    reasoning_tokens TEXT NOT NULL DEFAULT '0',
    total_tokens TEXT NOT NULL DEFAULT '0',
    image_count TEXT NOT NULL DEFAULT '0',
    audio_ms TEXT NOT NULL DEFAULT '0',
    video_ms TEXT NOT NULL DEFAULT '0',
    characters TEXT NOT NULL DEFAULT '0',
    bytes_out TEXT NOT NULL DEFAULT '0',
    latency_sum TEXT NOT NULL DEFAULT '0',
    latency_count TEXT NOT NULL DEFAULT '0'
  );

  CREATE TABLE IF NOT EXISTS web_visits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    ip TEXT,
    user_agent TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_visits_ts ON web_visits(ts);

  -- Opt-in cloud copies of chat conversations. The ONLY place TokenFlow stores
  -- prompt/completion content, and only after an explicit upload. Every row
  -- carries its own expiry; the identifier doubles as the read capability.
  CREATE TABLE IF NOT EXISTS chat_records (
    id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    bytes INTEGER NOT NULL,
    data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_chat_expires ON chat_records(expires_at);

  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT
  );

  CREATE TABLE IF NOT EXISTS lifetime_stats (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    requests TEXT NOT NULL DEFAULT '0',
    errors TEXT NOT NULL DEFAULT '0',
    usage_requests TEXT NOT NULL DEFAULT '0',
    input_tokens TEXT NOT NULL DEFAULT '0',
    output_tokens TEXT NOT NULL DEFAULT '0',
    cache_read TEXT NOT NULL DEFAULT '0',
    cache_write TEXT NOT NULL DEFAULT '0',
    reasoning_tokens TEXT NOT NULL DEFAULT '0',
    total_tokens TEXT NOT NULL DEFAULT '0',
    image_count TEXT NOT NULL DEFAULT '0',
    audio_ms TEXT NOT NULL DEFAULT '0',
    video_ms TEXT NOT NULL DEFAULT '0',
    characters TEXT NOT NULL DEFAULT '0',
    bytes_out TEXT NOT NULL DEFAULT '0'
  );
  INSERT OR IGNORE INTO lifetime_stats (id) VALUES (1);

  PRAGMA user_version = 3;
`;

/**
 * Rows worth showing in the 24-hour log: every failure, plus every success that
 * produced a measurable result (tokens or media). A successful call that returned
 * neither carries no information for the reader, so it stays out of the table
 * while still counting toward `requests` / `usageNote` statistics.
 */
const VISIBLE_PREDICATE = `(
  status >= 400
  OR input_tokens > 0
  OR output_tokens > 0
  OR image_count > 0
  OR audio_ms > 0
  OR video_ms > 0
  OR characters > 0
)`;

const REQUEST_COLUMNS = `
  id, ts, provider, model, method, host, path, status, stream,
  input_tokens, output_tokens, cache_read, cache_write, reasoning_tokens,
  total_tokens, image_count, audio_ms, video_ms, characters,
  latency_ms, ttfb_ms, bytes_out, usage_found, usage_note, error
`;

const EMPTY_LIFETIME_ROW = {
  requests: '0',
  errors: '0',
  usage_requests: '0',
  input_tokens: '0',
  output_tokens: '0',
  cache_read: '0',
  cache_write: '0',
  reasoning_tokens: '0',
  total_tokens: '0',
  image_count: '0',
  audio_ms: '0',
  video_ms: '0',
  characters: '0',
  bytes_out: '0',
};

/** Upper bound for the ad-hoc statement cache used by filtered queries. */
const AD_HOC_STATEMENT_LIMIT = 64;

/** Rows that carry measurable media output (the media ledger's scope). */
const MEDIA_PREDICATE = `(image_count > 0 OR audio_ms > 0 OR video_ms > 0 OR characters > 0)`;

/** SQL that counts rows with media output inside an aggregate query. */
const MEDIA_REQUESTS_AGG =
  `COALESCE(SUM(CASE WHEN ${MEDIA_PREDICATE.slice(1, -1)} THEN 1 ELSE 0 END), 0)`;

/** How many per-day ledger rows the media page receives (newest first). */
const DAILY_LEDGER_DAYS = 30;

function n(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
}

function ratio(cacheRead, input) {
  if (!(input > 0)) return 0;
  return Math.round(Math.min(1, cacheRead / input) * 10_000) / 10_000;
}

function rowToRecord(row) {
  if (!row) return null;
  return {
    id: row.id,
    ts: row.ts,
    provider: row.provider,
    model: row.model || '未识别',
    method: row.method,
    host: row.host,
    path: row.path,
    status: row.status,
    stream: Boolean(row.stream),
    input: n(row.input_tokens),
    output: n(row.output_tokens),
    cacheRead: n(row.cache_read),
    cacheWrite: n(row.cache_write),
    reasoning: n(row.reasoning_tokens),
    total: n(row.total_tokens),
    cacheRatio: ratio(row.cache_read, row.input_tokens),
    images: n(row.image_count),
    audioMs: n(row.audio_ms),
    videoMs: n(row.video_ms),
    characters: n(row.characters),
    latencyMs: row.latency_ms == null ? null : n(row.latency_ms),
    ttfbMs: row.ttfb_ms == null ? null : n(row.ttfb_ms),
    bytesOut: n(row.bytes_out),
    usageFound: Boolean(row.usage_found),
    usageNote: row.usage_note || null,
    error: row.error || null,
  };
}

export class Store {
  constructor(dbPath) {
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    /** @type {Map<string, import('node:sqlite').StatementSync>} */
    this.adHocStatements = new Map();
    this.db.exec(SCHEMA);
    this.ensureColumns();
    this.seedLifetime();
    this.migrateProvidersToHost();
    this.statements = this.buildStatements();
    // Bumped on every write. The dashboard uses it to reuse a short-lived
    // aggregate response across tabs while still seeing new rows immediately.
    this.revision = 0;
    // The lifetime row and today's daily row change on every insert. Keeping
    // them in memory removes two SELECTs from the hot insert path; the write
    // statements below still keep SQLite authoritative and exact.
    this.lifetimeRow = this.statements.lifetimeGet.get() || null;
    this.dailyCache = new Map();
    this.dbSizeCache = null;
    this.p95Cache = null;
    // Rows already moved out of web_visits by pruning. Adding it back on read
    // keeps the all-time visit total exact while the table itself stays bounded.
    this.visitBaseline = n(this.statements.metaGet.get('visits_pruned')?.value);
  }

  /**
   * Compile a statement once and reuse it.
   *
   * The dashboard re-queries the same shapes every few seconds per open tab, so
   * re-preparing on every call was measurable wasted work. Filtered queries vary
   * in only a handful of shapes, which the bounded cache absorbs.
   */
  prepare(sql) {
    let statement = this.adHocStatements.get(sql);
    if (statement) return statement;
    statement = this.db.prepare(sql);
    if (this.adHocStatements.size >= AD_HOC_STATEMENT_LIMIT) {
      const oldest = this.adHocStatements.keys().next();
      if (!oldest.done) this.adHocStatements.delete(oldest.value);
    }
    this.adHocStatements.set(sql, statement);
    return statement;
  }

  buildStatements() {
    return {
      insert: this.prepare(`
        INSERT INTO usage_records (
          ts, day, provider, model, method, host, path, status, stream,
          input_tokens, output_tokens, cache_read, cache_write, reasoning_tokens,
          total_tokens, image_count, audio_ms, video_ms, characters,
          latency_ms, ttfb_ms, bytes_out, usage_found, raw_usage, usage_note,
          error, client_ip, user_agent, request_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      dailyGet: this.prepare('SELECT * FROM daily_stats WHERE day = ?'),
      dailySet: this.prepare(`
        INSERT INTO daily_stats (
          day, requests, errors, usage_requests, input_tokens, output_tokens,
          cache_read, cache_write, reasoning_tokens, total_tokens,
          image_count, audio_ms, video_ms, characters, bytes_out,
          latency_sum, latency_count
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(day) DO UPDATE SET
          requests = excluded.requests,
          errors = excluded.errors,
          usage_requests = excluded.usage_requests,
          input_tokens = excluded.input_tokens,
          output_tokens = excluded.output_tokens,
          cache_read = excluded.cache_read,
          cache_write = excluded.cache_write,
          reasoning_tokens = excluded.reasoning_tokens,
          total_tokens = excluded.total_tokens,
          image_count = excluded.image_count,
          audio_ms = excluded.audio_ms,
          video_ms = excluded.video_ms,
          characters = excluded.characters,
          bytes_out = excluded.bytes_out,
          latency_sum = excluded.latency_sum,
          latency_count = excluded.latency_count
      `),
      prune: this.prepare('DELETE FROM usage_records WHERE ts < ?'),
      visit: this.prepare('INSERT INTO web_visits (ts, ip, user_agent) VALUES (?, ?, ?)'),
      // last24h filters on the ts index instead of scanning every row with a
      // CASE expression: the visit table can be large under a flood.
      visits: this.prepare(`
        SELECT
          (SELECT COUNT(*) FROM web_visits) AS total,
          (SELECT COUNT(*) FROM web_visits WHERE ts >= ?) AS last24h
      `),
      pruneVisits: this.prepare('DELETE FROM web_visits WHERE ts < ?'),
      visitCount: this.prepare('SELECT COUNT(*) AS total FROM web_visits'),
      pruneVisitOverflow: this.prepare(`
        DELETE FROM web_visits WHERE id IN (
          SELECT id FROM web_visits ORDER BY id ASC LIMIT ?
        )
      `),
      chatPut: this.prepare(`
        INSERT INTO chat_records (id, created_at, expires_at, bytes, data) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          expires_at = excluded.expires_at,
          bytes = excluded.bytes,
          data = excluded.data
      `),
      chatGet: this.prepare('SELECT * FROM chat_records WHERE id = ? AND expires_at > ?'),
      chatPruneExpired: this.prepare('DELETE FROM chat_records WHERE expires_at <= ?'),
      chatCount: this.prepare('SELECT COUNT(*) AS total FROM chat_records'),
      chatPruneOldest: this.prepare(`
        DELETE FROM chat_records WHERE id IN (
          SELECT id FROM chat_records ORDER BY created_at ASC, id ASC LIMIT ?
        )
      `),
      metaGet: this.prepare('SELECT value FROM meta WHERE key = ?'),
      metaSet: this.prepare(`
        INSERT INTO meta (key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `),
      lifetimeGet: this.prepare('SELECT * FROM lifetime_stats WHERE id = 1'),
      lifetimeSet: this.prepare(`
        UPDATE lifetime_stats SET
          requests = ?, errors = ?, usage_requests = ?,
          input_tokens = ?, output_tokens = ?, cache_read = ?, cache_write = ?,
          reasoning_tokens = ?, total_tokens = ?,
          image_count = ?, audio_ms = ?, video_ms = ?, characters = ?,
          bytes_out = ?
        WHERE id = 1
      `),

      // ---- Overview aggregates (all prepared once) ----
      summary: this.prepare(`
        SELECT
          COUNT(*) AS requests,
          COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END), 0) AS errors,
          COALESCE(SUM(usage_found), 0) AS usage_requests,
          COALESCE(SUM(input_tokens), 0) AS input,
          COALESCE(SUM(output_tokens), 0) AS output,
          COALESCE(SUM(cache_read), 0) AS cache_read,
          COALESCE(SUM(cache_write), 0) AS cache_write,
          COALESCE(SUM(reasoning_tokens), 0) AS reasoning,
          COALESCE(SUM(total_tokens), 0) AS total,
          COALESCE(SUM(image_count), 0) AS images,
          COALESCE(SUM(audio_ms), 0) AS audio_ms,
          COALESCE(SUM(video_ms), 0) AS video_ms,
          COALESCE(SUM(characters), 0) AS characters,
          COALESCE(AVG(latency_ms), 0) AS avg_latency,
          COUNT(latency_ms) AS latency_count
        FROM usage_records WHERE ts >= ? AND ts <= ?
      `),
      latencyP95: this.prepare(`
        SELECT latency_ms FROM usage_records
        WHERE ts >= ? AND ts <= ? AND latency_ms IS NOT NULL
        ORDER BY latency_ms ASC LIMIT 1 OFFSET ?
      `),
      hourly: this.prepare(`
        SELECT
          strftime('%Y-%m-%dT%H', CAST(ts / 1000 AS INTEGER), 'unixepoch', 'localtime') AS bucket,
          COUNT(*) AS requests,
          COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END), 0) AS errors,
          COALESCE(SUM(input_tokens), 0) AS input,
          COALESCE(SUM(output_tokens), 0) AS output,
          COALESCE(SUM(cache_read), 0) AS cache_read,
          COALESCE(SUM(cache_write), 0) AS cache_write,
          COALESCE(SUM(total_tokens), 0) AS total
        FROM usage_records
        WHERE ts >= ? AND ts <= ?
        GROUP BY bucket
      `),
      providers: this.prepare(`
        SELECT provider AS name,
          COUNT(*) AS requests,
          COALESCE(SUM(input_tokens), 0) AS input,
          COALESCE(SUM(output_tokens), 0) AS output,
          COALESCE(SUM(cache_read), 0) AS cache_read,
          COALESCE(SUM(cache_write), 0) AS cache_write,
          COALESCE(SUM(total_tokens), 0) AS total
        FROM usage_records
        WHERE ts >= ? AND ts <= ?
        GROUP BY provider
        HAVING COALESCE(SUM(total_tokens), 0) > 0
        ORDER BY total DESC, requests DESC
      `),
      models: this.prepare(`
        SELECT provider, COALESCE(NULLIF(model, ''), '未识别') AS name,
          COUNT(*) AS requests,
          COALESCE(SUM(input_tokens), 0) AS input,
          COALESCE(SUM(output_tokens), 0) AS output,
          COALESCE(SUM(cache_read), 0) AS cache_read,
          COALESCE(SUM(total_tokens), 0) AS total
        FROM usage_records
        WHERE ts >= ? AND ts <= ?
        GROUP BY provider, name
        HAVING COALESCE(SUM(total_tokens), 0) > 0
        ORDER BY total DESC, requests DESC
      `),

      // ---- Media ledger aggregates (24h) ----
      // Deliberately no error counter here: usage_records errors span every
      // proxied call (LLM chat included), which would mislead on a media page.
      // Error rates belong to /api/overview and /api/requests.
      mediaSummary: this.prepare(`
        SELECT
          COUNT(*) AS requests,
          ${MEDIA_REQUESTS_AGG} AS media_requests,
          COALESCE(SUM(image_count), 0) AS images,
          COALESCE(SUM(audio_ms), 0) AS audio_ms,
          COALESCE(SUM(video_ms), 0) AS video_ms,
          COALESCE(SUM(characters), 0) AS characters,
          COALESCE(SUM(input_tokens), 0) AS input,
          COALESCE(SUM(output_tokens), 0) AS output
        FROM usage_records WHERE ts >= ? AND ts <= ?
      `),
      mediaHourly: this.prepare(`
        SELECT
          strftime('%Y-%m-%dT%H', CAST(ts / 1000 AS INTEGER), 'unixepoch', 'localtime') AS bucket,
          COUNT(*) AS requests,
          ${MEDIA_REQUESTS_AGG} AS media_requests,
          COALESCE(SUM(image_count), 0) AS images,
          COALESCE(SUM(audio_ms), 0) AS audio_ms,
          COALESCE(SUM(video_ms), 0) AS video_ms,
          COALESCE(SUM(characters), 0) AS characters
        FROM usage_records
        WHERE ts >= ? AND ts <= ?
        GROUP BY bucket
      `),
      mediaProviders: this.prepare(`
        SELECT provider AS name,
          COUNT(*) AS requests,
          ${MEDIA_REQUESTS_AGG} AS media_requests,
          COALESCE(SUM(image_count), 0) AS images,
          COALESCE(SUM(audio_ms), 0) AS audio_ms,
          COALESCE(SUM(video_ms), 0) AS video_ms,
          COALESCE(SUM(characters), 0) AS characters
        FROM usage_records
        WHERE ts >= ? AND ts <= ?
        GROUP BY provider
        HAVING ${MEDIA_REQUESTS_AGG} > 0
        ORDER BY media_requests DESC, requests DESC
      `),
      mediaDaily: this.prepare(`
        SELECT
          day,
          CAST(requests AS TEXT) AS requests,
          CAST(errors AS TEXT) AS errors,
          CAST(image_count AS TEXT) AS images,
          CAST(audio_ms AS TEXT) AS audio_ms,
          CAST(video_ms AS TEXT) AS video_ms,
          CAST(characters AS TEXT) AS characters
        FROM daily_stats
        ORDER BY day DESC
        LIMIT ?
      `),

      // ---- Storage size probes ----
      pageCount: this.prepare('PRAGMA page_count'),
      pageSize: this.prepare('PRAGMA page_size'),
      maxId: this.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM usage_records'),
    };
  }

  ensureColumns() {
    this.migrateDailyStatsToText();
    const required = {
      usage_records: {
        image_count: 'INTEGER NOT NULL DEFAULT 0',
        audio_ms: 'INTEGER NOT NULL DEFAULT 0',
        video_ms: 'INTEGER NOT NULL DEFAULT 0',
        characters: 'INTEGER NOT NULL DEFAULT 0',
        usage_note: 'TEXT',
      },
    };
    for (const [table, columns] of Object.entries(required)) {
      const existing = new Set(
        this.db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name),
      );
      for (const [name, type] of Object.entries(columns)) {
        if (!existing.has(name)) {
          this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
        }
      }
    }
  }

  migrateDailyStatsToText() {
    const columns = this.db.prepare('PRAGMA table_info(daily_stats)').all();
    if (!columns.length) return;
    const numeric = columns.filter(
      (column) => column.name !== 'day' && /^INT/i.test(column.type || ''),
    );
    if (!numeric.length) return;

    const target = {
      day: 'TEXT PRIMARY KEY',
      requests: "TEXT NOT NULL DEFAULT '0'",
      errors: "TEXT NOT NULL DEFAULT '0'",
      usage_requests: "TEXT NOT NULL DEFAULT '0'",
      input_tokens: "TEXT NOT NULL DEFAULT '0'",
      output_tokens: "TEXT NOT NULL DEFAULT '0'",
      cache_read: "TEXT NOT NULL DEFAULT '0'",
      cache_write: "TEXT NOT NULL DEFAULT '0'",
      reasoning_tokens: "TEXT NOT NULL DEFAULT '0'",
      total_tokens: "TEXT NOT NULL DEFAULT '0'",
      image_count: "TEXT NOT NULL DEFAULT '0'",
      audio_ms: "TEXT NOT NULL DEFAULT '0'",
      video_ms: "TEXT NOT NULL DEFAULT '0'",
      characters: "TEXT NOT NULL DEFAULT '0'",
      bytes_out: "TEXT NOT NULL DEFAULT '0'",
      latency_sum: "TEXT NOT NULL DEFAULT '0'",
      latency_count: "TEXT NOT NULL DEFAULT '0'",
    };
    const names = ['day', ...Object.keys(target).filter((name) => name !== 'day')];

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec('ALTER TABLE daily_stats RENAME TO daily_stats_legacy_v2');
      this.db.exec(`
        CREATE TABLE daily_stats (
          ${Object.entries(target).map(([name, type]) => `${name} ${type}`).join(', ')}
        )
      `);
      this.db.exec(`
        INSERT INTO daily_stats (${names.join(', ')})
        SELECT ${names.join(', ')}
        FROM daily_stats_legacy_v2
        ORDER BY day
      `);
      this.db.exec('DROP TABLE daily_stats_legacy_v2');
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }

  seedLifetime() {
    const seeded = this.db.prepare("SELECT value FROM meta WHERE key = 'lifetime_seeded'").get();
    if (seeded?.value === '1') return;

    const totals = {
      requests: '0',
      errors: '0',
      usageRequests: '0',
      input: '0',
      output: '0',
      cacheRead: '0',
      cacheWrite: '0',
      reasoning: '0',
      total: '0',
      images: '0',
      audioMs: '0',
      videoMs: '0',
      characters: '0',
      bytesOut: '0',
    };
    const rows = this.db.prepare(`
      SELECT
        day,
        CAST(requests AS TEXT) AS requests,
        CAST(errors AS TEXT) AS errors,
        CAST(usage_requests AS TEXT) AS usage_requests,
        CAST(input_tokens AS TEXT) AS input_tokens,
        CAST(output_tokens AS TEXT) AS output_tokens,
        CAST(cache_read AS TEXT) AS cache_read,
        CAST(cache_write AS TEXT) AS cache_write,
        CAST(reasoning_tokens AS TEXT) AS reasoning_tokens,
        CAST(total_tokens AS TEXT) AS total_tokens,
        CAST(image_count AS TEXT) AS image_count,
        CAST(audio_ms AS TEXT) AS audio_ms,
        CAST(video_ms AS TEXT) AS video_ms,
        CAST(characters AS TEXT) AS characters,
        CAST(bytes_out AS TEXT) AS bytes_out
      FROM daily_stats
      ORDER BY day
    `).all();

    for (const row of rows) {
      const add = (key, amount) => addDecimalStrings(totals[key], amount);
      totals.requests = add('requests', row.requests);
      totals.errors = add('errors', row.errors);
      totals.usageRequests = add('usageRequests', row.usage_requests);
      totals.input = add('input', row.input_tokens);
      totals.output = add('output', row.output_tokens);
      totals.cacheRead = add('cacheRead', row.cache_read);
      totals.cacheWrite = add('cacheWrite', row.cache_write);
      totals.reasoning = add('reasoning', row.reasoning_tokens);
      totals.total = add('total', row.total_tokens);
      totals.images = add('images', row.image_count);
      totals.audioMs = add('audioMs', row.audio_ms);
      totals.videoMs = add('videoMs', row.video_ms);
      totals.characters = add('characters', row.characters);
      totals.bytesOut = add('bytesOut', row.bytes_out);
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec('DELETE FROM lifetime_stats');
      this.db.prepare(`
        INSERT INTO lifetime_stats (
          id, requests, errors, usage_requests,
          input_tokens, output_tokens, cache_read, cache_write,
          reasoning_tokens, total_tokens, image_count, audio_ms,
          video_ms, characters, bytes_out
        ) VALUES (
          1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        )
      `).run(
        totals.requests,
        totals.errors,
        totals.usageRequests,
        totals.input,
        totals.output,
        totals.cacheRead,
        totals.cacheWrite,
        totals.reasoning,
        totals.total,
        totals.images,
        totals.audioMs,
        totals.videoMs,
        totals.characters,
        totals.bytesOut,
      );
      this.db.prepare(`
        INSERT INTO meta (key, value) VALUES ('lifetime_seeded', '1')
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run();
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }

  migrateProvidersToHost() {
    const migrated = this.db.prepare("SELECT value FROM meta WHERE key = 'provider_host_v1'").get();
    if (migrated?.value === '1') return;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Provider is the upstream base-URL host, never a model-ID guess.
      this.db.exec(`
        UPDATE usage_records
        SET provider = host
        WHERE host IS NOT NULL AND host <> ''
      `);
      this.db.prepare(`
        INSERT INTO meta (key, value) VALUES ('provider_host_v1', '1')
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run();
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }

  init() {
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      // A checkpoint is best-effort: another reader/writer can hold the lock.
    }
    return this;
  }

  insertRecord(record) {
    const ts = n(record.ts) || Date.now();
    const day = localDay(ts);
    const input = n(record.input);
    const output = n(record.output);
    const total = input + output;
    const totalString = addDecimalStrings(input, output);
    const latency = record.latencyMs == null ? null : n(record.latencyMs);
    const ttfb = record.ttfbMs == null ? null : n(record.ttfbMs);
    const isError = record.status >= 400;
    const rawUsage = record.rawUsage
      ? JSON.stringify(record.rawUsage).slice(0, 4000)
      : null;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.statements.insert.run(
        ts,
        day,
        record.provider || 'Unknown',
        record.model || null,
        record.method || 'POST',
        record.host || '',
        (record.path || '/').slice(0, 512),
        n(record.status),
        record.stream ? 1 : 0,
        input,
        output,
        n(record.cacheRead),
        n(record.cacheWrite),
        n(record.reasoning),
        total,
        n(record.images),
        n(record.audioMs),
        n(record.videoMs),
        n(record.characters),
        latency,
        ttfb,
        n(record.bytesOut),
        record.usageFound ? 1 : 0,
        rawUsage,
        record.usageNote ? String(record.usageNote).slice(0, 200) : null,
        record.error ? String(record.error).slice(0, 400) : null,
        record.clientIp || null,
        record.userAgent ? String(record.userAgent).slice(0, 300) : null,
        record.requestId || null,
      );

      const life = this.lifetimeRow || this.statements.lifetimeGet.get();
      if (!life) throw new Error('lifetime_stats row is missing');
      const addLife = (key, amount) => addDecimalStrings(life[key] ?? '0', amount);
      const nextLife = {
        requests: addLife('requests', 1),
        errors: addLife('errors', isError ? 1 : 0),
        usage_requests: addLife('usage_requests', record.usageFound ? 1 : 0),
        input_tokens: addLife('input_tokens', input),
        output_tokens: addLife('output_tokens', output),
        cache_read: addLife('cache_read', n(record.cacheRead)),
        cache_write: addLife('cache_write', n(record.cacheWrite)),
        reasoning_tokens: addLife('reasoning_tokens', n(record.reasoning)),
        total_tokens: addLife('total_tokens', totalString),
        image_count: addLife('image_count', n(record.images)),
        audio_ms: addLife('audio_ms', n(record.audioMs)),
        video_ms: addLife('video_ms', n(record.videoMs)),
        characters: addLife('characters', n(record.characters)),
        bytes_out: addLife('bytes_out', n(record.bytesOut)),
      };
      this.statements.lifetimeSet.run(
        nextLife.requests,
        nextLife.errors,
        nextLife.usage_requests,
        nextLife.input_tokens,
        nextLife.output_tokens,
        nextLife.cache_read,
        nextLife.cache_write,
        nextLife.reasoning_tokens,
        nextLife.total_tokens,
        nextLife.image_count,
        nextLife.audio_ms,
        nextLife.video_ms,
        nextLife.characters,
        nextLife.bytes_out,
      );
      this.lifetimeRow = nextLife;

      const daily = this.dailyCache.get(day) || this.statements.dailyGet.get(day) || null;
      const addDay = (key, amount) => addDecimalStrings(daily?.[key] ?? '0', amount);
      const nextDaily = {
        day,
        requests: addDay('requests', 1),
        errors: addDay('errors', isError ? 1 : 0),
        usage_requests: addDay('usage_requests', record.usageFound ? 1 : 0),
        input_tokens: addDay('input_tokens', input),
        output_tokens: addDay('output_tokens', output),
        cache_read: addDay('cache_read', n(record.cacheRead)),
        cache_write: addDay('cache_write', n(record.cacheWrite)),
        reasoning_tokens: addDay('reasoning_tokens', n(record.reasoning)),
        total_tokens: addDay('total_tokens', totalString),
        image_count: addDay('image_count', n(record.images)),
        audio_ms: addDay('audio_ms', n(record.audioMs)),
        video_ms: addDay('video_ms', n(record.videoMs)),
        characters: addDay('characters', n(record.characters)),
        bytes_out: addDay('bytes_out', n(record.bytesOut)),
        latency_sum: addDay('latency_sum', latency || 0),
        latency_count: addDay('latency_count', latency == null ? 0 : 1),
      };
      this.statements.dailySet.run(
        nextDaily.day,
        nextDaily.requests,
        nextDaily.errors,
        nextDaily.usage_requests,
        nextDaily.input_tokens,
        nextDaily.output_tokens,
        nextDaily.cache_read,
        nextDaily.cache_write,
        nextDaily.reasoning_tokens,
        nextDaily.total_tokens,
        nextDaily.image_count,
        nextDaily.audio_ms,
        nextDaily.video_ms,
        nextDaily.characters,
        nextDaily.bytes_out,
        nextDaily.latency_sum,
        nextDaily.latency_count,
      );
      this.dailyCache.set(day, nextDaily);
      // A cross-midnight burst is the only way this map grows; keep the two
      // most recent days and let the rest be re-read from SQLite if needed.
      if (this.dailyCache.size > 2) {
        const oldest = this.dailyCache.keys().next();
        if (!oldest.done && oldest.value !== day) this.dailyCache.delete(oldest.value);
      }
      this.db.exec('COMMIT');
      this.revision += 1;
      return Number(result.lastInsertRowid);
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw error;
    }
  }

  prune(cutoff) {
    const result = this.statements.prune.run(cutoff);
    const removed = Number(result.changes);
    if (removed > 0) this.revision += 1;
    return removed;
  }

  overview({ from, to, now }) {
    const summaryRow = this.statements.summary.get(from, to);

    const latencyCount = n(summaryRow.latency_count);
    let p95 = 0;
    if (latencyCount > 0) {
      const windowMs = to - from;
      if (windowMs < 3_600_000) {
        // Small/custom windows stay exact; this is the path tests and ad-hoc
        // callers use.
        const offset = Math.max(0, Math.ceil(latencyCount * 0.95) - 1);
        p95 = n(this.statements.latencyP95.get(from, to, offset)?.latency_ms);
      } else {
        // The percentile query has to sort every latency in the window. It is
        // by far the most expensive part of /api/overview, and a 24h
        // percentile moves far too slowly to justify recomputing it on every
        // refresh. Cache it per window and 10s bucket; summary counters stay
        // live because they come from the (uncached) summary query above.
        const key = `${Math.round(windowMs / 1000)}:${Math.floor(from / 10_000)}:${Math.floor(to / 10_000)}`;
        if (this.p95Cache?.key === key) {
          p95 = this.p95Cache.value;
        } else {
          const offset = Math.max(0, Math.ceil(latencyCount * 0.95) - 1);
          p95 = n(this.statements.latencyP95.get(from, to, offset)?.latency_ms);
          this.p95Cache = { key, value: p95 };
        }
      }
    }

    const summary = {
      requests: n(summaryRow.requests),
      errors: n(summaryRow.errors),
      usageRequests: n(summaryRow.usage_requests),
      input: n(summaryRow.input),
      output: n(summaryRow.output),
      cacheRead: n(summaryRow.cache_read),
      cacheWrite: n(summaryRow.cache_write),
      reasoning: n(summaryRow.reasoning),
      total: n(summaryRow.total),
      cacheRatio: ratio(summaryRow.cache_read, summaryRow.input),
      images: n(summaryRow.images),
      audioMs: n(summaryRow.audio_ms),
      videoMs: n(summaryRow.video_ms),
      characters: n(summaryRow.characters),
      avgLatency: Math.round(Number(summaryRow.avg_latency) || 0),
      p95Latency: p95,
    };

    const totalRow = this.lifetimeRow || this.statements.lifetimeGet.get() || EMPTY_LIFETIME_ROW;

    // Lifetime counters are decimal strings; 24h counters remain numbers.
    const totals = {
      requests: decimalString(totalRow.requests),
      errors: decimalString(totalRow.errors),
      usageRequests: decimalString(totalRow.usage_requests),
      input: decimalString(totalRow.input_tokens),
      output: decimalString(totalRow.output_tokens),
      cacheRead: decimalString(totalRow.cache_read),
      cacheWrite: decimalString(totalRow.cache_write),
      reasoning: decimalString(totalRow.reasoning_tokens),
      total: decimalString(totalRow.total_tokens),
      cacheRatio: decimalRatio(totalRow.cache_read, totalRow.input_tokens),
      images: decimalString(totalRow.image_count),
      audioMs: decimalString(totalRow.audio_ms),
      videoMs: decimalString(totalRow.video_ms),
      characters: decimalString(totalRow.characters),
    };

    const visitRow = this.statements.visits.get(from);
    const visits = {
      last24h: n(visitRow.last24h),
      total: this.visitBaseline + n(visitRow.total),
    };

    const endHour = localHourStart(now);
    const hourlyMap = new Map(this.statements.hourly.all(from, to).map((row) => [row.bucket, row]));
    const hourly = [];
    for (let i = 23; i >= 0; i -= 1) {
      const start = endHour - i * 3_600_000;
      const row = hourlyMap.get(localHourKey(start));
      hourly.push({
        start,
        requests: n(row?.requests),
        errors: n(row?.errors),
        input: n(row?.input),
        output: n(row?.output),
        cacheRead: n(row?.cache_read),
        cacheWrite: n(row?.cache_write),
        total: n(row?.total),
      });
    }

    const providers = this.statements.providers.all(from, to).map((row) => ({
      name: row.name,
      requests: n(row.requests),
      input: n(row.input),
      output: n(row.output),
      cacheRead: n(row.cache_read),
      cacheWrite: n(row.cache_write),
      total: n(row.total),
      share: summary.total > 0 ? n(row.total) / summary.total : 0,
    }));

    const models = this.statements.models.all(from, to).map((row) => ({
      name: row.name,
      provider: row.provider,
      requests: n(row.requests),
      input: n(row.input),
      output: n(row.output),
      cacheRead: n(row.cache_read),
      total: n(row.total),
    }));

    return { summary, totals, visits, hourly, providers, models };
  }

  /**
   * The media ledger: 24-hour media aggregates, the permanent daily book and
   * the per-request media rows behind one read. Media means an objectively
   * measured output — images, audio/video duration or characters — never a
   * token-only call. Lifetime media counters stay decimal strings.
   */
  mediaOverview({ from, to, now, limit, offset }) {
    const summaryRow = this.statements.mediaSummary.get(from, to);
    const summary = {
      requests: n(summaryRow.requests),
      mediaRequests: n(summaryRow.media_requests),
      images: n(summaryRow.images),
      audioMs: n(summaryRow.audio_ms),
      videoMs: n(summaryRow.video_ms),
      characters: n(summaryRow.characters),
      input: n(summaryRow.input),
      output: n(summaryRow.output),
    };

    const totalRow = this.lifetimeRow || this.statements.lifetimeGet.get() || EMPTY_LIFETIME_ROW;
    const totals = {
      images: decimalString(totalRow.image_count),
      audioMs: decimalString(totalRow.audio_ms),
      videoMs: decimalString(totalRow.video_ms),
      characters: decimalString(totalRow.characters),
    };

    const endHour = localHourStart(now);
    const hourlyMap = new Map(
      this.statements.mediaHourly.all(from, to).map((row) => [row.bucket, row]),
    );
    const hourly = [];
    for (let i = 23; i >= 0; i -= 1) {
      const start = endHour - i * 3_600_000;
      const row = hourlyMap.get(localHourKey(start));
      hourly.push({
        start,
        requests: n(row?.requests),
        mediaRequests: n(row?.media_requests),
        images: n(row?.images),
        audioMs: n(row?.audio_ms),
        videoMs: n(row?.video_ms),
        characters: n(row?.characters),
      });
    }

    const providers = this.statements.mediaProviders.all(from, to).map((row) => ({
      name: row.name,
      requests: n(row.requests),
      mediaRequests: n(row.media_requests),
      images: n(row.images),
      audioMs: n(row.audio_ms),
      videoMs: n(row.video_ms),
      characters: n(row.characters),
    }));

    // daily_stats is the permanent archive; values arrive as decimal strings.
    const daily = this.statements.mediaDaily.all(DAILY_LEDGER_DAYS).map((row) => ({
      day: row.day,
      requests: String(row.requests ?? '0'),
      errors: String(row.errors ?? '0'),
      images: String(row.images ?? '0'),
      audioMs: String(row.audio_ms ?? '0'),
      videoMs: String(row.video_ms ?? '0'),
      characters: String(row.characters ?? '0'),
    }));

    const records = this.listMediaRequests({ from, limit, offset });

    return { summary, totals, hourly, providers, daily, records };
  }

  /** 24-hour rows with measurable media output, newest first. */
  listMediaRequests({ from, limit, offset }) {
    const whereSql = `WHERE ts >= ? AND ${MEDIA_PREDICATE}`;
    const total = n(
      this.prepare(`SELECT COUNT(*) AS total FROM usage_records ${whereSql}`).get(from).total,
    );
    const rows = this.prepare(`
      SELECT ${REQUEST_COLUMNS}
      FROM usage_records
      ${whereSql}
      ORDER BY ts DESC, id DESC
      LIMIT ? OFFSET ?
    `).all(from, limit, offset);

    return {
      items: rows.map(rowToRecord),
      total,
      limit,
      offset,
      hasMore: offset + rows.length < total,
    };
  }

  /**
   * Visible 24-hour rows, newest first.
   *
   * `sinceId` restricts the result to rows inserted after a cursor the caller
   * already has, which lets the dashboard pull only the delta instead of
   * re-downloading the whole window on every live event. It deliberately does
   * not change `total`, which always reports the full filtered window size so
   * the incremental path keeps showing a correct record count.
   */
  listRequests({
    from,
    limit,
    offset,
    q = '',
    status = 'all',
    provider = 'all',
    sinceId = 0,
  }) {
    const where = ['ts >= ?', VISIBLE_PREDICATE];
    const params = [from];
    if (status === 'success') where.push('status < 400');
    if (status === 'error') where.push('status >= 400');
    if (provider && provider !== 'all') {
      where.push('provider = ?');
      params.push(provider);
    }
    if (q) {
      const escaped = String(q).slice(0, 100).replace(/[\\%_]/g, '\\$&');
      const pattern = `%${escaped}%`;
      where.push("(provider LIKE ? ESCAPE '\\' OR model LIKE ? ESCAPE '\\' OR host LIKE ? ESCAPE '\\' OR path LIKE ? ESCAPE '\\')");
      params.push(pattern, pattern, pattern, pattern);
    }

    const whereSql = `WHERE ${where.join(' AND ')}`;
    const total = n(this.prepare(`SELECT COUNT(*) AS total FROM usage_records ${whereSql}`)
      .get(...params).total);

    // Pagination applies to the (possibly cursor-narrowed) result set.
    const pageWhere = [...where];
    const pageParams = [...params];
    if (sinceId > 0) {
      pageWhere.push('id > ?');
      pageParams.push(n(sinceId));
    }
    const pageWhereSql = `WHERE ${pageWhere.join(' AND ')}`;
    const pageTotal = sinceId > 0
      ? n(this.prepare(`SELECT COUNT(*) AS total FROM usage_records ${pageWhereSql}`)
        .get(...pageParams).total)
      : total;

    const rows = this.prepare(`
      SELECT ${REQUEST_COLUMNS}
      FROM usage_records
      ${pageWhereSql}
      ORDER BY ts DESC, id DESC
      LIMIT ? OFFSET ?
    `).all(...pageParams, limit, offset);

    return {
      items: rows.map(rowToRecord),
      total,
      limit,
      offset,
      sinceId: n(sinceId),
      maxId: n(this.statements.maxId.get().id),
      hasMore: offset + rows.length < pageTotal,
    };
  }

  addVisit({ ts = Date.now(), ip = null, userAgent = null } = {}) {
    this.statements.visit.run(ts, ip, userAgent ? String(userAgent).slice(0, 300) : null);
    this.revision += 1;
    const from = Date.now() - 24 * 3_600_000;
    const row = this.statements.visits.get(from);
    return { last24h: n(row.last24h), total: this.visitBaseline + n(row.total) };
  }

  /**
   * Bound the visit table.
   *
   * Rows older than the retention window can never contribute to `last24h`
   * again, so they are deleted; a hard row cap also trims a flood regardless of
   * age. Every removed row moves into `visitBaseline`, which keeps the all-time
   * total exact — pruning here used to be missing entirely, so the table grew
   * without limit.
   */
  pruneVisits(cutoff, cap = Number.POSITIVE_INFINITY) {
    let removed = Number(this.statements.pruneVisits.run(cutoff).changes);

    if (Number.isFinite(cap)) {
      const overflow = n(this.statements.visitCount.get().total) - n(cap);
      if (overflow > 0) {
        removed += Number(this.statements.pruneVisitOverflow.run(overflow).changes);
      }
    }

    if (removed > 0) {
      this.visitBaseline += removed;
      this.statements.metaSet.run('visits_pruned', String(this.visitBaseline));
      this.revision += 1;
    }
    return removed;
  }

  /**
   * Opt-in cloud copy of a chat conversation. The identifier doubles as the
   * read capability: whoever holds it can load the record until it expires.
   */
  putChatRecord({ id, now, expiresAt, data }) {
    this.statements.chatPut.run(id, now, expiresAt, Buffer.byteLength(data, 'utf8'), data);
    this.revision += 1;
  }

  getChatRecord(id, now) {
    return this.statements.chatGet.get(id, now) || null;
  }

  /** Small key/value helpers for process settings stored next to the ledger. */
  getMeta(key) {
    return this.statements.metaGet.get(String(key))?.value ?? null;
  }

  setMeta(key, value) {
    this.statements.metaSet.run(String(key), value == null ? null : String(value));
    this.revision += 1;
  }

  /**
   * Expired chat rows go on the regular prune cycle; the row cap bounds abuse
   * of the upload endpoint the same way the visit cap does.
   */
  pruneChats(now, cap = Number.POSITIVE_INFINITY) {
    let removed = Number(this.statements.chatPruneExpired.run(now).changes);

    if (Number.isFinite(cap)) {
      const overflow = n(this.statements.chatCount.get().total) - n(cap);
      if (overflow > 0) {
        removed += Number(this.statements.chatPruneOldest.run(overflow).changes);
      }
    }
    if (removed > 0) this.revision += 1;
    return removed;
  }

  dbSize() {
    // PRAGMA page_count is cheap but not free, and the dashboard asks for it on
    // every health/overview refresh. Two seconds of staleness is invisible at
    // this granularity and keeps concurrent tabs from re-reading it.
    const now = Date.now();
    if (this.dbSizeCache && now - this.dbSizeCache.at < 2000) return this.dbSizeCache.value;
    const value = dbSizeBytes(this.db, this.statements.pageCount, this.statements.pageSize);
    this.dbSizeCache = { at: now, value };
    return value;
  }

  close() {
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      // ignore
    }
    this.adHocStatements.clear();
    this.db.close();
  }
}
