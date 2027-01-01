// Warmbly Lead Capture — popup.
// Flow: read visible fields from the active tab (content.js), let the user
// review/edit, then save through the Warmbly API with their API key:
//   GET  /api/lists, GET /api/campaigns, GET /api/global-lists (picker)
//   POST /api/contacts/import { contacts: [...], list_id? }
//   POST /api/chrome-extension/quick-action (global list destination)
// A campaign destination saves into that campaign's list when it has one.
(function () {
  var DEFAULT_BASE = "https://warmbly.talltower100.workers.dev";
  var fields = ["first_name", "last_name", "email", "title", "company"];
  var sourceUrl = "";

  function el(id) { return document.getElementById(id); }
  function status(message, kind) {
    var node = el("status");
    node.textContent = message || "";
    node.className = kind || "";
  }
  function settings() {
    return new Promise(function (resolve) {
      chrome.storage.local.get(["base_url", "api_key"], function (stored) {
        resolve({
          base_url: (stored.base_url || DEFAULT_BASE).replace(/\/$/, ""),
          api_key: stored.api_key || "",
        });
      });
    });
  }
  function api(cfg, path, options) {
    options = options || {};
    return fetch(cfg.base_url + path, {
      method: options.method || "GET",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": cfg.api_key,
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (json) {
        if (!res.ok || json.ok === false) {
          throw new Error(json.error || "Warmbly request failed (" + res.status + ")");
        }
        return json.data != null ? json.data : json;
      });
    });
  }
  function fill(lead) {
    fields.forEach(function (name) {
      if (lead && lead[name]) el(name).value = lead[name];
    });
    sourceUrl = (lead && lead.source_url) || "";
    if (lead && !lead.email) {
      status("No email was visible on this page. Add one to save this lead.", "");
    }
  }
  function extractFromTab() {
    chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
      var tab = tabs && tabs[0];
      if (!tab || !tab.id || !/^https:/.test(tab.url || "")) {
        status("Open a profile or company page, then click the extension.", "");
        return;
      }
      chrome.tabs.sendMessage(tab.id, { type: "warmbly:extract" }, function (lead) {
        if (chrome.runtime.lastError || !lead) {
          // Content script may not be injected on an already-open tab yet.
          chrome.scripting.executeScript(
            { target: { tabId: tab.id }, files: ["content.js"] },
            function () {
              chrome.tabs.sendMessage(tab.id, { type: "warmbly:extract" },
                function (retry) { fill(retry || {}); });
            });
          return;
        }
        fill(lead);
      });
    });
  }
  function loadDestinations(cfg) {
    if (!cfg.api_key) {
      el("settings").open = true;
      status("Add your Warmbly API key below to connect.", "");
      return;
    }
    Promise.all([
      api(cfg, "/api/lists").catch(function () { return []; }),
      api(cfg, "/api/campaigns").catch(function () { return []; }),
      api(cfg, "/api/global-lists").catch(function () { return []; }),
    ]).then(function (results) {
      var select = el("destination");
      (results[0] || []).forEach(function (list) {
        var option = document.createElement("option");
        option.value = "list:" + list.id;
        option.textContent = "List: " + list.name;
        select.appendChild(option);
      });
      (results[2] || []).forEach(function (list) {
        var option = document.createElement("option");
        option.value = "global:" + list.id;
        option.textContent = "Global list: " + list.name;
        select.appendChild(option);
      });
      (results[1] || []).forEach(function (campaign) {
        var option = document.createElement("option");
        option.value = "campaign:" + campaign.id + ":" + (campaign.list_id || "");
        option.textContent = "Campaign: " + campaign.name;
        select.appendChild(option);
      });
    }).catch(function (err) { status(err.message, "err"); });
  }
  function saveLead() {
    var lead = {};
    fields.forEach(function (name) { lead[name] = el(name).value.trim(); });
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(lead.email)) {
      status("Enter a valid email address before saving.", "err");
      return;
    }
    var destination = el("destination").value;
    var listId = null;
    var campaignNote = "";
    if (destination.indexOf("list:") === 0) listId = destination.slice(5);
    if (destination.indexOf("campaign:") === 0) {
      var parts = destination.split(":");
      listId = parts[2] || null;
      if (!listId) campaignNote = " That campaign has no list yet, so the lead was saved to contacts; add it to the campaign list in Warmbly.";
    }
    el("save").disabled = true;
    status("Saving...", "");
    settings().then(function (cfg) {
      if (!cfg.api_key) throw new Error("Add your Warmbly API key in connection settings first.");
      if (destination.indexOf("global:") === 0) {
        return api(cfg, "/api/chrome-extension/quick-action", {
          method: "POST",
          body: { action: "save_to_global_list", global_list_id: destination.slice(7), lead: lead },
        }).then(function (r) {
          return { imported: r.created ? 1 : 0, skipped: r.matched_existing ? 1 : 0 };
        });
      }
      return api(cfg, "/api/contacts/import", {
        method: "POST",
        body: { contacts: [lead], list_id: listId || undefined },
      });
    }).then(function (result) {
      var saved = result && (result.imported || result.skipped);
      status(saved
        ? "Saved to Warmbly." + (result.skipped ? " This lead already existed, so it was matched instead of duplicated." : "") + campaignNote
        : "Saved to Warmbly." + campaignNote, "ok");
    }).catch(function (err) {
      status(err.message, "err");
    }).then(function () { el("save").disabled = false; });
  }

  el("save").addEventListener("click", saveLead);
  el("save_settings").addEventListener("click", function () {
    var base = el("base_url").value.trim() || DEFAULT_BASE;
    var key = el("api_key").value.trim();
    // A self-hosted Warmbly origin needs its own host permission.
    var origin = base.replace(/\/$/, "") + "/*";
    var store = function () {
      chrome.storage.local.set({ base_url: base, api_key: key }, function () {
        status("Connection saved.", "ok");
        settings().then(loadDestinations);
      });
    };
    if (chrome.permissions && chrome.permissions.request) {
      chrome.permissions.request({ origins: [origin] }, function () { store(); });
    } else store();
  });

  settings().then(function (cfg) {
    el("base_url").value = cfg.base_url;
    if (cfg.api_key) el("api_key").value = cfg.api_key;
    loadDestinations(cfg);
  });
  extractFromTab();
})();
