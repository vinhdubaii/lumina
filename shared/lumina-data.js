// Lumina — pure data helpers (no chrome.* calls).
// Loaded by the service worker via importScripts() and by the Node tests.

const LuminaData = (() => {
  const SCHEMA_VERSION = 1;
  const MAX_ENTRIES = 5000;
  const MAX_LIMIT_MINUTES = 1440;
  const TOMBSTONE_TTL_MS = 180 * 24 * 60 * 60 * 1000;
  const DOMAIN_RE =
    /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

  const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
  const toStamp = (v) => (Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
  const stampOf = (entry) => (entry ? toStamp(entry.updatedAt ?? entry.addedAt) : 0);
  const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

  // "https://www.YouTube.com/watch?v=1" -> "youtube.com"; null when invalid.
  function normalizeDomain(input) {
    if (typeof input !== "string") return null;
    let raw = input.trim().toLowerCase();
    if (!raw) return null;
    if (!raw.includes("://")) raw = `https://${raw}`;
    let host;
    try {
      const url = new URL(raw);
      if (!/^https?:$/.test(url.protocol)) return null;
      host = url.hostname;
    } catch {
      return null;
    }
    host = host.replace(/\.$/, "").replace(/^www\./, "");
    return DOMAIN_RE.test(host) ? host : null;
  }

  // Finds the entry in `map` that covers `hostname`, including parent domains:
  // matchDomain("m.youtube.com", { "youtube.com": ... }) -> "youtube.com".
  function matchDomain(hostname, map) {
    if (typeof hostname !== "string" || !isPlainObject(map)) return null;
    let host = hostname.toLowerCase().replace(/\.$/, "");
    while (host) {
      if (has(map, host)) return host;
      const dot = host.indexOf(".");
      if (dot === -1) return null;
      host = host.slice(dot + 1);
    }
    return null;
  }

  function buildExport({ sites, blacklist, deleted }, now = Date.now()) {
    return {
      app: "lumina",
      schemaVersion: SCHEMA_VERSION,
      exportedAt: now,
      sites,
      blacklist,
      deleted,
    };
  }

  // Validates and cleans an imported file. Never trusts its shape.
  function sanitizeImport(raw) {
    const fail = (error) => ({ ok: false, error });
    if (!isPlainObject(raw)) return fail("Tệp không đúng định dạng.");
    if (raw.app !== "lumina") return fail("Đây không phải tệp xuất từ Lumina.");
    if (
      !Number.isInteger(raw.schemaVersion) ||
      raw.schemaVersion < 1 ||
      raw.schemaVersion > SCHEMA_VERSION
    ) {
      return fail("Phiên bản tệp không được hỗ trợ.");
    }

    const srcSites = isPlainObject(raw.sites) ? raw.sites : {};
    const srcBlacklist = isPlainObject(raw.blacklist) ? raw.blacklist : {};
    const srcDeleted = isPlainObject(raw.deleted) ? raw.deleted : {};
    const srcDeletedSites = isPlainObject(srcDeleted.sites) ? srcDeleted.sites : {};
    const srcDeletedBlacklist = isPlainObject(srcDeleted.blacklist) ? srcDeleted.blacklist : {};

    const total =
      Object.keys(srcSites).length +
      Object.keys(srcBlacklist).length +
      Object.keys(srcDeletedSites).length +
      Object.keys(srcDeletedBlacklist).length;
    if (total > MAX_ENTRIES) return fail("Tệp có quá nhiều mục.");

    let skipped = 0;
    const sites = {};
    const blacklist = {};
    const deleted = { sites: {}, blacklist: {} };

    for (const [key, entry] of Object.entries(srcSites)) {
      const domain = normalizeDomain(key);
      const limit = isPlainObject(entry) ? Number(entry.limitMinutes) : NaN;
      if (!domain || !Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT_MINUTES) {
        skipped++;
        continue;
      }
      sites[domain] = {
        limitMinutes: limit,
        addedAt: toStamp(entry.addedAt),
        updatedAt: toStamp(entry.updatedAt ?? entry.addedAt),
      };
    }

    for (const [key, entry] of Object.entries(srcBlacklist)) {
      const domain = normalizeDomain(key);
      if (!domain || !isPlainObject(entry)) {
        skipped++;
        continue;
      }
      blacklist[domain] = {
        addedAt: toStamp(entry.addedAt),
        updatedAt: toStamp(entry.updatedAt ?? entry.addedAt),
      };
    }

    for (const [kind, source] of [
      ["sites", srcDeletedSites],
      ["blacklist", srcDeletedBlacklist],
    ]) {
      for (const [key, value] of Object.entries(source)) {
        const domain = normalizeDomain(key);
        const stamp = toStamp(value);
        if (!domain || !stamp) {
          skipped++;
          continue;
        }
        deleted[kind][domain] = stamp;
      }
    }

    return { ok: true, data: { sites, blacklist, deleted }, skipped };
  }

  // Newest change wins per domain. A deletion is a timestamped tombstone, so a
  // removal on one machine isn't undone by importing an older file from another.
  function mergeData(local, incoming, now = Date.now()) {
    const out = { sites: {}, blacklist: {}, deleted: { sites: {}, blacklist: {} } };

    for (const kind of ["sites", "blacklist"]) {
      const localEntries = local[kind] || {};
      const incomingEntries = incoming[kind] || {};
      const localTombs = (local.deleted && local.deleted[kind]) || {};
      const incomingTombs = (incoming.deleted && incoming.deleted[kind]) || {};

      const domains = new Set([
        ...Object.keys(localEntries),
        ...Object.keys(incomingEntries),
        ...Object.keys(localTombs),
        ...Object.keys(incomingTombs),
      ]);

      for (const domain of domains) {
        const a = has(localEntries, domain) ? localEntries[domain] : null;
        const b = has(incomingEntries, domain) ? incomingEntries[domain] : null;
        const winner = a && b ? (stampOf(b) > stampOf(a) ? b : a) : a || b;
        const tomb = Math.max(
          has(localTombs, domain) ? toStamp(localTombs[domain]) : 0,
          has(incomingTombs, domain) ? toStamp(incomingTombs[domain]) : 0
        );

        if (winner && stampOf(winner) >= tomb) {
          out[kind][domain] = winner;
        } else if (tomb && now - tomb < TOMBSTONE_TTL_MS) {
          out.deleted[kind][domain] = tomb;
        }
      }
    }
    return out;
  }

  return {
    SCHEMA_VERSION,
    normalizeDomain,
    matchDomain,
    buildExport,
    sanitizeImport,
    mergeData,
  };
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = LuminaData;
}
