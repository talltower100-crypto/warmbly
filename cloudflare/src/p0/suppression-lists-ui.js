// Suppression Lists + Import Leads UI (Leads tab). Embedded script uses
// string concatenation only; every user value goes through esc()/q().
export const SUPPRESSION_LISTS_UI = `<script>
window._slLists = [];
window._slCampaigns = [];
window._slFilePayload = null;
window._liLists = [];
window._liCampaigns = [];
window._liFilePayload = null;
window._liPreview = null;

function slReadFile(input, statusId, slot) {
  var file = input && input.files && input.files[0];
  if (!file) return;
  var status = el(statusId);
  var isXlsx = String(file.name || "").toLowerCase().slice(-5) === ".xlsx";
  var reader = new FileReader();
  reader.onload = function () {
    if (isXlsx) {
      var bytes = new Uint8Array(reader.result);
      var bin = "";
      for (var i = 0; i < bytes.length; i += 8192) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
      }
      window[slot] = { file_base64: btoa(bin), filename: file.name };
    } else {
      window[slot] = { csv: String(reader.result || ""), filename: file.name };
    }
    if (status) status.textContent = "Selected file: " + file.name;
  };
  reader.onerror = function () { toast("That file could not be read.", "error"); };
  if (isXlsx) reader.readAsArrayBuffer(file); else reader.readAsText(file);
}
function slScopeLabel(list) {
  if (list.workspace_wide) return badge("Workspace-wide", "badge-blue");
  var names = (list.campaigns || []).map(function (c) { return c.name; }).join(", ");
  return badge("Selected campaigns", "badge-amber")
    + (names ? '<div class="muted">' + esc(names) + "</div>" : '<div class="muted">No campaigns selected yet</div>');
}
function viewSuppressionLists() {
  loading("Suppression Lists");
  Promise.all([safe(api("/api/suppression-lists"), []), safe(api("/api/campaigns"), [])]).then(function (r) {
    window._slLists = listOf(r[0]);
    window._slCampaigns = listOf(r[1]);
    var rows = window._slLists.map(function (list) {
      return '<tr><td><span class="strong">' + esc(list.name) + '</span>'
        + (list.description ? '<div class="muted">' + esc(list.description) + "</div>" : "") + "</td>"
        + "<td>" + slScopeLabel(list) + "</td>"
        + "<td>" + (list.entry_count || 0) + " entries"
        + '<div class="muted">' + (list.email_count || 0) + " emails, " + (list.domain_count || 0) + " domains</div></td>"
        + '<td class="muted">' + fmtDate(list.updated_at) + "</td>"
        + '<td><div class="row-tight">'
        + '<button class="btn-ghost btn-sm" onclick="slViewEntries(' + q(list.id) + ')">Entries</button>'
        + '<button class="btn-ghost btn-sm" onclick="slViewEntries(' + q(list.id) + ')">Add entries</button>'
        + '<button class="btn-ghost btn-sm" onclick="slExportList(' + q(list.id) + "," + q(list.name) + ')">Export CSV</button>'
        + '<button class="btn-ghost btn-sm" onclick="slEditList(' + q(list.id) + ')">Edit</button>'
        + '<button class="btn-danger btn-sm" onclick="slDeleteList(' + q(list.id) + "," + q(list.name) + ')">Delete</button>'
        + "</div></td></tr>";
    });
    shell(head("Suppression Lists",
      "Named lists of emails and domains that must never be emailed. Workspace-wide lists apply everywhere; scoped lists apply only to the campaigns you select, including their subsequences.",
      '<button class="btn" onclick="slNewList()">New suppression list</button>'
      + '<button class="btn-ghost" onclick="go(' + q("settings-blocklist") + ')">Block List</button>')
      + '<div class="card"><p class="muted" style="margin:0">Suppression lists are separate from the Block List and from unsubscribe records, and all three are enforced together at campaign launch and again at send time. Removing an entry here re-enables an address unless another list, the Block List, or an unsubscribe record still covers it.</p></div>'
      + (rows.length ? table(["List", "Applies to", "Entries", "Updated", "Actions"], rows)
        : emptyState("No suppression lists yet",
            "Create a list for existing customers, competitors, or anyone who must never receive a campaign, then paste addresses or upload a CSV or XLSX file.",
            '<button class="btn" onclick="slNewList()">New suppression list</button>')));
  }).catch(function (e) { failView("Suppression Lists", e); });
}
function slCampaignChecks(prefix, selectedIds) {
  if (!window._slCampaigns.length) {
    return '<p class="help">No campaigns yet. Create a campaign first, or keep this list workspace-wide.</p>';
  }
  return window._slCampaigns.map(function (c) {
    var checked = (selectedIds || []).indexOf(String(c.id)) >= 0 ? " checked" : "";
    return '<div class="check-row"><input class="' + prefix + '-camp-check" type="checkbox" value="'
      + esc(c.id) + '"' + checked + '><div><label>' + esc(c.name) + "</label></div></div>";
  }).join("");
}
function slListFormHtml(prefix, list) {
  list = list || {};
  var scope = list.workspace_wide === false ? "campaigns" : "workspace";
  return '<label for="' + prefix + '-name">List name</label>'
    + '<input id="' + prefix + '-name" placeholder="Existing customers" value="' + esc(list.name || "") + '">'
    + '<label for="' + prefix + '-desc">Description (optional)</label>'
    + '<input id="' + prefix + '-desc" placeholder="Why these addresses are suppressed" value="' + esc(list.description || "") + '">'
    + '<label for="' + prefix + '-scope">Applies to</label>'
    + '<select id="' + prefix + '-scope" onchange="slScopeChanged(' + q(prefix) + ')">'
    + '<option value="workspace"' + (scope === "workspace" ? " selected" : "") + ">Whole workspace (every campaign)</option>"
    + '<option value="campaigns"' + (scope === "campaigns" ? " selected" : "") + ">Selected campaigns only</option></select>"
    + '<div id="' + prefix + '-campaigns" style="display:' + (scope === "campaigns" ? "block" : "none") + '">'
    + '<label>Campaigns</label>' + slCampaignChecks(prefix, list.campaign_ids || []) + "</div>";
}
function slScopeChanged(prefix) {
  var scope = val(prefix + "-scope");
  var box = el(prefix + "-campaigns");
  if (box) box.style.display = scope === "campaigns" ? "block" : "none";
}
function slGatherList(prefix) {
  var scope = val(prefix + "-scope");
  var campaignIds = [];
  document.querySelectorAll("." + prefix + "-camp-check").forEach(function (node) {
    if (node.checked) campaignIds.push(node.value);
  });
  return { name: val(prefix + "-name"), description: val(prefix + "-desc"),
    workspace_wide: scope !== "campaigns", campaign_ids: campaignIds };
}
function slNewList() {
  window._slFilePayload = null;
  openModal("New suppression list",
    slListFormHtml("sl-new", null)
    + '<label for="sl-new-paste">Add entries now (optional)</label>'
    + '<textarea id="sl-new-paste" rows="6" placeholder="person@company.com' + NL + "competitor.com" + NL + '*@never.example.com"></textarea>'
    + '<p class="help">One email or domain per line, or paste CSV with kind, value and reason columns.</p>'
    + '<label for="sl-new-file">Or upload a CSV or XLSX file</label>'
    + '<input id="sl-new-file" type="file" accept=".csv,.xlsx,.txt" onchange="slReadFile(this,' + q("sl-new-file-status") + "," + q("_slFilePayload") + ')">'
    + '<p class="help" id="sl-new-file-status"></p>'
    + '<div class="row" style="margin-top:20px"><button class="btn" onclick="slCreateList()">Create list</button>'
    + '<button class="btn-ghost" onclick="closeForm()">Cancel</button></div>', true);
}
function slCreateList() {
  var body = slGatherList("sl-new");
  if (!body.name) { formError(new Error("Give the suppression list a name.")); return; }
  if (!body.workspace_wide && !body.campaign_ids.length) {
    formError(new Error("Select at least one campaign, or apply the list to the whole workspace.")); return;
  }
  var paste = val("sl-new-paste");
  if (paste) body.text = paste;
  if (window._slFilePayload) {
    if (window._slFilePayload.csv) body.csv = window._slFilePayload.csv;
    if (window._slFilePayload.file_base64) body.file_base64 = window._slFilePayload.file_base64;
    body.filename = window._slFilePayload.filename;
  }
  api("/api/suppression-lists", { method: "POST", body: body }).then(function (r) {
    closeForm();
    var bulk = r && r.bulk;
    toast(bulk
      ? "List created. " + bulk.added + " entries added, " + bulk.duplicates + " duplicates, " + bulk.invalid + " invalid."
      : "Suppression list created.", "success");
    render();
  }).catch(function (e) { formError(e); });
}
function slEditList(id) {
  var list = window._slLists.filter(function (l) { return String(l.id) === String(id); })[0];
  if (!list) return;
  openModal("Edit suppression list",
    slListFormHtml("sl-edit", list)
    + '<div class="row" style="margin-top:20px"><button class="btn" onclick="slSaveList(' + q(id) + ')">Save list</button>'
    + '<button class="btn-ghost" onclick="closeForm()">Cancel</button></div>', true);
}
function slSaveList(id) {
  var body = slGatherList("sl-edit");
  if (!body.name) { formError(new Error("Give the suppression list a name.")); return; }
  if (!body.workspace_wide && !body.campaign_ids.length) {
    formError(new Error("Select at least one campaign, or apply the list to the whole workspace.")); return;
  }
  api("/api/suppression-lists/" + id, { method: "PATCH", body: body }).then(function (r) {
    closeForm();
    toast("Suppression list saved." + (r && r.cancelled_sends
      ? " Queued sends cancelled: " + r.cancelled_sends + "." : ""), "success");
    render();
  }).catch(function (e) { formError(e); });
}
function slDeleteList(id, name) {
  confirmModal("Delete this suppression list?",
    name + " and its entries will be removed. Addresses covered only by this list can be emailed again; the Block List and unsubscribe records still apply.",
    "Delete list", function () {
      return api("/api/suppression-lists/" + id, { method: "DELETE" }).then(function () {
        toast("Suppression list deleted.", "success"); render();
      });
    });
}
function slViewEntries(id) {
  window._slFilePayload = null;
  api("/api/suppression-lists/" + id).then(function (list) {
    var entries = list.entries || [];
    var rows = entries.map(function (e) {
      return '<tr><td><span class="strong">' + esc(e.value) + "</span></td><td>"
        + badge(e.kind, e.kind === "domain" ? "badge-amber" : "badge-blue") + "</td><td>"
        + esc(e.reason || "—") + '</td><td class="muted">' + fmtDate(e.created_at) + "</td>"
        + '<td><button class="btn-danger btn-sm" onclick="slRemoveEntry(' + q(id) + "," + q(e.id) + "," + q(e.value) + ')">Remove</button></td></tr>';
    });
    openModal(list.name + " — entries",
      '<p class="sub">' + (list.workspace_wide
        ? "Applies to the whole workspace."
        : "Applies to selected campaigns: " + esc((list.campaigns || []).map(function (c) { return c.name; }).join(", ") || "none selected") + ".")
      + " " + (list.entry_count || 0) + " entries. Removing an entry re-enables it unless another suppression still covers it.</p>"
      + '<label for="sl-add-paste">Add entries</label>'
      + '<textarea id="sl-add-paste" rows="5" placeholder="person@company.com' + NL + 'competitor.com"></textarea>'
      + '<p class="help">Paste emails or domains, one per line, or CSV with kind, value and reason columns.</p>'
      + '<label for="sl-add-file">Or upload a CSV or XLSX file</label>'
      + '<input id="sl-add-file" type="file" accept=".csv,.xlsx,.txt" onchange="slReadFile(this,' + q("sl-add-file-status") + "," + q("_slFilePayload") + ')">'
      + '<p class="help" id="sl-add-file-status"></p>'
      + '<div class="row" style="margin:12px 0 20px"><button class="btn" onclick="slAddEntries(' + q(id) + ')">Add entries</button>'
      + '<button class="btn-ghost" onclick="slExportList(' + q(id) + "," + q(list.name) + ')">Export CSV</button></div>'
      + (rows.length ? table(["Entry", "Kind", "Reason", "Added", ""], rows)
        : emptyState("No entries yet", "Add emails or domains above, by paste or file upload.", ""))
      + '<div class="row" style="margin-top:20px"><button class="btn" onclick="closeForm();render()">Done</button></div>', true);
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function slAddEntries(id) {
  var body = {};
  var paste = val("sl-add-paste");
  if (paste) body.text = paste;
  if (window._slFilePayload) {
    if (window._slFilePayload.csv) body.csv = window._slFilePayload.csv;
    if (window._slFilePayload.file_base64) body.file_base64 = window._slFilePayload.file_base64;
    body.filename = window._slFilePayload.filename;
  }
  if (!body.text && !body.csv && !body.file_base64) {
    formError(new Error("Paste entries or choose a CSV or XLSX file first.")); return;
  }
  api("/api/suppression-lists/" + id + "/entries", { method: "POST", body: body }).then(function (r) {
    toast(r.added + " entries added, " + r.duplicates + " duplicates, " + r.invalid + " invalid."
      + (r.cancelled_sends ? " Queued sends cancelled: " + r.cancelled_sends + "." : ""), "success");
    slViewEntries(id);
  }).catch(function (e) { formError(e); });
}
function slRemoveEntry(listId, entryId, value) {
  confirmModal("Remove this entry?",
    value + " will be allowed again unless another suppression list, the Block List, or an unsubscribe record still covers it.",
    "Remove entry", function () {
      return api("/api/suppression-lists/" + listId + "/entries/" + entryId, { method: "DELETE" })
        .then(function (r) {
          toast(r && r.remaining_suppression
            ? "Entry removed, but another suppression still covers this address."
            : "Entry removed. This address can be emailed again.",
            r && r.remaining_suppression ? "error" : "success");
          slViewEntries(listId);
        });
    });
}
function slExportList(id, name) {
  fetch("/api/suppression-lists/" + id + "/export", {
    headers: token ? { Authorization: "Bearer " + token } : {}
  }).then(function (r) {
    if (!r.ok) throw new Error("Export failed (" + r.status + ")");
    return r.text();
  }).then(function (csv) {
    downloadText(String(name || "suppression-list").replace(/[^a-z0-9]+/gi, "-").toLowerCase() + ".csv", csv, "text/csv");
    toast("Suppression list exported as CSV.", "success");
  }).catch(function (e) { toast(e.message || e, "error"); });
}

// ---------- Import Leads (CSV + XLSX) ----------
function viewLeadImport() {
  loading("Import Leads");
  Promise.all([safe(api("/api/lists"), []), safe(api("/api/campaigns"), [])]).then(function (r) {
    window._liLists = listOf(r[0]);
    window._liCampaigns = listOf(r[1]);
    var listOptions = '<option value="">No lead list</option>' + window._liLists.map(function (l) {
      return '<option value="' + esc(l.id) + '">' + esc(l.name) + " (" + (l.contact_count || 0) + " contacts)</option>";
    }).join("");
    var campaignOptions = '<option value="">No campaign</option>' + window._liCampaigns.map(function (c) {
      return '<option value="' + esc(c.id) + '">' + esc(c.name) + " (" + esc(String(c.status || "draft").replace(/_/g, " ")) + ")</option>";
    }).join("");
    shell(head("Import Leads",
      "Import contacts from a CSV or XLSX file. Columns are matched automatically and you can correct the mapping before importing. Blocked, suppressed and unsubscribed addresses are skipped and counted.",
      '<button class="btn-ghost" onclick="go(' + q("contacts") + ')">Contacts</button>'
      + '<button class="btn-ghost" onclick="go(' + q("suppression-lists") + ')">Suppression Lists</button>')
      + '<div class="card"><h2>1. Choose a file or paste rows</h2>'
      + '<label for="li-file">CSV or XLSX file</label>'
      + '<input id="li-file" type="file" accept=".csv,.xlsx,.txt" onchange="slReadFile(this,' + q("li-file-status") + "," + q("_liFilePayload") + ')">'
      + '<p class="help" id="li-file-status">The first worksheet is read. An email column is required; it is detected from the header or from the values.</p>'
      + '<label for="li-paste">Or paste CSV rows</label>'
      + '<textarea id="li-paste" rows="7" placeholder="email, first name, last name, company' + NL + 'ada@example.com, Ada, Lovelace, Analytical Engines"></textarea>'
      + "<h2>2. Choose where leads go</h2>"
      + '<label for="li-list">Add to lead list</label><select id="li-list">' + listOptions + "</select>"
      + '<label for="li-new-list">Or create a new lead list</label>'
      + '<input id="li-new-list" placeholder="Q3 outbound leads">'
      + '<label for="li-campaign">And add directly to campaign</label><select id="li-campaign">' + campaignOptions + "</select>"
      + '<p class="help">Leads added to an active campaign are scheduled right away, subject to its caps and suppression checks. Leads added to a draft campaign wait for launch.</p>'
      + '<div class="check-row"><input id="li-overwrite" type="checkbox"><div>'
      + '<label for="li-overwrite">Update existing contacts</label>'
      + '<p class="help">When off, contacts that already exist are counted as duplicates and left unchanged.</p></div></div>'
      + '<div class="row" style="margin-top:16px">'
      + '<button class="btn-ghost" onclick="liPreview()">Preview columns</button>'
      + '<button class="btn" onclick="liImport()">Import leads</button></div></div>'
      + '<div id="li-results"></div>');
  }).catch(function (e) { failView("Import Leads", e); });
}
function liPayload() {
  var paste = val("li-paste");
  if (paste) return { csv: paste };
  if (window._liFilePayload) return window._liFilePayload;
  return null;
}
function liFieldLabel(field) {
  var labels = { email: "Email (required)", first_name: "First name", last_name: "Last name",
    full_name: "Full name", company: "Company", title: "Job title", phone: "Phone", website: "Website" };
  return labels[field] || field;
}
function liPreview() {
  var payload = liPayload();
  if (!payload) { toast("Choose a CSV or XLSX file, or paste CSV rows first.", "error"); return; }
  api("/api/lead-import/preview", { method: "POST", body: payload }).then(function (preview) {
    window._liPreview = preview;
    var fields = ["email", "first_name", "last_name", "full_name", "company", "title", "phone", "website"];
    var mappingRows = fields.map(function (field) {
      var options = '<option value="">Do not import</option>' + preview.headers.map(function (h) {
        return '<option value="' + esc(h) + '"'
          + (preview.mapping[field] === h ? " selected" : "") + ">" + esc(h) + "</option>";
      }).join("");
      return "<tr><td>" + esc(liFieldLabel(field)) + '</td><td><select id="li-map-' + field
        + '" aria-label="Column for ' + esc(liFieldLabel(field)) + '">' + options + "</select></td></tr>";
    });
    var custom = (preview.custom_columns || []).map(function (c) {
      return c.header + " as {{" + c.field + "}}";
    }).join(", ");
    var sampleKeys = preview.sample && preview.sample[0] ? Object.keys(preview.sample[0]) : [];
    var sampleRows = (preview.sample || []).map(function (row) {
      return "<tr>" + sampleKeys.map(function (k) { return "<td>" + esc(row[k] || "—") + "</td>"; }).join("") + "</tr>";
    });
    el("li-results").innerHTML = '<div class="card"><h2>Column mapping</h2>'
      + '<p class="sub">' + preview.total_rows + " rows found in the " + esc(String(preview.format || "").toUpperCase())
      + " file. Correct any column below, then choose Import leads. Extra columns are kept as custom fields"
      + (custom ? ": " + esc(custom) : "") + ".</p>"
      + table(["Lead field", "File column"], mappingRows)
      + (sampleRows.length ? "<h2>Sample rows</h2>" + table(sampleKeys, sampleRows) : "")
      + "</div>";
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function liImport() {
  var payload = liPayload();
  if (!payload) { toast("Choose a CSV or XLSX file, or paste CSV rows first.", "error"); return; }
  var body = {};
  Object.keys(payload).forEach(function (k) { body[k] = payload[k]; });
  if (window._liPreview) {
    var mapping = {};
    ["email", "first_name", "last_name", "full_name", "company", "title", "phone", "website"].forEach(function (field) {
      var node = el("li-map-" + field);
      if (node && node.value) mapping[field] = node.value;
    });
    if (!mapping.email) { toast("Map a column to Email before importing.", "error"); return; }
    body.mapping = mapping;
  }
  if (val("li-list")) body.list_id = val("li-list");
  if (val("li-new-list")) body.list_name = val("li-new-list");
  if (val("li-campaign")) body.campaign_id = val("li-campaign");
  var overwrite = el("li-overwrite");
  body.overwrite = !!(overwrite && overwrite.checked);
  api("/api/lead-import", { method: "POST", body: body }).then(function (r) {
    var s = r.stats || {};
    var statRows = [
      ["Imported", s.imported || 0], ["Created", s.created || 0], ["Updated", s.updated || 0],
      ["Skipped", s.skipped || 0], ["Duplicates", s.duplicate || 0],
      ["Blocked (Block List)", s.blocked || 0], ["Suppressed (suppression lists)", s.suppressed || 0],
      ["Unsubscribed", s.unsubscribed || 0], ["Invalid email", s.invalid || 0],
      ["Added to lists", s.list_added || 0]
    ].map(function (pair) {
      return '<tr><td>' + esc(pair[0]) + '</td><td><span class="strong">' + pair[1] + "</span></td></tr>";
    });
    var resultRows = (r.results || []).slice(0, 100).map(function (row) {
      return "<tr><td>" + esc(row.email || "—") + "</td><td>"
        + badge(String(row.status || "").replace(/_/g, " "),
            row.status === "imported" || row.status === "updated" ? "badge-green" : "badge-gray")
        + "</td></tr>";
    });
    var launchNote = "";
    if (r.campaign) {
      launchNote = '<p class="sub">Added to campaign ' + esc(r.campaign.name) + "."
        + (r.campaign_launch && r.campaign_launch.scheduled != null
          ? " Scheduled sends: " + r.campaign_launch.scheduled + "."
          : " Sends are scheduled when the campaign launches or next runs.")
        + "</p>";
    }
    el("li-results").innerHTML = '<div class="card"><h2>Import finished</h2>'
      + '<p class="sub">' + (s.imported || 0) + " of " + (s.total || 0) + " rows imported"
      + (r.list ? " into " + esc(r.list.name) : "") + ".</p>" + launchNote
      + table(["Result", "Count"], statRows)
      + (resultRows.length ? "<h2>Row results</h2>" + table(["Email", "Status"], resultRows) : "")
      + '<div class="row" style="margin-top:16px"><button class="btn" onclick="go(' + q("contacts") + ')">View contacts</button></div></div>';
    toast("Import finished: " + (s.imported || 0) + " imported, " + (s.skipped || 0) + " skipped.", "success");
  }).catch(function (e) { toast(e.message || e, "error"); });
}
if (window.registerSection) {
  registerSection("suppression-lists", "Suppression Lists", viewSuppressionLists);
  registerSection("lead-import", "Import Leads", viewLeadImport);
}
</script>`;
