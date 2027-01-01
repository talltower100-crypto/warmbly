// Checklist Plus UI: reply categories, out-of-office handling, provider
// matching, hosted images, global block list, writing help, spam check,
// rich text editor and full campaign duplication.
// Coordinator note: registerSection id is "checklist-plus". Map it to the
// Campaigns or Settings tab. window.WarmblyRichText.mount(element, options)
// is the reusable editor the step editor should mount; options are
// { initialHtml, variables: ["first_name", ...], onChange(html, text) }.
export const CHECKLIST_PLUS_UI = `<script>
window._cpSettings = null;
window._cpCampaigns = [];
window._cpImages = [];
var CP_CATEGORIES = [
  ["interested", "Interested"], ["positive", "Positive"],
  ["meeting_booked", "Meeting booked"], ["meeting_completed", "Meeting completed"],
  ["closed", "Closed"], ["referral", "Referral"], ["question", "Question"],
  ["not_interested", "Not interested"], ["wrong_person", "Wrong person"]
];
function cpWrapStyle() { return "overflow-wrap:anywhere;word-break:normal;white-space:normal"; }
function cpCard(title, note, body) {
  return '<div class="card" style="margin-bottom:18px;' + cpWrapStyle() + '"><h2>' + esc(title) + "</h2>"
    + (note ? '<p class="muted">' + esc(note) + "</p>" : "") + body + "</div>";
}
function cpList(r) {
  if (Array.isArray(r)) return r;
  if (r && Array.isArray(r.data)) return r.data;
  if (r && Array.isArray(r.campaigns)) return r.campaigns;
  return [];
}
function viewChecklistPlus() {
  loading("Checklist Plus");
  Promise.all([
    safe(api("/api/checklist-plus/settings"), {}),
    safe(api("/api/checklist-plus/stats/reply-metrics"), {}),
    safe(api("/api/checklist-plus/ooo/resumes"), []),
    safe(api("/api/checklist-plus/global-blocklist"), []),
    safe(api("/api/checklist-plus/images"), []),
    safe(api("/api/campaigns"), [])
  ]).then(function (r) {
    var settings = r[0] || {};
    window._cpSettings = settings;
    var metrics = r[1] || {};
    var resumes = cpList(r[2]);
    var blocks = cpList(r[3]);
    window._cpImages = cpList(r[4]);
    window._cpCampaigns = cpList(r[5]);
    var positive = settings.positive_categories || [];
    var catChecks = CP_CATEGORIES.map(function (c) {
      var checked = positive.indexOf(c[0]) >= 0 ? " checked" : "";
      return '<label class="check-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">'
        + '<input type="checkbox" class="cp-positive-cat" value="' + esc(c[0]) + '"' + checked + ">"
        + "<span>" + esc(c[1]) + "</span></label>";
    }).join("");
    var resumeRows = resumes.map(function (x) {
      return "<tr><td>" + esc(x.contact_email || x.contact_id || "Lead") + "</td><td>"
        + esc(x.return_date ? String(x.return_date).slice(0, 10) : "Not stated") + "</td><td>"
        + esc(x.resume_at ? String(x.resume_at).slice(0, 10) : "") + "</td><td>"
        + badge(x.status || "pending", x.status === "pending" ? "badge-amber" : "badge-gray") + "</td><td>"
        + (x.status === "pending"
          ? '<button class="btn-ghost btn-sm" onclick="cpCancelResume(' + q(x.id) + ')">Cancel pause</button>' : "")
        + "</td></tr>";
    });
    var blockRows = blocks.map(function (b) {
      return "<tr><td>" + esc(b.value) + "</td><td>" + esc(b.kind) + "</td><td>"
        + badge(b.scope === "global" ? "All workspaces" : "This workspace",
            b.scope === "global" ? "badge-blue" : "badge-gray")
        + '</td><td class="muted">' + esc(b.reason || "") + "</td><td>"
        + '<button class="btn-danger btn-sm" onclick="cpDeleteBlock(' + q(b.id) + ')">Remove</button></td></tr>';
    });
    var imageRows = window._cpImages.map(function (img) {
      return "<tr><td>" + esc(img.filename || "Image") + "</td><td>" + esc(img.alt_text || "No alt text")
        + "</td><td>" + esc(Math.max(1, Math.round((img.size || 0) / 1024))) + " KB</td><td>"
        + '<div class="row" style="flex-wrap:wrap;gap:6px">'
        + '<button class="btn-ghost btn-sm" onclick="cpInsertImage(' + q(img.id) + ')">Insert in editor</button>'
        + '<button class="btn-ghost btn-sm" onclick="cpEditAlt(' + q(img.id) + "," + q(img.alt_text || "") + ')">Alt text</button>'
        + '<button class="btn-danger btn-sm" onclick="cpDeleteImage(' + q(img.id) + ')">Delete</button>'
        + "</div></td></tr>";
    });
    var campaignOptions = window._cpCampaigns.map(function (c) {
      return '<option value="' + esc(c.id) + '">' + esc(c.name || "Campaign") + "</option>";
    }).join("");
    var html = head("Checklist Plus",
      "Reply categories, out-of-office pauses, provider matching, images, block list scope, writing help and campaign duplication in one place.")
      + cpCard("Positive reply categories",
        "Choose which reply labels count as positive. The positive reply rate below uses this list.",
        '<div style="display:flex;flex-wrap:wrap;gap:10px 18px;margin:10px 0">' + catChecks + "</div>"
        + '<label>Extra categories, separated by commas</label>'
        + '<input id="cp-positive-extra" placeholder="demo_requested, pricing_question" value="'
        + esc(positive.filter(function (p) {
            return !CP_CATEGORIES.some(function (c) { return c[0] === p; });
          }).join(", ")) + '">'
        + '<label class="check-row" style="display:flex;gap:8px;align-items:center;margin-top:12px;flex-wrap:wrap">'
        + '<input type="checkbox" id="cp-exclude-ooo"' + (settings.exclude_ooo_from_reply_rate === false ? "" : " checked") + ">"
        + "<span>Leave out-of-office replies out of the headline reply rate</span></label>"
        + '<div class="row" style="flex-wrap:wrap;gap:8px;margin-top:14px">'
        + '<button class="btn" onclick="cpSaveSettings()">Save reply settings</button></div>'
        + '<p class="muted" style="margin-top:14px">Sent ' + (metrics.sent || 0)
        + ". Replies " + (metrics.replies || 0)
        + " (" + (metrics.reply_rate || 0) + "%), or " + (metrics.replies_excluding_ooo || 0)
        + " without out-of-office (" + (metrics.reply_rate_excluding_ooo || 0) + "%). Positive "
        + (metrics.positive_replies || 0) + " (" + (metrics.positive_reply_rate || 0) + "%).</p>")
      + cpCard("Out of office",
        "Away replies pause follow-ups until the return date, then sending resumes on its own.",
        (resumeRows.length
          ? table(["Lead", "Returns", "Resumes", "Status", "Action"], resumeRows)
          : '<p class="muted">No out-of-office pauses yet.</p>')
        + '<label>Test a reply</label><textarea id="cp-ooo-text" rows="3" '
        + 'placeholder="Automatic reply: I am out of the office until Monday, January 5."></textarea>'
        + '<div class="row" style="flex-wrap:wrap;gap:8px;margin-top:10px">'
        + '<button class="btn-ghost" onclick="cpDetectOoo()">Check this reply</button></div>'
        + '<p class="muted" id="cp-ooo-result" style="' + cpWrapStyle() + '"></p>')
      + cpCard("Provider matching",
        "Prefer a sending mailbox on the same provider as the recipient, for example Google to Google or Microsoft to Microsoft.",
        '<label>Default for new campaigns</label><select id="cp-esp-default">'
        + [["off", "Off"], ["prefer", "Prefer same provider"], ["strict", "Same provider only"]].map(function (o) {
            return '<option value="' + o[0] + '"'
              + ((settings.esp_matching_default || "prefer") === o[0] ? " selected" : "") + ">" + o[1] + "</option>";
          }).join("") + "</select>"
        + '<label>Recipient email to preview</label><input id="cp-esp-email" placeholder="person@company.com">'
        + '<div class="row" style="flex-wrap:wrap;gap:8px;margin-top:10px">'
        + '<button class="btn-ghost" onclick="cpPreviewEsp()">Preview mailbox choice</button>'
        + '<button class="btn" onclick="cpSaveSettings()">Save default</button></div>'
        + '<p class="muted" id="cp-esp-result" style="' + cpWrapStyle() + '"></p>')
      + cpCard("Email editor, writing help and spam check",
        "Format the message, insert an image, a variable or spintax, then check it before launch.",
        '<div id="cp-editor"></div>'
        + '<label style="margin-top:14px">Subject</label><input id="cp-subject" placeholder="Quick idea for your team">'
        + '<div class="row" style="flex-wrap:wrap;gap:8px;margin-top:12px">'
        + '<button class="btn-ghost" onclick="cpAssist(' + q("improve") + ')">Improve</button>'
        + '<button class="btn-ghost" onclick="cpAssist(' + q("shorten") + ')">Shorten</button>'
        + '<button class="btn-ghost" onclick="cpAssist(' + q("formalize") + ')">Make formal</button>'
        + '<button class="btn-ghost" onclick="cpAssist(' + q("rewrite") + ')">Rewrite</button>'
        + '<button class="btn" onclick="cpSpamCheck()">Run spam check</button></div>'
        + '<div id="cp-spam-result" style="margin-top:12px;' + cpWrapStyle() + '"></div>'
        + '<label>Plain text version</label><textarea id="cp-plain" rows="5" readonly></textarea>')
      + cpCard("Hosted images",
        "Upload an image once and insert it into any email. Alt text helps when images are blocked.",
        '<label>Image file</label><input id="cp-image-file" type="file" accept="image/png,image/jpeg,image/gif,image/webp">'
        + '<label>Alt text</label><input id="cp-image-alt" placeholder="Describe the image in a few words">'
        + '<div class="row" style="flex-wrap:wrap;gap:8px;margin-top:10px">'
        + '<button class="btn" onclick="cpUploadImage()">Upload image</button></div>'
        + (imageRows.length ? table(["Image", "Alt text", "Size", "Actions"], imageRows)
          : '<p class="muted">No hosted images yet.</p>'))
      + cpCard("Global block list",
        "Block an email or domain in this workspace only, or in every workspace your agency owns.",
        '<div class="row" style="flex-wrap:wrap;gap:8px;margin-bottom:12px">'
        + '<button class="btn" onclick="cpAddBlock()">Add to block list</button></div>'
        + (blockRows.length ? table(["Blocked", "Type", "Applies to", "Reason", "Action"], blockRows)
          : '<p class="muted">No entries here yet. The existing workspace Block List still applies.</p>'))
      + cpCard("Duplicate a campaign",
        "Copies steps, variants, settings, mailboxes and subsequences into a new draft. Nothing sends until you launch it.",
        '<label>Campaign</label><select id="cp-dup-campaign">' + campaignOptions + "</select>"
        + '<label>New name, optional</label><input id="cp-dup-name" placeholder="Leave blank to add (copy)">'
        + '<label class="check-row" style="display:flex;gap:8px;align-items:center;margin-top:12px;flex-wrap:wrap">'
        + '<input type="checkbox" id="cp-dup-leads" checked><span>Keep the same lead list</span></label>'
        + '<label class="check-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">'
        + '<input type="checkbox" id="cp-dup-subs" checked><span>Copy subsequences too</span></label>'
        + '<div class="row" style="flex-wrap:wrap;gap:8px;margin-top:12px">'
        + '<button class="btn" onclick="cpDuplicate()">Duplicate campaign</button></div>');
    shell(html);
    if (window.WarmblyRichText) {
      window.WarmblyRichText.mount(el("cp-editor"), {
        initialHtml: "<p>Hi {{first_name}},</p><p>Quick idea for {{company}}.</p>",
        variables: ["first_name", "last_name", "company", "title", "email"],
        onChange: function (htmlText, plain) { var n = el("cp-plain"); if (n) n.value = plain; }
      });
    }
  }).catch(function (e) { failView("Checklist Plus", e); });
}
function cpSaveSettings() {
  var cats = [];
  document.querySelectorAll(".cp-positive-cat").forEach(function (n) { if (n.checked) cats.push(n.value); });
  val("cp-positive-extra").split(",").forEach(function (s) {
    s = s.trim().toLowerCase().replace(/\\s+/g, "_");
    if (s && cats.indexOf(s) < 0) cats.push(s);
  });
  return api("/api/checklist-plus/settings", { method: "PUT", body: {
    positive_categories: cats,
    exclude_ooo_from_reply_rate: !!(el("cp-exclude-ooo") && el("cp-exclude-ooo").checked),
    esp_matching_default: val("cp-esp-default") || "prefer"
  } }).then(function () { toast("Reply settings saved.", "success"); render(); })
    .catch(function (e) { toast(e.message, "error"); });
}
function cpDetectOoo() {
  var text = val("cp-ooo-text");
  if (!text) { toast("Paste a reply first.", "error"); return; }
  api("/api/checklist-plus/ooo/detect", { method: "POST", body: { body: text } })
    .then(function (r) {
      el("cp-ooo-result").textContent = r.is_ooo
        ? "Out of office. " + (r.return_date
            ? "Return date " + String(r.return_date).slice(0, 10) + ", follow-ups resume "
              + String(r.resume_at || "").slice(0, 10) + "."
            : "No return date found, so the default wait applies.")
        : "This does not look like an out-of-office reply.";
    }).catch(function (e) { toast(e.message, "error"); });
}
function cpCancelResume(id) {
  api("/api/checklist-plus/ooo/resumes/" + encodeURIComponent(id) + "/cancel", { method: "POST", body: {} })
    .then(function () { toast("Pause cancelled.", "success"); render(); })
    .catch(function (e) { toast(e.message, "error"); });
}
function cpPreviewEsp() {
  var email = val("cp-esp-email");
  if (!email) { toast("Enter a recipient email.", "error"); return; }
  api("/api/checklist-plus/esp/select", { method: "POST", body: {
    recipient_email: email, mode: val("cp-esp-default") || "prefer", lookup_mx: true
  } }).then(function (r) {
    el("cp-esp-result").textContent = r.mailbox
      ? "Recipient provider: " + r.recipient_esp + ". Chosen mailbox: " + r.mailbox.email
        + " (" + r.mailbox_provider + "). " + (r.reason || "")
      : "Recipient provider: " + r.recipient_esp + ". No mailbox chosen. " + (r.reason || "");
  }).catch(function (e) { toast(e.message, "error"); });
}
function cpEditorText() {
  return window.WarmblyRichText ? window.WarmblyRichText.getText(el("cp-editor")) : "";
}
function cpAssist(action) {
  var text = cpEditorText();
  if (!text) { toast("Write something in the editor first.", "error"); return; }
  api("/api/checklist-plus/writing-assistant", { method: "POST", body: {
    action: action, subject: val("cp-subject"), body: text
  } }).then(function (r) {
    if (window.WarmblyRichText) window.WarmblyRichText.setText(el("cp-editor"), r.text || text);
    toast("Writing help applied. Review it before sending.", "success");
  }).catch(function (e) { toast(e.message, "error"); });
}
function cpSpamCheck() {
  var htmlText = window.WarmblyRichText ? window.WarmblyRichText.getHtml(el("cp-editor")) : "";
  api("/api/checklist-plus/spam-check", { method: "POST", body: {
    subject: val("cp-subject"), body: htmlText, has_unsubscribe: true
  } }).then(function (r) {
    var rows = (r.findings || []).map(function (f) {
      return "<tr><td>" + esc(f.label) + "</td><td>" + esc(f.points) + "</td><td>" + esc(f.advice || "") + "</td></tr>";
    });
    el("cp-spam-result").innerHTML = "<p><strong>Spam score " + esc(r.score) + " of 100, "
      + esc(r.grade) + " risk.</strong> " + esc(r.summary || "") + "</p>"
      + (rows.length ? table(["Finding", "Points", "What to do"], rows)
        : '<p class="muted">No findings. This copy looks clean.</p>');
  }).catch(function (e) { toast(e.message, "error"); });
}
function cpUploadImage() {
  var input = el("cp-image-file");
  var file = input && input.files && input.files[0];
  if (!file) { toast("Choose an image first.", "error"); return; }
  var form = new FormData();
  form.append("file", file);
  form.append("alt_text", val("cp-image-alt"));
  apiUpload("/api/checklist-plus/images", form)
    .then(function () { toast("Image uploaded.", "success"); render(); })
    .catch(function (e) { toast(e.message, "error"); });
}
function cpInsertImage(id) {
  var img = window._cpImages.filter(function (x) { return String(x.id) === String(id); })[0];
  if (!img || !window.WarmblyRichText) return;
  window.WarmblyRichText.insertImage(el("cp-editor"), img.url, img.alt_text || "");
  toast("Image inserted in the editor above.", "success");
  var ed = el("cp-editor");
  if (ed) ed.scrollIntoView({ behavior: "smooth", block: "center" });
}
function cpEditAlt(id, current) {
  openForm("Image alt text", [
    { name: "alt_text", label: "Alt text", value: current || "",
      help: "Shown when images are blocked. Keep it short and descriptive." }
  ], function (d) {
    return api("/api/checklist-plus/images/" + encodeURIComponent(id),
      { method: "PATCH", body: d }).then(function () { toast("Alt text saved.", "success"); });
  }, "Save alt text");
}
function cpDeleteImage(id) {
  confirmModal("Delete this image?",
    "Emails already sent will no longer show it. This cannot be undone.", "Delete image", function () {
      return api("/api/checklist-plus/images/" + encodeURIComponent(id), { method: "DELETE" })
        .then(function () { toast("Image deleted.", "success"); render(); });
    });
}
function cpAddBlock() {
  openForm("Add to block list", [
    { name: "value", label: "Email or domain", placeholder: "person@company.com or company.com" },
    { name: "scope", label: "Applies to", type: "select", options: [
      ["workspace", "This workspace only"], ["global", "All workspaces my agency owns"]] },
    { name: "reason", label: "Reason, optional" }
  ], function (d) {
    return api("/api/checklist-plus/global-blocklist", { method: "POST", body: d })
      .then(function () { toast("Block list updated.", "success"); });
  }, "Add entry");
}
function cpDeleteBlock(id) {
  confirmModal("Remove this block?", "This address or domain can be emailed again unless another list covers it.",
    "Remove entry", function () {
      return api("/api/checklist-plus/global-blocklist/" + encodeURIComponent(id), { method: "DELETE" })
        .then(function () { toast("Entry removed.", "success"); render(); });
    });
}
function cpDuplicate() {
  var id = val("cp-dup-campaign");
  if (!id) { toast("Choose a campaign first.", "error"); return; }
  api("/api/checklist-plus/campaigns/" + encodeURIComponent(id) + "/duplicate", {
    method: "POST", body: {
      name: val("cp-dup-name") || undefined,
      include_leads: !!(el("cp-dup-leads") && el("cp-dup-leads").checked),
      include_subsequences: !!(el("cp-dup-subs") && el("cp-dup-subs").checked)
    }
  }).then(function (r) {
    toast("Duplicated as a draft: " + ((r.campaign && r.campaign.name) || "new campaign"), "success");
    render();
  }).catch(function (e) { toast(e.message, "error"); });
}

// Reusable rich text editor. The step editor mounts this same component.
window.WarmblyRichText = (function () {
  function cleanHtml(htmlText) {
    var box = document.createElement("div");
    box.innerHTML = String(htmlText || "");
    box.querySelectorAll("script,style,iframe,object,embed,form,link,meta").forEach(function (n) { n.remove(); });
    box.querySelectorAll("*").forEach(function (n) {
      Array.prototype.slice.call(n.attributes || []).forEach(function (a) {
        var name = a.name.toLowerCase();
        if (name.indexOf("on") === 0) n.removeAttribute(a.name);
        if ((name === "href" || name === "src") && /^\\s*(javascript|data:text\\/html)/i.test(a.value)) {
          n.removeAttribute(a.name);
        }
      });
    });
    return box.innerHTML;
  }
  function editorOf(root) { return root ? root.querySelector(".cp-rich-body") : null; }
  function notify(root, opts) {
    if (opts && opts.onChange) opts.onChange(getHtml(root), getText(root));
  }
  function getHtml(root) {
    var ed = editorOf(root);
    return ed ? cleanHtml(ed.innerHTML) : "";
  }
  function getText(root) {
    var ed = editorOf(root);
    if (!ed) return "";
    var box = document.createElement("div");
    box.innerHTML = cleanHtml(ed.innerHTML)
      .replace(/<br\\s*\\/?>/gi, "\\n").replace(/<\\/(p|div|li|h[1-6])>/gi, "\\n");
    return box.textContent.replace(/\\n{3,}/g, "\\n\\n").trim();
  }
  function setText(root, text) {
    var ed = editorOf(root);
    if (!ed) return;
    ed.innerHTML = String(text || "").split(/\\n{2,}/).map(function (p) {
      return "<p>" + esc(p).replace(/\\n/g, "<br>") + "</p>";
    }).join("");
    notify(root, root._cpOpts);
  }
  function insertHtml(root, htmlText) {
    var ed = editorOf(root);
    if (!ed) return;
    ed.focus();
    document.execCommand("insertHTML", false, cleanHtml(htmlText));
    notify(root, root._cpOpts);
  }
  function insertImage(root, url, alt) {
    insertHtml(root, '<p><img src="' + esc(url) + '" alt="' + esc(alt || "")
      + '" style="max-width:100%;height:auto"></p>');
  }
  function mount(root, opts) {
    if (!root) return null;
    opts = opts || {};
    root._cpOpts = opts;
    var vars = (opts.variables || ["first_name", "company"]).map(function (v) {
      return '<button type="button" class="btn-ghost btn-sm" data-cp-var="' + esc(v) + '">'
        + esc(v.replace(/_/g, " ")) + "</button>";
    }).join("");
    root.innerHTML = '<div class="row" style="flex-wrap:wrap;gap:6px;margin-bottom:8px" role="toolbar" aria-label="Formatting">'
      + '<button type="button" class="btn-ghost btn-sm" data-cp-cmd="bold"><strong>B</strong></button>'
      + '<button type="button" class="btn-ghost btn-sm" data-cp-cmd="italic"><em>I</em></button>'
      + '<button type="button" class="btn-ghost btn-sm" data-cp-cmd="underline"><u>U</u></button>'
      + '<button type="button" class="btn-ghost btn-sm" data-cp-cmd="insertUnorderedList">Bulleted list</button>'
      + '<button type="button" class="btn-ghost btn-sm" data-cp-cmd="insertOrderedList">Numbered list</button>'
      + '<button type="button" class="btn-ghost btn-sm" data-cp-link="1">Add link</button>'
      + '<button type="button" class="btn-ghost btn-sm" data-cp-spintax="1">Add spintax</button>'
      + vars + "</div>"
      + '<div class="cp-rich-body" contenteditable="true" role="textbox" aria-multiline="true" '
      + 'style="border:1px solid #d6d3d1;border-radius:10px;padding:12px;min-height:140px;'
      + 'overflow-wrap:anywhere;white-space:normal;line-height:1.55">'
      + cleanHtml(opts.initialHtml || "<p></p>") + "</div>";
    root.querySelectorAll("[data-cp-cmd]").forEach(function (btn) {
      btn.onclick = function () {
        var ed = editorOf(root);
        if (ed) ed.focus();
        document.execCommand(btn.getAttribute("data-cp-cmd"), false, null);
        notify(root, opts);
      };
    });
    root.querySelectorAll("[data-cp-var]").forEach(function (btn) {
      btn.onclick = function () {
        insertHtml(root, esc("{{" + btn.getAttribute("data-cp-var") + "}}"));
      };
    });
    var linkBtn = root.querySelector("[data-cp-link]");
    if (linkBtn) linkBtn.onclick = function () {
      openForm("Add link", [{ name: "url", label: "Link address", placeholder: "https://example.com" }],
        function (d) {
          var url = String(d.url || "").trim();
          if (!/^https?:\\/\\//i.test(url)) throw new Error("Enter a link starting with https://");
          var ed = editorOf(root);
          if (ed) ed.focus();
          document.execCommand("createLink", false, url);
          notify(root, opts);
          return true;
        }, "Add link");
    };
    var spinBtn = root.querySelector("[data-cp-spintax]");
    if (spinBtn) spinBtn.onclick = function () {
      insertHtml(root, esc("{Hi|Hello|Hey}"));
      toast("Spintax added. Edit the options inside the braces.", "success");
    };
    var ed = editorOf(root);
    if (ed) ed.addEventListener("input", function () { notify(root, opts); });
    notify(root, opts);
    return { getHtml: function () { return getHtml(root); },
      getText: function () { return getText(root); } };
  }
  return { mount: mount, getHtml: getHtml, getText: getText, setText: setText,
    insertHtml: insertHtml, insertImage: insertImage, cleanHtml: cleanHtml };
})();
registerSection("checklist-plus", "Checklist Plus", viewChecklistPlus);
</script>`;
