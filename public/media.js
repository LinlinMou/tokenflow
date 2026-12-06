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
  const MEDIA_FETCH_LIMIT = 2000;
  const SVG_NS = "http://www.w3.org/2000/svg";
  const MOTION_EASING = "cubic-bezier(0.22, 0.7, 0.24, 1)";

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
  const weekdayFormat = new Intl.DateTimeFormat("zh-CN", {
    weekday: "short"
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
    media: null,
    health: null,
    theme: "auto",
    mediaInFlight: false,
    refreshing: false,
    initialized: false,
    pollTimer: null,
    events: {
      source: null,
      connected: false,
      reconnectTimer: null,
      reconnectDelay: SSE_RECONNECT_MIN,
      refreshTimer: null,
      pendingUsage: false
    },
    resizeTimer: null,
    toastTimer: null,
    toastRemoveTimer: null,
    lastSuccessAt: 0,
    providerPage: 1,
    records: {
      items: [],
      total: 0,
      hasMore: false,
      page: 1
    },
    chart: {
      buckets: [],
      geometry: null,
      svg: null,
      tooltip: null,
      lastHeights: null
    }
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
    while (node && node.firstChild) node.removeChild(node.firstChild);
  }

  function appendAll(parent, children) {
    children.forEach(function (child) {
      if (child) parent.appendChild(child);
    });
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

  function formatLatency(value) {
    if (value === null || value === undefined || value === "") return "—";
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return "—";
    if (numeric >= 1000) return trimDecimal((numeric / 1000).toFixed(1)) + "s";
    return Math.round(numeric) + "ms";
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

  function formatWeekday(value) {
    const timestamp = safeTimestamp(value);
    if (!timestamp) return "";
    return weekdayFormat.format(new Date(timestamp));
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

  /* ========================================================================
     Normalizers for /api/media
     ======================================================================== */

  function normalizeMediaSummary(raw) {
    const source = raw && typeof raw === "object" ? raw : {};
    return {
      requests: tokenNumber(source.requests),
      mediaRequests: tokenNumber(source.mediaRequests),
      images: tokenNumber(source.images),
      audioMs: tokenNumber(source.audioMs),
      videoMs: tokenNumber(source.videoMs),
      characters: tokenNumber(source.characters),
      input: tokenNumber(source.input),
      output: tokenNumber(source.output)
    };
  }

  function normalizeMediaTotals(raw) {
    const source = raw && typeof raw === "object" ? raw : {};
    return {
      images: counterString(source.images, "0"),
      audioMs: counterString(source.audioMs, "0"),
      videoMs: counterString(source.videoMs, "0"),
      characters: counterString(source.characters, "0")
    };
  }

  function normalizeMediaHourly(raw) {
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(function (item) {
        return item && typeof item === "object" && safeTimestamp(item.start);
      })
      .slice(-24)
      .map(function (item) {
        return {
          start: Number(item.start),
          requests: tokenNumber(item.requests),
          mediaRequests: tokenNumber(item.mediaRequests),
          images: tokenNumber(item.images),
          audioMs: tokenNumber(item.audioMs),
          videoMs: tokenNumber(item.videoMs),
          characters: tokenNumber(item.characters)
        };
      });
  }

  function normalizeMediaProviders(raw) {
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(function (item) {
        return item && typeof item === "object" && typeof item.name === "string" && item.name.trim();
      })
      .map(function (item) {
        return {
          name: safeString(item.name, "未知提供商"),
          requests: tokenNumber(item.requests),
          mediaRequests: tokenNumber(item.mediaRequests),
          images: tokenNumber(item.images),
          audioMs: tokenNumber(item.audioMs),
          videoMs: tokenNumber(item.videoMs),
          characters: tokenNumber(item.characters)
        };
      });
  }

  function normalizeDaily(raw) {
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(function (item) {
        return item && typeof item === "object" && typeof item.day === "string" && item.day.trim();
      })
      .map(function (item) {
        return {
          day: safeString(item.day, ""),
          requests: counterString(item.requests, "0"),
          errors: counterString(item.errors, "0"),
          images: counterString(item.images, "0"),
          audioMs: counterString(item.audioMs, "0"),
          videoMs: counterString(item.videoMs, "0"),
          characters: counterString(item.characters, "0")
        };
      });
  }

  function normalizeRequest(raw) {
    const source = raw && typeof raw === "object" ? raw : {};
    const input = tokenNumber(source.input);
    const output = tokenNumber(source.output);
    return {
      id: source.id,
      ts: safeTimestamp(source.ts),
      provider: safeString(source.provider, "未知提供商"),
      model: safeString(source.model, "未命名模型"),
      method: safeString(source.method, "—"),
      host: safeString(source.host, "未知主机"),
      path: safeString(source.path, "/"),
      status: tokenNumber(source.status),
      stream: source.stream === true,
      input,
      output,
      images: tokenNumber(source.images),
      audioMs: tokenNumber(source.audioMs),
      videoMs: tokenNumber(source.videoMs),
      characters: tokenNumber(source.characters),
      latencyMs: source.latencyMs === null || source.latencyMs === undefined
        ? null
        : Math.max(0, finiteNumber(source.latencyMs, 0)),
      usageNote: typeof source.usageNote === "string" && source.usageNote.trim()
        ? source.usageNote.trim().slice(0, 500)
        : null,
      error: typeof source.error === "string" && source.error.trim()
        ? source.error.trim().slice(0, 240)
        : null
    };
  }

  function normalizeMedia(raw) {
    const source = raw && typeof raw === "object" ? raw : {};
    const win = source.window && typeof source.window === "object" ? source.window : {};
    const to = safeTimestamp(win.to) || safeTimestamp(source.generatedAt) || Date.now();
    const from = safeTimestamp(win.from) || to - 24 * 60 * 60 * 1000;
    const records = source.records && typeof source.records === "object" ? source.records : {};
    const health = source.health && typeof source.health === "object" ? source.health : {};
    return {
      generatedAt: safeTimestamp(source.generatedAt) || to,
      window: {
        hours: Math.max(1, Math.round(finiteNumber(win.hours, 24))),
        from,
        to
      },
      summary: normalizeMediaSummary(source.summary24h),
      totals: normalizeMediaTotals(source.totals),
      hourly: normalizeMediaHourly(source.hourly),
      providers: normalizeMediaProviders(source.providers),
      daily: normalizeDaily(source.daily),
      records: {
        items: (Array.isArray(records.items) ? records.items : []).map(normalizeRequest),
        total: tokenNumber(records.total),
        hasMore: records.hasMore === true
      },
      health: {
        uptime: Math.max(0, finiteNumber(health.uptime, 0)),
        dbBytes: Math.max(0, finiteNumber(health.dbBytes, 0)),
        retentionHours: Math.max(1, Math.round(finiteNumber(health.retentionHours, 24))),
        version: safeString(health.version, "")
      }
    };
  }

  function hasMediaShape(value) {
    return Boolean(
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      (value.summary24h || value.hourly)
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
      await fetchJSON("/api/visit", { method: "POST", timeout: 7000 });
    } catch (error) {
      /* A failed visit counter is non-fatal for this page. */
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

  async function loadMedia(options) {
    const opts = options || {};
    if (state.mediaInFlight) return false;
    state.mediaInFlight = true;

    try {
      const params = new URLSearchParams();
      params.set("limit", String(MEDIA_FETCH_LIMIT));
      const raw = await fetchJSON("/api/media?" + params.toString());
      if (!hasMediaShape(raw)) {
        throw new ApiError("媒体数据格式不完整", 0);
      }
      const data = normalizeMedia(raw);
      state.media = data;
      state.lastSuccessAt = Date.now();

      renderWindow(data.window);
      renderMetrics(data);
      renderCumulative(data.totals);
      renderChart(data.hourly);
      renderProviders(data);
      renderDaily(data.daily);
      renderRecords(data.records);

      hideConnectionBanner();
      setLiveStatus("live", "实时同步", "已更新 " + formatTimeSeconds(state.lastSuccessAt));
      setMediaStatus("媒体账本已更新。");
      return true;
    } catch (error) {
      if (state.media) {
        showConnectionBanner("实时连接中断，当前显示上次同步的数据。");
        setLiveStatus("error", "连接重试中", "上次 " + formatTimeSeconds(state.lastSuccessAt));
      } else {
        renderMediaError();
        setLiveStatus("error", "连接中断", "等待重试");
        setMediaStatus("媒体数据读取失败，请重试。");
      }
      return false;
    } finally {
      state.mediaInFlight = false;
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

  function setMediaStatus(message) {
    if (refs.mediaStatus) refs.mediaStatus.textContent = message;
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
    const mediaHealth = state.media ? state.media.health : null;
    const liveHealth = state.health;
    const version =
      (liveHealth && liveHealth.version) ||
      (mediaHealth && mediaHealth.version) ||
      "—";
    const retention =
      (state.media && state.media.window && state.media.window.hours) ||
      (mediaHealth && mediaHealth.retentionHours) ||
      24;
    const uptime =
      (liveHealth && liveHealth.uptime) ||
      (mediaHealth && mediaHealth.uptime) ||
      null;
    const dbBytes =
      (liveHealth && liveHealth.dbBytes !== undefined ? liveHealth.dbBytes : null) ||
      (mediaHealth && mediaHealth.dbBytes !== undefined ? mediaHealth.dbBytes : null) ||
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

  const seenWatcher =
    'IntersectionObserver' in window
      ? new IntersectionObserver(handleSeen, { threshold: 0.05 })
      : null;
  const pendingSeen = new Map();

  function handleSeen(entries) {
    for (const entry of entries) {
      if (!entry.target.isConnected) {
        pendingSeen.delete(entry.target);
        seenWatcher.unobserve(entry.target);
        continue;
      }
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
    if (isNodeInViewport(node)) {
      requestAnimationFrame(function () { play(); });
      return;
    }
    pendingSeen.set(node, play);
    seenWatcher.observe(node);
  }

  function whenSeenOnceAttached(node, play) {
    requestAnimationFrame(function () {
      if (!node.isConnected) return;
      whenSeen(node, play);
    });
  }

  // Last rendered value per logical slot; the DOM is rebuilt on every refresh.
  const rolledNumbers = new Map();

  function rollNumber(node, key, to, render, exactText) {
    const numericTo = Number(to);
    const previous = rolledNumbers.has(key) ? rolledNumbers.get(key) : 0;
    rolledNumbers.set(key, numericTo);
    const finalText =
      exactText === undefined || exactText === null ? render(numericTo) : exactText;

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
      const duration = 640;
      const start = previous;
      const delta = numericTo - start;
      const frame = function (now) {
        const progress = Math.min(1, (now - begin) / duration);
        const eased = 1 - Math.pow(1 - progress, 3);
        node.textContent = render(start + delta * eased);
        if (progress < 1) {
          window.requestAnimationFrame(frame);
        } else {
          node.textContent = finalText;
        }
      };
      const begin = performance.now();
      window.requestAnimationFrame(frame);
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
     Overview rendering (metrics + cumulative + window stamp)
     ======================================================================== */

  function renderWindow(win) {
    if (!refs.windowRange || !win) return;
    refs.windowRange.textContent = formatWindowRange(win.from, win.to);
  }

  function kindCoverage(hourly, pick) {
    if (!hourly.length) return 0;
    const active = hourly.reduce(function (count, bucket) {
      return count + (pick(bucket) > 0 ? 1 : 0);
    }, 0);
    return active / Math.max(1, hourly.length);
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

  function renderMetrics(data) {
    if (!refs.mediaGrid) return;
    const summary = data.summary;
    const hourly = data.hourly;
    refs.mediaGrid.setAttribute("aria-busy", "false");
    clear(refs.mediaGrid);

    const coverage = {
      images: kindCoverage(hourly, function (bucket) { return bucket.images; }),
      audio: kindCoverage(hourly, function (bucket) { return bucket.audioMs; }),
      video: kindCoverage(hourly, function (bucket) { return bucket.videoMs; }),
      chars: kindCoverage(hourly, function (bucket) { return bucket.characters; })
    };

    appendAll(refs.mediaGrid, [
      buildMetricCard({
        key: "media-images",
        label: "图片产出",
        value: formatCompact(summary.images),
        roll: {
          key: "m.images",
          to: summary.images,
          render: function (value) { return formatCompact(Math.round(value)); },
          exact: formatCompact(summary.images)
        },
        code: "张",
        detail:
          "精确 " + formatNumber(summary.images) + " 张 · 出现于 " +
          Math.round(coverage.images * 24) + " / 24 个小时段",
        bar: coverage.images,
        title: "24 小时图片产出：" + formatNumber(summary.images) + " 张（精确值）",
        zero: summary.images === 0
      }),
      buildMetricCard({
        key: "media-audio",
        label: "音频时长",
        value: formatDuration(summary.audioMs),
        roll: {
          key: "m.audio",
          to: summary.audioMs,
          render: function (value) { return formatDuration(value); },
          exact: formatDuration(summary.audioMs)
        },
        code: "时长",
        detail:
          "精确 " + formatNumber(summary.audioMs) + " 毫秒 · 出现于 " +
          Math.round(coverage.audio * 24) + " / 24 个小时段",
        bar: coverage.audio,
        title: "24 小时音频时长：" + formatDuration(summary.audioMs),
        zero: summary.audioMs === 0
      }),
      buildMetricCard({
        key: "media-video",
        label: "视频时长",
        value: formatDuration(summary.videoMs),
        roll: {
          key: "m.video",
          to: summary.videoMs,
          render: function (value) { return formatDuration(value); },
          exact: formatDuration(summary.videoMs)
        },
        code: "时长",
        detail:
          "精确 " + formatNumber(summary.videoMs) + " 毫秒 · 出现于 " +
          Math.round(coverage.video * 24) + " / 24 个小时段",
        bar: coverage.video,
        title: "24 小时视频时长：" + formatDuration(summary.videoMs),
        zero: summary.videoMs === 0
      }),
      buildMetricCard({
        key: "media-chars",
        label: "字符数",
        value: formatCompact(summary.characters),
        roll: {
          key: "m.chars",
          to: summary.characters,
          render: function (value) { return formatCompact(Math.round(value)); },
          exact: formatCompact(summary.characters)
        },
        code: "字",
        detail:
          "精确 " + formatNumber(summary.characters) + " 字 · 出现于 " +
          Math.round(coverage.chars * 24) + " / 24 个小时段",
        bar: coverage.chars,
        title: "24 小时字符数：" + formatNumber(summary.characters) + "（精确值）",
        zero: summary.characters === 0
      }),
      buildMetricCard({
        key: "media-requests",
        label: "媒体请求",
        value: formatNumber(summary.mediaRequests),
        roll: {
          key: "m.requests",
          to: summary.mediaRequests,
          render: function (value) { return formatNumber(Math.round(value)); }
        },
        code: "24 小时",
        detail:
          "全部请求 " + formatNumber(summary.requests) + " 次" +
          (summary.requests > 0
            ? " · 媒体占 " + trimDecimal(((summary.mediaRequests / summary.requests) * 100).toFixed(1)) + "%"
            : ""),
        bar: summary.requests > 0 ? summary.mediaRequests / summary.requests : 0,
        title:
          "带媒体产出的请求 " +
          formatNumber(summary.mediaRequests) +
          " 次，全部请求 " +
          formatNumber(summary.requests) +
          " 次",
        zero: summary.mediaRequests === 0
      })
    ]);
  }

  function renderCumulative(totals) {
    if (!refs.cumulativeStrip || !refs.cumulativeItems) return;
    refs.cumulativeStrip.setAttribute("aria-busy", "false");
    refs.cumulativeItems.removeAttribute("aria-hidden");
    clear(refs.cumulativeItems);

    appendAll(refs.cumulativeItems, [
      buildCumulativeItem({
        label: "累计图片",
        value: formatCompact(totals.images) + " 张",
        roll: {
          key: "cum.images",
          to: Number(totals.images),
          render: function (value) { return formatCompact(Math.round(value)) + " 张"; },
          exact: formatCompact(totals.images) + " 张"
        },
        sub: "精确 " + formatExact(totals.images) + " 张",
        title: "累计图片产出：" + formatExact(totals.images) + " 张（精确值）"
      }),
      buildCumulativeItem({
        label: "累计音频",
        value: formatDuration(Number(totals.audioMs)),
        roll: {
          key: "cum.audio",
          to: Number(totals.audioMs),
          render: function (value) { return formatDuration(value); },
          exact: formatDuration(Number(totals.audioMs))
        },
        sub: "精确 " + formatExact(totals.audioMs) + " 毫秒",
        title: "累计音频时长：" + formatExact(totals.audioMs) + " 毫秒"
      }),
      buildCumulativeItem({
        label: "累计视频",
        value: formatDuration(Number(totals.videoMs)),
        roll: {
          key: "cum.video",
          to: Number(totals.videoMs),
          render: function (value) { return formatDuration(value); },
          exact: formatDuration(Number(totals.videoMs))
        },
        sub: "精确 " + formatExact(totals.videoMs) + " 毫秒",
        title: "累计视频时长：" + formatExact(totals.videoMs) + " 毫秒"
      }),
      buildCumulativeItem({
        label: "累计字符",
        value: formatCompact(totals.characters) + " 字",
        roll: {
          key: "cum.chars",
          to: Number(totals.characters),
          render: function (value) { return formatCompact(Math.round(value)) + " 字"; },
          exact: formatCompact(totals.characters) + " 字"
        },
        sub: "精确 " + formatExact(totals.characters) + " 字",
        title: "累计字符数：" + formatExact(totals.characters) + "（精确值）"
      })
    ]);
  }

  function buildCumulativeItem(config) {
    const item = el("div", "cumulative-item");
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
    if (config.roll) {
      rollNumber(value, config.roll.key, config.roll.to, config.roll.render, config.roll.exact);
      return value;
    }
    value.textContent = config.value;
    return value;
  }

  /* ========================================================================
     Chart: 24 hourly media bars with a shared tooltip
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
      return bucket.mediaRequests > 0;
    });

    const mediaMaxRaw = buckets.reduce(function (max, bucket) {
      return Math.max(max, bucket.mediaRequests);
    }, 0);
    const mediaMax = mediaMaxRaw > 0 ? Math.max(4, niceCeil(mediaMaxRaw)) : 0;
    const bucketCount = Math.max(1, buckets.length || 24);

    const svg = svgEl("svg", {
      class: "chart-svg",
      viewBox: "0 0 " + width + " " + height,
      role: "group",
      "aria-label": "过去 24 小时媒体请求流量图"
    });
    const title = svgEl("title");
    title.textContent = "过去 24 小时媒体请求流量图";
    svg.appendChild(title);

    /* Horizontal grid and y-axis hints */
    const tickCount = 4;
    for (let tick = 0; tick <= tickCount; tick += 1) {
      const ratio = tick / tickCount;
      const y = margins.top + plotHeight * ratio;
      if (tick > 0 || mediaMax > 0) {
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
      if (mediaMax > 0 || tick === tickCount) {
        const labelValue = mediaMax > 0 ? mediaMax * (1 - ratio) : 0;
        const mediaLabel = svgEl("text", {
          class: "chart-tick",
          x: margins.left - 8,
          y: y + 3,
          "text-anchor": "end"
        });
        mediaLabel.textContent = formatAxis(labelValue);
        svg.appendChild(mediaLabel);
      }
    }

    const axisHint = svgEl("text", {
      class: "chart-axis-hint",
      x: margins.left,
      y: 15,
      "text-anchor": "start"
    });
    axisHint.textContent = "媒体请求";
    svg.appendChild(axisHint);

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

    buckets.forEach(function (bucket, index) {
      const centerX = margins.left + band * (index + 0.5);
      const barGroup = svgEl("g", { class: "chart-bar" });
      barGroups.push(barGroup);
      barLayer.appendChild(barGroup);

      if (mediaMax > 0 && bucket.mediaRequests > 0) {
        const segmentHeight = (bucket.mediaRequests / mediaMax) * plotHeight;
        const y = margins.top + plotHeight - segmentHeight;
        const rect = svgEl("rect", {
          class: "chart-bar-seg chart-bar-media",
          x: centerX - barWidth / 2,
          y,
          width: barWidth,
          height: Math.max(0.6, segmentHeight)
        });
        barGroup.appendChild(rect);
        bucketHeights[index] = segmentHeight;
      }
    });
    svg.appendChild(barLayer);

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
          "。图片 " + formatNumber(bucket.images) + " 张，" +
          "音频 " + formatDuration(bucket.audioMs) + "，" +
          "视频 " + formatDuration(bucket.videoMs) + "，" +
          "字符 " + formatNumber(bucket.characters) + "，" +
          "媒体请求 " + formatNumber(bucket.mediaRequests) + " 次。"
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
      mediaMax
    };
    state.chart.svg = svg;
    refs.chartStage.appendChild(svg);

    /* Tide motion: first paint sweeps left-to-right, later refreshes morph
       each bar from its previous height. Skipped for reduced motion. */
    const previousHeights = state.chart.lastHeights;
    const entrance = !previousHeights;
    const canAnimate =
      !prefersReducedMotion() && barGroups.length > 0
      && typeof barGroups[0].animate === "function";

    if (canAnimate) {
      const step = Math.max(12, Math.round(600 / Math.max(1, bucketCount)));
      const playTide = function () {
        barGroups.forEach(function (group, index) {
          const barHeight = bucketHeights[index];
          if (entrance) {
            if (barHeight <= 0) return;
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
          if (previous === null || previous === barHeight) return;
          if (barHeight <= 0) {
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
            [{ transform: "scaleY(" + (previous / barHeight).toFixed(4) + ")" }, { transform: "scaleY(1)" }],
            { duration: 430, easing: MOTION_EASING }
          );
        });
      };

      if (entrance) {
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
      empty.appendChild(el("strong", null, "还没有媒体产出"));
      empty.appendChild(
        el(
          "p",
          null,
          "过去 24 小时没有可计量的图片、音频或视频。首笔媒体请求之后，这里的柱形会开始生长。"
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

  function showChartTooltip(index) {
    const bucket = state.chart.buckets[index];
    const tooltip = state.chart.tooltip;
    if (!bucket || !tooltip) return;

    clear(tooltip);
    const head = el("div", "tooltip-head");
    head.appendChild(el("span", "tooltip-time", formatHourRange(bucket.start)));
    head.appendChild(
      el("span", "tooltip-total", formatNumber(bucket.mediaRequests) + " 次媒体")
    );
    const grid = el("div", "tooltip-grid");

    grid.appendChild(tooltipRow("图片", formatNumber(bucket.images) + " 张", "is-input"));
    grid.appendChild(tooltipRow("音频", formatDuration(bucket.audioMs), "is-cache"));
    grid.appendChild(tooltipRow("视频", formatDuration(bucket.videoMs), "is-output"));
    grid.appendChild(tooltipRow("字符", formatNumber(bucket.characters), "is-chars"));
    grid.appendChild(el("div", "tooltip-divider"));
    grid.appendChild(
      tooltipRow("该小时全部请求", formatNumber(bucket.requests) + " 次", null)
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
    const barHeight =
      geometry.mediaMax > 0
        ? Math.min(1, bucket.mediaRequests / geometry.mediaMax) * geometry.plotHeight
        : 0;
    const anchorY = geometry.top + geometry.plotHeight - barHeight;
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
     Providers and daily ledger
     ======================================================================== */

  function formatMediaBreakdown(entry) {
    const parts = [];
    if (entry.images > 0) parts.push("图 " + formatNumber(entry.images));
    if (entry.audioMs > 0) parts.push("音 " + formatDuration(entry.audioMs));
    if (entry.videoMs > 0) parts.push("视频 " + formatDuration(entry.videoMs));
    if (entry.characters > 0) parts.push("字 " + formatCompact(entry.characters));
    return parts.join(" · ");
  }

  function renderProviders(data) {
    if (!refs.providersBody) return;
    const providers = data.providers;
    refs.providersBody.setAttribute("aria-busy", "false");
    clear(refs.providersBody);
    setText(
      refs.providersCount,
      providers.length ? providers.length + " 家" : "0 家"
    );

    if (!providers.length) {
      state.providerPage = 1;
      renderPagination(refs.providersPagination, null);
      refs.providersBody.appendChild(
        emptyState("暂无媒体来源", "过去 24 小时没有带媒体产出的调用。")
      );
      return;
    }

    const totalPages = pageCount(providers.length);
    state.providerPage = clampPage(state.providerPage, totalPages);
    const start = (state.providerPage - 1) * UI_PAGE_SIZE;
    const visible = pageSlice(providers, state.providerPage);
    const totalMedia = Math.max(1, data.summary.mediaRequests);
    const list = el("ol", "provider-list");
    visible.forEach(function (provider, index) {
      const share = provider.mediaRequests / totalMedia;
      const row = el("li", "provider-row");
      const line = el("div", "provider-line");
      line.appendChild(
        el("span", "provider-rank", String(start + index + 1).padStart(2, "0"))
      );
      const name = el("span", "provider-name", provider.name);
      name.title = provider.name;
      line.appendChild(name);
      line.appendChild(el("span", "provider-share", trimDecimal((share * 100).toFixed(1)) + "%"));
      const track = el("div", "provider-track");
      track.setAttribute("aria-hidden", "true");
      const fill = el("span", "provider-fill");
      fill.style.width =
        Math.min(100, Math.max(provider.mediaRequests > 0 ? 0.8 : 0, share * 100)) + "%";
      track.appendChild(fill);
      const meta = el("div", "provider-meta");
      meta.appendChild(
        el("span", null, formatNumber(provider.mediaRequests) + " 次媒体请求")
      );
      const breakdown = formatMediaBreakdown(provider);
      const breakdownNode = el("span", null, breakdown || "—");
      if (breakdown) breakdownNode.title = breakdown;
      meta.appendChild(breakdownNode);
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
      label: "媒体来源分页",
      page: state.providerPage,
      totalPages,
      onChange: setProviderPage
    });
  }

  function setProviderPage(nextPage, source) {
    const providers = state.media ? state.media.providers : [];
    const totalPages = pageCount(providers.length);
    const page = clampPage(nextPage, totalPages);
    if (page === state.providerPage) return;
    state.providerPage = page;
    if (state.media) renderProviders(state.media);
    restorePagerFocus(refs.providersPagination, source);
    revealPaginationPanel(refs.providersBody.closest(".panel"));
  }

  function setTableMessage(stateNode, table, node) {
    if (!stateNode || !table) return;
    if (!node) {
      stateNode.hidden = true;
      clear(stateNode);
      table.hidden = false;
      return;
    }
    clear(stateNode);
    stateNode.appendChild(node);
    stateNode.hidden = false;
    table.hidden = true;
  }

  function renderDaily(daily) {
    if (!refs.dailyBody) return;
    const withMedia = daily.filter(function (row) {
      return (
        Number(row.images) > 0 ||
        Number(row.audioMs) > 0 ||
        Number(row.videoMs) > 0 ||
        Number(row.characters) > 0
      );
    });

    if (refs.dailyShell) refs.dailyShell.setAttribute("aria-busy", "false");
    setText(
      refs.dailyCount,
      withMedia.length ? withMedia.length + " / 30 天" : "0 天"
    );

    if (!withMedia.length) {
      setTableMessage(
        refs.dailyState,
        refs.dailyTable,
        emptyState("近 30 天没有媒体产出", "媒体日账会在此处按日累积，长期保留。")
      );
      clear(refs.dailyBody);
      return;
    }

    setTableMessage(refs.dailyState, refs.dailyTable, null);
    clear(refs.dailyBody);
    const fragment = document.createDocumentFragment();
    withMedia.forEach(function (row) {
      fragment.appendChild(buildDailyRow(row));
    });
    refs.dailyBody.appendChild(fragment);
  }

  function buildDailyRow(row) {
    const tr = el("tr");
    const parts = row.day.split("-");
    const dayLabel = parts.length === 3
      ? parts[1] + " 月 " + Number(parts[2]) + " 日"
      : row.day;
    const dayCell = el("td", "cell-day");
    dayCell.setAttribute("data-label", "日期");
    dayCell.appendChild(el("span", null, dayLabel));
    dayCell.appendChild(el("span", "day-sub", row.day + " · " + formatWeekday(Date.parse(row.day + "T12:00:00"))));
    dayCell.title = row.day;

    const imageCell = el("td", "cell-number cell-media-count");
    imageCell.setAttribute("data-label", "图片");
    imageCell.textContent = Number(row.images) > 0 ? formatExact(row.images) : "—";

    const audioCell = el("td", "cell-number cell-audio-count");
    audioCell.setAttribute("data-label", "音频");
    audioCell.textContent = Number(row.audioMs) > 0 ? formatDuration(Number(row.audioMs)) : "—";

    const videoCell = el("td", "cell-number cell-video-count");
    videoCell.setAttribute("data-label", "视频");
    videoCell.textContent = Number(row.videoMs) > 0 ? formatDuration(Number(row.videoMs)) : "—";

    const charsCell = el("td", "cell-number cell-chars-count");
    charsCell.setAttribute("data-label", "字符");
    charsCell.textContent = Number(row.characters) > 0 ? formatExact(row.characters) : "—";

    const requestCell = el("td", "cell-number cell-requests-count");
    requestCell.setAttribute("data-label", "请求");
    requestCell.textContent = formatExact(row.requests);
    requestCell.title =
      "当日全部代理请求 " + formatExact(row.requests) + " 次，其中错误 " + formatExact(row.errors) + " 次";

    appendAll(tr, [dayCell, imageCell, audioCell, videoCell, charsCell, requestCell]);
    return tr;
  }

  /* ========================================================================
     Media records table
     ======================================================================== */

  function renderRecords(records) {
    if (!refs.recordsBody) return;
    state.records.items = records.items;
    state.records.total = records.total;
    state.records.hasMore = records.hasMore;
    showRecordsTable();
    clear(refs.recordsBody);

    if (!records.items.length) {
      state.records.page = 1;
      renderPagination(refs.recordsPagination, null);
      setTableMessage(
        refs.recordsState,
        refs.recordsTable,
        emptyState(
          "这 24 小时没有媒体产出",
          "图片、音频或视频请求出现后，会以逐条明细的方式记在这里。"
        )
      );
      setText(
        refs.recordsSummary,
        "过去 24 小时没有带媒体产出的请求。"
      );
      return;
    }

    setTableMessage(refs.recordsState, refs.recordsTable, null);
    const totalPages = pageCount(records.items.length);
    state.records.page = clampPage(state.records.page, totalPages);
    const fragment = document.createDocumentFragment();
    const visible = pageSlice(records.items, state.records.page);
    visible.forEach(function (item) {
      fragment.appendChild(buildRecordRow(item));
    });
    for (let index = visible.length; index < UI_PAGE_SIZE; index += 1) {
      const placeholder = el("tr", "is-placeholder");
      placeholder.setAttribute("aria-hidden", "true");
      const cell = el("td");
      cell.setAttribute("colspan", "7");
      placeholder.appendChild(cell);
      fragment.appendChild(placeholder);
    }
    refs.recordsBody.appendChild(fragment);
    refs.recordsShell.setAttribute("aria-busy", "false");

    setText(
      refs.recordsSummary,
      "共 " + formatNumber(records.total) + " 条媒体记录" +
        (records.hasMore ? "（窗口内超出 " + MEDIA_FETCH_LIMIT + " 条，仅显示最新部分）" : "")
    );
    renderPagination(refs.recordsPagination, {
      idPrefix: "records",
      label: "媒体请求分页",
      page: state.records.page,
      totalPages,
      onChange: setRecordPage
    });
  }

  function setRecordPage(nextPage, source) {
    const totalPages = pageCount(state.records.items.length);
    const page = clampPage(nextPage, totalPages);
    if (page === state.records.page) return;
    state.records.page = page;
    renderRecords({
      items: state.records.items,
      total: state.records.total,
      hasMore: state.records.hasMore
    });
    restorePagerFocus(refs.recordsPagination, source);
    revealPaginationPanel(refs.recordsShell.closest(".panel"));
  }

  function showRecordsTable() {
    if (refs.recordsTable) refs.recordsTable.hidden = false;
    if (refs.recordsState) {
      refs.recordsState.hidden = true;
      clear(refs.recordsState);
    }
  }

  function buildRecordRow(item) {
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

    const mediaCell = el("td", "cell-media");
    mediaCell.setAttribute("data-label", "媒体产出");
    const chips = el("div", "media-chip-list");
    buildMediaChips(item).forEach(function (chip) {
      chips.appendChild(chip);
    });
    mediaCell.appendChild(chips);

    const inputCell = el("td", "cell-number cell-input");
    inputCell.setAttribute("data-label", "输入");
    inputCell.textContent = formatNumber(item.input);

    const outputCell = el("td", "cell-number cell-output");
    outputCell.setAttribute("data-label", "输出");
    outputCell.textContent = formatNumber(item.output);

    const hasError = item.status >= 400 || Boolean(item.error);
    row.classList.add(hasError ? "is-error" : "is-success");

    const statusCell = el("td", "cell-status");
    statusCell.setAttribute("data-label", "HTTP");
    statusCell.appendChild(buildStatusCluster(item));

    appendAll(row, [
      timeCell,
      providerCell,
      endpointCell,
      mediaCell,
      inputCell,
      outputCell,
      statusCell
    ]);
    return row;
  }

  function buildMediaChips(item) {
    const chips = [];
    if (item.images > 0) {
      chips.push(buildMediaChip("is-image", "图片 × " + formatNumber(item.images)));
    }
    if (item.audioMs > 0) {
      chips.push(buildMediaChip("is-audio", "音频 " + formatDuration(item.audioMs)));
    }
    if (item.videoMs > 0) {
      chips.push(buildMediaChip("is-video", "视频 " + formatDuration(item.videoMs)));
    }
    if (item.characters > 0) {
      chips.push(buildMediaChip("is-chars", "字符 " + formatNumber(item.characters)));
    }
    return chips;
  }

  function buildMediaChip(kind, label) {
    const chip = el("span", "media-chip " + kind);
    const dot = el("i", "media-chip-dot");
    dot.setAttribute("aria-hidden", "true");
    chip.appendChild(dot);
    chip.appendChild(document.createTextNode(label));
    return chip;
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

    // A missing usage block is informational, never an HTTP failure.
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

  /* ========================================================================
     Error states
     ======================================================================== */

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

  function renderMediaError() {
    if (refs.mediaGrid) {
      refs.mediaGrid.setAttribute("aria-busy", "false");
      clear(refs.mediaGrid);
      const blocker = emptyState("媒体数据暂不可用", "恢复连接后会自动重新记账。");
      blocker.style.gridColumn = "1 / -1";
      refs.mediaGrid.appendChild(blocker);
    }
    if (refs.chartStage) {
      refs.chartStage.setAttribute("aria-busy", "false");
      clear(refs.chartStage);
      refs.chartStage.appendChild(emptyState("图表暂不可用", "恢复连接后会重新绘制 24 小时媒体节律。"));
    }
    if (refs.providersBody) {
      refs.providersBody.setAttribute("aria-busy", "false");
      clear(refs.providersBody);
      setText(refs.providersCount, "—");
      renderPagination(refs.providersPagination, null);
      refs.providersBody.appendChild(emptyState("来源数据暂不可用", "恢复连接后会自动重新计算媒体占比。"));
    }
    setTableMessage(
      refs.dailyState,
      refs.dailyTable,
      emptyState("日账暂不可用", "恢复连接后会重新读取每日媒体汇总。")
    );
    setTableMessage(
      refs.recordsState,
      refs.recordsTable,
      emptyState("明细暂不可用", "恢复连接后会重新读取媒体请求明细。")
    );
  }

  /* ========================================================================
     Refresh and polling
     ======================================================================== */

  async function refreshAll(options) {
    const opts = options || {};
    if (state.refreshing) return;
    state.refreshing = true;
    setRefreshBusy(true);

    const results = await Promise.allSettled([
      loadMedia({ silent: Boolean(state.media) }),
      loadHealth()
    ]);
    state.refreshing = false;
    setRefreshBusy(false);

    const mediaResult = results[0] && results[0].status === "fulfilled" && results[0].value;
    if (opts.manual) {
      if (mediaResult) {
        showToast("媒体账本已刷新");
      } else if (!state.media) {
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

    await Promise.allSettled([
      loadMedia({ silent: true }),
      loadHealth()
    ]);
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
    // The media page has no visit readout; only usage changes the books.
    if (kind !== "usage") return;

    if (document.hidden) {
      state.events.pendingUsage = true;
      return;
    }

    scheduleLiveRefresh();
  }

  function scheduleLiveRefresh() {
    state.events.pendingUsage = true;
    window.clearTimeout(state.events.refreshTimer);
    state.events.refreshTimer = window.setTimeout(function () {
      flushLiveRefresh();
    }, LIVE_REFRESH_DEBOUNCE);
  }

  async function flushLiveRefresh() {
    state.events.refreshTimer = null;
    if (!state.events.pendingUsage) return;
    state.events.pendingUsage = false;
    await loadMedia({ silent: Boolean(state.media) });
  }

  /* ========================================================================
     Event wiring and boot
     ======================================================================== */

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

    if (refs.recordsBody) {
      refs.recordsBody.addEventListener("click", function (event) {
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
      if (event.key === "/" && !typing && refs.recordsShell) {
        event.preventDefault();
        refs.recordsShell.scrollIntoView({
          behavior: prefersReducedMotion() ? "auto" : "smooth",
          block: "start"
        });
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
        scheduleLiveRefresh();
        return;
      }
      schedulePoll(150);
    }

    document.addEventListener("visibilitychange", visibilityChanged);

    window.addEventListener("resize", function () {
      window.clearTimeout(state.resizeTimer);
      state.resizeTimer = window.setTimeout(function () {
        if (state.media) renderChart(state.media.hourly);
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
    refs.windowRange = $("window-range");
    refs.mediaGrid = $("media-grid");
    refs.mediaStatus = $("media-status");
    refs.cumulativeStrip = $("cumulative-strip");
    refs.cumulativeItems = $("cumulative-items");
    refs.chartStage = $("chart-stage");
    refs.providersBody = $("providers-body");
    refs.providersCount = $("providers-count");
    refs.providersPagination = $("providers-pagination");
    refs.dailyShell = $("daily-shell");
    refs.dailyTable = $("daily-table");
    refs.dailyBody = $("daily-body");
    refs.dailyState = $("daily-state");
    refs.dailyCount = $("daily-count");
    refs.recordsTable = $("records-table");
    refs.recordsBody = $("records-body");
    refs.recordsShell = $("records-shell");
    refs.recordsState = $("records-state");
    refs.recordsSummary = $("records-summary");
    refs.recordsPagination = $("records-pagination");
    refs.footerVersion = $("footer-version");
    refs.footerRetention = $("footer-retention");
    refs.dbHealth = $("db-health");
    refs.footerUptime = $("footer-uptime");
    refs.toast = $("toast");
  }

  async function boot() {
    cacheRefs();
    applyTheme(readStoredTheme(), { persist: false });
    wireEvents();
    if (refs.lastSync) refs.lastSync.setAttribute("aria-hidden", "true");

    setLiveStatus("loading", "正在连接", "等待同步");
    await postVisit();

    await Promise.allSettled([
      loadMedia(),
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
