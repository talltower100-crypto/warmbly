// Warmbly Lead Capture — content script.
// Reads only fields already visible on the page the user is looking at,
// and only when the popup asks (user clicked the extension). No crawling,
// no background collection, no automation: one page, one lead, reviewed
// by the user in the popup before anything is sent to Warmbly.
(function () {
  function text(el) {
    return el ? String(el.textContent || "").replace(/\s+/g, " ").trim() : "";
  }
  function meta(name) {
    var el = document.querySelector(
      'meta[property="' + name + '"], meta[name="' + name + '"]');
    return el ? String(el.getAttribute("content") || "").trim() : "";
  }
  function firstText(selectors) {
    for (var i = 0; i < selectors.length; i++) {
      var value = text(document.querySelector(selectors[i]));
      if (value) return value;
    }
    return "";
  }
  function visibleEmail() {
    var mailto = document.querySelector('a[href^="mailto:"]');
    if (mailto) {
      var href = String(mailto.getAttribute("href") || "").replace(/^mailto:/i, "").split("?")[0];
      if (href.includes("@")) return href.trim().toLowerCase();
    }
    var match = String(document.body ? document.body.innerText : "")
      .match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
    return match ? match[0].toLowerCase() : "";
  }
  function extract() {
    var heading = firstText(["h1"]);
    var ogTitle = meta("og:title");
    var name = heading || ogTitle.split(/[|\-–—]/)[0].trim();
    var title = firstText([
      '[class*="headline" i]', '[class*="job-title" i]', '[class*="title" i] h2',
      "h2",
    ]);
    var company = firstText([
      '[class*="company" i] a', '[class*="organization" i]', '[class*="org-name" i]',
    ]) || meta("og:site_name");
    var parts = name.split(/\s+/).filter(Boolean);
    return {
      first_name: parts[0] || "",
      last_name: parts.slice(1).join(" "),
      title: title.slice(0, 120),
      company: company.slice(0, 120),
      email: visibleEmail(),
      source_url: location.href,
      page_title: document.title || "",
    };
  }
  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (message && message.type === "warmbly:extract") {
      sendResponse(extract());
      return true;
    }
    return false;
  });
})();
