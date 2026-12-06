// Lumina — background service worker
// Tracks time spent on tracked domains (only while the tab is active AND the
// browser window is focused AND the user isn't idle), checkpoints usage to
// storage, and blocks a domain once its daily budget is spent.

importScripts("shared/lumina-data.js");

const TICK_ALARM = "lumina-tick";
const TICK_MINUTES = 1; // checkpoint + enforcement granularity
const IDLE_THRESHOLD_SECONDS = 15;

// ---------- small storage helpers ----------

function todayKey(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function getDomain(url) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return null;
    return u.hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}

async function getAll() {
  const data = await chrome.storage.local.get([
    "sites",
    "usage",
    "state",
    "blacklist",
    "deleted",
  ]);
  return {
    sites: data.sites || {},
    usage: data.usage || {},
    state: data.state || { domain: null, since: null },
    blacklist: data.blacklist || {},
    // tombstones: when a site/blacklist entry was removed (used when merging imports)
    deleted: data.deleted || { sites: {}, blacklist: {} },
  };
}

async function setState(state) {
  await chrome.storage.local.set({ state });
}

async function addUsage(domain, seconds) {
  if (seconds <= 0) return;
  const { usage } = await getAll();
  const key = todayKey();
  if (!usage[key]) usage[key] = {};
  usage[key][domain] = (usage[key][domain] || 0) + seconds;
  await chrome.storage.local.set({ usage });
  return usage[key][domain];
}

async function isOverLimit(domain) {
  const { sites, usage } = await getAll();
  const site = sites[domain];
  if (!site) return false;
  const used = (usage[todayKey()] || {})[domain] || 0;
  return used >= site.limitMinutes * 60;
}

// ---------- checkpointing ----------

// Flush whatever time has accrued since `state.since` for `state.domain`
// into today's usage, then optionally start a new tracking window.
async function checkpoint({ restart = false } = {}) {
  const { sites, state } = await getAll();
  const now = Date.now();

  if (state.domain && state.since && sites[state.domain]) {
    const elapsed = Math.round((now - state.since) / 1000);
    await addUsage(state.domain, elapsed);
  }

  if (restart && state.domain && sites[state.domain]) {
    await setState({ domain: state.domain, since: now });
  } else if (!restart) {
    await setState({ domain: state.domain, since: null });
  }
}

// ---------- figuring out "what's active right now" ----------

async function computeActiveDomain() {
  const win = await chrome.windows.getLastFocused({ populate: false });
  if (!win || !win.focused) return null;

  const idleState = await chrome.idle.queryState(IDLE_THRESHOLD_SECONDS);
  if (idleState !== "active") return null;

  const [tab] = await chrome.tabs.query({ active: true, windowId: win.id });
  if (!tab || !tab.url) return null;

  return getDomain(tab.url);
}

async function refreshActive() {
  const { sites, state } = await getAll();
  const domain = await computeActiveDomain();
  const trackable = domain && sites[domain] ? domain : null;

  if (state.domain !== trackable) {
    // stop tracking whatever we were tracking, start tracking the new one
    await checkpoint({ restart: false });
    await setState({ domain: trackable, since: trackable ? Date.now() : null });
  }

  if (trackable && (await isOverLimit(trackable))) {
    await enforceBlock(trackable);
  }
}

// ---------- enforcement ----------

async function enforceBlock(domain) {
  const blockedUrl = chrome.runtime.getURL(
    `blocked/blocked.html?site=${encodeURIComponent(domain)}`
  );
  const tabs = await chrome.tabs.query({
    url: [`*://${domain}/*`, `*://*.${domain}/*`],
  });
  for (const tab of tabs) {
    if (tab.url && tab.url.startsWith(chrome.runtime.getURL(""))) continue;
    chrome.tabs.update(tab.id, { url: blockedUrl });
  }
  // stop the clock on this domain now that it's blocked
  const { state } = await getAll();
  if (state.domain === domain) {
    await setState({ domain: null, since: null });
  }
}

// pre-empt navigation to an already-blocked domain (avoids a flash of content)
chrome.webNavigation.onBeforeNavigate.addListener(async (details) => {
  if (details.frameId !== 0) return;
  const domain = getDomain(details.url);
  if (!domain) return;
  if (await isOverLimit(domain)) {
    const blockedUrl = chrome.runtime.getURL(
      `blocked/blocked.html?site=${encodeURIComponent(domain)}`
    );
    chrome.tabs.update(details.tabId, { url: blockedUrl });
  }
});

// ---------- permanent blacklist (declarativeNetRequest) ----------

function blacklistBlockedPath(domain) {
  return `/blocked/blocked.html?site=${encodeURIComponent(domain)}&reason=blacklist`;
}

// Rebuilds every dynamic rule from storage. Calls are chained so two
// overlapping syncs can never collide on rule ids.
let ruleSync = Promise.resolve();

function syncBlacklistRules() {
  ruleSync = ruleSync
    .catch(() => {})
    .then(async () => {
      const { blacklist } = await getAll();
      const existing = await chrome.declarativeNetRequest.getDynamicRules();
      await chrome.declarativeNetRequest.updateDynamicRules({
        removeRuleIds: existing.map((rule) => rule.id),
        addRules: Object.keys(blacklist)
          .sort()
          .map((domain, i) => ({
            id: i + 1,
            priority: 1,
            action: {
              type: "redirect",
              redirect: { extensionPath: blacklistBlockedPath(domain) },
            },
            // requestDomains also matches subdomains (m.example.com, ...)
            condition: { requestDomains: [domain], resourceTypes: ["main_frame"] },
          })),
      });
    });
  return ruleSync;
}

