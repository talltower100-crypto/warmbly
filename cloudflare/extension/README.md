# Warmbly Lead Capture (Chrome extension, Manifest V3)

Save a lead from the profile or company page you are already viewing into a
Warmbly list or campaign. The extension reads only fields visible on that
one page, only when you click it, and shows every field in the popup for
you to review or correct before anything is sent. There is no background
collection, crawling, or automation.

## Install (unpacked, for your own browser)

1. Open `chrome://extensions` in Chrome (or any Chromium browser).
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and choose this `extension/` folder.
4. Pin **Warmbly Lead Capture** from the puzzle-piece menu.

Publishing to the Chrome Web Store is optional and needs a Web Store
developer account; the unpacked install above needs no account.

## Connect it to Warmbly

1. In Warmbly, go to **Settings > API keys** and create a key with write
   access to contacts. Copy it once; it is shown only at creation.
2. Click the extension icon, open **Connection settings**, confirm the
   Warmbly address, paste the API key, and click **Save connection**.
   The key is stored only in your browser profile (`chrome.storage.local`).
3. For a self-hosted Warmbly address, Chrome asks permission for that
   origin when you save. Approve it so the popup can reach your instance.

## Capture a lead

1. Open a person's profile or a company page.
2. Click the extension. Name, title, company and any visible email are
   pre-filled from the page.
3. Correct anything that looks off. If no email was visible, type one in;
   the extension never guesses or invents an address.
4. Pick a destination: contacts only, a list, or a campaign (campaigns save
   into their attached list). Click **Save lead**.

Saving uses the public API with your key (`x-api-key` header):
`GET /api/lists`, `GET /api/campaigns`, `GET /api/global-lists`,
`POST /api/contacts/import` with `{ contacts: [...], list_id }`, and
`POST /api/chrome-extension/quick-action` for a global list destination.
Duplicates are matched by email, not created twice.

## Permissions, in plain terms

- `activeTab` + `scripting`: read the visible fields of the tab you clicked
  on, at click time only.
- `storage`: remember your Warmbly address and API key locally.
- Host permission for the Warmbly address: send the lead you approved.
  Other origins are only requested if you point it at a self-hosted
  instance.

## Files

- `manifest.json` — Manifest V3 declaration.
- `popup.html` / `popup.js` — review-and-save popup.
- `content.js` — extracts visible name/title/company/email from the page
  on request from the popup.
