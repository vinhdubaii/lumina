// Run with: node --test tests/
const test = require("node:test");
const assert = require("node:assert/strict");
const L = require("../shared/lumina-data.js");

test("normalizeDomain", () => {
  assert.equal(L.normalizeDomain("https://www.YouTube.com/watch?v=1"), "youtube.com");
  assert.equal(L.normalizeDomain("  reddit.com/r/foo "), "reddit.com");
  assert.equal(L.normalizeDomain("facebook.com:8080"), "facebook.com");
  assert.equal(L.normalizeDomain("bücher.de"), "xn--bcher-kva.de");
  for (const bad of ["", "   ", "localhost", "not a domain", "ftp://x.com", "a..b.com", 42, null]) {
    assert.equal(L.normalizeDomain(bad), null, String(bad));
  }
});

test("matchDomain covers subdomains but not lookalikes", () => {
  const map = { "youtube.com": {} };
  assert.equal(L.matchDomain("youtube.com", map), "youtube.com");
  assert.equal(L.matchDomain("m.youtube.com", map), "youtube.com");
  assert.equal(L.matchDomain("www.music.youtube.com", map), "youtube.com");
  assert.equal(L.matchDomain("notyoutube.com", map), null);
  assert.equal(L.matchDomain("youtube.com.evil.io", map), null);
  assert.equal(L.matchDomain("__proto__", map), null);
});

test("sanitizeImport rejects bad files", () => {
  assert.equal(L.sanitizeImport(null).ok, false);
  assert.equal(L.sanitizeImport([]).ok, false);
  assert.equal(L.sanitizeImport({ app: "other", schemaVersion: 1 }).ok, false);
  assert.equal(L.sanitizeImport({ app: "lumina", schemaVersion: 99 }).ok, false);
  assert.equal(L.sanitizeImport({ app: "lumina", schemaVersion: "1" }).ok, false);
});

test("sanitizeImport cleans entries and counts skipped", () => {
  const r = L.sanitizeImport({
    app: "lumina",
    schemaVersion: 1,
    sites: {
      "https://www.YouTube.com": { limitMinutes: "30", addedAt: 5 },
      "bad domain": { limitMinutes: 10 },
      "x.com": { limitMinutes: 0 },
      "y.com": { limitMinutes: 99999 },
    },
    blacklist: { "tiktok.com": { addedAt: 7, updatedAt: 9 }, "nope": {} },
    deleted: { sites: { "old.com": 123 }, blacklist: { "zzz.com": "abc" } },
  });
  assert.equal(r.ok, true);
  assert.deepEqual(r.data.sites, { "youtube.com": { limitMinutes: 30, addedAt: 5, updatedAt: 5 } });
  assert.deepEqual(r.data.blacklist, { "tiktok.com": { addedAt: 7, updatedAt: 9 } });
  assert.deepEqual(r.data.deleted, { sites: { "old.com": 123 }, blacklist: {} });
  assert.equal(r.skipped, 5); // 3 bad sites + 1 bad blacklist + 1 bad tombstone
});

test("sanitizeImport enforces entry cap", () => {
  const sites = {};
  for (let i = 0; i < 5001; i++) sites[`s${i}.com`] = { limitMinutes: 5 };
  assert.equal(L.sanitizeImport({ app: "lumina", schemaVersion: 1, sites }).ok, false);
});

test("mergeData: newest change wins per domain", () => {
  const local = {
    sites: { "a.com": { limitMinutes: 10, addedAt: 1, updatedAt: 100 } },
    blacklist: {},
    deleted: { sites: {}, blacklist: {} },
  };
  const incoming = {
    sites: {
      "a.com": { limitMinutes: 45, addedAt: 1, updatedAt: 200 },
      "b.com": { limitMinutes: 5, addedAt: 3, updatedAt: 3 },
    },
    blacklist: { "t.com": { addedAt: 4, updatedAt: 4 } },
    deleted: { sites: {}, blacklist: {} },
  };
  const m = L.mergeData(local, incoming, 1000);
  assert.equal(m.sites["a.com"].limitMinutes, 45);
  assert.ok(m.sites["b.com"]);
  assert.ok(m.blacklist["t.com"]);

  const older = L.mergeData(local, { ...incoming, sites: { "a.com": { limitMinutes: 99, addedAt: 1, updatedAt: 50 } } }, 1000);
  assert.equal(older.sites["a.com"].limitMinutes, 10);
});

test("mergeData: deletions survive older imports, newer entries beat old tombstones", () => {
  const now = Date.now();
  const local = {
    sites: {},
    blacklist: {},
    deleted: { sites: { "gone.com": now - 1000 }, blacklist: {} },
  };
  const stale = {
    sites: { "gone.com": { limitMinutes: 5, addedAt: 1, updatedAt: now - 5000 } },
    blacklist: {},
    deleted: { sites: {}, blacklist: {} },
  };
  let m = L.mergeData(local, stale, now);
  assert.equal(m.sites["gone.com"], undefined);
  assert.ok(m.deleted.sites["gone.com"]);

  const readded = {
    sites: { "gone.com": { limitMinutes: 5, addedAt: 1, updatedAt: now } },
    blacklist: {},
    deleted: { sites: {}, blacklist: {} },
  };
  m = L.mergeData(local, readded, now);
  assert.ok(m.sites["gone.com"]);
  assert.equal(m.deleted.sites["gone.com"], undefined);
});

test("mergeData: tombstones expire after 180 days", () => {
  const now = Date.now();
  const old = now - 181 * 24 * 3600 * 1000;
  const m = L.mergeData(
    { sites: {}, blacklist: {}, deleted: { sites: { "x.com": old }, blacklist: {} } },
    { sites: {}, blacklist: {}, deleted: { sites: {}, blacklist: {} } },
    now
  );
  assert.deepEqual(m.deleted.sites, {});
});

test("export -> sanitize round trip is lossless", () => {
  const data = {
    sites: { "a.com": { limitMinutes: 10, addedAt: 1, updatedAt: 2 } },
    blacklist: { "b.com": { addedAt: 3, updatedAt: 4 } },
    deleted: { sites: { "c.com": 5 }, blacklist: { "d.com": 6 } },
  };
  const r = L.sanitizeImport(JSON.parse(JSON.stringify(L.buildExport(data))));
  assert.equal(r.ok, true);
  assert.deepEqual(r.data, data);
  assert.equal(r.skipped, 0);
});
