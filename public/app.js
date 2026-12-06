(function () {
  "use strict";

  /* ========================================================================
     Constants and state
     ======================================================================== */

  const POLL_MS = 9000;
  const SSE_RECONNECT_MIN = 1000;
  const SSE_RECONNECT_MAX = 15000;
  const LIVE_REFRESH_DEBOUNCE = 160;
  const REQUEST_TIMEOUT_MS = 12000;
  const THEME_KEY = "tokenflow-theme";
  const UI_PAGE_SIZE = 5;
  const REQUEST_FETCH_LIMIT = 2000;
  const REQUEST_LOAD_CAP = 20000;
  const SVG_NS = "http://www.w3.org/2000/svg";

  const numberFormat = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 0 });
  const timeFormat = new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  });
  const timeSecondsFormat = new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  });
  const monthDayFormat = new Intl.DateTimeFormat("zh-CN", {
    month: "long",
    day: "numeric"
  });
  const windowFormat = new Intl.DateTimeFormat("zh-CN", {
    month: "long",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  });
  const fullDateTimeFormat = new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  });
  const dateKeyFormat = new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  });

  const state = {
    overview: null,
    health: null,
    visit: null,
    theme: "auto",
    overviewInFlight: false,
    refreshing: false,
    initialized: false,
    pollTimer: null,
    events: {
      source: null,
      connected: false,
      reconnectTimer: null,
      reconnectDelay: SSE_RECONNECT_MIN,
      refreshTimer: null,
      pendingUsage: false,
      pendingVisit: false
    },
    resizeTimer: null,
    toastTimer: null,
    toastRemoveTimer: null,
    lastSuccessAt: 0,
    providerPage: 1,
    modelPage: 1,
    requests: {
      items: [],
      total: 0,
      page: 1,
      q: "",
      status: "success",
      loading: false,
      loaded: false,
      seq: 0,
      controller: null,
      searchTimer: null,
      maxId: 0
    },
    chart: {
      buckets: [],
      geometry: null,
      svg: null,
      tooltip: null,
      lastHeights: null
    },
    spark: { drawn: false, peakDrawn: false }
  };

  const refs = {};

  /* ========================================================================
     Tiny DOM helpers
     ======================================================================== */

  function $(id) {
    return document.getElementById(id);
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function svgEl(tag, attributes) {
    const node = document.createElementNS(SVG_NS, tag);
    if (attributes) {
      Object.keys(attributes).forEach(function (key) {
        node.setAttribute(key, String(attributes[key]));
      });
    }
    return node;
  }

  function clear(node) {
    if (!node) return;
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function appendAll(parent, children) {
    children.forEach(function (child) {
      if (child) parent.appendChild(child);
    });
    return parent;
  }

  function setText(node, value) {
    if (!node) return;
    const next = value === undefined || value === null ? "" : String(value);
    if (node.textContent !== next) node.textContent = next;
  }

  /* ========================================================================
     Formatters and defensive normalizers
     ======================================================================== */

  function finiteNumber(value, fallback) {
    const base = fallback === undefined ? 0 : fallback;
    if (value === null || value === undefined || value === "") return base;
    const numeric = typeof value === "number" ? value : Number(value);
    return Number.isFinite(numeric) ? numeric : base;
  }

  function tokenNumber(value) {
    return Math.max(0, Math.round(finiteNumber(value, 0)));
  }

  function ratioNumber(value, fallback) {
    const numeric = finiteNumber(value, fallback === undefined ? 0 : fallback);
    return Math.min(1, Math.max(0, numeric));
  }

  function safeString(value, fallback) {
    const substitute = fallback === undefined ? "未知" : fallback;
    if (typeof value === "string") {
      const trimmed = value.trim();
      return trimmed ? trimmed.slice(0, 500) : substitute;
    }
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
    return substitute;
  }

  function safeTimestamp(value) {
    const numeric = Number(value);
    return Number.isFinite(numeric) && numeric > 0 ? numeric : null;
  }

  function formatNumber(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return "—";
    return numberFormat.format(numeric);
  }

  const COMPACT_UNITS = [
    { power: 15, suffix: "Q" },
    { power: 12, suffix: "T" },
    { power: 9, suffix: "B" },
    { power: 6, suffix: "M" },
    { power: 3, suffix: "K" }
  ];

  // Parse counter-like values without routing stored decimal strings through Number.
  function parseCounterDigits(value) {
    if (typeof value === "bigint") {
      return value >= 0n ? value.toString() : "0";
    }
    if (typeof value === "number") {
      if (!Number.isFinite(value) || value < 0) return null;
      try {
        return BigInt(Math.trunc(value)).toString();
      } catch (error) {
        return null;
      }
    }
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (!/^\d+$/.test(trimmed)) return null;
      return trimmed.replace(/^0+(?=\d)/, "");
    }
    return null;
  }

  function counterString(value, fallback) {
    const digits = parseCounterDigits(value);
    if (digits !== null) return digits;
    return fallback === undefined ? "0" : fallback;
  }

  function formatExact(value) {
    const digits = parseCounterDigits(value);
    if (digits === null) return "—";
    return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  }

  function counterIsPositive(value) {
    const digits = parseCounterDigits(value);
    return digits !== null && digits !== "0";
  }

  function addCounterStrings(first, second) {
    try {
      return (BigInt(first) + BigInt(second)).toString();
    } catch (error) {
      return "0";
    }
  }

  function ratioFromCounterStrings(numerator, denominator) {
    try {
      const top = BigInt(numerator);
      const bottom = BigInt(denominator);
      if (bottom === 0n) return 0;
      const scale = 1000000n;
      return Math.min(1, Number((top * scale) / bottom) / 1000000);
    } catch (error) {
      return 0;
    }
  }

  function formatCompact(value) {
    const digits = parseCounterDigits(value);
    if (digits === null) return "0";
    if (digits.length <= 3) return formatExact(digits);

    let numeric;
    try {
      numeric = BigInt(digits);
    } catch (error) {
      return formatExact(digits);
    }

    for (let index = 0; index < COMPACT_UNITS.length; index += 1) {
      const unit = COMPACT_UNITS[index];
      const unitValue = 10n ** BigInt(unit.power);
      if (numeric < unitValue) continue;

      const whole = numeric / unitValue;
      const decimals = whole >= 100n ? 0 : whole >= 10n ? 1 : 2;
      const shift = unit.power - decimals;
      const divisor = 10n ** BigInt(shift);
      const rounded = (numeric + divisor / 2n) / divisor;
      const scale = 10n ** BigInt(decimals);
      const integerPart = rounded / scale;
      const fractionPart = rounded % scale;
      let result = integerPart.toString();

      if (decimals > 0 && fractionPart > 0n) {
        const fraction = fractionPart
          .toString()
          .padStart(decimals, "0")
          .replace(/0+$/, "");
        if (fraction) result += "." + fraction;
      }
      return result + unit.suffix;
    }

    return formatExact(digits);
  }

  function trimDecimal(value) {
    return String(value).replace(/\.0+$/, "").replace(/(\.\d*?)0+$/, "$1");
  }

  function formatPercent(value, digits) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return "—";
    const precision = digits === undefined ? 1 : digits;
    return trimDecimal((Math.max(0, numeric) * 100).toFixed(precision)) + "%";
  }

  function formatLatency(value) {
    if (value === null || value === undefined || value === "") return "—";
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return "—";
    if (numeric >= 1000) return trimDecimal((numeric / 1000).toFixed(1)) + "s";
    return Math.round(numeric) + "ms";
  }

  // TPS 分母：流式且解码窗口有意义时只计生成阶段（总用时 − 首字），
  // 否则按总用时。返回 null 表示无法计算。
  function tpsDenominatorMs(latencyMs, ttfbMs, isStream) {
    const latency = Number(latencyMs);
    if (!Number.isFinite(latency) || latency <= 0) return null;
    const ttfb = Number(ttfbMs);
    if (isStream && Number.isFinite(ttfb) && ttfb > 0) {
      const decode = latency - ttfb;
      // 解码窗口至少占总用时的 5% 才认为真正测到了生成阶段；被上游
      // 整段缓冲的伪流式响应（首字 ≈ 总用时）退回按总用时。
      if (decode > 0 && decode >= latency * 0.05) return decode;
    }
    return latency;
  }

  function formatTps(output, latencyMs, ttfbMs, isStream) {
    const denominator = tpsDenominatorMs(latencyMs, ttfbMs, isStream);
    if (denominator === null) return "—";
    const outputTokens = Number(output);
    if (!Number.isFinite(outputTokens) || outputTokens <= 0) return "0.0";
    return (outputTokens / denominator * 1000).toFixed(1);
  }

  function formatBytes(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric < 0) return "—";
    if (numeric < 1024) return Math.round(numeric) + " B";
    const kb = numeric / 1024;
    if (kb < 1024) return trimDecimal(kb.toFixed(kb < 10 ? 1 : 0)) + " KB";
    const mb = kb / 1024;
    return trimDecimal(mb.toFixed(mb < 10 ? 1 : 0)) + " MB";
  }

  function formatUptime(value) {
    const numeric = Math.max(0, Math.floor(finiteNumber(value, 0)));
    if (numeric < 60) return numeric + " 秒";
    const minutes = Math.floor(numeric / 60);
    if (minutes < 60) return minutes + " 分钟";
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return hours + " 小时 " + (minutes % 60) + " 分";
    const days = Math.floor(hours / 24);
    return days + " 天 " + (hours % 24) + " 小时";
  }

  function formatTime(value) {
    const timestamp = safeTimestamp(value);
    if (!timestamp) return "—";
    return timeFormat.format(new Date(timestamp));
  }

  function formatTimeSeconds(value) {
    const timestamp = safeTimestamp(value);
    if (!timestamp) return "—";
    return timeSecondsFormat.format(new Date(timestamp));
  }

  function formatMonthDay(value) {
    const timestamp = safeTimestamp(value);
    if (!timestamp) return "—";
    return monthDayFormat.format(new Date(timestamp));
  }

  function formatFullDateTime(value) {
    const timestamp = safeTimestamp(value);
    if (!timestamp) return "时间未知";
    return fullDateTimeFormat.format(new Date(timestamp));
  }

  function formatWindowRange(from, to) {
    const start = safeTimestamp(from);
    const end = safeTimestamp(to);
    if (!start || !end) return "数据窗口暂不可用";
    return windowFormat.format(new Date(start)) + " — " + windowFormat.format(new Date(end));
  }

  function formatHourRange(start) {
    const timestamp = safeTimestamp(start);
    if (!timestamp) return "时间未知";
    const from = new Date(timestamp);
    const to = new Date(timestamp + 60 * 60 * 1000);
    const sameDay = dateKeyFormat.format(from) === dateKeyFormat.format(to);
    if (sameDay) {
      return monthDayFormat.format(from) + " " + timeFormat.format(from) + " — " + timeFormat.format(to);
    }
    return (
      monthDayFormat.format(from) +
      " " +
      timeFormat.format(from) +
      " — " +
      monthDayFormat.format(to) +
      " " +
      timeFormat.format(to)
    );
  }

  function formatVersion(value) {
    const text = safeString(value, "—");
    if (text === "—") return text;
    return /^v/i.test(text) ? text : "v" + text;
  }

  function normalizeSummary(raw) {
    const source = raw && typeof raw === "object" ? raw : {};
    const input = tokenNumber(source.input);
    const output = tokenNumber(source.output);
    const cacheRead = tokenNumber(source.cacheRead);
    const cacheWrite = tokenNumber(source.cacheWrite);
    const total = source.total === undefined || source.total === null
      ? input + output
      : tokenNumber(source.total);
    const requests = tokenNumber(source.requests);
    const errors = tokenNumber(source.errors);
    const ratio = source.cacheRatio === undefined || source.cacheRatio === null
      ? (input > 0 ? cacheRead / input : 0)
      : ratioNumber(source.cacheRatio);
    return {
      requests,
      errors,
      usageRequests: tokenNumber(source.usageRequests),
      input,
      output,
      cacheRead,
      cacheWrite,
      total: total || input + output,
      cacheRatio: ratio,
      images: tokenNumber(source.images),
      audioMs: tokenNumber(source.audioMs),
      videoMs: tokenNumber(source.videoMs),
      characters: tokenNumber(source.characters),
      avgLatency: finiteNumber(source.avgLatency, 0),
      p95Latency: finiteNumber(source.p95Latency, 0)
    };
  }

  function normalizeLifetime(raw) {
    const source = raw && typeof raw === "object" ? raw : {};
    const input = counterString(source.input, "0");
    const output = counterString(source.output, "0");
    const cacheRead = counterString(source.cacheRead, "0");
    const fallbackTotal = addCounterStrings(input, output);
    const total =
      source.total === undefined || source.total === null
        ? fallbackTotal
        : counterString(source.total, fallbackTotal);
    const fallbackRatio = ratioFromCounterStrings(cacheRead, input);
    const cacheRatio =
      source.cacheRatio === undefined || source.cacheRatio === null
        ? fallbackRatio
        : ratioNumber(source.cacheRatio, fallbackRatio);

    return {
      requests: counterString(source.requests, "0"),
      errors: counterString(source.errors, "0"),
      usageRequests: counterString(source.usageRequests, "0"),
      input,
      output,
      cacheRead,
      cacheWrite: counterString(source.cacheWrite, "0"),
      reasoning: counterString(source.reasoning, "0"),
      total,
      cacheRatio,
      images: counterString(source.images, "0"),
      audioMs: counterString(source.audioMs, "0"),
      videoMs: counterString(source.videoMs, "0"),
      characters: counterString(source.characters, "0")
    };
  }

  function normalizeHourly(raw) {
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(function (item) {
        return item && typeof item === "object" && safeTimestamp(item.start);
      })
      .slice(-24)
      .map(function (item) {
        const input = tokenNumber(item.input);
        const output = tokenNumber(item.output);
        const cacheRead = tokenNumber(item.cacheRead);
        return {
          start: Number(item.start),
          requests: tokenNumber(item.requests),
          errors: tokenNumber(item.errors),
          input,
          output,
          cacheRead,
          cacheWrite: tokenNumber(item.cacheWrite),
          total: item.total === undefined || item.total === null
            ? input + output
            : tokenNumber(item.total)
        };
      });
  }

  function normalizeProviders(raw) {
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(function (item) {
        return item && typeof item === "object" && typeof item.name === "string" && item.name.trim();
      })
      .map(function (item) {
        const total = tokenNumber(item.total);
        return {
          name: safeString(item.name, "未知提供商"),
          requests: tokenNumber(item.requests),
          input: tokenNumber(item.input),
          output: tokenNumber(item.output),
          cacheRead: tokenNumber(item.cacheRead),
          total,
          share: intervalShare(item.share)
        };
      })
      .filter(function (item) {
        return item.total > 0 || item.requests > 0;
      });
  }

  function intervalShare(value) {
    if (value === null || value === undefined || value === "") return null;
    const numeric = finiteNumber(value, 0);
    if (!Number.isFinite(numeric)) return null;
    return numeric > 1 && numeric <= 100 ? numeric / 100 : ratioNumber(numeric);
  }

  function normalizeModels(raw) {
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(function (item) {
        return item && typeof item === "object" && typeof item.name === "string" && item.name.trim();
      })
      .map(function (item) {
        const total = tokenNumber(item.total);
        return {
          name: safeString(item.name, "未命名模型"),
          provider: safeString(item.provider, "未知提供商"),
          requests: tokenNumber(item.requests),
          input: tokenNumber(item.input),
          output: tokenNumber(item.output),
          cacheRead: tokenNumber(item.cacheRead),
          total
        };
      })
      .filter(function (item) {
        return item.total > 0 || item.requests > 0;
      })
      .sort(function (a, b) {
        return b.total - a.total || b.requests - a.requests;
      });
  }

  function normalizeRequest(raw) {
    const source = raw && typeof raw === "object" ? raw : {};
    const input = tokenNumber(source.input);
    const output = tokenNumber(source.output);
    const cacheRead = tokenNumber(source.cacheRead);
    const status = tokenNumber(source.status);
    return {
      id: source.id,
      ts: safeTimestamp(source.ts),
      provider: safeString(source.provider, "未知提供商"),
      model: safeString(source.model, "未命名模型"),
      method: safeString(source.method, "—"),
      host: safeString(source.host, "未知主机"),
      path: safeString(source.path, "/"),
      status,
      stream: source.stream === true,
      input,
      output,
      cacheRead,
      cacheWrite: tokenNumber(source.cacheWrite),
      total: source.total === undefined || source.total === null
        ? input + output
        : tokenNumber(source.total),
      cacheRatio: ratioNumber(source.cacheRatio, input > 0 ? cacheRead / input : 0),
      latencyMs: source.latencyMs === null || source.latencyMs === undefined
        ? null
        : Math.max(0, finiteNumber(source.latencyMs, 0)),
      ttfbMs: source.ttfbMs === null || source.ttfbMs === undefined
        ? null
        : Math.max(0, finiteNumber(source.ttfbMs, 0)),
      bytesOut: tokenNumber(source.bytesOut),
      images: tokenNumber(source.images),
      audioMs: tokenNumber(source.audioMs),
      videoMs: tokenNumber(source.videoMs),
      characters: tokenNumber(source.characters),
      usageFound: source.usageFound !== false,
      usageNote: typeof source.usageNote === "string" && source.usageNote.trim()
        ? source.usageNote.trim().slice(0, 500)
        : null,
      error: typeof source.error === "string" && source.error.trim()
        ? source.error.trim().slice(0, 240)
        : null
    };
  }

  function normalizeOverview(raw) {
    const source = raw && typeof raw === "object" ? raw : {};
    const win = source.window && typeof source.window === "object" ? source.window : {};
    const to = safeTimestamp(win.to) || safeTimestamp(source.generatedAt) || Date.now();
    const from = safeTimestamp(win.from) || to - 24 * 60 * 60 * 1000;
    const visits = source.visits && typeof source.visits === "object" ? source.visits : {};
    const health = source.health && typeof source.health === "object" ? source.health : {};
    return {
      generatedAt: safeTimestamp(source.generatedAt) || to,
      window: {
        hours: Math.max(1, Math.round(finiteNumber(win.hours, 24))),
        from,
        to
      },
      summary: normalizeSummary(source.summary24h),
      totals: normalizeLifetime(source.totals),
      visits: {
        last24h: counterString(visits.last24h, "0"),
        total: counterString(visits.total, "0")
      },
      hourly: normalizeHourly(source.hourly),
      providers: normalizeProviders(source.providers),
      models: normalizeModels(source.models),
      health: {
        uptime: Math.max(0, finiteNumber(health.uptime, 0)),
        dbBytes: Math.max(0, finiteNumber(health.dbBytes, 0)),
        retentionHours: Math.max(1, Math.round(finiteNumber(health.retentionHours, 24))),
        version: safeString(health.version, "")
      }
    };
  }

  function hasOverviewShape(value) {
    return Boolean(
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      (value.summary24h || value.totals || value.hourly)
    );
  }

  /* ========================================================================
     API layer
     ======================================================================== */

  function ApiError(message, status) {
    this.name = "ApiError";
    this.message = message;
    this.status = status || 0;
  }
  ApiError.prototype = Object.create(Error.prototype);
  ApiError.prototype.constructor = ApiError;

  async function fetchJSON(path, options) {
    const opts = options || {};
    const controller = new AbortController();
    const externalSignal = opts.signal;
    const timeoutId = window.setTimeout(function () {
      controller.abort();
    }, opts.timeout || REQUEST_TIMEOUT_MS);

    function abortFromOutside() {
      controller.abort();
    }

    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener("abort", abortFromOutside, { once: true });
    }

    try {
      const response = await fetch(path, {
        method: opts.method || "GET",
        headers: {
          Accept: "application/json"
        },
        cache: "no-store",
        signal: controller.signal
      });

      if (!response.ok) {
        throw new ApiError("接口返回 " + response.status, response.status);
      }

      const contentType = response.headers.get("content-type") || "";
      if (contentType && contentType.indexOf("json") === -1) {
        throw new ApiError("接口返回了非 JSON 数据", response.status);
      }

      return await response.json();
    } catch (error) {
      if (error && error.name === "AbortError") {
        if (externalSignal && externalSignal.aborted) throw new ApiError("已取消", 0);
        throw new ApiError("请求超时", 0);
      }
      if (error instanceof ApiError) throw error;
      throw new ApiError("网络连接失败", 0);
    } finally {
      window.clearTimeout(timeoutId);
      if (externalSignal) externalSignal.removeEventListener("abort", abortFromOutside);
    }
  }

  async function postVisit() {
    try {
      const result = await fetchJSON("/api/visit", { method: "POST", timeout: 7000 });
      if (result && typeof result === "object") {
        state.visit = {
          last24h: counterString(result.last24h, "0"),
          total: counterString(result.total, "0")
        };
      }
    } catch (error) {
      /* A failed visit counter is non-fatal for the dashboard. */
    }
  }

  async function loadHealth() {
    try {
      const result = await fetchJSON("/api/health", { timeout: 8000 });
      if (result && typeof result === "object") {
        state.health = {
          ok: result.ok === true,
          uptime: Math.max(0, finiteNumber(result.uptime, 0)),
          version: safeString(result.version, ""),
          dbBytes: Math.max(0, finiteNumber(result.dbBytes, 0))
        };
        renderFooter();
        return true;
      }
      return false;
    } catch (error) {
      renderFooter();
      return false;
    }
  }

  async function loadOverview(options) {
    const opts = options || {};
    if (state.overviewInFlight) return false;
    state.overviewInFlight = true;

    try {
      const raw = await fetchJSON("/api/overview");
      if (!hasOverviewShape(raw)) {
        throw new ApiError("概览数据格式不完整", 0);
      }
      const data = normalizeOverview(raw);
      state.overview = data;
      state.lastSuccessAt = Date.now();
      renderOverview(data);
      hideConnectionBanner();
      setLiveStatus("live", "实时同步", "已更新 " + formatTimeSeconds(state.lastSuccessAt));
      setOverviewStatus("概览数据已更新。");
      return true;
    } catch (error) {
      if (state.overview) {
        showConnectionBanner("实时连接中断，当前显示上次同步的数据。");
        setLiveStatus("error", "连接重试中", "上次 " + formatTimeSeconds(state.lastSuccessAt));
      } else {
        renderOverviewError();
        setLiveStatus("error", "连接中断", "等待重试");
        setOverviewStatus("概览数据读取失败，请重试。");
      }
      return false;
    } finally {
      state.overviewInFlight = false;
    }
  }

  async function loadRequests(options) {
    const opts = options || {};
    const silent = opts.silent === true;
    const requests = state.requests;
    const hadItems = requests.items.length > 0;

    if (requests.controller) requests.controller.abort();

    requests.seq += 1;
    const seq = requests.seq;
    const controller = new AbortController();
    requests.controller = controller;
    requests.loading = true;
    requests.loaded = false;

    if (!silent) {
      requests.items = [];
      requests.total = 0;
      renderRequestsSkeleton();
    }

    try {
      const collected = [];
      let offset = 0;
      let total = 0;
      let maxId = requests.maxId;

      // When the caller already holds the window and only wants what is new,
      // ask the server for the delta. Falling back to a full load is safe and
      // happens whenever there is no usable cursor.
      const incremental =
        opts.incremental === true &&
        requests.maxId > 0 &&
        !requests.q &&
        requests.status === "success";
      if (incremental) {
        const params = new URLSearchParams();
        params.set("limit", String(REQUEST_FETCH_LIMIT));
        params.set("offset", "0");
        params.set("status", requests.status);
        params.set("sinceId", String(requests.maxId));

        const data = await fetchJSON("/api/requests?" + params.toString(), {
          signal: controller.signal
        });
        if (seq !== requests.seq) return false;

        const rawItems = Array.isArray(data && data.items) ? data.items : [];
        const batch = rawItems.map(normalizeRequest);

        if (batch.length) {
          // Server orders newest first; prepend only genuinely unseen ids.
          const known = new Set(requests.items.map(function (item) {
            return item.id;
          }));
          const unseen = batch.filter(function (item) {
            return item.id === undefined || item.id === null || !known.has(item.id);
          });
          requests.items = unseen.concat(requests.items);
          if (requests.items.length > REQUEST_LOAD_CAP) {
            requests.items = requests.items.slice(0, REQUEST_LOAD_CAP);
          }
        }

        requests.total = Math.max(tokenNumber(data && data.total), requests.items.length);
        requests.maxId = Math.max(requests.maxId, tokenNumber(data && data.maxId));
        requests.loaded = true;
        requests.loading = false;
        renderRequests();
        return true;
      }

      while (true) {
        const params = new URLSearchParams();
        params.set("limit", String(REQUEST_FETCH_LIMIT));
        params.set("offset", String(offset));
        params.set("status", requests.status);
        if (requests.q) params.set("q", requests.q);

        const data = await fetchJSON("/api/requests?" + params.toString(), {
          signal: controller.signal
        });
        if (seq !== requests.seq) return false;

        const rawItems = Array.isArray(data && data.items) ? data.items : [];
        const batch = rawItems.map(normalizeRequest);
        collected.push.apply(collected, batch);
        total = tokenNumber(data && data.total);
        maxId = Math.max(maxId, tokenNumber(data && data.maxId));
        const hasMore = Boolean(data && data.hasMore);
        const nextOffset = offset + batch.length;

        if (!hasMore || batch.length === 0 || collected.length >= REQUEST_LOAD_CAP) break;
        if (total > 0 && nextOffset >= total) break;
        offset = nextOffset;
      }

      requests.items = collected;
      requests.total = Math.max(total, collected.length);
      requests.maxId = maxId;
      requests.loaded = true;
      requests.loading = false;
      renderRequests();
      return true;
    } catch (error) {
      if (seq !== requests.seq) return false;
      requests.loading = false;
      requests.loaded = true;

      if (silent && hadItems) {
        /* Keep the last good table visible when a background poll fails. */
        return false;
      }

      requests.items = [];
      requests.total = 0;
      renderRequestsError();
      return false;
    } finally {
      if (seq === requests.seq) {
        requests.loading = false;
        refs.requestsShell.setAttribute("aria-busy", "false");
      }
    }
  }

  /* ========================================================================
     Theme
     ======================================================================== */

  function readStoredTheme() {
    try {
      const saved = window.localStorage.getItem(THEME_KEY);
      if (saved === "auto" || saved === "light" || saved === "dark") return saved;
    } catch (error) {
      /* Storage can be unavailable in privacy modes. */
    }
    return "auto";
  }

  function applyTheme(theme, options) {
    const opts = options || {};
    const next = theme === "light" || theme === "dark" ? theme : "auto";
    state.theme = next;
    document.documentElement.setAttribute("data-theme", next);

    if (opts.persist !== false) {
      try {
        window.localStorage.setItem(THEME_KEY, next);
      } catch (error) {
        /* Persistence is best-effort. */
      }
    }

    syncThemeButtons();
    updateMetaThemeColor();
    if (opts.announce) {
      const labels = { auto: "跟随系统", light: "浅色", dark: "深色" };
      showToast("主题已切换为" + labels[next]);
    }
  }

  function syncThemeButtons() {
    if (!refs.themeSwitch) return;
    const buttons = refs.themeSwitch.querySelectorAll("[data-theme-value]");
    buttons.forEach(function (button) {
      const active = button.getAttribute("data-theme-value") === state.theme;
      button.setAttribute("aria-pressed", active ? "true" : "false");
    });
  }

  function updateMetaThemeColor() {
    if (!refs.themeColorMeta) return;
    const prefersDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
    const dark = state.theme === "dark" || (state.theme === "auto" && prefersDark);
    refs.themeColorMeta.setAttribute("content", dark ? "#10110d" : "#f0ebe1");
  }

  /* ========================================================================
     Live status, banner, toast
     ======================================================================== */

  function setLiveStatus(kind, label, timeText) {
    if (!refs.liveStatus) return;
    refs.liveStatus.classList.remove("is-loading", "is-live", "is-error", "is-paused");
    if (kind) refs.liveStatus.classList.add("is-" + kind);
    setText(refs.liveLabel, label);
    if (timeText !== undefined) setText(refs.lastSync, timeText);
  }

  function setOverviewStatus(message) {
    if (refs.overviewStatus) refs.overviewStatus.textContent = message;
  }

  function showConnectionBanner(message) {
    if (!refs.connectionBanner) return;
    setText(refs.bannerMessage, message);
    refs.connectionBanner.hidden = false;
  }

  function hideConnectionBanner() {
    if (!refs.connectionBanner) return;
    refs.connectionBanner.hidden = true;
  }

  function showToast(message) {
    if (!refs.toast) return;
    window.clearTimeout(state.toastTimer);
    window.clearTimeout(state.toastRemoveTimer);
    refs.toast.textContent = message;
    refs.toast.hidden = false;
    window.requestAnimationFrame(function () {
      refs.toast.classList.add("is-visible");
    });
    state.toastTimer = window.setTimeout(function () {
      refs.toast.classList.remove("is-visible");
      state.toastRemoveTimer = window.setTimeout(function () {
        refs.toast.hidden = true;
      }, 220);
    }, 2600);
  }

  function setRefreshBusy(busy) {
    if (!refs.refreshButton) return;
    refs.refreshButton.disabled = Boolean(busy);
    refs.refreshButton.classList.toggle("is-loading", Boolean(busy));
    refs.refreshButton.setAttribute("aria-busy", busy ? "true" : "false");
  }

  /* ========================================================================
     Footer
     ======================================================================== */

  function renderFooter() {
    const overviewHealth = state.overview ? state.overview.health : null;
    const liveHealth = state.health;
    const version =
      (liveHealth && liveHealth.version) ||
      (overviewHealth && overviewHealth.version) ||
      "—";
    const retention =
      (state.overview && state.overview.window && state.overview.window.hours) ||
      (overviewHealth && overviewHealth.retentionHours) ||
      24;
    const uptime =
      (liveHealth && liveHealth.uptime) ||
      (overviewHealth && overviewHealth.uptime) ||
      null;
    const dbBytes =
      (overviewHealth && overviewHealth.dbBytes !== undefined ? overviewHealth.dbBytes : null) ||
      (liveHealth && liveHealth.dbBytes !== undefined ? liveHealth.dbBytes : null) ||
      null;
    const healthy = liveHealth ? liveHealth.ok !== false : Boolean(dbBytes !== null);

    if (refs.footerVersion) refs.footerVersion.textContent = formatVersion(version);
    if (refs.footerRetention) refs.footerRetention.textContent = Math.round(retention) + " 小时";
    if (refs.footerUptime) refs.footerUptime.textContent = uptime === null ? "—" : formatUptime(uptime);

    if (refs.dbHealth) {
      clear(refs.dbHealth);
      refs.dbHealth.classList.toggle("is-healthy", healthy);
      refs.dbHealth.classList.toggle("is-unhealthy", !healthy && Boolean(liveHealth && liveHealth.ok === false));
      const dot = el("span", "health-dot");
      dot.setAttribute("aria-hidden", "true");
      const value = !healthy
        ? "不可用"
        : dbBytes === null
          ? "健康"
          : "健康 · " + formatBytes(dbBytes);
      refs.dbHealth.appendChild(dot);
      refs.dbHealth.appendChild(document.createTextNode(value));
      if (dbBytes !== null) {
        refs.dbHealth.title = formatNumber(dbBytes) + " 字节";
      } else {
        refs.dbHealth.removeAttribute("title");
      }
    }
  }

  /* ========================================================================
     Motion: number rolls and the tide wave-in
     ======================================================================== */

  const reducedMotionQuery = window.matchMedia
    ? window.matchMedia("(prefers-reduced-motion: reduce)")
    : null;

  function prefersReducedMotion() {
    return Boolean(reducedMotionQuery && reducedMotionQuery.matches);
  }

  /* ---- Play-on-visible gate ---------------------------------------------
     Entrance animations register here and run once the element is actually on
     screen; a refresh that happens off-screen stays in its pre-animation state
     until the user scrolls it into view. Nodes are registered after attachment;
     discarded (rebuilt) nodes prune themselves on the next observer pass. */
  const seenWatcher =
    'IntersectionObserver' in window
      ? new IntersectionObserver(handleSeen, { threshold: 0.05 })
      : null;
  const pendingSeen = new Map();

  function handleSeen(entries) {
    for (const entry of entries) {
      // Nodes discarded by a rebuild prune themselves here; they can never
      // intersect again.
      if (!entry.target.isConnected) {
        pendingSeen.delete(entry.target);
        seenWatcher.unobserve(entry.target);
        continue;
      }
      // A non-intersecting entry (including the initial state report) must
      // keep waiting — consuming it here would leave the element in its
      // pre-animation state forever.
      if (!entry.isIntersecting) continue;
      const play = pendingSeen.get(entry.target);
      pendingSeen.delete(entry.target);
      seenWatcher.unobserve(entry.target);
      if (play) play();
    }
  }

  function isNodeInViewport(node) {
    if (typeof node.getBoundingClientRect !== "function") return true;
    const rect = node.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    const viewWidth = window.innerWidth || document.documentElement.clientWidth;
    const viewHeight = window.innerHeight || document.documentElement.clientHeight;
    return rect.bottom > 0 && rect.right > 0 && rect.top < viewHeight && rect.left < viewWidth;
  }

  function whenSeen(node, play) {
    if (!seenWatcher) {
      requestAnimationFrame(function () { play(); });
      return;
    }
    // Fast path: already on screen → play on the next frame without waiting
    // for the observer's first report.
    if (isNodeInViewport(node)) {
      requestAnimationFrame(function () { play(); });
      return;
    }
    pendingSeen.set(node, play);
    seenWatcher.observe(node);
  }

  /** Defer registration by a frame so rebuilt nodes are attached first. */
  function whenSeenOnceAttached(node, play) {
    requestAnimationFrame(function () {
      if (!node.isConnected) return;
      whenSeen(node, play);
    });
  }


  // Last rendered value per logical slot ("hero.total", "metric.input", …).
  // The DOM is rebuilt on every refresh, so previous numbers must live here,
  // keyed independently of the nodes.
  const rolledNumbers = new Map();

  function easeOutCubic(progress) {
    return 1 - Math.pow(1 - progress, 3);
  }

  const MOTION_EASING = "cubic-bezier(0.22, 0.7, 0.24, 1)";

  /**
   * Roll a readout from its previous value to the new one.
   *
   * `to` is the interpolation target as a Number; `render` formats intermediate
   * frames; `exactText` (optional) is the final text used verbatim, so counter
   * strings that exceed Number precision still land exactly right.
   */
  function rollNumber(node, key, to, render, exactText) {
    const numericTo = Number(to);
    const previous = rolledNumbers.has(key) ? rolledNumbers.get(key) : 0;
    rolledNumbers.set(key, numericTo);
    const finalText =
      exactText === undefined || exactText === null ? render(numericTo) : exactText;

    // The exact value is on screen immediately; the roll is a flourish that
    // only plays once the node is visible.
    node.textContent = finalText;

    if (
      prefersReducedMotion()
      || typeof node.animate !== "function"
      || !Number.isFinite(numericTo)
      || !Number.isFinite(previous)
      || previous === numericTo
    ) {
      return;
    }

    whenSeenOnceAttached(node, function () {
      const startedAt = performance.now();
      const duration = 640;
      const frame = function (now) {
        const progress = Math.min(1, (now - startedAt) / duration);
        if (progress >= 1) {
          node.textContent = finalText;
          return;
        }
        node.textContent = render(previous + (numericTo - previous) * easeOutCubic(progress));
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    });
  }

  function animateWidth(node, key, targetPercent) {
    const previous = rolledNumbers.has(key) ? rolledNumbers.get(key) : 0;
    rolledNumbers.set(key, targetPercent);
    node.style.width = targetPercent + "%";
    if (
      prefersReducedMotion()
      || typeof node.animate !== "function"
      || !Number.isFinite(previous)
      || previous === targetPercent
    ) {
      return;
    }
    whenSeenOnceAttached(node, function () {
      node.animate(
        [{ width: previous + "%" }, { width: targetPercent + "%" }],
        { duration: 520, easing: MOTION_EASING }
      );
    });
  }

  /* ========================================================================
     Overview rendering
     ======================================================================== */

  function renderOverview(data) {
    refs.overviewGrid.setAttribute("aria-busy", "false");
    clear(refs.overviewGrid);

    const totalCard = buildTotalCard(data);
    const metrics = buildMetrics(data.summary);
    refs.overviewGrid.appendChild(totalCard);
    refs.overviewGrid.appendChild(metrics);

    renderWindow(data.window);
    renderMedia(data.summary);
    renderCumulative(data);
    renderChart(data.hourly);
    renderProviders(data.providers);
    renderModels(data.models);
    renderFooter();
  }

  function renderWindow(win) {
    if (!refs.windowRange) return;
    const label = formatWindowRange(win.from, win.to);
    refs.windowRange.textContent = label;
    refs.windowRange.title =
      "数据窗口：" + formatFullDateTime(win.from) + " 至 " + formatFullDateTime(win.to) + "（本地时间）";
  }

  function buildTotalCard(data) {
    const summary = data.summary;
    const hourly = data.hourly;
    const visits = data.visits;
    const card = el("article", "total-card");
    card.setAttribute(
      "aria-label",
      "过去 24 小时总 Token " +
        formatNumber(summary.total) +
        "，请求 " +
        formatNumber(summary.requests) +
        " 次，错误 " +
        formatNumber(summary.errors) +
        " 次。"
    );

    const head = el("div", "total-card-head");
    const kicker = el("p", "hero-kicker", "过去 24 小时");
    kicker.appendChild(el("strong", null, "总 Token"));
    const tag = el("span", "hero-window-tag", "滚动窗口 · " + formatNumber(summary.requests) + " 次请求");
    appendAll(head, [kicker, tag]);

    const numberRow = el("div", "hero-number-row");
    const number = el("span", "hero-number");
    number.title = formatNumber(summary.total) + " Token（精确值）";
    number.setAttribute("aria-hidden", "true");
    rollNumber(
      number,
      "hero.total",
      summary.total,
      function (value) {
        return formatCompact(Math.round(value));
      },
      formatCompact(summary.total)
    );
    const unit = el("span", "hero-unit", "Token");
    appendAll(numberRow, [number, unit]);

    const exact = el(
      "p",
      "hero-exact",
      summary.total > 0 ? "精确 " + formatNumber(summary.total) + " Token" : "尚无 Token 用量"
    );

    const meta = el("div", "hero-meta");
    if (summary.requests === 0 && summary.total === 0) {
      meta.appendChild(
        document.createTextNode("代理已就绪。第一笔调用之后，这里会开始形成节律。")
      );
    } else if (summary.total === 0) {
      meta.appendChild(
        document.createTextNode("已记录请求，但上游尚未返回 Token 用量。")
      );
    } else {
      const inputShare = summary.total > 0 ? summary.input / summary.total : 0;
      appendAll(meta, [
        el("span", null, "输入 " + formatPercent(inputShare)),
        el("span", null, "输出 " + formatPercent(1 - inputShare)),
        el("span", null, "缓存 " + formatPercent(summary.cacheRatio))
      ]);
      const trend = computeTrend(hourly);
      if (trend) meta.appendChild(buildTrend(trend));
    }

    const sparkWrap = el("div", "spark-wrap");
    const sparkHead = el("div", "spark-head");
    sparkHead.appendChild(el("span", null, "小时流量"));
    const peak = findPeak(hourly);
    const peakLabel = el("span", "spark-peak");
    if (peak && peak.total > 0) {
      const peakDot = el("span", "spark-peak-dot");
      peakDot.setAttribute("aria-hidden", "true");
      peakLabel.appendChild(peakDot);
      peakLabel.appendChild(document.createTextNode("峰值 " + formatTime(peak.start) + " · "));
      const peakValue = el("span", "spark-peak-value");
      rollNumber(
        peakValue,
        "spark.peak",
        peak.total,
        function (value) { return formatCompact(Math.round(value)); },
        formatCompact(peak.total)
      );
      peakLabel.appendChild(peakValue);
    } else {
      peakLabel.textContent = "等待首笔数据";
    }
    sparkHead.appendChild(peakLabel);
    if (peak && peak.total > 0) animatePeakEntrance(peakLabel);
    sparkWrap.appendChild(sparkHead);
    appendAll(sparkWrap, [buildSparkline(hourly)]);
    if (summary.total === 0 && summary.requests === 0) card.classList.add("is-empty");

    appendAll(card, [head, numberRow, exact, meta, sparkWrap]);
    return card;
  }

  function findPeak(hourly) {
    let peak = null;
    hourly.forEach(function (bucket) {
      if (!peak || bucket.total > peak.total) peak = bucket;
    });
    return peak;
  }

  /**
   * Peak label entrance: fade + rise, played once per site entry. Later
   * refreshes only roll the number, keeping the panel calm on live updates.
   */
  function animatePeakEntrance(node) {
    if (state.spark.peakDrawn) return;
    state.spark.peakDrawn = true;
    whenSeenOnceAttached(node, function () {
      if (prefersReducedMotion() || typeof node.animate !== "function") return;
      node.animate(
        [
          { opacity: 0, transform: "translateY(4px)" },
          { opacity: 1, transform: "translateY(0)" }
        ],
        { duration: 520, easing: MOTION_EASING, fill: "backwards" }
      );
    });
  }

  function computeTrend(hourly) {
    if (hourly.length < 2) return null;
    const midpoint = Math.floor(hourly.length / 2);
    const previous = hourly.slice(0, midpoint).reduce(function (sum, bucket) {
      return sum + bucket.total;
    }, 0);
    const current = hourly.slice(midpoint).reduce(function (sum, bucket) {
      return sum + bucket.total;
    }, 0);
    if (previous === 0 && current === 0) return null;
    const change = previous === 0 ? null : (current - previous) / previous;
    return {
      previous,
      current,
      change,
      direction: change === null ? "up" : change > 0.0005 ? "up" : change < -0.0005 ? "down" : "flat"
    };
  }

  function buildTrend(trend) {
    const node = el("span", "hero-delta");
    node.classList.add("is-" + trend.direction);
    let text;
    if (trend.change === null) {
      text = "本时段开始有流量";
    } else if (trend.direction === "flat") {
      text = "较前12h持平";
    } else {
      const arrow = trend.change > 0 ? "↑" : "↓";
      text = arrow + " 较前12h " + formatPercent(Math.abs(trend.change));
    }
    node.textContent = text;
    node.title =
      "24h 窗口内：前 12 小时 " +
      formatNumber(trend.previous) +
      " Token；后 12 小时 " +
      formatNumber(trend.current) +
      " Token";
    return node;
  }

  function buildSparkline(hourly) {
    const values = hourly.map(function (bucket) {
      return bucket.total;
    });
    const hasData = values.some(function (value) {
      return value > 0;
    });

    if (!hasData) {
      return el("div", "spark-empty-copy", "过去 24 小时没有流量");
    }

    const width = 360;
    const height = 64;
    const top = 8;
    const baseline = 58;
    const max = Math.max.apply(null, values.concat([1]));
    const stepX = values.length > 1 ? width / (values.length - 1) : width;
    const points = values.map(function (value, index) {
      return {
        x: index * stepX,
        y: baseline - (value / max) * (baseline - top)
      };
    });
    const linePath = smoothPath(points);
    const areaPath = linePath + " L " + width + " " + height + " L 0 " + height + " Z";

    const svg = svgEl("svg", {
      class: "sparkline",
      viewBox: "0 0 " + width + " " + height,
      preserveAspectRatio: "none",
      role: "img",
      "aria-label":
        "过去 24 小时每小时 Token 总量趋势，峰值 " +
        formatNumber(Math.max.apply(null, values))
    });
    const baselineLine = svgEl("line", {
      class: "spark-baseline",
      x1: 0,
      y1: baseline,
      x2: width,
      y2: baseline
    });
    const area = svgEl("path", { class: "spark-area", d: areaPath });
    const line = svgEl("path", {
      class: "spark-line",
      d: linePath,
      "vector-effect": "non-scaling-stroke"
    });
    /* 滚入入场：曲线像卷轴一样从左到右描出。只在首次进入站点时播放一次，
       之后的刷新直接原地更新数据，不再重播。 */
    const shouldAnimate =
      !prefersReducedMotion()
      && !state.spark.drawn
      && typeof line.animate === "function";
    state.spark.drawn = true;

    if (!shouldAnimate) {
      appendAll(svg, [baselineLine, area, line]);
      return svg;
    }

    appendAll(svg, [baselineLine, area, line]);
    whenSeenOnceAttached(svg, function () {
      // 在屏幕坐标系里测量曲线长度：SVG 是 preserveAspectRatio="none"
      // 非等比拉伸的，getTotalLength() 返回的是 viewBox 用户单位，而
      // non-scaling-stroke 的 dash 长度按屏幕像素解释，两者在宽屏上会
      // 错位（动画播完没画满、剩余部分突然出现）。这里把路径采样到屏幕
      // 坐标再求长度，并让时长随宽度自适应，窄屏也不会显得太快。
      const scaleX = (svg.clientWidth || width) / width;
      const scaleY = (svg.clientHeight || height) / height;
      const lineLength = screenSpacePathLength(line, scaleX, scaleY);
      if (lineLength <= 0) return;
      const duration = Math.round(
        Math.min(1500, Math.max(700, lineLength / 0.65))
      );
      line.style.strokeDasharray = String(lineLength);
      line.style.strokeDashoffset = String(lineLength);
      const roll = line.animate(
        [
          { strokeDashoffset: String(lineLength) },
          { strokeDashoffset: "0" }
        ],
        { duration: duration, easing: "cubic-bezier(0.16, 0.84, 0.24, 1)", fill: "backwards" }
      );
      roll.onfinish = function () {
        line.style.strokeDasharray = "";
        line.style.strokeDashoffset = "";
      };
    });
    return svg;
  }

  function smoothPath(points) {
    if (!points.length) return "";
    if (points.length === 1) return "M " + points[0].x + " " + points[0].y;
    let path = "M " + points[0].x + " " + points[0].y;
    for (let index = 1; index < points.length; index += 1) {
      const previous = points[index - 1];
      const current = points[index];
      const middleX = (previous.x + current.x) / 2;
      path +=
        " C " +
        middleX +
        " " +
        previous.y +
        ", " +
        middleX +
        " " +
        current.y +
        ", " +
        current.x +
        " " +
        current.y;
    }
    return path;
  }

  /**
   * Approximate the rendered (screen-space) length of an SVG path under
   * non-uniform scaling. getTotalLength() reports viewBox units, but with
   * preserveAspectRatio="none" + vector-effect:non-scaling-stroke the dash
   * pattern is interpreted in host pixels, so the two disagree on wide/narrow
   * layouts. Sampling the path and scaling each point fixes the mismatch.
   */
  function screenSpacePathLength(path, scaleX, scaleY, samples = 96) {
    const total = typeof path.getTotalLength === "function" ? path.getTotalLength() : 0;
    if (!(total > 0)) return 0;
    let length = 0;
    let previous = null;
    for (let i = 0; i <= samples; i += 1) {
      const point = path.getPointAtLength((i / samples) * total);
      const x = point.x * scaleX;
      const y = point.y * scaleY;
      if (previous) {
        length += Math.hypot(x - previous.x, y - previous.y);
      }
      previous = { x, y };
    }
    return length;
  }

  function buildMetrics(summary) {
    const grid = el("div", "metrics-grid");
    const totalBasis = summary.input + summary.output;

    appendAll(grid, [
      buildMetricCard({
        key: "input",
        label: "输入",
        value: formatCompact(summary.input),
        roll: {
          key: "metric.input",
          to: summary.input,
          render: function (value) { return formatCompact(Math.round(value)); },
          exact: formatCompact(summary.input)
        },
        code: summary.total > 0 ? "占总量 " + formatPercent(summary.input / summary.total) : "总计",
        detail:
          "精确 " +
          formatNumber(summary.input) +
          " · " +
          (summary.input > 0 ? "占总量 " + formatPercent(summary.input / Math.max(1, totalBasis)) : "暂无输入"),
        bar: summary.total > 0 ? summary.input / summary.total : 0,
        title: "输入 Token：" + formatNumber(summary.input) + "（精确值）",
        zero: summary.input === 0
      }),
      buildMetricCard({
        key: "output",
        label: "输出",
        value: formatCompact(summary.output),
        roll: {
          key: "metric.output",
          to: summary.output,
          render: function (value) { return formatCompact(Math.round(value)); },
          exact: formatCompact(summary.output)
        },
        code: summary.total > 0 ? "占总量 " + formatPercent(summary.output / summary.total) : "总计",
        detail:
          "精确 " +
          formatNumber(summary.output) +
          " · " +
          (summary.output > 0 ? "占总量 " + formatPercent(summary.output / Math.max(1, totalBasis)) : "暂无输出"),
        bar: summary.total > 0 ? summary.output / summary.total : 0,
        title: "输出 Token：" + formatNumber(summary.output) + "（精确值）",
        zero: summary.output === 0
      }),
      buildMetricCard({
        key: "cache",
        label: "缓存命中",
        value: formatCompact(summary.cacheRead),
        roll: {
          key: "metric.cache",
          to: summary.cacheRead,
          render: function (value) { return formatCompact(Math.round(value)); },
          exact: formatCompact(summary.cacheRead)
        },
        code: summary.input > 0 ? "命中率 " + formatPercent(summary.cacheRatio) : "暂无输入",
        detail:
          "精确 " +
          formatNumber(summary.cacheRead) +
          " · 输入命中 " +
          formatPercent(summary.cacheRatio),
        bar: summary.cacheRatio,
        title:
          "缓存读取 Token：" +
          formatNumber(summary.cacheRead) +
          "，占输入 " +
          formatPercent(summary.cacheRatio, 2),
        zero: summary.cacheRead === 0
      }),
      buildMetricCard({
        key: "ratio",
        label: "缓存占比",
        value: formatPercent(summary.cacheRatio),
        roll: {
          key: "metric.ratio",
          to: summary.cacheRatio,
          render: function (value) { return formatPercent(value); }
        },
        code: "缓存 / 输入",
        detail:
          formatNumber(summary.cacheRead) +
          " / " +
          formatNumber(summary.input) +
          " Token",
        bar: summary.cacheRatio,
        title: "缓存命中率：" + formatPercent(summary.cacheRatio, 2),
        zero: summary.cacheRatio === 0
      }),
      buildMetricCard({
        key: "requests",
        label: "请求数",
        value: formatNumber(summary.requests),
        roll: {
          key: "metric.requests",
          to: summary.requests,
          render: function (value) { return formatNumber(Math.round(value)); }
        },
        code: "24 小时",
        detail:
          "错误 " +
          formatNumber(summary.errors) +
          " · P95 " +
          formatLatency(summary.p95Latency),
        bar: summary.requests > 0 ? (summary.requests - summary.errors) / summary.requests : 0,
        title:
          "请求 " +
          formatNumber(summary.requests) +
          " 次，错误 " +
          formatNumber(summary.errors) +
          " 次，平均延迟 " +
          formatLatency(summary.avgLatency),
        zero: summary.requests === 0
      })
    ]);
    return grid;
  }

  function buildMetricCard(config) {
    const card = el(
      "article",
      "metric-card metric-" + config.key + (config.zero ? " is-zero" : "")
    );
    const top = el("div", "metric-top");
    const label = el("span", "metric-label");
    const swatch = el("i", "metric-swatch");
    swatch.setAttribute("aria-hidden", "true");
    label.appendChild(swatch);
    label.appendChild(document.createTextNode(config.label));
    top.appendChild(label);
    if (config.code) top.appendChild(el("span", "metric-code", config.code));

    const value = el("span", "metric-value");
    value.title = config.title;
    value.setAttribute("aria-label", config.title);
    if (config.roll) {
      rollNumber(value, config.roll.key, config.roll.to, config.roll.render, config.roll.exact);
    } else {
      value.textContent = config.value;
    }

    const detail = el("div", "metric-detail", config.detail);
    detail.title = config.detail;

    const bar = el("div", "metric-bar");
    bar.setAttribute("aria-hidden", "true");
    const fill = el("span");
    animateWidth(fill, "bar." + config.key, Math.min(100, Math.max(0, config.bar * 100)));
    bar.appendChild(fill);

    appendAll(card, [top, value, detail, bar]);
    return card;
  }

  function renderMedia(summary) {
    const strip = refs.mediaStrip;
    if (!strip) return;

    const entries = [
      { label: "图片产出", value: summary.images, kind: "count", unit: "张" },
      { label: "音频时长", value: summary.audioMs, kind: "duration" },
      { label: "视频时长", value: summary.videoMs, kind: "duration" },
      { label: "字符数", value: summary.characters, kind: "count", unit: "字" }
    ].filter(function (entry) {
      return entry.value > 0;
    });

    clear(strip);

    // Keep the strip out of the layout entirely when there is no media traffic.
    if (!entries.length) {
      strip.hidden = true;
      return;
    }

    strip.hidden = false;
    strip.appendChild(el("span", "media-title", "媒体用量 · 24 小时"));
    entries.forEach(function (entry) {
      const item = el("span", "media-item");
      item.appendChild(el("span", "media-label", entry.label));
      item.appendChild(
        el(
          "span",
          "media-value",
          entry.kind === "duration"
            ? formatDuration(entry.value)
            : formatNumber(entry.value) + " " + entry.unit
        )
      );
      strip.appendChild(item);
    });
  }

  function renderCumulative(data) {
    if (!refs.cumulativeStrip || !refs.cumulativeItems) return;
    refs.cumulativeStrip.setAttribute("aria-busy", "false");
    refs.cumulativeItems.removeAttribute("aria-hidden");
    clear(refs.cumulativeItems);

    const totals = data.totals;
    const visits = data.visits || { last24h: 0, total: 0 };

    appendAll(refs.cumulativeItems, [
      buildCumulativeItem({
        label: "累计 Token",
        value: formatCompact(totals.total),
        roll: {
          key: "cum.total",
          to: Number(totals.total),
          render: function (value) { return formatCompact(Math.round(value)); },
          exact: formatCompact(totals.total)
        },
        sub: "精确 " + formatExact(totals.total),
        title: "累计 Token：" + formatExact(totals.total) + "（精确值）"
      }),
      buildCumulativeItem({
        label: "累计请求",
        value: formatCompact(totals.requests),
        roll: {
          key: "cum.requests",
          to: Number(totals.requests),
          render: function (value) { return formatCompact(Math.round(value)); },
          exact: formatCompact(totals.requests)
        },
        sub: counterIsPositive(totals.errors)
          ? "其中错误 " + formatExact(totals.errors) + " 次"
          : "没有错误记录",
        title:
          "累计请求 " +
          formatExact(totals.requests) +
          " 次；累计错误 " +
          formatExact(totals.errors) +
          " 次"
      }),
      buildCumulativeItem({
        label: "累计缓存占比",
        value: formatPercent(totals.cacheRatio),
        roll: {
          key: "cum.ratio",
          to: totals.cacheRatio,
          render: function (value) { return formatPercent(value); }
        },
        sub:
          formatExact(totals.cacheRead) +
          " / " +
          formatExact(totals.input) +
          " Token",
        title:
          "累计缓存命中率：" +
          formatPercent(totals.cacheRatio, 2) +
          "；缓存读取 " +
          formatExact(totals.cacheRead) +
          " / 输入 " +
          formatExact(totals.input)
      }),
      buildCumulativeItem({
        label: "页面访问（24 小时 / 累计）",
        value: "",
        sub: "24 小时 / 累计",
        title:
          "页面访问：过去 24 小时 " +
          formatExact(visits.last24h) +
          " 次，累计 " +
          formatExact(visits.total) +
          " 次",
        visits
      })
    ]);
  }

  function buildCumulativeItem(config) {
    const item = el("div", "cumulative-item");
    if (config.visits) item.classList.add("is-visits");
    appendAll(item, [
      el("span", "cumulative-label", config.label),
      buildCumulativeValue(config),
      el("span", "cumulative-sub", config.sub)
    ]);
    item.title = config.title;
    return item;
  }

  function buildCumulativeValue(config) {
    const value = el("span", "cumulative-value");
    if (config.visits) {
      const last24h = el("span", "cumulative-num");
      rollNumber(
        last24h,
        "cum.visits.24h",
        Number(config.visits.last24h),
        function (count) { return formatExact(Math.round(count)); },
        formatExact(config.visits.last24h)
      );
      value.appendChild(last24h);
      value.appendChild(el("span", "slash", "/"));
      const total = el("span", "cumulative-num");
      rollNumber(
        total,
        "cum.visits.total",
        Number(config.visits.total),
        function (count) { return formatExact(Math.round(count)); },
        formatExact(config.visits.total)
      );
      value.appendChild(total);
      return value;
    }
    if (config.roll) {
      rollNumber(value, config.roll.key, config.roll.to, config.roll.render, config.roll.exact);
      return value;
    }
    value.textContent = config.value;
    return value;
  }

  function formatDuration(value) {
    const milliseconds = Math.max(0, finiteNumber(value, 0));
    if (milliseconds <= 0) return "—";
    const totalSeconds = Math.max(1, Math.round(milliseconds / 1000));
    if (totalSeconds < 3600) {
      const minutes = Math.floor(totalSeconds / 60);
      const seconds = totalSeconds % 60;
      return minutes + ":" + String(seconds).padStart(2, "0");
    }
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    return hours + "h " + String(minutes).padStart(2, "0") + "m";
  }

  /* ========================================================================
     Chart
     ======================================================================== */

  function renderChart(buckets) {
    if (!refs.chartStage) return;
    const activeElement = document.activeElement;
    const focusedHit =
      activeElement && activeElement.classList && activeElement.classList.contains("chart-hit")
        ? activeElement
        : null;
    const focusedIndex = focusedHit ? Number(focusedHit.getAttribute("data-index")) : null;

    hideChartTooltip();
    clear(refs.chartStage);
    refs.chartStage.setAttribute("aria-busy", "false");
    state.chart.buckets = buckets;

    const stageStyle = window.getComputedStyle(refs.chartStage);
    const horizontalPadding =
      parseFloat(stageStyle.paddingLeft || "0") + parseFloat(stageStyle.paddingRight || "0");
    const width = Math.max(300, Math.round(refs.chartStage.clientWidth - horizontalPadding));
    const compact = width < 640;
    const height = compact ? 300 : 360;
    const margins = {
      top: 34,
      right: compact ? 34 : 46,
      bottom: 36,
      left: compact ? 42 : 54
    };
    const plotWidth = Math.max(80, width - margins.left - margins.right);
    const plotHeight = Math.max(80, height - margins.top - margins.bottom);
    const hasData = buckets.some(function (bucket) {
      return bucket.requests > 0 || bucket.errors > 0 || bucket.input > 0 || bucket.output > 0;
    });

    const tokenMaxRaw = buckets.reduce(function (max, bucket) {
      return Math.max(max, bucket.input + bucket.output);
    }, 0);
    const tokenMax = tokenMaxRaw > 0 ? niceCeil(tokenMaxRaw) : 0;
    const requestsMaxRaw = buckets.reduce(function (max, bucket) {
      return Math.max(max, bucket.requests);
    }, 0);
    const requestsMax =
      requestsMaxRaw > 0 ? Math.max(4, Math.ceil(requestsMaxRaw / 4) * 4) : 0;
    const bucketCount = Math.max(1, buckets.length || 24);

    const svg = svgEl("svg", {
      class: "chart-svg",
      viewBox: "0 0 " + width + " " + height,
      role: "group",
      "aria-label": "过去 24 小时 Token 与请求流量图"
    });
    const title = svgEl("title");
    title.textContent = "过去 24 小时 Token 与请求流量图";
    svg.appendChild(title);

    /* Horizontal grid and axes hints */
    const tickCount = 4;
    for (let tick = 0; tick <= tickCount; tick += 1) {
      const ratio = tick / tickCount;
      const y = margins.top + plotHeight * ratio;
      if (tick > 0 || tokenMax > 0) {
        svg.appendChild(
          svgEl("line", {
            class: "chart-grid-line",
            x1: margins.left,
            y1: y,
            x2: margins.left + plotWidth,
            y2: y
          })
        );
      }
      if (tokenMax > 0 || tick === tickCount) {
        const labelValue = tokenMax > 0 ? tokenMax * (1 - ratio) : 0;
        const tokenLabel = svgEl("text", {
          class: "chart-tick",
          x: margins.left - 8,
          y: y + 3,
          "text-anchor": "end"
        });
        tokenLabel.textContent = formatAxis(labelValue);
        svg.appendChild(tokenLabel);
      }

      if (requestsMax > 0) {
        const requestLabel = svgEl("text", {
          class: "chart-tick",
          x: margins.left + plotWidth + 8,
          y: y + 3,
          "text-anchor": "start"
        });
        requestLabel.textContent = formatNumber(Math.round(requestsMax * (1 - ratio)));
        svg.appendChild(requestLabel);
      }
    }

    const tokenHint = svgEl("text", {
      class: "chart-axis-hint",
      x: margins.left,
      y: 15,
      "text-anchor": "start"
    });
    tokenHint.textContent = "Token";
    svg.appendChild(tokenHint);
    if (requestsMax > 0) {
      const requestHint = svgEl("text", {
        class: "chart-axis-hint",
        x: margins.left + plotWidth,
        y: 15,
        "text-anchor": "end"
      });
      requestHint.textContent = "请求";
      svg.appendChild(requestHint);
    }

    const axisLine = svgEl("line", {
      class: "chart-axis-line",
      x1: margins.left,
      y1: margins.top + plotHeight,
      x2: margins.left + plotWidth,
      y2: margins.top + plotHeight
    });
    svg.appendChild(axisLine);

    const band = plotWidth / bucketCount;
    const barWidth = Math.max(3, Math.min(30, band * 0.56));

    if (hasData) {
      const nowBand = svgEl("rect", {
        class: "chart-now-band",
        x: margins.left + band * (bucketCount - 1) + 1,
        y: margins.top,
        width: Math.max(1, band - 2),
        height: plotHeight
      });
      svg.appendChild(nowBand);
    }

    const barLayer = svgEl("g");
    const barGroups = [];
    const bucketHeights = new Array(bucketCount).fill(0);
    const requestPoints = [];
    const errorPoints = [];

    buckets.forEach(function (bucket, index) {
      const centerX = margins.left + band * (index + 0.5);
      const barGroup = svgEl("g", { class: "chart-bar" });
      barGroups.push(barGroup);
      barLayer.appendChild(barGroup);
      const cacheRead = Math.min(bucket.cacheRead, bucket.input);
      const uncached = Math.max(0, bucket.input - cacheRead);
      const segments = [
        { class: "chart-bar-input", value: uncached },
        { class: "chart-bar-cache", value: cacheRead },
        { class: "chart-bar-output", value: bucket.output }
      ];
      let cursorY = margins.top + plotHeight;

      if (tokenMax > 0) {
        segments.forEach(function (segment) {
          if (segment.value <= 0) return;
          const segmentHeight = (segment.value / tokenMax) * plotHeight;
          const y = cursorY - segmentHeight;
          const rect = svgEl("rect", {
            class: "chart-bar-seg " + segment.class,
            x: centerX - barWidth / 2,
            y,
            width: barWidth,
            height: Math.max(0.6, segmentHeight)
          });
          barGroup.appendChild(rect);
          cursorY = y;
          bucketHeights[index] += segmentHeight;
        });
      }

      if (requestsMax > 0 && bucket.requests > 0) {
        const requestY =
          margins.top + plotHeight - (bucket.requests / requestsMax) * plotHeight;
        requestPoints.push([centerX, requestY]);
        if (bucket.errors > 0) {
          errorPoints.push({
            x: centerX,
            y: requestY,
            count: bucket.errors
          });
        }
      }
    });
    svg.appendChild(barLayer);

    if (requestsMax > 0 && requestPoints.length > 0) {
      const points = requestPoints.map(function (point) {
        return point[0] + "," + point[1];
      }).join(" ");
      svg.appendChild(
        svgEl("polyline", {
          class: "chart-request-line",
          points
        })
      );
      requestPoints.forEach(function (point) {
        svg.appendChild(
          svgEl("circle", {
            class: "chart-request-dot",
            cx: point[0],
            cy: point[1],
            r: 1.8
          })
        );
      });
      errorPoints.forEach(function (point) {
        const dot = svgEl("circle", {
          class: "chart-error-dot",
          cx: point.x,
          cy: point.y,
          r: 3.2
        });
        svg.appendChild(dot);
      });
    }

    /* X axis labels */
    const labelEvery = width >= 1000 ? 2 : width >= 650 ? 3 : 6;
    const lastTickLimit = margins.left + plotWidth + 9;
    let lastLabelX = -Infinity;
    buckets.forEach(function (bucket, index) {
      const shouldLabel = index % labelEvery === 0 || index === buckets.length - 1;
      if (!shouldLabel) return;
      const x = margins.left + band * (index + 0.5);
      if (index === buckets.length - 1 && x - lastLabelX < 26) return;
      const label = svgEl("text", {
        class: "chart-tick",
        x: Math.min(x, lastTickLimit),
        y: height - 11,
        "text-anchor": "middle"
      });
      label.textContent = formatTime(bucket.start);
      svg.appendChild(label);
      lastLabelX = x;
    });

    if (buckets.length > 0) {
      const nowTick = svgEl("rect", {
        class: "chart-now-tick",
        x: margins.left + band * (bucketCount - 1) + 2,
        y: margins.top + plotHeight + 3,
        width: Math.max(1, band - 4),
        height: 2
      });
      svg.appendChild(nowTick);
    }

    /* Transparent, keyboard-focusable hit areas */
    buckets.forEach(function (bucket, index) {
      const group = svgEl("g", {
        class: "chart-hit",
        tabindex: "0",
        role: "img",
        "aria-label":
          formatHourRange(bucket.start) +
          "。输入 " +
          formatNumber(bucket.input) +
          " Token，缓存读取 " +
          formatNumber(bucket.cacheRead) +
          " Token，输出 " +
          formatNumber(bucket.output) +
          " Token，请求 " +
          formatNumber(bucket.requests) +
          " 次，错误 " +
          formatNumber(bucket.errors) +
          " 次。"
      });
      group.setAttribute("data-index", String(index));
      const hit = svgEl("rect", {
        class: "chart-hit-area",
        x: margins.left + band * index,
        y: margins.top,
        width: Math.max(1, band),
        height: plotHeight + 8
      });
      group.appendChild(hit);
      svg.appendChild(group);
    });

    state.chart.geometry = {
      width,
      height,
      left: margins.left,
      top: margins.top,
      plotWidth,
      plotHeight,
      bucketCount,
      band,
      tokenMax
    };
    state.chart.svg = svg;
    refs.chartStage.appendChild(svg);

    /* Tide motion: first paint sweeps in right-to-left, later refreshes morph
       each bar from its previous height. Both play only once the chart is
       actually on screen, and are skipped entirely for reduced motion. */
    const previousHeights = state.chart.lastHeights;
    const entrance = !previousHeights;
    const canAnimate =
      !prefersReducedMotion() && barGroups.length > 0
      && typeof barGroups[0].animate === "function";

    if (canAnimate) {
      const step = Math.max(12, Math.round(600 / Math.max(1, bucketCount)));
      const playTide = function () {
        barGroups.forEach(function (group, index) {
          const height = bucketHeights[index];
          if (entrance) {
            if (height <= 0) return;
            // The oldest hour leads; each bar to its right joins one step
            // later, so the wave sweeps left-to-right. `fill: backwards`
            // keeps later bars hidden until their turn.
            group.animate(
              [
                { opacity: "0.2", transform: "scaleY(0.04)" },
                { opacity: "1", transform: "scaleY(1)" }
              ],
              {
                duration: 520,
                delay: index * step,
                easing: MOTION_EASING,
                fill: "backwards"
              }
            );
            return;
          }

          const previous = previousHeights ? previousHeights[index] : null;
          if (previous === null || previous === height) return;
          if (height <= 0) {
            if (previous > 0) {
              group.animate(
                [{ transform: "scaleY(1)" }, { transform: "scaleY(0.02)", opacity: "0.4" }],
                { duration: 240, easing: "ease-in", fill: "forwards" }
              );
            }
            return;
          }
          if (previous <= 0) {
            group.animate(
              [{ opacity: "0.3", transform: "scaleY(0.04)" }, { opacity: "1", transform: "scaleY(1)" }],
              { duration: 430, easing: MOTION_EASING }
            );
            return;
          }
          group.animate(
            [{ transform: "scaleY(" + (previous / height).toFixed(4) + ")" }, { transform: "scaleY(1)" }],
            { duration: 430, easing: MOTION_EASING }
          );
        });

        if (entrance) {
          // The request line rides in once the wave has mostly passed.
          const riders = svg.querySelectorAll(
            ".chart-request-line, .chart-request-dot, .chart-error-dot"
          );
          const riderDelay = Math.round(((bucketCount - 1) * step) / 2);
          Array.prototype.forEach.call(riders, function (rider) {
            rider.animate(
              [{ opacity: "0" }, { opacity: "1" }],
              { duration: 420, delay: riderDelay, fill: "backwards" }
            );
          });
        }
      };

      if (entrance) {
        // Hold the bars in their pre-wave state until the chart is on screen.
        barGroups.forEach(function (group) {
          if (bucketHeights[barGroups.indexOf(group)] > 0) {
            group.classList.add("is-wave-pending");
          }
        });
        whenSeen(svg, function () {
          barGroups.forEach(function (group) {
            group.classList.remove("is-wave-pending");
          });
          playTide();
        });
      } else {
        whenSeen(svg, playTide);
      }
    }

    state.chart.lastHeights = hasData ? bucketHeights : null;

    const tooltip = el("div", "chart-tooltip");
    tooltip.hidden = true;
    tooltip.setAttribute("aria-hidden", "true");
    refs.chartStage.appendChild(tooltip);
    state.chart.tooltip = tooltip;

    if (!hasData) {
      const empty = el("div", "chart-empty");
      empty.appendChild(el("strong", null, "这片水域还很安静"));
      empty.appendChild(
        el(
          "p",
          null,
          "过去 24 小时没有调用。代理已就绪，首笔请求之后这里会开始形成节律。"
        )
      );
      refs.chartStage.appendChild(empty);
    }

    if (Number.isInteger(focusedIndex) && focusedIndex >= 0 && focusedIndex < buckets.length) {
      const nextHit = refs.chartStage.querySelector(
        '.chart-hit[data-index="' + focusedIndex + '"]'
      );
      if (nextHit) {
        nextHit.focus({ preventScroll: true });
        showChartTooltip(focusedIndex);
      }
    }
  }

  function formatAxis(value) {
    const numeric = Number(value) || 0;
    if (numeric >= 1000) return formatCompact(numeric);
    if (numeric >= 10) return String(Math.round(numeric));
    if (numeric >= 1) return trimDecimal(numeric.toFixed(1));
    return "0";
  }

  function niceCeil(value) {
    if (!Number.isFinite(value) || value <= 0) return 0;
    const exponent = Math.floor(Math.log10(value));
    const power = Math.pow(10, exponent);
    const fraction = value / power;
    let nice;
    if (fraction <= 1) nice = 1;
    else if (fraction <= 2) nice = 2;
    else if (fraction <= 2.5) nice = 2.5;
    else if (fraction <= 5) nice = 5;
    else nice = 10;
    return nice * power;
  }

  function showChartTooltip(index) {
    const bucket = state.chart.buckets[index];
    const tooltip = state.chart.tooltip;
    if (!bucket || !tooltip) return;

    clear(tooltip);
    const head = el("div", "tooltip-head");
    head.appendChild(el("span", "tooltip-time", formatHourRange(bucket.start)));
    head.appendChild(
      el("span", "tooltip-total", formatNumber(bucket.input + bucket.output) + " Token")
    );
    const grid = el("div", "tooltip-grid");

    const cacheRead = Math.min(bucket.cacheRead, bucket.input);
    const uncached = Math.max(0, bucket.input - cacheRead);
    grid.appendChild(
      tooltipRow("输入（缓存外）", formatNumber(uncached), "is-input")
    );
    grid.appendChild(
      tooltipRow("缓存读取", formatNumber(bucket.cacheRead), "is-cache")
    );
    grid.appendChild(
      tooltipRow("输出", formatNumber(bucket.output), "is-output")
    );
    grid.appendChild(el("div", "tooltip-divider"));
    grid.appendChild(tooltipRow("请求", formatNumber(bucket.requests) + " 次", null));
    grid.appendChild(
      tooltipRow("错误", formatNumber(bucket.errors) + " 次", "is-error")
    );

    appendAll(tooltip, [head, grid]);
    tooltip.hidden = false;
    positionChartTooltip(index);
  }

  function tooltipRow(label, value, swatchClass) {
    const row = el("div", "tooltip-row");
    const dt = el("dt");
    if (swatchClass) {
      const swatch = el("i", "tooltip-swatch " + swatchClass);
      swatch.setAttribute("aria-hidden", "true");
      dt.appendChild(swatch);
    }
    dt.appendChild(document.createTextNode(label));
    row.appendChild(dt);
    row.appendChild(el("dd", null, value));
    return row;
  }

  function positionChartTooltip(index) {
    const geometry = state.chart.geometry;
    const svg = state.chart.svg;
    const tooltip = state.chart.tooltip;
    const bucket = state.chart.buckets[index];
    if (!geometry || !svg || !tooltip || !bucket) return;

    const svgRect = svg.getBoundingClientRect();
    const stageRect = refs.chartStage.getBoundingClientRect();
    const ratioX = (geometry.left + geometry.band * (index + 0.5)) / geometry.width;
    const tokenHeight =
      geometry.tokenMax > 0
        ? Math.min(1, (bucket.input + bucket.output) / geometry.tokenMax) * geometry.plotHeight
        : 0;
    const anchorY = geometry.top + geometry.plotHeight - tokenHeight;
    const rawLeft = svgRect.left - stageRect.left + ratioX * svgRect.width;
    const rawTop = svgRect.top - stageRect.top + (anchorY / geometry.height) * svgRect.height;

    const width = tooltip.offsetWidth || 222;
    const height = tooltip.offsetHeight || 190;
    const stageWidth = refs.chartStage.clientWidth;
    const stageHeight = refs.chartStage.clientHeight;
    const half = width / 2;
    const left = Math.min(Math.max(rawLeft, half + 6), Math.max(half + 6, stageWidth - half - 6));
    const below = rawTop - height - 18 < 2;
    let top;

    if (below) {
      tooltip.classList.add("is-below");
      top = Math.min(rawTop + 8, Math.max(0, stageHeight - height - 22));
    } else {
      tooltip.classList.remove("is-below");
      top = Math.max(rawTop - 6, height + 18);
    }

    tooltip.style.left = left + "px";
    tooltip.style.top = top + "px";
  }

  function hideChartTooltip() {
    if (state.chart.tooltip) {
      state.chart.tooltip.hidden = true;
      state.chart.tooltip.classList.remove("is-below");
    }
  }

  /* ========================================================================
     Client-side pagination
     ======================================================================== */

  function clampPage(page, totalPages) {
    const max = Math.max(1, Math.floor(totalPages) || 1);
    const parsed = Math.trunc(Number(page));
    if (!Number.isFinite(parsed)) return 1;
    return Math.min(Math.max(parsed, 1), max);
  }

  function pageCount(length) {
    return Math.max(1, Math.ceil(Math.max(0, length) / UI_PAGE_SIZE));
  }

  function pageSlice(items, page) {
    const start = (page - 1) * UI_PAGE_SIZE;
    return items.slice(start, start + UI_PAGE_SIZE);
  }

  function buildPaginator(config) {
    const nav = el("nav", "pager");
    nav.setAttribute("aria-label", config.label);
    nav.tabIndex = -1;

    const previous = el("button", "pager-step", "上一页");
    previous.type = "button";
    previous.disabled = config.page <= 1;
    previous.setAttribute("data-pager", "prev");

    const status = el(
      "span",
      "pager-status",
      "第 " + config.page + " / " + config.totalPages + " 页"
    );
    status.setAttribute("aria-live", "polite");
    status.setAttribute("aria-atomic", "true");

    const next = el("button", "pager-step", "下一页");
    next.type = "button";
    next.disabled = config.page >= config.totalPages;
    next.setAttribute("data-pager", "next");

    const form = el("form", "pager-jump");
    form.noValidate = true;
    const inputId = config.idPrefix + "-page-input";
    const label = el("label", "pager-jump-label", "跳转到");
    label.htmlFor = inputId;
    const input = el("input", "pager-input");
    input.id = inputId;
    input.type = "number";
    input.min = "1";
    input.max = String(config.totalPages);
    input.step = "1";
    input.value = String(config.page);
    input.inputMode = "numeric";
    input.autocomplete = "off";
    input.setAttribute("data-pager", "jump");
    input.setAttribute("aria-label", "跳转到页码");
    const suffix = el("span", "pager-suffix", "页");
    const submit = el("button", "pager-go", "前往");
    submit.type = "submit";

    function submitPage() {
      const parsed = parseInt(input.value, 10);
      if (!Number.isFinite(parsed)) {
        input.value = String(config.page);
        input.focus();
        return;
      }
      const target = clampPage(parsed, config.totalPages);
      if (target === config.page) {
        input.value = String(config.page);
        input.select();
        return;
      }
      config.onChange(target, "jump");
    }

    previous.addEventListener("click", function () {
      if (config.page > 1) config.onChange(config.page - 1, "prev");
    });
    next.addEventListener("click", function () {
      if (config.page < config.totalPages) config.onChange(config.page + 1, "next");
    });
    form.addEventListener("submit", function (event) {
      event.preventDefault();
      submitPage();
    });
    input.addEventListener("keydown", function (event) {
      if (event.key !== "Enter") return;
      event.preventDefault();
      submitPage();
    });

    appendAll(form, [label, input, suffix, submit]);
    appendAll(nav, [previous, status, next, form]);
    return nav;
  }

  function renderPagination(container, config) {
    if (!container) return;
    clear(container);
    if (!config || config.totalPages <= 1) {
      container.hidden = true;
      return;
    }
    container.hidden = false;
    container.appendChild(buildPaginator(config));
  }

  function restorePagerFocus(container, source) {
    if (!container || container.hidden || !source) return;
    let target = null;
    if (source === "prev" || source === "next") {
      target = container.querySelector('[data-pager="' + source + '"]');
      if (!target || target.disabled) target = container.querySelector(".pager");
    } else if (source === "jump") {
      target = container.querySelector(".pager-go") || container.querySelector(".pager");
    }
    if (!target) return;
    // Never focus the numeric input here: on mobile it re-opens the IME after
    // every page button press. The pager itself is a programmatic fallback.
    try {
      target.focus({ preventScroll: true });
    } catch (error) {
      target.focus();
    }
  }

  function revealPaginationPanel(panel) {
    if (!panel) return;
    const rect = panel.getBoundingClientRect();
    if (rect.top >= 0 && rect.top < window.innerHeight * 0.55) return;
    const reduceMotion =
      window.matchMedia &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    panel.scrollIntoView({
      behavior: reduceMotion ? "auto" : "smooth",
      block: "start"
    });
  }

  /* ========================================================================
     Providers and models
     ======================================================================== */

  function renderProviders(providers) {
    if (!refs.providersBody) return;
    refs.providersBody.setAttribute("aria-busy", "false");
    clear(refs.providersBody);
    setText(refs.providersCount, providers.length ? providers.length + " 家" : "0 家");

    if (!providers.length) {
      state.providerPage = 1;
      renderPagination(refs.providersPagination, null);
      refs.providersBody.appendChild(
        emptyState("暂无提供商数据", "过去 24 小时还没有记录到调用来源。")
      );
      return;
    }

    const totalPages = pageCount(providers.length);
    state.providerPage = clampPage(state.providerPage, totalPages);
    const start = (state.providerPage - 1) * UI_PAGE_SIZE;
    const visible = pageSlice(providers, state.providerPage);
    const total = providers.reduce(function (sum, provider) {
      return sum + provider.total;
    }, 0);
    const list = el("ol", "provider-list");
    visible.forEach(function (provider, index) {
      const share =
        provider.share !== null
          ? provider.share
          : total > 0
            ? provider.total / total
            : 0;
      const row = el("li", "provider-row");
      const line = el("div", "provider-line");
      line.appendChild(
        el("span", "provider-rank", String(start + index + 1).padStart(2, "0"))
      );
      const name = el("span", "provider-name", provider.name);
      name.title = provider.name;
      line.appendChild(name);
      line.appendChild(el("span", "provider-share", formatPercent(share)));
      const track = el("div", "provider-track");
      track.setAttribute("aria-hidden", "true");
      const fill = el("span", "provider-fill");
      fill.style.width = Math.min(100, Math.max(provider.total > 0 ? 0.8 : 0, share * 100)) + "%";
      track.appendChild(fill);
      const meta = el("div", "provider-meta");
      meta.appendChild(el("span", null, formatNumber(provider.requests) + " 次请求"));
      const tokenText = el("span", null, formatCompact(provider.total) + " Token");
      tokenText.title = formatNumber(provider.total) + " Token（精确值）";
      meta.appendChild(tokenText);
      appendAll(row, [line, track, meta]);
      list.appendChild(row);
    });
    for (let index = visible.length; index < UI_PAGE_SIZE; index += 1) {
      const placeholder = el("li", "provider-row is-placeholder");
      placeholder.setAttribute("aria-hidden", "true");
      list.appendChild(placeholder);
    }
    refs.providersBody.appendChild(list);
    renderPagination(refs.providersPagination, {
      idPrefix: "providers",
      label: "提供商分布分页",
      page: state.providerPage,
      totalPages,
      onChange: setProviderPage
    });
  }

  function setProviderPage(nextPage, source) {
    const providers = state.overview ? state.overview.providers : [];
    const totalPages = pageCount(providers.length);
    const page = clampPage(nextPage, totalPages);
    if (page === state.providerPage) return;
    state.providerPage = page;
    renderProviders(providers);
    restorePagerFocus(refs.providersPagination, source);
    revealPaginationPanel(refs.providersBody.closest(".panel"));
  }

  function renderModels(models) {
    if (!refs.modelsBody) return;
    refs.modelsBody.setAttribute("aria-busy", "false");
    clear(refs.modelsBody);
    setText(refs.modelsCount, models.length ? models.length + " 个" : "0 个");

    if (!models.length) {
      state.modelPage = 1;
      renderPagination(refs.modelsPagination, null);
      refs.modelsBody.appendChild(
        emptyState("暂无模型数据", "模型名称会在上游返回后自动归档。")
      );
      return;
    }

    const totalPages = pageCount(models.length);
    state.modelPage = clampPage(state.modelPage, totalPages);
    const start = (state.modelPage - 1) * UI_PAGE_SIZE;
    const visible = pageSlice(models, state.modelPage);
    const head = el("div", "models-head-row");
    appendAll(head, [
      el("span", null, "序"),
      el("span", null, "模型"),
      el("span", null, "Token"),
      el("span", null, "请求")
    ]);
    const list = el("div");
    list.appendChild(head);

    visible.forEach(function (model, index) {
      const row = el("div", "model-row");
      const rank = el("span", "model-rank", String(start + index + 1).padStart(2, "0"));
      const main = el("div", "model-main");
      const name = el("span", "model-name", model.name);
      name.title = model.name;
      main.appendChild(name);
      const provider = el("span", "model-provider", model.provider);
      provider.title = model.provider;
      main.appendChild(provider);
      const tokens = el("span", "model-tokens", formatCompact(model.total));
      tokens.title = formatNumber(model.total) + " Token（精确值）";
      const requests = el("span", "model-requests", formatNumber(model.requests) + " 次");
      requests.title = "请求 " + formatNumber(model.requests) + " 次";
      appendAll(row, [rank, main, tokens, requests]);
      list.appendChild(row);
    });
    for (let index = visible.length; index < UI_PAGE_SIZE; index += 1) {
      const placeholder = el("div", "model-row is-placeholder");
      placeholder.setAttribute("aria-hidden", "true");
      list.appendChild(placeholder);
    }
    head.setAttribute("aria-hidden", "true");

    refs.modelsBody.appendChild(list);
    renderPagination(refs.modelsPagination, {
      idPrefix: "models",
      label: "热门模型分页",
      page: state.modelPage,
      totalPages,
      onChange: setModelPage
    });
  }

  function setModelPage(nextPage, source) {
    const models = state.overview ? state.overview.models : [];
    const totalPages = pageCount(models.length);
    const page = clampPage(nextPage, totalPages);
    if (page === state.modelPage) return;
    state.modelPage = page;
    renderModels(models);
    restorePagerFocus(refs.modelsPagination, source);
    revealPaginationPanel(refs.modelsBody.closest(".panel"));
  }

  /* ========================================================================
     Requests
     ======================================================================== */

  function renderRequestsSkeleton() {
    showRequestsTable();
    clear(refs.requestsBody);
    for (let index = 0; index < 5; index += 1) {
      const row = el("tr", "table-skeleton-row");
      const cell = el("td");
      cell.setAttribute("colspan", "11");
      cell.appendChild(el("span", "skeleton skeleton-table-line"));
      row.appendChild(cell);
      refs.requestsBody.appendChild(row);
    }
    refs.requestsShell.setAttribute("aria-busy", "true");
    setText(refs.requestsSummary, "正在读取请求明细…");
    renderPagination(refs.requestsPagination, null);
  }

  function showRequestsTable() {
    if (refs.requestsTable) refs.requestsTable.hidden = false;
    if (refs.requestsState) {
      refs.requestsState.hidden = true;
      clear(refs.requestsState);
    }
  }

  function renderRequests() {
    const requests = state.requests;
    showRequestsTable();
    clear(refs.requestsBody);

    if (!requests.items.length) {
      renderRequestsEmpty();
      return;
    }

    const totalPages = pageCount(requests.items.length);
    requests.page = clampPage(requests.page, totalPages);
    const fragment = document.createDocumentFragment();
    const visible = pageSlice(requests.items, requests.page);
    visible.forEach(function (item) {
      fragment.appendChild(buildRequestRow(item));
    });
    for (let index = visible.length; index < UI_PAGE_SIZE; index += 1) {
      const placeholder = el("tr", "is-placeholder");
      placeholder.setAttribute("aria-hidden", "true");
      const cell = el("td");
      cell.setAttribute("colspan", "10");
      placeholder.appendChild(cell);
      fragment.appendChild(placeholder);
    }
    refs.requestsBody.appendChild(fragment);
    refs.requestsShell.setAttribute("aria-busy", "false");

    setText(
      refs.requestsSummary,
      "共 " + formatNumber(requests.total) + " 条记录"
    );
    renderPagination(refs.requestsPagination, {
      idPrefix: "requests",
      label: "请求日志分页",
      page: requests.page,
      totalPages,
      onChange: setRequestPage
    });
  }

  function setRequestPage(nextPage, source) {
    const requests = state.requests;
    const totalPages = pageCount(requests.items.length);
    const page = clampPage(nextPage, totalPages);
    if (page === requests.page) return;
    requests.page = page;
    renderRequests();
    restorePagerFocus(refs.requestsPagination, source);
    revealPaginationPanel(refs.requestsShell.closest(".panel"));
  }

  function buildRequestRow(item) {
    const row = el("tr");

    const timeCell = el("td", "cell-time");
    timeCell.setAttribute("data-label", "时间");
    const time = el("span", "time-main", formatTime(item.ts));
    time.title = formatFullDateTime(item.ts);
    timeCell.appendChild(time);
    timeCell.appendChild(el("span", "time-sub", formatMonthDay(item.ts)));

    const providerCell = el("td", "cell-provider provider-cell");
    providerCell.setAttribute("data-label", "提供商 / 模型");
    const providerTag = el("span", "provider-tag", item.provider);
    providerTag.title = item.provider;
    const model = el("span", "model-line", item.model);
    model.title = item.model;
    appendAll(providerCell, [providerTag, model]);

    const endpointCell = el("td", "cell-endpoint endpoint-cell");
    endpointCell.setAttribute("data-label", "端点");
    const endpointLine = el("div", "endpoint-line");
    endpointLine.appendChild(el("span", "method-chip", item.method));
    const path = el("span", "endpoint-path", item.path);
    path.title = item.path;
    endpointLine.appendChild(path);
    if (item.stream) endpointLine.appendChild(el("span", "stream-chip", "流式"));
    const host = el("span", "endpoint-host", item.host);
    host.title = item.host + item.path;
    appendAll(endpointCell, [endpointLine, host]);

    const inputCell = tokenCell("cell-input", "输入（含缓存）", item.input);
    inputCell.title =
      "输入 " +
      formatNumber(item.input) +
      " Token，包含缓存命中部分；缓存列是其中子集，总计不重复累加。";
    inputCell.setAttribute("aria-describedby", "input-column-help");

    const cacheCell = tokenCell("cell-cache", "缓存", item.cacheRead);
    cacheCell.title =
      "缓存命中 " +
      formatNumber(item.cacheRead) +
      " Token（输入的子集，不重复累加）";
    if (item.cacheRead === 0) cacheCell.classList.add("is-zero");
    const outputCell = tokenCell("cell-output", "输出", item.output);
    const totalCell = tokenCell("cell-total", "总计", item.total);
    totalCell.classList.add("cell-total");

    const hasError = item.status >= 400 || Boolean(item.error);
    row.classList.add(hasError ? "is-error" : "is-success");

    const latencyCell = el("td", "cell-latency cell-number");
    latencyCell.setAttribute("data-label", "响应时间");
    latencyCell.setAttribute("headers", "column-response");
    latencyCell.textContent = formatLatency(item.latencyMs);
    if (item.latencyMs !== null) {
      latencyCell.title =
        "响应时间 " + formatNumber(item.latencyMs) + " 毫秒" +
        (item.ttfbMs !== null ? "，首字节 " + formatNumber(item.ttfbMs) + " 毫秒" : "") +
        "，HTTP " + (item.status || "未知");
    }

    const tpsCell = el("td", "cell-tps cell-number");
    tpsCell.setAttribute("data-label", "TPS");
    const tps = formatTps(item.output, item.latencyMs, item.ttfbMs, item.stream);
    tpsCell.textContent = tps;
    const latencyNumber = Number(item.latencyMs);
    const decoded = tpsDenominatorMs(item.latencyMs, item.ttfbMs, item.stream) !== latencyNumber;
    if (tps === "—") {
      tpsCell.classList.add("is-zero");
      tpsCell.title = "无可用输出 Token 或总用时，无法计算 TPS";
    } else if (decoded) {
      tpsCell.title =
        "TPS = 输出 " + formatNumber(item.output) +
        " Token ÷ (响应 " + formatNumber(item.latencyMs) +
        " 毫秒 − 首字 " + formatNumber(item.ttfbMs) + " 毫秒) × 1000 = " + tps + " Token/s";
    } else {
      tpsCell.title =
        "TPS = 输出 " + formatNumber(item.output) +
        " Token ÷ 响应时间 " + formatNumber(item.latencyMs) +
        " 毫秒 × 1000 = " + tps + " Token/s（按总用时）";
    }

    const ttftCell = el("td", "cell-ttft");
    ttftCell.setAttribute("data-label", "首字");
    ttftCell.setAttribute("headers", "column-ttft");
    // 只有成功响应的流式请求才有独立的首字语义；非流式的首字节就是完整
    // 响应，报错（4xx/5xx/中断）的首字也不反映模型表现——都标注不适用。
    if (item.stream && item.ttfbMs !== null && !hasError) {
      ttftCell.appendChild(buildTtftBadge(item.ttfbMs));
    } else {
      const badge = el("span", "status-badge ttft-badge is-na");
      const dot = el("i", "status-dot");
      dot.setAttribute("aria-hidden", "true");
      badge.appendChild(dot);
      badge.appendChild(document.createTextNode("不适用"));
      badge.title = hasError
        ? "报错响应（HTTP " + (item.status > 0 ? item.status : "未知") + "）不适用首字统计"
        : "非流式响应没有独立的首字延迟（首字节 ≈ 完整响应 ≈ 总用时）";
      ttftCell.appendChild(badge);
    }

    const statusCell = el("td", "cell-status");
    statusCell.setAttribute("data-label", "HTTP");
    statusCell.appendChild(buildStatusCluster(item));

    appendAll(row, [
      timeCell,
      providerCell,
      endpointCell,
      inputCell,
      cacheCell,
      outputCell,
      totalCell,
      tpsCell,
      latencyCell,
      ttftCell,
      statusCell
    ]);
    return row;
  }

  // TTFT 徽章与 HTTP 状态徽章同构（圆点 + 数值），按耗时分级着色：
  // 10s 内绿色，10–30s 黄色，30s 以上红色。
  function buildTtftBadge(ttfbMs) {
    const level = ttfbMs < 10_000 ? "is-fast" : ttfbMs < 30_000 ? "is-mid" : "is-slow";
    const badge = el("span", "status-badge ttft-badge " + level);
    const dot = el("i", "status-dot");
    dot.setAttribute("aria-hidden", "true");
    badge.appendChild(dot);
    badge.appendChild(document.createTextNode("首字 " + formatLatency(ttfbMs)));
    badge.title = "TTFT " + formatNumber(ttfbMs) + " 毫秒";
    return badge;
  }

  function tokenCell(className, label, value) {
    const cell = el("td", "cell-number " + className);
    cell.setAttribute("data-label", label);
    cell.textContent = formatNumber(value);
    cell.title = formatNumber(value) + " Token（精确值）";
    return cell;
  }

  function buildStatusCluster(item) {
    const badge = el("span", "status-badge" + (item.status >= 400 ? " is-error" : ""));
    const dot = el("i", "status-dot");
    dot.setAttribute("aria-hidden", "true");
    badge.title =
      "HTTP " + (item.status > 0 ? item.status : "未知") +
      (item.error ? " · " + item.error : "");
    badge.appendChild(dot);
    badge.appendChild(document.createTextNode(item.status > 0 ? String(item.status) : "—"));
    const cluster = el("span", "status-cluster");
    cluster.appendChild(badge);

    // A missing usage block is informational, never an HTTP failure: it must not
    // read like a 4xx/5xx. Status stays the single source of truth for success.
    if (item.usageNote) {
      const warning = el("button", "usage-warning");
      warning.type = "button";
      warning.setAttribute("data-note", item.usageNote);
      warning.setAttribute("aria-label", "用量识别提示：" + item.usageNote);
      warning.title = item.usageNote;
      cluster.appendChild(warning);
    }

    return cluster;
  }

  function renderRequestsEmpty() {
    const filtered = Boolean(state.requests.q) || state.requests.status !== "all";
    if (refs.requestsTable) refs.requestsTable.hidden = true;
    if (!refs.requestsState) return;
    refs.requestsState.hidden = false;
    clear(refs.requestsState);

    const wrapper = el("div", "empty-state");
    wrapper.appendChild(stateMark("∅"));
    wrapper.appendChild(
      el("h3", null, filtered ? "没有匹配的请求" : "24 小时内还没有请求")
    );
    wrapper.appendChild(
      el(
        "p",
        null,
        filtered
          ? "换一个关键词，或把状态筛选切回全部试试。"
          : "当代理收到第一笔调用，请求元数据会在这里出现。提示词与密钥从不落盘。"
      )
    );
    if (filtered) {
      const reset = el("button", "state-reset", "清除筛选");
      reset.type = "button";
      reset.addEventListener("click", resetRequestFilters);
      wrapper.appendChild(reset);
    }
    refs.requestsState.appendChild(wrapper);
    refs.requestsShell.setAttribute("aria-busy", "false");
    state.requests.page = 1;
    setText(refs.requestsSummary, filtered ? "共 0 条匹配记录" : "共 0 条记录");
    renderPagination(refs.requestsPagination, null);
  }

  function renderRequestsError() {
    if (refs.requestsTable) refs.requestsTable.hidden = true;
    if (!refs.requestsState) return;
    refs.requestsState.hidden = false;
    clear(refs.requestsState);
    const wrapper = el("div", "error-state");
    wrapper.appendChild(stateMark("!"));
    wrapper.appendChild(el("h3", null, "请求明细暂时读不到"));
    wrapper.appendChild(
      el("p", null, "无法连接 TokenFlow API。请确认服务正在运行，然后重试。")
    );
    const retry = el("button", "button", "重新连接");
    retry.type = "button";
    retry.addEventListener("click", function () {
      refreshAll({ manual: true });
    });
    wrapper.appendChild(retry);
    refs.requestsState.appendChild(wrapper);
    refs.requestsShell.setAttribute("aria-busy", "false");
    setText(refs.requestsSummary, "请求明细读取失败");
    renderPagination(refs.requestsPagination, null);
  }

  function resetRequestFilters() {
    refs.searchInput.value = "";
    state.requests.q = "";
    state.requests.status = "all";
    state.requests.page = 1;
    syncStatusButtons();
    loadRequests({ reset: true });
  }

  /* ========================================================================
     Error states for the overview
     ======================================================================== */

  function renderOverviewError() {
    refs.overviewGrid.setAttribute("aria-busy", "false");
    clear(refs.overviewGrid);
    const error = el("div", "panel error-state overview-error-card");
    error.appendChild(stateMark("!"));
    error.appendChild(el("h3", null, "现在读不到用量"));
    error.appendChild(
      el("p", null, "无法连接 TokenFlow API。请确认服务正在运行，并检查代理入口是否可用。")
    );
    const retry = el("button", "button", "重新连接");
    retry.type = "button";
    retry.addEventListener("click", function () {
      refreshAll({ manual: true });
    });
    error.appendChild(retry);
    refs.overviewGrid.appendChild(error);

    if (refs.cumulativeStrip && refs.cumulativeItems) {
      refs.cumulativeStrip.setAttribute("aria-busy", "false");
      refs.cumulativeItems.removeAttribute("aria-hidden");
      clear(refs.cumulativeItems);
      ["累计 Token", "累计请求", "累计缓存占比", "页面访问"].forEach(function (label) {
        const item = el("div", "cumulative-item");
        item.appendChild(el("span", "cumulative-label", label));
        item.appendChild(el("span", "cumulative-value", "—"));
        item.appendChild(el("span", "cumulative-sub", "数据暂不可用"));
        refs.cumulativeItems.appendChild(item);
      });
    }

    if (refs.windowRange) {
      refs.windowRange.textContent = "数据窗口暂不可用";
      refs.windowRange.removeAttribute("title");
    }

    renderChartError();
    renderProvidersError();
    renderModelsError();
    renderFooter();
  }

  function renderChartError() {
    if (!refs.chartStage) return;
    hideChartTooltip();
    clear(refs.chartStage);
    refs.chartStage.setAttribute("aria-busy", "false");
    const error = el("div", "error-state");
    error.appendChild(stateMark("!"));
    error.appendChild(el("h3", null, "曲线暂时缺席"));
    error.appendChild(el("p", null, "概览数据恢复后，24 小时的流量会立即回到这里。"));
    refs.chartStage.appendChild(error);
    state.chart.buckets = [];
    state.chart.geometry = null;
    state.chart.svg = null;
    state.chart.tooltip = null;
    state.chart.lastHeights = null;
  }

  function renderProvidersError() {
    if (!refs.providersBody) return;
    clear(refs.providersBody);
    refs.providersBody.setAttribute("aria-busy", "false");
    setText(refs.providersCount, "—");
    renderPagination(refs.providersPagination, null);
    refs.providersBody.appendChild(
      emptyState("来源数据暂不可用", "恢复连接后会自动重新计算占比。")
    );
  }

  function renderModelsError() {
    if (!refs.modelsBody) return;
    clear(refs.modelsBody);
    refs.modelsBody.setAttribute("aria-busy", "false");
    setText(refs.modelsCount, "—");
    renderPagination(refs.modelsPagination, null);
    refs.modelsBody.appendChild(
      emptyState("模型数据暂不可用", "恢复连接后会自动重新计算排名。")
    );
  }

  function stateMark(glyph) {
    const mark = el("span", "state-mark", glyph);
    mark.setAttribute("aria-hidden", "true");
    return mark;
  }

  function emptyState(title, message) {
    const wrapper = el("div", "empty-state");
    wrapper.appendChild(stateMark("∅"));
    wrapper.appendChild(el("h3", null, title));
    wrapper.appendChild(el("p", null, message));
    return wrapper;
  }

  /* ========================================================================
     Refresh and polling
     ======================================================================== */

  async function refreshAll(options) {
    const opts = options || {};
    if (state.refreshing) return;
    state.refreshing = true;
    setRefreshBusy(true);

    const jobs = [
      loadOverview({ silent: Boolean(state.overview) }),
      loadHealth()
    ];
    if (state.requests.loaded) {
      jobs.push(loadRequests({ reset: true, silent: true }));
    } else {
      jobs.push(loadRequests({ reset: true }));
    }

    const results = await Promise.allSettled(jobs);
    state.refreshing = false;
    setRefreshBusy(false);

    const overviewResult = results[0] && results[0].status === "fulfilled" && results[0].value;
    if (opts.manual) {
      if (overviewResult) {
        showToast("数据已刷新");
      } else if (!state.overview) {
        showToast("仍未连接上，请检查 TokenFlow 服务");
      } else {
        showToast("刷新未完成，正在显示上次同步的数据");
      }
    }
    schedulePoll(POLL_MS);
  }

  function schedulePoll(delay) {
    if (isSseConnected()) return;
    window.clearTimeout(state.pollTimer);
    state.pollTimer = null;
    if (document.hidden) return;

    state.pollTimer = window.setTimeout(function () {
      pollTick();
    }, delay === undefined ? POLL_MS : delay);
  }

  function stopPoll() {
    window.clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }

  async function pollTick() {
    state.pollTimer = null;
    if (document.hidden || isSseConnected()) return;
    if (state.refreshing) {
      schedulePoll(POLL_MS);
      return;
    }

    const jobs = [loadOverview({ silent: true })];
    if (shouldRefreshRequests()) {
      jobs.push(loadRequests({ reset: true, silent: true, incremental: true }));
    }
    await Promise.allSettled(jobs);
    if (!document.hidden && !isSseConnected()) schedulePoll(POLL_MS);
  }

  function isSseConnected() {
    return Boolean(
      state.events.source &&
      state.events.source.readyState === EventSource.OPEN
    );
  }

  function connectEvents() {
    if (typeof window.EventSource !== "function") {
      schedulePoll(POLL_MS);
      return;
    }
    if (state.events.source) return;

    const source = new EventSource("/api/events");
    state.events.source = source;

    source.addEventListener("open", function () {
      state.events.connected = true;
      state.events.reconnectDelay = SSE_RECONNECT_MIN;
      stopPoll();
    });

    source.addEventListener("update", handleLiveEvent);

    source.addEventListener("error", function () {
      state.events.connected = false;
      setLiveStatus("error", "SSE 重连中", "暂时使用轮询兜底");
      schedulePoll(Math.max(SSE_RECONNECT_MIN, state.events.reconnectDelay));
      state.events.reconnectDelay = Math.min(
        SSE_RECONNECT_MAX,
        state.events.reconnectDelay * 2
      );
    });
  }

  function handleLiveEvent(event) {
    let payload = null;
    try {
      payload = JSON.parse(event.data || "{}");
    } catch (error) {
      payload = null;
    }
    const kind = payload && payload.kind === "visit" ? "visit" : "usage";

    if (document.hidden) {
      if (kind === "visit") state.events.pendingVisit = true;
      else state.events.pendingUsage = true;
      return;
    }

    scheduleLiveRefresh(kind);
  }

  function scheduleLiveRefresh(kind) {
    if (kind === "visit") state.events.pendingVisit = true;
    else state.events.pendingUsage = true;

    window.clearTimeout(state.events.refreshTimer);
    state.events.refreshTimer = window.setTimeout(function () {
      flushLiveRefresh();
    }, LIVE_REFRESH_DEBOUNCE);
  }

  async function flushLiveRefresh() {
    state.events.refreshTimer = null;
    const usage = state.events.pendingUsage;
    const visit = state.events.pendingVisit;
    state.events.pendingUsage = false;
    state.events.pendingVisit = false;
    if (!usage && !visit) return;

    const jobs = [loadOverview({ silent: Boolean(state.overview) })];
    if (usage && shouldRefreshRequests()) {
      jobs.push(loadRequests({ reset: true, silent: true, incremental: true }));
    }

    await Promise.allSettled(jobs);
  }

  function shouldRefreshRequests() {
    const requests = state.requests;
    const active = document.activeElement;
    const interacting =
      active &&
      (active === refs.searchInput ||
        (refs.requestsPagination && refs.requestsPagination.contains(active)) ||
        (refs.requestsShell && refs.requestsShell.contains(active)));

    return Boolean(
      requests.loaded &&
      !requests.loading &&
      !interacting
    );
  }

  /* ========================================================================
     Event wiring and boot
     ======================================================================== */

  function syncStatusButtons() {
    if (!refs.statusFilter) return;
    refs.statusFilter.querySelectorAll("[data-status]").forEach(function (button) {
      const active = button.getAttribute("data-status") === state.requests.status;
      button.setAttribute("aria-pressed", active ? "true" : "false");
    });
  }

  function wireEvents() {
    if (refs.themeSwitch) {
      refs.themeSwitch.addEventListener("click", function (event) {
        const button = event.target.closest("[data-theme-value]");
        if (!button || !refs.themeSwitch.contains(button)) return;
        applyTheme(button.getAttribute("data-theme-value"), {
          persist: true,
          announce: true
        });
      });
    }

    if (refs.refreshButton) {
      refs.refreshButton.addEventListener("click", function () {
        refreshAll({ manual: true });
      });
    }

    if (refs.bannerRetry) {
      refs.bannerRetry.addEventListener("click", function () {
        refreshAll({ manual: true });
      });
    }

    if (refs.searchForm) {
      refs.searchForm.addEventListener("submit", function (event) {
        event.preventDefault();
        window.clearTimeout(state.requests.searchTimer);
        const nextQuery = refs.searchInput.value.trim();
        if (nextQuery === state.requests.q) return;
        state.requests.q = nextQuery;
        state.requests.page = 1;
        loadRequests({ reset: true });
      });
    }

    if (refs.searchInput) {
      refs.searchInput.addEventListener("input", function () {
        window.clearTimeout(state.requests.searchTimer);
        state.requests.searchTimer = window.setTimeout(function () {
          const nextQuery = refs.searchInput.value.trim();
          if (nextQuery === state.requests.q) return;
          state.requests.q = nextQuery;
          state.requests.page = 1;
          loadRequests({ reset: true });
        }, 320);
      });

      refs.searchInput.addEventListener("keydown", function (event) {
        if (event.key === "Escape" && refs.searchInput.value) {
          event.preventDefault();
          window.clearTimeout(state.requests.searchTimer);
          refs.searchInput.value = "";
          if (state.requests.q) {
            state.requests.q = "";
            state.requests.page = 1;
            loadRequests({ reset: true });
          }
        }
      });
    }

    if (refs.statusFilter) {
      refs.statusFilter.addEventListener("click", function (event) {
        const button = event.target.closest("[data-status]");
        if (!button) return;
        const status = button.getAttribute("data-status");
        if (status !== "all" && status !== "success" && status !== "error") return;
        if (status === state.requests.status) return;
        state.requests.status = status;
        state.requests.page = 1;
        syncStatusButtons();
        loadRequests({ reset: true });
      });
    }

    if (refs.requestsBody) {
      refs.requestsBody.addEventListener("click", function (event) {
        const warning = event.target.closest(".usage-warning");
        if (!warning) return;
        const note = warning.getAttribute("data-note");
        if (note) showToast("用量识别提示：" + note);
      });
    }

    document.addEventListener("keydown", function (event) {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const active = document.activeElement;
      const typing =
        active &&
        (active.tagName === "INPUT" ||
          active.tagName === "TEXTAREA" ||
          active.tagName === "SELECT" ||
          active.isContentEditable);
      if (event.key === "/" && !typing && refs.searchInput) {
        event.preventDefault();
        refs.searchInput.focus();
      }
    });

    function visibilityChanged() {
    if (document.hidden) {
      stopPoll();
      setLiveStatus("paused", "已暂停", "页面隐藏时暂停刷新");
      return;
    }
    if (!state.initialized) return;
    setLiveStatus("loading", "正在同步", "已恢复可见");
    if (isSseConnected()) {
      scheduleLiveRefresh("usage");
      return;
    }
    schedulePoll(150);
  }

  document.addEventListener("visibilitychange", visibilityChanged);

    window.addEventListener("resize", function () {
      window.clearTimeout(state.resizeTimer);
      state.resizeTimer = window.setTimeout(function () {
        if (state.overview) renderChart(state.overview.hourly);
      }, 160);
    });

    if (window.matchMedia) {
      const media = window.matchMedia("(prefers-color-scheme: dark)");
      if (media.addEventListener) {
        media.addEventListener("change", updateMetaThemeColor);
      } else if (media.addListener) {
        media.addListener(updateMetaThemeColor);
      }
    }

    if (refs.chartStage) {
      refs.chartStage.addEventListener("pointerover", function (event) {
        const hit = event.target.closest(".chart-hit");
        if (!hit || !refs.chartStage.contains(hit)) return;
        const index = Number(hit.getAttribute("data-index"));
        if (Number.isInteger(index)) showChartTooltip(index);
      });

      refs.chartStage.addEventListener("pointerout", function (event) {
        const hit = event.target.closest(".chart-hit");
        if (!hit) return;
        const related = event.relatedTarget;
        if (related && hit.contains(related)) return;
        hideChartTooltip();
      });

      refs.chartStage.addEventListener("pointerleave", hideChartTooltip);

      refs.chartStage.addEventListener("focusin", function (event) {
        const hit = event.target.closest(".chart-hit");
        if (!hit || !refs.chartStage.contains(hit)) return;
        const index = Number(hit.getAttribute("data-index"));
        if (Number.isInteger(index)) showChartTooltip(index);
      });

      refs.chartStage.addEventListener("focusout", function (event) {
        const hit = event.target.closest(".chart-hit");
        if (!hit) return;
        const next = event.relatedTarget;
        if (next && refs.chartStage.contains(next) && next.closest(".chart-hit")) return;
        hideChartTooltip();
      });

      refs.chartStage.addEventListener("click", function (event) {
        const hit = event.target.closest(".chart-hit");
        if (!hit) return;
        const index = Number(hit.getAttribute("data-index"));
        if (Number.isInteger(index)) showChartTooltip(index);
      });
    }

  }

  function cacheRefs() {
    refs.themeColorMeta = document.querySelector('meta[name="theme-color"]');
    refs.liveStatus = $("live-status");
    refs.liveLabel = $("live-label");
    refs.lastSync = $("last-sync");
    refs.refreshButton = $("refresh-btn");
    refs.themeSwitch = $("theme-switch");
    refs.connectionBanner = $("connection-banner");
    refs.bannerMessage = $("banner-message");
    refs.bannerRetry = $("banner-retry");
    refs.overviewGrid = $("overview-grid");
    refs.overviewStatus = $("overview-status");
    refs.windowRange = $("window-range");
    refs.mediaStrip = $("media-strip");
    refs.cumulativeStrip = $("cumulative-strip");
    refs.cumulativeItems = $("cumulative-items");
    refs.chartStage = $("chart-stage");
    refs.providersBody = $("providers-body");
    refs.providersCount = $("providers-count");
    refs.providersPagination = $("providers-pagination");
    refs.modelsBody = $("models-body");
    refs.modelsCount = $("models-count");
    refs.modelsPagination = $("models-pagination");
    refs.searchForm = $("search-form");
    refs.searchInput = $("request-search");
    refs.statusFilter = $("status-filter");
    refs.requestsTable = $("requests-table");
    refs.requestsBody = $("requests-body");
    refs.requestsShell = $("requests-shell");
    refs.requestsState = $("requests-state");
    refs.requestsSummary = $("requests-summary");
    refs.requestsPagination = $("requests-pagination");
    refs.footerVersion = $("footer-version");
    refs.footerRetention = $("footer-retention");
    refs.dbHealth = $("db-health");
    refs.footerUptime = $("footer-uptime");
    refs.toast = $("toast");
  }

  async function boot() {
    cacheRefs();
    applyTheme(readStoredTheme(), { persist: false });
    syncStatusButtons();
    wireEvents();
    if (refs.lastSync) refs.lastSync.setAttribute("aria-hidden", "true");

    setLiveStatus("loading", "正在连接", "等待同步");
    await postVisit();

    await Promise.allSettled([
      loadOverview(),
      loadRequests({ reset: true }),
      loadHealth()
    ]);

    state.initialized = true;
    connectEvents();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
}());