// Rules only catch new navigations; push already-open tabs to the blocked page.
async function sweepOpenTabs() {
  const { blacklist } = await getAll();
  if (!Object.keys(blacklist).length) return;
  const tabs = await chrome.tabs.query({ url: ["http://*/*", "https://*/*"] });
  for (const tab of tabs) {
    const domain = LuminaData.matchDomain(getDomain(tab.url) || "", blacklist);
    if (domain) {
      chrome.tabs.update(tab.id, {
        url: chrome.runtime.getURL(blacklistBlockedPath(domain).slice(1)),
      });
    }
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.blacklist) syncBlacklistRules();
});

// ---------- event wiring ----------

chrome.tabs.onActivated.addListener(() => refreshActive());
chrome.tabs.onUpdated.addListener((_id, changeInfo) => {
  if (changeInfo.status === "complete" || changeInfo.url) refreshActive();
});
chrome.windows.onFocusChanged.addListener(() => refreshActive());

chrome.idle.setDetectionInterval(IDLE_THRESHOLD_SECONDS);
chrome.idle.onStateChanged.addListener(async (newState) => {
  if (newState === "active") {
    await refreshActive();
  } else {
    await checkpoint({ restart: false });
  }
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === TICK_ALARM) {
    checkpoint({ restart: true }).then(() => refreshActive());
  }
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(TICK_ALARM, { periodInMinutes: TICK_MINUTES });
  syncBlacklistRules();
});
chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(TICK_ALARM, { periodInMinutes: TICK_MINUTES });
  syncBlacklistRules();
  refreshActive();
});

// ---------- messaging API for popup / dashboard ----------

// Messages are handled one at a time: every handler reads storage, edits it and
// writes it back, so overlapping handlers would silently overwrite each other.
let messageQueue = Promise.resolve();

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  messageQueue = messageQueue.catch(() => {}).then(async () => {
    // flush pending time so callers always see fresh numbers
    await checkpoint({ restart: true });
    const { sites, usage, blacklist, deleted } = await getAll();

    switch (msg.type) {
      case "GET_SNAPSHOT": {
        sendResponse({ sites, blacklist, todayKey: todayKey(), usage });
        break;
      }
      case "ADD_SITE": {
        const domain = getDomain(
          msg.domain.includes("://") ? msg.domain : `https://${msg.domain}`
        ) || msg.domain.replace(/^www\./, "").trim().toLowerCase();
        const now = Date.now();
        sites[domain] = { limitMinutes: msg.limitMinutes, addedAt: now, updatedAt: now };
        await chrome.storage.local.set({ sites });
        sendResponse({ ok: true, domain });
        break;
      }
      case "UPDATE_SITE": {
        if (sites[msg.domain]) {
          sites[msg.domain].limitMinutes = msg.limitMinutes;
          sites[msg.domain].updatedAt = Date.now();
          await chrome.storage.local.set({ sites });
        }
        sendResponse({ ok: true });
        break;
      }
      case "REMOVE_SITE": {
        delete sites[msg.domain];
        deleted.sites[msg.domain] = Date.now();
        await chrome.storage.local.set({ sites, deleted });
        await refreshActive();
        sendResponse({ ok: true });
        break;
      }
      case "ADD_BLACKLIST": {
        const domain = LuminaData.normalizeDomain(msg.domain);
        if (!domain) {
          sendResponse({ ok: false, error: "Tên trang không hợp lệ." });
          break;
        }
        const now = Date.now();
        blacklist[domain] = {
          addedAt: blacklist[domain] ? blacklist[domain].addedAt : now,
          updatedAt: now,
        };
        await chrome.storage.local.set({ blacklist });
        await syncBlacklistRules();
        await sweepOpenTabs();
        sendResponse({ ok: true, domain });
        break;
      }
      case "REMOVE_BLACKLIST": {
        delete blacklist[msg.domain];
        deleted.blacklist[msg.domain] = Date.now();
        await chrome.storage.local.set({ blacklist, deleted });
        await syncBlacklistRules();
        sendResponse({ ok: true });
        break;
      }
      case "EXPORT_DATA": {
        sendResponse({
          ok: true,
          data: LuminaData.buildExport({ sites, blacklist, deleted }),
        });
        break;
      }
      case "IMPORT_DATA": {
        // msg.payload: parsed JSON from the file; msg.mode: "merge" (default) | "replace"
        const result = LuminaData.sanitizeImport(msg.payload);
        if (!result.ok) {
          sendResponse(result);
          break;
        }
        const next =
          msg.mode === "replace"
            ? result.data
            : LuminaData.mergeData({ sites, blacklist, deleted }, result.data);
        await chrome.storage.local.set({
          sites: next.sites,
          blacklist: next.blacklist,
          deleted: next.deleted,
        });
        await syncBlacklistRules();
        await sweepOpenTabs();
        await refreshActive();
        sendResponse({
          ok: true,
          skipped: result.skipped,
          counts: {
            sites: Object.keys(next.sites).length,
            blacklist: Object.keys(next.blacklist).length,
          },
        });
        break;
      }
      default:
        sendResponse({ ok: false, error: "unknown message type" });
    }
  });
  return true; // keep the message channel open for the async response
});
