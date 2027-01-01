// Lead timezone detection + send in the lead's local time.
//
// Detection runs in a fixed priority order and always explains itself:
//   1. explicit timezone field (validated as IANA via Intl)
//   2. city / state / country location fields
//   3. company location fields
//   4. phone number (NANP area code table, then state fallback,
//      then international dialling code)
//   5. enrichment provider data carried in custom JSON
// Unknown stays null. Nothing is guessed from an email domain.
//
// Storage: additive columns on contacts (timezone, timezone_source,
// timezone_confidence, timezone_reason, timezone_detected_at), the same
// columns added lazily to prospect_rows when that table exists, a
// per-campaign send_in_lead_local_time flag on campaigns, and
// timezone_basis / timezone_used stamps on scheduled_sends for reporting.
//
// Coordinator integration for actual sending (not done here, this module
// never sends): in src/v2.js launchCampaign(), the line
//   at = applySendingWindow(at, { windowStart: campaign.send_window_start,
//     windowEnd: campaign.send_window_end, timezone: campaign.timezone });
// should instead call nextLeadSendTime({ at, campaign, lead: contact })
// from this module and stamp timezone_basis / timezone_used on the
// scheduled_sends insert. For follow-ups, src/sequence.js nextStepAt()
// (called from scheduleFollowUp) should call
// nextStepAtForLead({ sentAt, step, campaign, lead }) the same way.
// Both helpers fall back to the campaign timezone when the lead timezone
// is unknown or the campaign flag is off, and reuse applySendingWindow
// from sequence.js so DST behaviour matches the existing engine exactly.
import { requireWrite, pageLimit } from "./shared.js";
import { applySendingWindow, stepDelayMs } from "../sequence.js";
import { parseTabularPayload, normalizeHeader } from "../tabular.js";

const parseJSON = (s, d) => {
  if (s && typeof s === "object") return s;
  try { const v = JSON.parse(s || ""); return v == null ? d : v; } catch { return d; }
};
const clean = (v) => (v == null ? "" : String(v).trim());
const normKey = (v) => clean(v).toLowerCase().replace(/[.'-]/g, " ").replace(/\s+/g, " ").trim();

// ---------- IANA validation and aliases ----------

export function isValidTimezone(tz) {
  const value = clean(tz);
  if (!value) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch { return false; }
}

// Canonicalise a user or provider supplied zone. Returns an IANA name or
// null. Abbreviations that are ambiguous worldwide (IST, CST in China)
// are deliberately not mapped.
const TZ_ALIASES = {
  utc: "UTC", gmt: "UTC", zulu: "UTC",
  est: "America/New_York", edt: "America/New_York",
  eastern: "America/New_York", "eastern time": "America/New_York",
  "us eastern": "America/New_York", "america new york": "America/New_York",
  cst: "America/Chicago", cdt: "America/Chicago",
  central: "America/Chicago", "central time": "America/Chicago",
  "us central": "America/Chicago",
  mst: "America/Denver", mdt: "America/Denver",
  mountain: "America/Denver", "mountain time": "America/Denver",
  "us mountain": "America/Denver",
  pst: "America/Los_Angeles", pdt: "America/Los_Angeles",
  pacific: "America/Los_Angeles", "pacific time": "America/Los_Angeles",
  "us pacific": "America/Los_Angeles",
  akst: "America/Anchorage", akdt: "America/Anchorage",
  "alaska time": "America/Anchorage",
  hst: "Pacific/Honolulu", "hawaii time": "Pacific/Honolulu",
  ast: "America/Halifax", "atlantic time": "America/Halifax",
  bst: "Europe/London", cet: "Europe/Berlin", cest: "Europe/Berlin",
  eet: "Europe/Bucharest", eest: "Europe/Bucharest",
  aest: "Australia/Sydney", aedt: "Australia/Sydney",
  acst: "Australia/Adelaide", awst: "Australia/Perth",
  nzst: "Pacific/Auckland", nzdt: "Pacific/Auckland",
  jst: "Asia/Tokyo", kst: "Asia/Seoul", sgt: "Asia/Singapore",
  hkt: "Asia/Hong_Kong", sast: "Africa/Johannesburg",
  gst: "Asia/Dubai", msk: "Europe/Moscow",
};

export function normalizeTimezone(value) {
  const raw = clean(value);
  if (!raw) return null;
  // Abbreviations first: Intl accepts EST as a fixed-offset zone with no
  // daylight saving, which is never what a lead record means.
  const key = normKey(raw.replace(/_/g, " "));
  if (!raw.includes("/") && TZ_ALIASES[key]) return TZ_ALIASES[key];
  if (isValidTimezone(raw)) return raw;
  // "America/New York" style with spaces instead of underscores.
  const underscored = raw.replace(/\s+/g, "_");
  if (isValidTimezone(underscored)) return underscored;
  const titled = raw.split("/").map((part) =>
    part.replace(/_/g, " ").split(" ")
      .map((w) => (w ? w[0].toUpperCase() + w.slice(1).toLowerCase() : w))
      .join("_")).join("/");
  if (isValidTimezone(titled)) return titled;
  // Whole-hour UTC offsets map to Etc/GMT zones (sign inverted by design).
  const m = /^(?:utc|gmt)?\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?$/i.exec(raw);
  if (m && (!m[3] || m[3] === "00")) {
    const hours = Number(m[2]);
    if (hours <= 14) {
      if (hours === 0) return "UTC";
      return "Etc/GMT" + (m[1] === "+" ? "-" : "+") + hours;
    }
  }
  return null;
}

// ---------- Geography tables ----------

// US state or Canadian province -> primary IANA zone. Split states use
// their most populous zone and are flagged so confidence drops.
const STATE_TZ = {
  AL: "America/Chicago", AK: "America/Anchorage", AZ: "America/Phoenix",
  AR: "America/Chicago", CA: "America/Los_Angeles", CO: "America/Denver",
  CT: "America/New_York", DE: "America/New_York", DC: "America/New_York",
  FL: "America/New_York", GA: "America/New_York", HI: "Pacific/Honolulu",
  ID: "America/Boise", IL: "America/Chicago", IN: "America/Indiana/Indianapolis",
  IA: "America/Chicago", KS: "America/Chicago", KY: "America/New_York",
  LA: "America/Chicago", ME: "America/New_York", MD: "America/New_York",
  MA: "America/New_York", MI: "America/Detroit", MN: "America/Chicago",
  MS: "America/Chicago", MO: "America/Chicago", MT: "America/Denver",
  NE: "America/Chicago", NV: "America/Los_Angeles", NH: "America/New_York",
  NJ: "America/New_York", NM: "America/Denver", NY: "America/New_York",
  NC: "America/New_York", ND: "America/Chicago", OH: "America/New_York",
  OK: "America/Chicago", OR: "America/Los_Angeles", PA: "America/New_York",
  RI: "America/New_York", SC: "America/New_York", SD: "America/Chicago",
  TN: "America/Chicago", TX: "America/Chicago", UT: "America/Denver",
  VT: "America/New_York", VA: "America/New_York", WA: "America/Los_Angeles",
  WV: "America/New_York", WI: "America/Chicago", WY: "America/Denver",
  PR: "America/Puerto_Rico", VI: "America/St_Thomas", GU: "Pacific/Guam",
  // Canadian provinces and territories.
  ON: "America/Toronto", QC: "America/Toronto", BC: "America/Vancouver",
  AB: "America/Edmonton", MB: "America/Winnipeg", SK: "America/Regina",
  NS: "America/Halifax", NB: "America/Moncton", PE: "America/Halifax",
  NL: "America/St_Johns", YT: "America/Whitehorse", NT: "America/Yellowknife",
  NU: "America/Iqaluit",
};
// States and provinces split across zones: state alone is weaker evidence.
const SPLIT_STATES = new Set(["FL", "IN", "KY", "MI", "TN", "TX", "KS", "NE",
  "ND", "SD", "ID", "OR", "AK", "ON", "QC", "BC", "NU"]);

const STATE_NAMES = {
  alabama: "AL", alaska: "AK", arizona: "AZ", arkansas: "AR",
  california: "CA", colorado: "CO", connecticut: "CT", delaware: "DE",
  "district of columbia": "DC", florida: "FL", georgia: "GA", hawaii: "HI",
  idaho: "ID", illinois: "IL", indiana: "IN", iowa: "IA", kansas: "KS",
  kentucky: "KY", louisiana: "LA", maine: "ME", maryland: "MD",
  massachusetts: "MA", michigan: "MI", minnesota: "MN", mississippi: "MS",
  missouri: "MO", montana: "MT", nebraska: "NE", nevada: "NV",
  "new hampshire": "NH", "new jersey": "NJ", "new mexico": "NM",
  "new york": "NY", "north carolina": "NC", "north dakota": "ND",
  ohio: "OH", oklahoma: "OK", oregon: "OR", pennsylvania: "PA",
  "rhode island": "RI", "south carolina": "SC", "south dakota": "SD",
  tennessee: "TN", texas: "TX", utah: "UT", vermont: "VT", virginia: "VA",
  washington: "WA", "west virginia": "WV", wisconsin: "WI", wyoming: "WY",
  "puerto rico": "PR", ontario: "ON", quebec: "QC",
  "british columbia": "BC", alberta: "AB", manitoba: "MB",
  saskatchewan: "SK", "nova scotia": "NS", "new brunswick": "NB",
  "prince edward island": "PE", "newfoundland and labrador": "NL",
  yukon: "YT", "northwest territories": "NT", nunavut: "NU",
};

export function normalizeState(value) {
  const raw = clean(value);
  if (!raw) return null;
  const upper = raw.toUpperCase();
  if (STATE_TZ[upper]) return upper;
  return STATE_NAMES[normKey(raw)] || null;
}

// City -> zone. Keys are normalised city names; "city|ST" entries win over
// the bare city so split-state and same-name cities resolve correctly.
// Bare entries are only listed when the name is effectively unambiguous
// for business leads.
const CITY_TZ = {
  "new york": "America/New_York", "new york city": "America/New_York",
  nyc: "America/New_York", boston: "America/New_York",
  philadelphia: "America/New_York", pittsburgh: "America/New_York",
  atlanta: "America/New_York", charlotte: "America/New_York",
  raleigh: "America/New_York", durham: "America/New_York",
  "washington dc": "America/New_York", washington: "America/New_York",
  miami: "America/New_York", orlando: "America/New_York",
  tampa: "America/New_York", jacksonville: "America/New_York",
  "pensacola|FL": "America/Chicago", tallahassee: "America/New_York",
  columbus: "America/New_York", cleveland: "America/New_York",
  cincinnati: "America/New_York", detroit: "America/Detroit",
  "grand rapids": "America/Detroit", "ann arbor": "America/Detroit",
  indianapolis: "America/Indiana/Indianapolis",
  louisville: "America/Kentucky/Louisville",
  lexington: "America/New_York", nashville: "America/Chicago",
  memphis: "America/Chicago", knoxville: "America/New_York",
  chicago: "America/Chicago", milwaukee: "America/Chicago",
  madison: "America/Chicago", minneapolis: "America/Chicago",
  "st paul": "America/Chicago", "saint paul": "America/Chicago",
  "des moines": "America/Chicago", "kansas city": "America/Chicago",
  "st louis": "America/Chicago", "saint louis": "America/Chicago",
  dallas: "America/Chicago", houston: "America/Chicago",
  austin: "America/Chicago", "san antonio": "America/Chicago",
  "fort worth": "America/Chicago", "el paso": "America/Denver",
  "el paso|TX": "America/Denver", oklahoma: "America/Chicago",
  "oklahoma city": "America/Chicago", tulsa: "America/Chicago",
  "little rock": "America/Chicago", "new orleans": "America/Chicago",
  "baton rouge": "America/Chicago", birmingham: "America/Chicago",
  huntsville: "America/Chicago", jackson: "America/Chicago",
  omaha: "America/Chicago", lincoln: "America/Chicago",
  wichita: "America/Chicago", fargo: "America/Chicago",
  sioux: "America/Chicago", "sioux falls": "America/Chicago",
  denver: "America/Denver", boulder: "America/Denver",
  "colorado springs": "America/Denver", "salt lake city": "America/Denver",
  albuquerque: "America/Denver", "santa fe": "America/Denver",
  phoenix: "America/Phoenix", tucson: "America/Phoenix",
  scottsdale: "America/Phoenix", "las vegas": "America/Los_Angeles",
  reno: "America/Los_Angeles", "los angeles": "America/Los_Angeles",
  "san francisco": "America/Los_Angeles", "san jose": "America/Los_Angeles",
  "san diego": "America/Los_Angeles", sacramento: "America/Los_Angeles",
  fresno: "America/Los_Angeles", oakland: "America/Los_Angeles",
  "palo alto": "America/Los_Angeles", "mountain view": "America/Los_Angeles",
  seattle: "America/Los_Angeles", tacoma: "America/Los_Angeles",
  spokane: "America/Los_Angeles", "portland|OR": "America/Los_Angeles",
  "portland|ME": "America/New_York", eugene: "America/Los_Angeles",
  boise: "America/Boise", anchorage: "America/Anchorage",
  juneau: "America/Juneau", honolulu: "Pacific/Honolulu",
  toronto: "America/Toronto", ottawa: "America/Toronto",
  montreal: "America/Toronto", vancouver: "America/Vancouver",
  victoria: "America/Vancouver", calgary: "America/Edmonton",
  edmonton: "America/Edmonton", winnipeg: "America/Winnipeg",
  regina: "America/Regina", saskatoon: "America/Regina",
  halifax: "America/Halifax", "st johns": "America/St_Johns",
  // World business cities.
  london: "Europe/London", manchester: "Europe/London",
  edinburgh: "Europe/London", dublin: "Europe/Dublin",
  paris: "Europe/Paris", berlin: "Europe/Berlin", munich: "Europe/Berlin",
  hamburg: "Europe/Berlin", frankfurt: "Europe/Berlin",
  cologne: "Europe/Berlin", amsterdam: "Europe/Amsterdam",
  rotterdam: "Europe/Amsterdam", brussels: "Europe/Brussels",
  madrid: "Europe/Madrid", barcelona: "Europe/Madrid",
  lisbon: "Europe/Lisbon", rome: "Europe/Rome", milan: "Europe/Rome",
  zurich: "Europe/Zurich", geneva: "Europe/Zurich",
  vienna: "Europe/Vienna", prague: "Europe/Prague",
  warsaw: "Europe/Warsaw", krakow: "Europe/Warsaw",
  budapest: "Europe/Budapest", bucharest: "Europe/Bucharest",
  athens: "Europe/Athens", stockholm: "Europe/Stockholm",
  oslo: "Europe/Oslo", copenhagen: "Europe/Copenhagen",
  helsinki: "Europe/Helsinki", reykjavik: "Atlantic/Reykjavik",
  kyiv: "Europe/Kyiv", kiev: "Europe/Kyiv", istanbul: "Europe/Istanbul",
  moscow: "Europe/Moscow", dubai: "Asia/Dubai",
  "abu dhabi": "Asia/Dubai", riyadh: "Asia/Riyadh", doha: "Asia/Qatar",
  "tel aviv": "Asia/Jerusalem", jerusalem: "Asia/Jerusalem",
  cairo: "Africa/Cairo", lagos: "Africa/Lagos",
  johannesburg: "Africa/Johannesburg", "cape town": "Africa/Johannesburg",
  nairobi: "Africa/Nairobi", mumbai: "Asia/Kolkata",
  delhi: "Asia/Kolkata", "new delhi": "Asia/Kolkata",
  bangalore: "Asia/Kolkata", bengaluru: "Asia/Kolkata",
  hyderabad: "Asia/Kolkata", chennai: "Asia/Kolkata",
  pune: "Asia/Kolkata", kolkata: "Asia/Kolkata",
  karachi: "Asia/Karachi", lahore: "Asia/Karachi",
  dhaka: "Asia/Dhaka", bangkok: "Asia/Bangkok",
  "ho chi minh city": "Asia/Ho_Chi_Minh", hanoi: "Asia/Ho_Chi_Minh",
  singapore: "Asia/Singapore", "kuala lumpur": "Asia/Kuala_Lumpur",
  jakarta: "Asia/Jakarta", manila: "Asia/Manila",
  "hong kong": "Asia/Hong_Kong", shanghai: "Asia/Shanghai",
  beijing: "Asia/Shanghai", shenzhen: "Asia/Shanghai",
  taipei: "Asia/Taipei", seoul: "Asia/Seoul", tokyo: "Asia/Tokyo",
  osaka: "Asia/Tokyo", sydney: "Australia/Sydney",
  melbourne: "Australia/Melbourne", brisbane: "Australia/Brisbane",
  perth: "Australia/Perth", adelaide: "Australia/Adelaide",
  canberra: "Australia/Sydney", auckland: "Pacific/Auckland",
  wellington: "Pacific/Auckland", "mexico city": "America/Mexico_City",
  guadalajara: "America/Mexico_City", monterrey: "America/Monterrey",
  "sao paulo": "America/Sao_Paulo", "rio de janeiro": "America/Sao_Paulo",
  "buenos aires": "America/Argentina/Buenos_Aires",
  santiago: "America/Santiago", bogota: "America/Bogota",
  lima: "America/Lima", quito: "America/Guayaquil",
};

// Country -> zone, only where one zone covers the country for practical
// purposes. Multi-zone countries map to null on purpose: country alone
// must not invent a zone.
const COUNTRY_TZ = {
  GB: "Europe/London", UK: "Europe/London", IE: "Europe/Dublin",
  FR: "Europe/Paris", DE: "Europe/Berlin", NL: "Europe/Amsterdam",
  BE: "Europe/Brussels", LU: "Europe/Luxembourg", ES: "Europe/Madrid",
  PT: "Europe/Lisbon", IT: "Europe/Rome", CH: "Europe/Zurich",
  AT: "Europe/Vienna", CZ: "Europe/Prague", SK: "Europe/Bratislava",
  PL: "Europe/Warsaw", HU: "Europe/Budapest", RO: "Europe/Bucharest",
  BG: "Europe/Sofia", GR: "Europe/Athens", HR: "Europe/Zagreb",
  SI: "Europe/Ljubljana", RS: "Europe/Belgrade", BA: "Europe/Sarajevo",
  SE: "Europe/Stockholm", NO: "Europe/Oslo", DK: "Europe/Copenhagen",
  FI: "Europe/Helsinki", IS: "Atlantic/Reykjavik", EE: "Europe/Tallinn",
  LV: "Europe/Riga", LT: "Europe/Vilnius", UA: "Europe/Kyiv",
  TR: "Europe/Istanbul", IL: "Asia/Jerusalem", AE: "Asia/Dubai",
  SA: "Asia/Riyadh", QA: "Asia/Qatar", KW: "Asia/Kuwait",
  EG: "Africa/Cairo", NG: "Africa/Lagos", GH: "Africa/Accra",
  KE: "Africa/Nairobi", ZA: "Africa/Johannesburg",
  MA: "Africa/Casablanca", TN: "Africa/Tunis", DZ: "Africa/Algiers",
  IN: "Asia/Kolkata", PK: "Asia/Karachi", BD: "Asia/Dhaka",
  LK: "Asia/Colombo", NP: "Asia/Kathmandu", TH: "Asia/Bangkok",
  VN: "Asia/Ho_Chi_Minh", MY: "Asia/Kuala_Lumpur", SG: "Asia/Singapore",
  PH: "Asia/Manila", HK: "Asia/Hong_Kong", TW: "Asia/Taipei",
  CN: "Asia/Shanghai", JP: "Asia/Tokyo", KR: "Asia/Seoul",
  NZ: "Pacific/Auckland", AR: "America/Argentina/Buenos_Aires",
  CL: "America/Santiago", CO: "America/Bogota", PE: "America/Lima",
  EC: "America/Guayaquil", UY: "America/Montevideo",
  PY: "America/Asuncion", BO: "America/La_Paz", VE: "America/Caracas",
  CR: "America/Costa_Rica", PA: "America/Panama", GT: "America/Guatemala",
  DO: "America/Santo_Domingo", JM: "America/Jamaica",
  // Multi-zone: known country, no single zone.
  US: null, USA: null, CA: null, AU: null, RU: null, BR: null,
  MX: null, ID: null, KZ: null, MN: null,
};
const COUNTRY_NAMES = {
  "united states": "US", "united states of america": "US", america: "US",
  canada: "CA", "united kingdom": "GB", "great britain": "GB",
  england: "GB", scotland: "GB", wales: "GB", ireland: "IE",
  france: "FR", germany: "DE", netherlands: "NL", holland: "NL",
  belgium: "BE", spain: "ES", portugal: "PT", italy: "IT",
  switzerland: "CH", austria: "AT", "czech republic": "CZ", czechia: "CZ",
  poland: "PL", hungary: "HU", romania: "RO", bulgaria: "BG",
  greece: "GR", croatia: "HR", sweden: "SE", norway: "NO",
  denmark: "DK", finland: "FI", iceland: "IS", ukraine: "UA",
  turkey: "TR", turkiye: "TR", israel: "IL",
  "united arab emirates": "AE", "saudi arabia": "SA", qatar: "QA",
  egypt: "EG", nigeria: "NG", ghana: "GH", kenya: "KE",
  "south africa": "ZA", morocco: "MA", india: "IN", pakistan: "PK",
  bangladesh: "BD", "sri lanka": "LK", nepal: "NP", thailand: "TH",
  vietnam: "VN", malaysia: "MY", singapore: "SG", philippines: "PH",
  "hong kong": "HK", taiwan: "TW", china: "CN", japan: "JP",
  "south korea": "KR", korea: "KR", "new zealand": "NZ",
  australia: "AU", argentina: "AR", chile: "CL", colombia: "CO",
  peru: "PE", ecuador: "EC", uruguay: "UY", paraguay: "PY",
  bolivia: "BO", venezuela: "VE", mexico: "MX", brazil: "BR",
  russia: "RU", indonesia: "ID",
};

export function normalizeCountry(value) {
  const raw = clean(value);
  if (!raw) return null;
  const upper = raw.toUpperCase();
  if (upper in COUNTRY_TZ) return upper === "UK" ? "GB" : upper;
  return COUNTRY_NAMES[normKey(raw)] || null;
}

// NANP area code -> zone, grouped by zone for review. Major metro codes
// plus the common overlay codes. Unknown codes fall back to state.
const AREA_CODE_GROUPS = {
  "America/New_York": "201 202 203 207 212 215 216 224 267 272 301 302 315 330 332 347 380 401 404 410 412 413 434 440 443 470 475 484 508 513 516 518 540 551 561 570 571 585 603 607 609 610 614 615 617 631 646 678 680 689 703 704 706 716 717 718 724 727 732 734 754 757 762 770 772 774 786 802 803 804 813 814 828 843 845 848 850 856 857 859 860 862 863 864 865 878 904 908 910 914 917 919 929 934 937 941 947 954 980 984",
  "America/Detroit": "231 248 269 313 517 586 616 734 810 906 947 989",
  "America/Indiana/Indianapolis": "317 463 574 765 812 930",
  "America/Kentucky/Louisville": "502 270 364",
  "America/Chicago": "205 210 214 217 218 219 224 225 228 251 254 256 262 281 309 312 314 316 318 319 320 325 331 334 337 346 361 386 402 405 409 414 417 430 432 464 469 479 501 504 507 512 515 563 573 580 601 605 608 612 615 618 620 630 636 641 651 660 662 682 708 712 713 715 716 726 731 737 773 779 785 787 806 815 816 817 830 832 847 850 870 872 901 903 913 915 918 920 936 940 945 952 956 972 979 985",
  "America/Denver": "303 307 385 406 435 505 575 605 719 720 801 915 970 983",
  "America/Boise": "208 986",
  "America/Phoenix": "480 520 602 623 928",
  "America/Los_Angeles": "206 209 213 253 279 310 323 341 360 408 415 424 425 442 458 503 509 510 530 541 559 562 564 619 626 628 650 657 661 669 702 707 714 725 747 760 775 805 818 831 840 858 909 916 925 949 951 971 503",
  "America/Anchorage": "907",
  "Pacific/Honolulu": "808",
  "America/Toronto": "226 249 289 343 365 416 437 438 450 514 519 548 579 581 613 647 705 807 819 873 905",
  "America/Vancouver": "236 250 604 672 778",
  "America/Edmonton": "403 587 780 825",
  "America/Winnipeg": "204 431 584",
  "America/Regina": "306 639",
  "America/Halifax": "902 782",
  "America/Moncton": "506",
  "America/St_Johns": "709 879",
  "America/Puerto_Rico": "787 939",
};
const AREA_CODE_TZ = {};
for (const [tz, codes] of Object.entries(AREA_CODE_GROUPS)) {
  for (const code of codes.split(" ")) {
    if (!(code in AREA_CODE_TZ)) AREA_CODE_TZ[code] = tz;
  }
}
// Corrections where a code was listed under an earlier group.
Object.assign(AREA_CODE_TZ, {
  "224": "America/Chicago", "615": "America/Chicago",
  "716": "America/New_York", "734": "America/Detroit",
  "850": "America/Chicago", "915": "America/Denver",
  "605": "America/Chicago", "386": "America/New_York",
  "787": "America/Puerto_Rico",
});

// International dialling code -> zone, single-zone countries only.
const DIAL_CODE_TZ = {
  "44": "Europe/London", "353": "Europe/Dublin", "33": "Europe/Paris",
  "49": "Europe/Berlin", "31": "Europe/Amsterdam", "32": "Europe/Brussels",
  "34": "Europe/Madrid", "351": "Europe/Lisbon", "39": "Europe/Rome",
  "41": "Europe/Zurich", "43": "Europe/Vienna", "420": "Europe/Prague",
  "48": "Europe/Warsaw", "36": "Europe/Budapest", "40": "Europe/Bucharest",
  "30": "Europe/Athens", "46": "Europe/Stockholm", "47": "Europe/Oslo",
  "45": "Europe/Copenhagen", "358": "Europe/Helsinki",
  "354": "Atlantic/Reykjavik", "380": "Europe/Kyiv", "90": "Europe/Istanbul",
  "972": "Asia/Jerusalem", "971": "Asia/Dubai", "966": "Asia/Riyadh",
  "974": "Asia/Qatar", "20": "Africa/Cairo", "234": "Africa/Lagos",
  "233": "Africa/Accra", "254": "Africa/Nairobi", "27": "Africa/Johannesburg",
  "91": "Asia/Kolkata", "92": "Asia/Karachi", "880": "Asia/Dhaka",
  "94": "Asia/Colombo", "977": "Asia/Kathmandu", "66": "Asia/Bangkok",
  "84": "Asia/Ho_Chi_Minh", "60": "Asia/Kuala_Lumpur", "65": "Asia/Singapore",
  "63": "Asia/Manila", "852": "Asia/Hong_Kong", "886": "Asia/Taipei",
  "86": "Asia/Shanghai", "81": "Asia/Tokyo", "82": "Asia/Seoul",
  "64": "Pacific/Auckland", "54": "America/Argentina/Buenos_Aires",
  "56": "America/Santiago", "57": "America/Bogota", "51": "America/Lima",
};

// ---------- Detection ----------

function result(timezone, source, confidence, score, reasons) {
  return {
    timezone: timezone || null,
    source: timezone ? source : null,
    confidence: timezone ? confidence : null,
    confidence_score: timezone ? score : 0,
    reasons,
    detected: !!timezone,
  };
}

// Parse "Austin, TX", "Austin, Texas, USA", "London, United Kingdom".
export function parseLocationString(value) {
  const raw = clean(value);
  if (!raw) return {};
  const parts = raw.split(",").map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return {};
  const out = { city: parts[0] };
  for (const part of parts.slice(1)) {
    const state = normalizeState(part);
    const country = normalizeCountry(part);
    if (state && !out.state) out.state = part;
    else if (country && !out.country) out.country = part;
  }
  // A lone value that is itself a state or country name.
  if (parts.length === 1) {
    if (normalizeState(raw)) return { state: raw };
    if (normalizeCountry(raw)) return { country: raw };
  }
  return out;
}

function fromCityStateCountry({ city, state, country }, source, reasons) {
  const st = normalizeState(state);
  const cc = normalizeCountry(country);
  const cityKey = normKey(city);
  if (cityKey) {
    const qualified = st ? CITY_TZ[cityKey + "|" + st] : null;
    if (qualified) {
      reasons.push("City " + clean(city) + ", " + st + " maps to " + qualified + ".");
      return result(qualified, source, "high", 0.92, reasons);
    }
    const bare = CITY_TZ[cityKey];
    if (bare) {
      // If a state is present and disagrees with the bare city zone, the
      // city name is probably a different place: trust the state instead.
      if (st && STATE_TZ[st] && STATE_TZ[st] !== bare
          && !SPLIT_STATES.has(st)) {
        reasons.push("City " + clean(city) + " conflicts with state " + st
          + ", so the state zone was used.");
        return result(STATE_TZ[st], source, "medium", 0.7, reasons);
      }
      reasons.push("City " + clean(city) + " maps to " + bare + ".");
      return result(bare, source, "high", 0.9, reasons);
    }
  }
  if (st) {
    const tz = STATE_TZ[st];
    if (SPLIT_STATES.has(st)) {
      reasons.push("State " + st + " spans more than one zone; "
        + tz + " is its most populous zone.");
      return result(tz, source, "medium", 0.62, reasons);
    }
    reasons.push("State " + st + " maps to " + tz + ".");
    return result(tz, source, "medium", 0.78, reasons);
  }
  if (cc) {
    const tz = COUNTRY_TZ[cc];
    if (tz) {
      reasons.push("Country " + cc + " uses " + tz + ".");
      return result(tz, source, "medium", 0.72, reasons);
    }
    reasons.push("Country " + cc + " spans several zones, so country alone"
      + " does not identify a timezone.");
    return null;
  }
  return null;
}

export function timezoneFromPhone(phone, stateHint) {
  const raw = clean(phone);
  if (!raw) return null;
  const reasons = [];
  const hasPlus = raw.startsWith("+") || raw.startsWith("00");
  const digits = raw.replace(/\D/g, "").replace(/^00/, "");
  if (!digits) return null;
  // NANP: optional leading 1, then area code.
  const nanp = digits.length === 11 && digits.startsWith("1")
    ? digits.slice(1)
    : (digits.length === 10 && !hasPlus ? digits : null);
  if (nanp) {
    const area = nanp.slice(0, 3);
    const tz = AREA_CODE_TZ[area];
    if (tz) {
      reasons.push("Phone area code " + area + " maps to " + tz + ".");
      return result(tz, "phone_area_code", "medium", 0.74, reasons);
    }
    const st = normalizeState(stateHint);
    if (st) {
      reasons.push("Phone area code " + area + " is not in the table, so"
        + " the state " + st + " zone " + STATE_TZ[st] + " was used.");
      return result(STATE_TZ[st], "phone_state_fallback",
        SPLIT_STATES.has(st) ? "low" : "medium",
        SPLIT_STATES.has(st) ? 0.5 : 0.64, reasons);
    }
    reasons.push("Phone area code " + area + " is not in the table and no"
      + " state is known.");
    return null;
  }
  if (hasPlus || digits.length > 10) {
    for (const len of [3, 2, 1]) {
      const code = digits.slice(0, len);
      if (DIAL_CODE_TZ[code]) {
        reasons.push("Phone dialling code +" + code + " maps to "
          + DIAL_CODE_TZ[code] + ".");
        return result(DIAL_CODE_TZ[code], "phone_country_code",
          "medium", 0.7, reasons);
      }
    }
    reasons.push("Phone country code does not identify a single zone.");
  }
  return null;
}

// Pull location-ish signals out of a custom or enrichment JSON object,
// including one level of nesting under common provider keys.
function signalsFromObject(obj) {
  const out = {};
  if (!obj || typeof obj !== "object") return out;
  const pick = (keys) => {
    for (const k of keys) {
      if (obj[k] != null && clean(obj[k])) return clean(obj[k]);
    }
    return "";
  };
  out.timezone = pick(["timezone", "time_zone", "tz", "iana_timezone",
    "utc_offset_timezone"]);
  out.city = pick(["city", "locality", "person_city", "contact_city"]);
  out.state = pick(["state", "region", "province", "state_code",
    "person_state"]);
  out.country = pick(["country", "country_code", "person_country"]);
  out.phone = pick(["phone", "phone_number", "mobile", "telephone",
    "direct_phone", "work_phone"]);
  out.company_city = pick(["company_city", "organization_city",
    "org_city", "hq_city", "headquarters_city"]);
  out.company_state = pick(["company_state", "organization_state",
    "org_state", "hq_state", "headquarters_state"]);
  out.company_country = pick(["company_country", "organization_country",
    "org_country", "hq_country", "headquarters_country"]);
  const location = pick(["location", "person_location", "address_locality"]);
  if (location && !out.city) Object.assign(out, parseLocationString(location));
  const companyLocation = pick(["company_location", "organization_location",
    "hq_location", "headquarters_location", "company_hq"]);
  if (companyLocation && !out.company_city) {
    const parsed = parseLocationString(companyLocation);
    out.company_city = parsed.city || "";
    out.company_state = out.company_state || parsed.state || "";
    out.company_country = out.company_country || parsed.country || "";
  }
  for (const nestKey of ["enrichment", "provider_data", "apollo", "clearbit",
    "zoominfo", "person", "contact", "organization", "company_data"]) {
    const nested = obj[nestKey];
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      const inner = signalsFromObject(nested);
      for (const [k, v] of Object.entries(inner)) {
        if (v && !out[k]) out[k] = v;
      }
    }
  }
  return out;
}

// Pure detection. signals may carry: timezone, city, state, country,
// location, company_city/state/country, company_location, phone,
// custom (object or JSON string), enrichment (object or JSON string).
export function detectTimezone(signals = {}) {
  const s = signals || {};
  const reasons = [];
  const custom = signalsFromObject(parseJSON(s.custom, {}));
  const enrichment = signalsFromObject(
    parseJSON(s.enrichment, {}) && typeof parseJSON(s.enrichment, {}) === "object"
      ? parseJSON(s.enrichment, {}) : {});

  // 1. Explicit timezone.
  const explicitRaw = clean(s.timezone || s.time_zone || s.tz);
  if (explicitRaw) {
    const tz = normalizeTimezone(explicitRaw);
    if (tz) {
      reasons.push("Explicit timezone " + explicitRaw + " is a valid IANA"
        + " zone" + (tz !== explicitRaw ? " (" + tz + ")" : "") + ".");
      return result(tz, "explicit", "high", 0.98, reasons);
    }
    reasons.push("Explicit timezone \"" + explicitRaw + "\" is not a valid"
      + " IANA zone, so other signals were used.");
  }

  // 2. City, state, country fields (top level, then custom fields).
  const loc = parseLocationString(s.location);
  const own = {
    city: clean(s.city) || loc.city || custom.city || "",
    state: clean(s.state) || loc.state || custom.state || "",
    country: clean(s.country) || loc.country || custom.country || "",
  };
  const ownHit = fromCityStateCountry(own, "location", reasons);
  if (ownHit) return ownHit;

  // 3. Company location.
  const compLoc = parseLocationString(s.company_location);
  const company = {
    city: clean(s.company_city) || compLoc.city || custom.company_city || "",
    state: clean(s.company_state) || compLoc.state || custom.company_state || "",
    country: clean(s.company_country) || compLoc.country
      || custom.company_country || "",
  };
  if (company.city || company.state || company.country) {
    const companyReasons = reasons.slice();
    const hit = fromCityStateCountry(company, "company_location",
      companyReasons);
    if (hit) {
      hit.reasons.push("Company location is weaker evidence than the"
        + " lead's own location, so confidence is capped.");
      if (hit.confidence === "high") {
        hit.confidence = "medium";
        hit.confidence_score = Math.min(hit.confidence_score, 0.72);
      }
      return hit;
    }
    reasons.push(...companyReasons.slice(reasons.length));
  }

  // 4. Phone area code, with state fallback.
  const phone = clean(s.phone) || custom.phone || "";
  if (phone) {
    const phoneHit = timezoneFromPhone(phone, own.state || company.state);
    if (phoneHit) {
      phoneHit.reasons = reasons.concat(phoneHit.reasons);
      return phoneHit;
    }
  }

  // 5. Enrichment provider data in custom JSON.
  const enrichSignals = { ...custom };
  for (const [k, v] of Object.entries(enrichment)) {
    if (v) enrichSignals[k] = v;
  }
  if (enrichSignals.timezone) {
    const tz = normalizeTimezone(enrichSignals.timezone);
    if (tz) {
      reasons.push("Enrichment data carries timezone "
        + enrichSignals.timezone + " (" + tz + ").");
      return result(tz, "enrichment", "medium", 0.8, reasons);
    }
    reasons.push("Enrichment timezone \"" + enrichSignals.timezone
      + "\" is not a valid IANA zone.");
  }
  const enrichLoc = fromCityStateCountry(
    { city: enrichSignals.city, state: enrichSignals.state,
      country: enrichSignals.country },
    "enrichment", reasons);
  if (enrichLoc) {
    if (enrichLoc.confidence === "high") {
      enrichLoc.confidence = "medium";
      enrichLoc.confidence_score = Math.min(enrichLoc.confidence_score, 0.75);
    }
    return enrichLoc;
  }
  if (enrichSignals.phone) {
    const phoneHit = timezoneFromPhone(enrichSignals.phone,
      enrichSignals.state);
    if (phoneHit) {
      phoneHit.source = "enrichment";
      phoneHit.reasons = reasons.concat(phoneHit.reasons);
      return phoneHit;
    }
  }

  reasons.push("No signal identified a timezone, so it stays unknown and"
    + " sends fall back to the campaign timezone.");
  return result(null, null, null, 0, reasons);
}

// Signals for a stored contact row plus its lead_custom_values map.
export function signalsForContact(contact, customValues = {}) {
  const custom = parseJSON(contact && contact.custom, {});
  return {
    timezone: (contact && contact.timezone_input) || custom.timezone || "",
    city: custom.city || customValues.city || "",
    state: custom.state || customValues.state || "",
    country: custom.country || customValues.country || "",
    location: custom.location || customValues.location || "",
    company_city: custom.company_city || customValues.company_city || "",
    company_state: custom.company_state || customValues.company_state || "",
    company_country: custom.company_country
      || customValues.company_country || "",
    company_location: custom.company_location
      || customValues.company_location || "",
    phone: custom.phone || customValues.phone || "",
    custom: { ...customValues, ...custom },
    enrichment: custom.enrichment || custom.provider_data || null,
  };
}

// ---------- Import mapping ----------

export const TIMEZONE_IMPORT_FIELDS = ["timezone", "city", "state",
  "country", "phone", "company_city", "company_state", "company_country",
  "email"];

const IMPORT_ALIASES = {
  timezone: ["timezone", "time_zone", "tz", "iana_timezone",
    "lead_timezone", "contact_timezone", "local_timezone"],
  city: ["city", "locality", "person_city", "contact_city", "lead_city",
    "town"],
  state: ["state", "region", "province", "state_code", "person_state",
    "contact_state", "lead_state"],
  country: ["country", "country_code", "person_country",
    "contact_country", "lead_country"],
  phone: ["phone", "phone_number", "mobile", "mobile_phone", "telephone",
    "cell", "direct_phone", "work_phone", "contact_phone"],
  company_city: ["company_city", "organization_city", "org_city",
    "hq_city", "headquarters_city", "company_hq_city"],
  company_state: ["company_state", "organization_state", "org_state",
    "hq_state", "headquarters_state"],
  company_country: ["company_country", "organization_country",
    "org_country", "hq_country", "headquarters_country"],
  email: ["email", "email_address", "work_email", "contact_email",
    "lead_email"],
};

// Map CSV or XLSX headers to timezone signal fields. An explicit override
// ({ field: headerNameOrIndex }) wins over the alias match.
export function mapTimezoneColumns(headers, override = {}) {
  const mapping = {};
  const used = new Set();
  const list = headers || [];
  for (const field of TIMEZONE_IMPORT_FIELDS) {
    const wanted = override ? override[field] : undefined;
    if (wanted !== undefined && wanted !== null && wanted !== "") {
      const idx = typeof wanted === "number" ? wanted
        : list.findIndex((h) => normalizeHeader(h) === normalizeHeader(wanted));
      if (idx >= 0 && idx < list.length) { mapping[field] = idx; used.add(idx); }
      continue;
    }
    const aliases = IMPORT_ALIASES[field];
    const idx = list.findIndex((h, i) =>
      !used.has(i) && aliases.includes(normalizeHeader(h)));
    if (idx >= 0) { mapping[field] = idx; used.add(idx); }
  }
  return mapping;
}

// Annotate tabular rows (arrays aligned with headers) with a detection
// result per row. Pure: callers decide whether to persist anything.
export function detectForImportRows(headers, rows, override = {}) {
  const mapping = mapTimezoneColumns(headers, override);
  const counts = { total: 0, detected: 0, unknown: 0, by_source: {},
    by_confidence: {} };
  const annotated = (rows || []).map((row, index) => {
    const signals = {};
    for (const field of TIMEZONE_IMPORT_FIELDS) {
      if (mapping[field] !== undefined) {
        signals[field] = clean(Array.isArray(row) ? row[mapping[field]]
          : row[headers[mapping[field]]]);
      }
    }
    const detection = detectTimezone(signals);
    counts.total++;
    if (detection.detected) {
      counts.detected++;
      counts.by_source[detection.source]
        = (counts.by_source[detection.source] || 0) + 1;
      counts.by_confidence[detection.confidence]
        = (counts.by_confidence[detection.confidence] || 0) + 1;
    } else counts.unknown++;
    return { index, email: signals.email || null, signals, ...detection };
  });
  return {
    mapping: Object.fromEntries(Object.entries(mapping)
      .map(([field, idx]) => [field, { index: idx, header: headers[idx] }])),
    counts,
    rows: annotated,
  };
}

// ---------- Local-time scheduling ----------

// Which zone governs a send to this lead under this campaign.
// basis: lead_local (flag on, lead zone known), campaign (flag off),
// fallback_campaign (flag on but lead zone unknown).
export function resolveSendTimezone(campaign = {}, lead = {}) {
  const campaignTz = normalizeTimezone(campaign.timezone) || "UTC";
  const leadTz = normalizeTimezone(lead.timezone || lead.lead_timezone);
  const local = campaign.send_in_lead_local_time === true
    || campaign.send_in_lead_local_time === 1
    || campaign.send_in_lead_local_time === "1";
  if (!local) return { timezone: campaignTz, basis: "campaign",
    lead_timezone: leadTz, campaign_timezone: campaignTz };
  if (leadTz) return { timezone: leadTz, basis: "lead_local",
    lead_timezone: leadTz, campaign_timezone: campaignTz };
  return { timezone: campaignTz, basis: "fallback_campaign",
    lead_timezone: null, campaign_timezone: campaignTz };
}

function localLabel(date, timezone) {
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone, weekday: "short", year: "numeric",
      month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit",
      hourCycle: "h23", timeZoneName: "short",
    }).format(date);
  } catch { return date.toISOString(); }
}

// Next send instant for one lead: start from `at` (plus an optional step
// delay), then clamp into the campaign window in the governing zone.
// DST is handled by applySendingWindow in sequence.js via Intl.
export function nextLeadSendTime(options = {}) {
  const campaign = options.campaign || {
    send_window_start: options.window_start || options.windowStart,
    send_window_end: options.window_end || options.windowEnd,
    timezone: options.campaign_timezone || options.campaignTimezone,
    send_in_lead_local_time: options.send_in_lead_local_time !== false,
  };
  const lead = options.lead || { timezone: options.lead_timezone
    || options.leadTimezone };
  const base = options.at || options.from || options.sent_at
    || new Date().toISOString();
  const baseMs = new Date(base).getTime();
  const delayMs = options.step ? stepDelayMs(options.step)
    : (Number(options.delay_minutes) > 0
      ? Number(options.delay_minutes) * 60000
      : (Number(options.delay_days) > 0
        ? Number(options.delay_days) * 86400000 : 0));
  const due = new Date((Number.isFinite(baseMs) ? baseMs : Date.now())
    + delayMs);
  const resolved = resolveSendTimezone(campaign, lead);
  const at = applySendingWindow(due, {
    windowStart: campaign.send_window_start,
    windowEnd: campaign.send_window_end,
    timezone: resolved.timezone,
  });
  return {
    scheduled_at: at.toISOString(),
    timezone_used: resolved.timezone,
    timezone_basis: resolved.basis,
    lead_timezone: resolved.lead_timezone,
    campaign_timezone: resolved.campaign_timezone,
    local_time: localLabel(at, resolved.timezone),
    window_start: campaign.send_window_start || null,
    window_end: campaign.send_window_end || null,
  };
}

// Drop-in companion to sequence.js nextStepAt(): same inputs plus the
// lead, so step delays land inside the lead's local window when the
// campaign flag is on. Returns the full result; use .scheduled_at where
// nextStepAt returned a bare ISO string.
export function nextStepAtForLead({ sentAt, step, campaign, lead } = {}) {
  return nextLeadSendTime({ at: sentAt, step, campaign, lead });
}

// ---------- Module ----------

export function createLeadTimezone(deps) {
  const { all, one, run, uid, nowISO, json, fail, bodyJSON, logActivity }
    = deps;
  let prospectColumnsReady = false;

  async function tableExists(env, name) {
    const row = await one(env,
      `SELECT name FROM sqlite_master WHERE type='table' AND name=?`, name)
      .catch(() => null);
    return !!row;
  }

  // prospect_rows belongs to enrich.js; add columns lazily so module
  // registration order can never break migration.
  async function ensureProspectColumns(env) {
    if (prospectColumnsReady) return true;
    if (!(await tableExists(env, "prospect_rows"))) return false;
    const existing = new Set((await all(env,
      `PRAGMA table_info(prospect_rows)`).catch(() => []))
      .map((r) => r.name));
    for (const [col, type] of [["timezone", "TEXT"],
      ["timezone_source", "TEXT"], ["timezone_confidence", "TEXT"],
      ["timezone_reason", "TEXT"], ["timezone_detected_at", "TEXT"]]) {
      if (!existing.has(col)) {
        await run(env,
          `ALTER TABLE prospect_rows ADD COLUMN ${col} ${type}`)
          .catch(() => {});
      }
    }
    prospectColumnsReady = true;
    return true;
  }

  async function customValuesFor(env, orgId, contactIds) {
    const out = new Map(contactIds.map((id) => [id, {}]));
    if (!contactIds.length
        || !(await tableExists(env, "lead_custom_values"))) return out;
    const marks = contactIds.map(() => "?").join(",");
    const rows = await all(env,
      `SELECT lead_id, name_lower, value FROM lead_custom_values
       WHERE org_id=? AND lead_id IN (${marks})`, orgId, ...contactIds)
      .catch(() => []);
    for (const r of rows) {
      const bucket = out.get(r.lead_id);
      if (bucket) bucket[r.name_lower] = r.value;
    }
    return out;
  }

  async function recordHistory(env, orgId, contactId, detection, actor) {
    try {
      await run(env,
        `INSERT INTO lead_timezone_history (id, org_id, contact_id,
           timezone, source, confidence, reason, actor, created_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
        uid(), orgId, contactId, detection.timezone,
        detection.source, detection.confidence,
        (detection.reasons || []).join(" ").slice(0, 1000),
        actor || null, nowISO());
    } catch { /* history is audit, never block the action */ }
  }

  async function storeDetection(env, orgId, contact, detection, actor) {
    await run(env,
      `UPDATE contacts SET timezone=?, timezone_source=?,
         timezone_confidence=?, timezone_reason=?,
         timezone_detected_at=?, updated_at=?
       WHERE id=? AND org_id=?`,
      detection.timezone, detection.source, detection.confidence,
      (detection.reasons || []).join(" ").slice(0, 1000),
      nowISO(), nowISO(), contact.id, orgId);
    await recordHistory(env, orgId, contact.id, detection, actor);
  }

  function presentLead(r) {
    return {
      id: r.id, email: r.email, first_name: r.first_name,
      last_name: r.last_name, company: r.company, title: r.title,
      status: r.status,
      timezone: r.timezone || null,
      timezone_source: r.timezone_source || null,
      timezone_confidence: r.timezone_confidence || null,
      timezone_reason: r.timezone_reason || null,
      timezone_detected_at: r.timezone_detected_at || null,
      local_time_now: r.timezone
        ? localLabel(new Date(), r.timezone) : null,
    };
  }

  async function coverage(env, orgId) {
    const totals = await one(env,
      `SELECT COUNT(*) AS total,
         SUM(CASE WHEN timezone IS NOT NULL THEN 1 ELSE 0 END) AS detected
       FROM contacts WHERE org_id=?`, orgId).catch(() => null);
    const bySource = await all(env,
      `SELECT COALESCE(timezone_source,'unknown') AS source, COUNT(*) AS n
       FROM contacts WHERE org_id=? GROUP BY source ORDER BY n DESC`,
      orgId).catch(() => []);
    const byConfidence = await all(env,
      `SELECT COALESCE(timezone_confidence,'unknown') AS confidence,
         COUNT(*) AS n
       FROM contacts WHERE org_id=? GROUP BY confidence ORDER BY n DESC`,
      orgId).catch(() => []);
    const byTimezone = await all(env,
      `SELECT timezone, COUNT(*) AS n FROM contacts
       WHERE org_id=? AND timezone IS NOT NULL
       GROUP BY timezone ORDER BY n DESC LIMIT 25`, orgId).catch(() => []);
    const campaigns = await one(env,
      `SELECT COUNT(*) AS total,
         SUM(CASE WHEN send_in_lead_local_time=1 THEN 1 ELSE 0 END)
           AS local_time
       FROM campaigns WHERE org_id=?`, orgId).catch(() => null);
    const total = totals ? totals.total : 0;
    const detected = totals && totals.detected ? totals.detected : 0;
    return {
      total_leads: total,
      detected,
      unknown: total - detected,
      coverage_percent: total
        ? Math.round(detected / total * 1000) / 10 : 0,
      by_source: Object.fromEntries(bySource.map((r) => [r.source, r.n])),
      by_confidence: Object.fromEntries(
        byConfidence.map((r) => [r.confidence, r.n])),
      by_timezone: byTimezone,
      campaigns_total: campaigns ? campaigns.total : 0,
      campaigns_send_in_lead_local_time:
        campaigns && campaigns.local_time ? campaigns.local_time : 0,
    };
  }

  async function backfill(env, orgId, options = {}) {
    const limit = Math.min(2000, Math.max(1,
      parseInt(options.limit, 10) || 500));
    const onlyMissing = options.only_missing !== false;
    const force = options.force === true;
    let sql = `SELECT * FROM contacts WHERE org_id=?`;
    if (onlyMissing && !force) sql += ` AND timezone IS NULL`;
    sql += ` ORDER BY created_at ASC LIMIT ?`;
    const contacts = await all(env, sql, orgId, limit).catch(() => []);
    const values = await customValuesFor(env, orgId,
      contacts.map((c) => c.id));
    const counts = { scanned: contacts.length, detected: 0, unknown: 0,
      unchanged_manual: 0, by_source: {}, by_confidence: {} };
    const results = [];
    for (const contact of contacts) {
      if (contact.timezone_source === "manual" && !force) {
        counts.unchanged_manual++;
        continue;
      }
      const detection = detectTimezone(
        signalsForContact(contact, values.get(contact.id) || {}));
      await storeDetection(env, orgId, contact, detection, "backfill");
      if (detection.detected) {
        counts.detected++;
        counts.by_source[detection.source]
          = (counts.by_source[detection.source] || 0) + 1;
        counts.by_confidence[detection.confidence]
          = (counts.by_confidence[detection.confidence] || 0) + 1;
      } else counts.unknown++;
      if (results.length < 100) {
        results.push({ contact_id: contact.id, email: contact.email,
          ...detection });
      }
    }
    let prospects = null;
    if (options.include_prospects === true
        && await ensureProspectColumns(env)) {
      const rows = await all(env,
        `SELECT * FROM prospect_rows WHERE org_id=?
         ${onlyMissing && !force ? "AND timezone IS NULL" : ""}
         ORDER BY created_at ASC LIMIT ?`, orgId, limit).catch(() => []);
      prospects = { scanned: rows.length, detected: 0, unknown: 0,
        by_source: {}, by_confidence: {} };
      for (const row of rows) {
        const data = parseJSON(row.data, {});
        const detection = detectTimezone({
          ...signalsFromObject(data), custom: data,
          enrichment: data.enrichment || null,
        });
        await run(env,
          `UPDATE prospect_rows SET timezone=?, timezone_source=?,
             timezone_confidence=?, timezone_reason=?,
             timezone_detected_at=?, updated_at=?
           WHERE id=? AND org_id=?`,
          detection.timezone, detection.source, detection.confidence,
          detection.reasons.join(" ").slice(0, 1000),
          nowISO(), nowISO(), row.id, orgId).catch(() => {});
        if (detection.detected) {
          prospects.detected++;
          prospects.by_source[detection.source]
            = (prospects.by_source[detection.source] || 0) + 1;
          prospects.by_confidence[detection.confidence]
            = (prospects.by_confidence[detection.confidence] || 0) + 1;
        } else prospects.unknown++;
      }
    }
    if (logActivity) {
      await logActivity(env, orgId, "lead_timezones_detected", "contact",
        null, counts.detected + " of " + counts.scanned
        + " leads detected, " + counts.unknown + " unknown")
        .catch(() => {});
    }
    return { ...counts, prospects, results };
  }

  function presentCampaign(r) {
    return {
      id: r.id, name: r.name, status: r.status, list_id: r.list_id,
      send_window_start: r.send_window_start || null,
      send_window_end: r.send_window_end || null,
      timezone: r.timezone || null,
      send_in_lead_local_time: r.send_in_lead_local_time === 1
        || r.send_in_lead_local_time === true,
      list_leads: r.list_leads == null ? null : r.list_leads,
      list_leads_with_timezone: r.list_leads_with_timezone == null
        ? null : r.list_leads_with_timezone,
    };
  }

  async function routes(req, env, url, seg, auth) {
    if (seg[0] !== "api" || seg[1] !== "lead-timezones" || !auth) {
      return null;
    }
    const method = req.method;
    const orgId = auth.org_id;
    const write = () => requireWrite(auth);

    if (method === "GET" && (!seg[2] || seg[2] === "coverage")) {
      return json(await coverage(env, orgId));
    }

    if (method === "POST" && seg[2] === "detect" && !seg[3]) {
      const body = await bodyJSON(req);
      return json(detectTimezone(body.signals || body));
    }

    if (method === "POST" && (seg[2] === "backfill"
        || seg[2] === "bulk-detect")) {
      const denied = write(); if (denied) return denied;
      const body = await bodyJSON(req);
      return json(await backfill(env, orgId, body));
    }

    // Apply detection to a CSV or XLSX import payload. Preview by
    // default; apply:true also stores results on existing leads matched
    // by email in this workspace.
    if (method === "POST" && seg[2] === "import-preview") {
      const denied = write(); if (denied) return denied;
      const body = await bodyJSON(req);
      let table = null;
      try { table = await parseTabularPayload(body); }
      catch (e) { return fail(String(e.message || e), 400); }
      if (!table || !table.headers.length) {
        return fail("Send csv text, rows, records, or an xlsx file"
          + " payload to preview timezone detection.", 400);
      }
      const annotated = detectForImportRows(table.headers, table.rows,
        body.mapping || {});
      let applied = 0, matched = 0;
      if (body.apply === true) {
        for (const row of annotated.rows) {
          if (!row.email) continue;
          const contact = await one(env,
            `SELECT * FROM contacts WHERE org_id=? AND email=?`,
            orgId, row.email.toLowerCase()).catch(() => null);
          if (!contact) continue;
          matched++;
          if (contact.timezone_source === "manual"
              && body.force !== true) continue;
          await storeDetection(env, orgId, contact, row, "import");
          applied++;
        }
      }
      return json({
        format: table.format, headers: table.headers,
        mapping: annotated.mapping, counts: annotated.counts,
        rows: annotated.rows.slice(0, 500),
        applied: body.apply === true ? applied : null,
        matched_existing_leads: body.apply === true ? matched : null,
        note: body.apply === true
          ? "Detections were stored on matched existing leads."
          : "Preview only. Send apply:true to store detections on"
            + " existing leads matched by email, or use the annotated"
            + " rows in your import.",
      });
    }

    if (method === "GET" && seg[2] === "leads" && !seg[3]) {
      const binds = [orgId];
      let sql = `SELECT id, email, first_name, last_name, company, title,
        status, timezone, timezone_source, timezone_confidence,
        timezone_reason, timezone_detected_at
        FROM contacts WHERE org_id=?`;
      const filter = url.searchParams.get("filter");
      if (filter === "unknown") sql += ` AND timezone IS NULL`;
      if (filter === "detected") sql += ` AND timezone IS NOT NULL`;
      const source = url.searchParams.get("source");
      if (source) { sql += ` AND timezone_source=?`; binds.push(source); }
      const tz = url.searchParams.get("timezone");
      if (tz) { sql += ` AND timezone=?`; binds.push(tz); }
      const search = url.searchParams.get("search");
      if (search) {
        sql += ` AND (email LIKE ? OR company LIKE ?
          OR first_name LIKE ? OR last_name LIKE ?)`;
        const like = "%" + search + "%";
        binds.push(like, like, like, like);
      }
      sql += ` ORDER BY (timezone IS NULL) DESC, email ASC LIMIT ?`;
      binds.push(pageLimit(url, 100, 500));
      const rows = await all(env, sql, ...binds).catch(() => []);
      return json({ leads: rows.map(presentLead),
        coverage: await coverage(env, orgId) });
    }

    if (seg[2] === "leads" && seg[3]) {
      const contact = await one(env,
        `SELECT * FROM contacts WHERE id=? AND org_id=?`, seg[3], orgId)
        .catch(() => null);
      if (!contact) return fail("Lead not found", 404);
      if (method === "GET" && !seg[4]) {
        const values = await customValuesFor(env, orgId, [contact.id]);
        const history = await all(env,
          `SELECT timezone, source, confidence, reason, actor, created_at
           FROM lead_timezone_history
           WHERE org_id=? AND contact_id=?
           ORDER BY created_at DESC LIMIT 20`, orgId, contact.id)
          .catch(() => []);
        return json({
          lead: presentLead(contact),
          signals: signalsForContact(contact,
            values.get(contact.id) || {}),
          preview: detectTimezone(signalsForContact(contact,
            values.get(contact.id) || {})),
          history,
        });
      }
      if ((method === "PUT" || method === "PATCH") && !seg[4]) {
        const denied = write(); if (denied) return denied;
        const body = await bodyJSON(req);
        if (body.timezone === null || body.timezone === "") {
          const cleared = { timezone: null, source: null,
            confidence: null,
            reasons: ["Timezone cleared manually. Sends fall back to"
              + " the campaign timezone."] };
          await storeDetection(env, orgId, contact, cleared, "manual");
          return json({ lead: presentLead({ ...contact,
            timezone: null, timezone_source: null,
            timezone_confidence: null,
            timezone_reason: cleared.reasons[0] }) });
        }
        const tz = normalizeTimezone(body.timezone);
        if (!tz) {
          return fail("That is not a valid IANA timezone. Use a name"
            + " like America/New_York or Europe/London.", 400);
        }
        const manual = { timezone: tz, source: "manual",
          confidence: "high",
          reasons: ["Set manually to " + tz
            + ". Automatic detection will not overwrite it."] };
        await storeDetection(env, orgId, contact, manual, "manual");
        return json({ lead: presentLead({ ...contact, timezone: tz,
          timezone_source: "manual", timezone_confidence: "high",
          timezone_reason: manual.reasons[0] }) });
      }
      if (method === "POST" && seg[4] === "detect") {
        const denied = write(); if (denied) return denied;
        const body = await bodyJSON(req);
        if (contact.timezone_source === "manual"
            && body.force !== true) {
          return json({ lead: presentLead(contact),
            detection: null, unchanged_manual: true,
            note: "This timezone was set manually. Send force:true to"
              + " redetect." });
        }
        const values = await customValuesFor(env, orgId, [contact.id]);
        const detection = detectTimezone({
          ...signalsForContact(contact, values.get(contact.id) || {}),
          ...(body.signals || {}),
        });
        await storeDetection(env, orgId, contact, detection, "detect");
        const fresh = await one(env,
          `SELECT * FROM contacts WHERE id=? AND org_id=?`,
          contact.id, orgId).catch(() => contact);
        return json({ lead: presentLead(fresh), detection });
      }
      return null;
    }

    if (method === "GET" && seg[2] === "campaigns" && !seg[3]) {
      const rows = await all(env,
        `SELECT c.*,
           (SELECT COUNT(*) FROM list_contacts lc
             WHERE lc.org_id=c.org_id AND lc.list_id=c.list_id)
             AS list_leads,
           (SELECT COUNT(*) FROM list_contacts lc
             JOIN contacts ct ON ct.id=lc.contact_id
             WHERE lc.org_id=c.org_id AND lc.list_id=c.list_id
               AND ct.timezone IS NOT NULL)
             AS list_leads_with_timezone
         FROM campaigns c WHERE c.org_id=?
         ORDER BY c.created_at DESC LIMIT ?`,
        orgId, pageLimit(url, 100, 500)).catch(() => []);
      return json(rows.map(presentCampaign));
    }

    if (seg[2] === "campaigns" && seg[3]) {
      const campaign = await one(env,
        `SELECT * FROM campaigns WHERE id=? AND org_id=?`, seg[3], orgId)
        .catch(() => null);
      if (!campaign) return fail("Campaign not found", 404);
      if ((method === "PUT" || method === "PATCH") && !seg[4]) {
        const denied = write(); if (denied) return denied;
        const body = await bodyJSON(req);
        const hhmm = /^\d{1,2}:\d{2}$/;
        const start = body.send_window_start === undefined
          ? campaign.send_window_start : body.send_window_start;
        const end = body.send_window_end === undefined
          ? campaign.send_window_end : body.send_window_end;
        if ((start && !hhmm.test(start)) || (end && !hhmm.test(end))) {
          return fail("Sending window times must look like 09:00.", 400);
        }
        let campaignTz = campaign.timezone;
        if (body.timezone !== undefined) {
          campaignTz = body.timezone
            ? normalizeTimezone(body.timezone) : null;
          if (body.timezone && !campaignTz) {
            return fail("That is not a valid IANA timezone.", 400);
          }
        }
        const local = body.send_in_lead_local_time === undefined
          ? (campaign.send_in_lead_local_time ? 1 : 0)
          : (body.send_in_lead_local_time ? 1 : 0);
        await run(env,
          `UPDATE campaigns SET send_in_lead_local_time=?,
             send_window_start=?, send_window_end=?, timezone=?,
             updated_at=? WHERE id=? AND org_id=?`,
          local, start || null, end || null, campaignTz || null,
          nowISO(), campaign.id, orgId);
        const fresh = await one(env,
          `SELECT * FROM campaigns WHERE id=? AND org_id=?`,
          campaign.id, orgId).catch(() => campaign);
        return json(presentCampaign(fresh));
      }
      if (method === "POST" && seg[4] === "simulate") {
        const body = await bodyJSON(req);
        const effective = {
          ...campaign,
          send_window_start: body.window_start
            || body.send_window_start || campaign.send_window_start
            || "09:00",
          send_window_end: body.window_end || body.send_window_end
            || campaign.send_window_end || "17:00",
          timezone: body.campaign_timezone || campaign.timezone || "UTC",
          send_in_lead_local_time:
            body.send_in_lead_local_time === undefined
              ? campaign.send_in_lead_local_time
              : body.send_in_lead_local_time,
        };
        let leads = Array.isArray(body.leads) ? body.leads : null;
        let simulatedSample = false;
        if (!leads && campaign.list_id) {
          leads = await all(env,
            `SELECT ct.id, ct.email, ct.timezone, ct.timezone_source,
               ct.timezone_confidence
             FROM list_contacts lc JOIN contacts ct
               ON ct.id=lc.contact_id
             WHERE lc.org_id=? AND lc.list_id=?
             ORDER BY ct.email ASC LIMIT ?`,
            orgId, campaign.list_id,
            Math.min(200, Math.max(1,
              parseInt(body.limit, 10) || 50))).catch(() => []);
        }
        if (!leads || !leads.length) {
          simulatedSample = true;
          leads = [
            { email: "new-york@example.com",
              timezone: "America/New_York" },
            { email: "chicago@example.com",
              timezone: "America/Chicago" },
            { email: "los-angeles@example.com",
              timezone: "America/Los_Angeles" },
            { email: "london@example.com", timezone: "Europe/London" },
            { email: "unknown@example.com", timezone: null },
          ];
        }
        const at = body.at || new Date().toISOString();
        const rows = leads.map((lead) => ({
          email: lead.email || null,
          lead_timezone: lead.timezone || null,
          timezone_source: lead.timezone_source || null,
          ...nextLeadSendTime({ at, campaign: effective, lead,
            delay_days: body.delay_days,
            delay_minutes: body.delay_minutes }),
        }));
        return json({
          campaign: presentCampaign(effective),
          simulated: true,
          simulated_sample_leads: simulatedSample,
          basis_note: simulatedSample
            ? "Sample leads shown because this campaign has no list"
              + " leads yet. Nothing was sent or scheduled."
            : "Preview only. Nothing was sent or scheduled.",
          at, rows,
        });
      }
      return null;
    }

    // Pure simulation without a stored campaign.
    if (method === "POST" && seg[2] === "simulate") {
      const body = await bodyJSON(req);
      const campaign = {
        send_window_start: body.window_start || "09:00",
        send_window_end: body.window_end || "17:00",
        timezone: body.campaign_timezone || "UTC",
        send_in_lead_local_time:
          body.send_in_lead_local_time !== false,
      };
      const leads = Array.isArray(body.leads) && body.leads.length
        ? body.leads
        : [{ email: "new-york@example.com",
            timezone: "America/New_York" },
          { email: "los-angeles@example.com",
            timezone: "America/Los_Angeles" },
          { email: "unknown@example.com", timezone: null }];
      const at = body.at || new Date().toISOString();
      return json({
        simulated: true, at, campaign,
        rows: leads.map((lead) => ({
          email: lead.email || null,
          lead_timezone: lead.timezone || null,
          ...nextLeadSendTime({ at, campaign, lead,
            delay_days: body.delay_days,
            delay_minutes: body.delay_minutes }),
        })),
        note: "Preview only. Nothing was sent or scheduled.",
      });
    }

    if (method === "GET" && seg[2] === "analytics") {
      const stamped = await all(env,
        `SELECT COALESCE(timezone_basis,'unstamped') AS basis,
           status, COUNT(*) AS n
         FROM scheduled_sends WHERE org_id=?
         GROUP BY basis, status`, orgId).catch(() => []);
      const sum = (basis, statuses) => stamped
        .filter((r) => r.basis === basis
          && (!statuses || statuses.includes(r.status)))
        .reduce((acc, r) => acc + r.n, 0);
      const sentStatuses = ["sent", "simulated_sent"];
      const leadLocalSent = sum("lead_local", sentStatuses);
      const campaignSent = sum("campaign", sentStatuses)
        + sum("fallback_campaign", sentStatuses);
      const unstampedSent = sum("unstamped", sentStatuses);
      const cov = await coverage(env, orgId);
      // Estimate for queued sends on local-time campaigns, clearly
      // labelled simulated until the scheduler stamps real sends.
      const estimate = await one(env,
        `SELECT COUNT(*) AS queued,
           SUM(CASE WHEN c.send_in_lead_local_time=1
                     AND ct.timezone IS NOT NULL THEN 1 ELSE 0 END)
             AS lead_local,
           SUM(CASE WHEN c.send_in_lead_local_time=1
                     AND ct.timezone IS NULL THEN 1 ELSE 0 END)
             AS fallback
         FROM scheduled_sends s
         LEFT JOIN campaigns c ON c.id=s.campaign_id
         LEFT JOIN contacts ct ON ct.id=s.contact_id
         WHERE s.org_id=? AND s.status IN ('queued','paused')`,
        orgId).catch(() => null);
      const hasStamped = leadLocalSent + campaignSent > 0;
      return json({
        basis: hasStamped ? "stamped_sends" : "simulated_estimate",
        simulated: !hasStamped,
        note: hasStamped
          ? "Counts come from timezone_basis stamped on each send by"
            + " the scheduler."
          : "No sends carry a timezone basis stamp yet, so these are"
            + " simulated estimates from the campaign setting and lead"
            + " timezone coverage. They become exact once the"
            + " scheduler stamps timezone_basis on each send.",
        sends: {
          lead_local: leadLocalSent,
          campaign_timezone: campaignSent,
          unstamped: unstampedSent,
          queued_lead_local_estimate:
            estimate && estimate.lead_local ? estimate.lead_local : 0,
          queued_fallback_estimate:
            estimate && estimate.fallback ? estimate.fallback : 0,
          queued_total: estimate ? estimate.queued : 0,
        },
        coverage: cov,
      });
    }

    return null;
  }

  // Nightly-style sweep: fill in missing zones for a bounded batch.
  async function cron(env) {
    try {
      const orgs = await all(env,
        `SELECT DISTINCT org_id FROM contacts
         WHERE timezone IS NULL LIMIT 50`);
      for (const { org_id } of orgs) {
        await backfill(env, org_id, { limit: 200, only_missing: true });
      }
    } catch { /* next run retries */ }
  }

  return {
    tables: [
      `CREATE TABLE IF NOT EXISTS lead_timezone_history (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, contact_id TEXT NOT NULL, timezone TEXT, source TEXT, confidence TEXT, reason TEXT, actor TEXT, created_at TEXT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS idx_lead_tz_history ON lead_timezone_history(org_id, contact_id, created_at)`,
      // No index on contacts(timezone) here: p0 migrate runs tables
      // before columns, so it would fail on first deploy.
    ],
    columns: {
      contacts: [
        ["timezone", "TEXT"],
        ["timezone_source", "TEXT"],
        ["timezone_confidence", "TEXT"],
        ["timezone_reason", "TEXT"],
        ["timezone_detected_at", "TEXT"],
      ],
      campaigns: [
        ["send_in_lead_local_time", "INTEGER NOT NULL DEFAULT 0"],
      ],
      scheduled_sends: [
        ["timezone_basis", "TEXT"],
        ["timezone_used", "TEXT"],
      ],
    },
    routes,
    publicRoutes: async () => null,
    cron,
    queue: async () => false,
    hooks: {
      // Coordinator may fire this after lead create or import.
      lead_created: async (env, ctx) => {
        if (!ctx || !ctx.org_id || !ctx.contact_id) return;
        const contact = await one(env,
          `SELECT * FROM contacts WHERE id=? AND org_id=?`,
          ctx.contact_id, ctx.org_id).catch(() => null);
        if (!contact || contact.timezone) return;
        const values = await customValuesFor(env, ctx.org_id,
          [contact.id]);
        const detection = detectTimezone({
          ...signalsForContact(contact, values.get(contact.id) || {}),
          ...(ctx.signals || {}),
        });
        await storeDetection(env, ctx.org_id, contact, detection,
          "lead_created");
      },
    },
    ui: LEAD_TIMEZONE_UI,
    openapi: [
      ["GET", "/api/lead-timezones/coverage",
        "Lead timezone coverage, counts by source and confidence"],
      ["POST", "/api/lead-timezones/detect",
        "Detect a timezone from signals without storing anything"],
      ["POST", "/api/lead-timezones/backfill",
        "Bulk detect existing leads (and optionally prospect rows)"],
      ["POST", "/api/lead-timezones/import-preview",
        "Map CSV or XLSX columns and preview or apply detection"],
      ["GET", "/api/lead-timezones/leads",
        "Leads with timezone, source and confidence"],
      ["GET", "/api/lead-timezones/leads/{id}",
        "One lead timezone profile with signals and history"],
      ["PUT", "/api/lead-timezones/leads/{id}",
        "Manually set or clear a lead timezone"],
      ["POST", "/api/lead-timezones/leads/{id}/detect",
        "Redetect one lead timezone"],
      ["GET", "/api/lead-timezones/campaigns",
        "Campaigns with send in lead local time setting and coverage"],
      ["PUT", "/api/lead-timezones/campaigns/{id}",
        "Set send in lead local time, window and campaign timezone"],
      ["POST", "/api/lead-timezones/campaigns/{id}/simulate",
        "Simulate per-lead UTC send times for a campaign"],
      ["POST", "/api/lead-timezones/simulate",
        "Simulate local-time scheduling for sample leads"],
      ["GET", "/api/lead-timezones/analytics",
        "Sends by lead-local versus campaign timezone basis"],
    ].map(([method, path, summary]) => ({
      method, path, summary, tag: "Lead timezones",
    })),
    detectTimezone, nextLeadSendTime, nextStepAtForLead,
    resolveSendTimezone, backfill, coverage,
  };
}

// Coordinator: registerSection id is "lead-timezones". Map it under the
// Leads tab as a sub-section; it must not become a top-level tab.
const LEAD_TIMEZONE_UI = `<script>
window._ltzFilter = "";
window._ltzSearch = "";
window._ltzLeads = [];
window._ltzCampaigns = [];

function ltzSourceLabel(source) {
  var labels = {
    explicit: "Explicit field", location: "City or state",
    company_location: "Company location",
    phone_area_code: "Phone area code",
    phone_state_fallback: "Phone and state",
    phone_country_code: "Phone country code",
    enrichment: "Enrichment data", manual: "Set manually"
  };
  return labels[source] || source || "Unknown";
}
function ltzBadge(lead) {
  if (!lead.timezone) return badge("Unknown", "badge-amber");
  var kind = lead.timezone_confidence === "high" ? "badge-green"
    : lead.timezone_confidence === "medium" ? "badge-blue" : "badge-gray";
  return badge(lead.timezone, kind)
    + '<div class="muted" style="white-space:normal;overflow-wrap:anywhere">'
    + esc(ltzSourceLabel(lead.timezone_source)) + ", "
    + esc(lead.timezone_confidence || "low") + " confidence</div>";
}
function viewLeadTimezones() {
  loading("Lead Timezones");
  var query = "/api/lead-timezones/leads?limit=100"
    + (window._ltzFilter ? "&filter=" + encodeURIComponent(window._ltzFilter) : "")
    + (window._ltzSearch ? "&search=" + encodeURIComponent(window._ltzSearch) : "");
  Promise.all([
    safe(api(query), { leads: [], coverage: null }),
    safe(api("/api/lead-timezones/campaigns"), []),
    safe(api("/api/lead-timezones/analytics"), null)
  ]).then(function (r) {
    var data = r[0] || {};
    window._ltzLeads = data.leads || [];
    window._ltzCampaigns = listOf(r[1]);
    var cov = data.coverage || {};
    var analytics = r[2] || {};
    var sends = analytics.sends || {};
    var cards = kpiRow([
      kpiCard("Leads with a timezone",
        (cov.detected || 0) + " of " + (cov.total_leads || 0),
        (cov.coverage_percent || 0) + "% coverage", ""),
      kpiCard("Unknown timezone", String(cov.unknown || 0),
        "These leads use the campaign timezone", ""),
      kpiCard("Campaigns using local time",
        String(cov.campaigns_send_in_lead_local_time || 0),
        "of " + (cov.campaigns_total || 0) + " campaigns", ""),
      kpiCard("Sends in lead local time",
        String(sends.lead_local || 0),
        analytics.simulated
          ? "Simulated estimate until sends are stamped"
          : "Counted from stamped sends", "")
    ]);
    var filterBtn = function (value, label) {
      var active = window._ltzFilter === value;
      return '<button class="' + (active ? "btn" : "btn-ghost")
        + ' btn-sm" onclick="ltzSetFilter(' + q(value) + ')">'
        + esc(label) + "</button>";
    };
    var rows = window._ltzLeads.map(function (lead) {
      var name = ((lead.first_name || "") + " " + (lead.last_name || "")).trim();
      return "<tr><td>" + (name
          ? '<span class="strong">' + esc(name) + "</span>"
            + '<div class="muted">' + esc(lead.email) + "</div>"
          : '<span class="strong">' + esc(lead.email) + "</span>")
        + '</td><td style="white-space:normal;overflow-wrap:anywhere">'
        + esc(lead.company || "Not set") + "</td>"
        + "<td>" + ltzBadge(lead) + "</td>"
        + '<td style="white-space:normal">' + esc(lead.local_time_now || "Unknown") + "</td>"
        + '<td><div class="row-tight">'
        + '<button class="btn-ghost btn-sm" onclick="ltzEdit(' + q(lead.id) + ')">Edit timezone</button>'
        + '<button class="btn-ghost btn-sm" onclick="ltzDetectOne(' + q(lead.id) + ')">Detect</button>'
        + "</div></td></tr>";
    });
    var campaignRows = window._ltzCampaigns.map(function (c) {
      var coverageText = c.list_leads == null ? "No list assigned"
        : (c.list_leads_with_timezone || 0) + " of " + c.list_leads
          + " list leads have a timezone";
      return "<tr><td>" + '<span class="strong">' + esc(c.name) + "</span>"
        + '<div class="muted">' + esc(c.status || "") + "</div></td>"
        + '<td style="white-space:normal">'
        + esc((c.send_window_start || "09:00") + " to "
          + (c.send_window_end || "17:00") + " "
          + (c.timezone || "UTC")) + "</td>"
        + "<td>" + (c.send_in_lead_local_time
            ? badge("Lead local time on", "badge-green")
            : badge("Campaign timezone", "badge-gray"))
        + '<div class="muted" style="white-space:normal">' + esc(coverageText) + "</div></td>"
        + '<td><div class="row-tight">'
        + '<button class="btn-ghost btn-sm" onclick="ltzToggleCampaign('
        + q(c.id) + "," + (c.send_in_lead_local_time ? "false" : "true")
        + ')">' + (c.send_in_lead_local_time ? "Turn off" : "Send in lead local time")
        + "</button>"
        + '<button class="btn-ghost btn-sm" onclick="ltzSimulate(' + q(c.id)
        + ')">Preview send times</button>'
        + "</div></td></tr>";
    });
    shell(head("Lead Timezones",
      "Timezones are detected automatically from location fields, company location, phone area codes and enrichment data. Turn on lead local time per campaign so each lead is emailed inside the sending window in their own timezone.",
      '<button class="btn" onclick="ltzBulkDetect()">Detect missing timezones</button>'
      + '<button class="btn-ghost" onclick="ltzImportPreview()">Preview an import</button>')
      + cards
      + '<div class="card"><p class="muted" style="margin:0;white-space:normal">'
      + esc(analytics.note || "Unknown timezones stay unknown and fall back to the campaign timezone. Nothing is guessed from an email domain.")
      + "</p></div>"
      + '<div class="row" style="flex-wrap:wrap;gap:8px;margin:12px 0">'
      + filterBtn("", "All leads") + filterBtn("detected", "Detected")
      + filterBtn("unknown", "Unknown")
      + '<input id="ltz-search" type="search" placeholder="Search name, email or company" value="'
      + esc(window._ltzSearch) + '" style="max-width:320px" '
      + 'onkeydown="if(event.key===\\'Enter\\')ltzSearch()">'
      + '<button class="btn-ghost btn-sm" onclick="ltzSearch()">Search</button>'
      + "</div>"
      + (rows.length
        ? table(["Lead", "Company", "Timezone", "Local time now", "Actions"], rows)
        : emptyState("No leads match",
            "Import leads with city, state, country or phone columns, then run detection. Unknown timezones are never guessed.",
            '<button class="btn" onclick="ltzBulkDetect()">Detect missing timezones</button>'))
      + '<h2 style="margin-top:24px">Campaigns</h2>'
      + '<p class="sub" style="white-space:normal">When lead local time is on, the sending window is applied in each lead timezone. Leads without a detected timezone use the campaign timezone.</p>'
      + (campaignRows.length
        ? table(["Campaign", "Sending window", "Local time", "Actions"], campaignRows)
        : emptyState("No campaigns yet",
            "Create a campaign, then choose whether it sends in each lead local time.",
            "")));
  }).catch(function (e) { failView("Lead Timezones", e); });
}
function ltzSetFilter(value) {
  window._ltzFilter = value;
  viewLeadTimezones();
}
function ltzSearch() {
  window._ltzSearch = val("ltz-search");
  viewLeadTimezones();
}
function ltzBulkDetect() {
  api("/api/lead-timezones/backfill", { method: "POST",
    body: { limit: 500, only_missing: true, include_prospects: true } })
    .then(function (r) {
      toast("Detected " + (r.detected || 0) + " of " + (r.scanned || 0)
        + " leads. " + (r.unknown || 0) + " stay unknown.", "success");
      viewLeadTimezones();
    }).catch(function (e) { toast(e.message || e, "error"); });
}
function ltzDetectOne(id) {
  api("/api/lead-timezones/leads/" + encodeURIComponent(id) + "/detect",
    { method: "POST", body: {} }).then(function (r) {
      if (r.unchanged_manual) {
        toast("This timezone was set manually, so it was kept.", "success");
      } else if (r.detection && r.detection.timezone) {
        toast("Detected " + r.detection.timezone + " from "
          + ltzSourceLabel(r.detection.source) + ".", "success");
      } else {
        toast("No signal identified a timezone for this lead.", "error");
      }
      viewLeadTimezones();
    }).catch(function (e) { toast(e.message || e, "error"); });
}
function ltzEdit(id) {
  var lead = null;
  window._ltzLeads.forEach(function (l) { if (l.id === id) lead = l; });
  if (!lead) return;
  openForm("Edit timezone for " + lead.email, [
    { name: "timezone", label: "IANA timezone",
      value: lead.timezone || "",
      placeholder: "America/New_York",
      help: "Examples: America/Chicago, Europe/London, Asia/Kolkata. Leave blank to clear. A manual timezone is never overwritten by automatic detection."
        + (lead.timezone_reason ? " Current basis: " + lead.timezone_reason : "") }
  ], function (data) {
    return api("/api/lead-timezones/leads/" + encodeURIComponent(id),
      { method: "PUT",
        body: { timezone: data.timezone ? data.timezone : null } })
      .then(function () {
        toast(data.timezone
          ? "Timezone set manually to " + data.timezone + "."
          : "Timezone cleared.", "success");
        viewLeadTimezones();
        return true;
      });
  }, "Save timezone");
}
function ltzToggleCampaign(id, on) {
  api("/api/lead-timezones/campaigns/" + encodeURIComponent(id),
    { method: "PUT", body: { send_in_lead_local_time: on } })
    .then(function () {
      toast(on
        ? "This campaign now sends in each lead local time."
        : "This campaign now uses the campaign timezone.", "success");
      viewLeadTimezones();
    }).catch(function (e) { toast(e.message || e, "error"); });
}
function ltzSimulate(id) {
  api("/api/lead-timezones/campaigns/" + encodeURIComponent(id) + "/simulate",
    { method: "POST", body: { limit: 25 } }).then(function (r) {
      var rows = (r.rows || []).map(function (row) {
        return "<tr><td>" + esc(row.email || "") + "</td>"
          + "<td>" + esc(row.lead_timezone || "Unknown") + "</td>"
          + "<td>" + esc(row.scheduled_at || "") + "</td>"
          + '<td style="white-space:normal">' + esc(row.local_time || "") + "</td>"
          + "<td>" + esc(row.timezone_basis === "lead_local"
              ? "Lead local" : row.timezone_basis === "fallback_campaign"
                ? "Campaign fallback" : "Campaign") + "</td></tr>";
      });
      openModal("Preview send times",
        '<p class="sub" style="white-space:normal">' + esc(r.basis_note || "")
        + " Times are UTC, with the lead local time beside them.</p>"
        + table(["Lead", "Lead timezone", "Send time (UTC)", "Local time", "Basis"], rows)
        + '<div class="row" style="margin-top:20px"><button class="btn" onclick="closeForm()">Done</button></div>',
        true);
    }).catch(function (e) { toast(e.message || e, "error"); });
}
function ltzImportPreview() {
  openModal("Preview timezone detection for an import",
    '<p class="sub" style="white-space:normal">Paste CSV with columns such as email, city, state, country, phone or timezone. Detection is previewed only, nothing is imported or stored.</p>'
    + '<label for="ltz-import-csv">CSV rows</label>'
    + '<textarea id="ltz-import-csv" rows="8" placeholder="email,city,state,phone"></textarea>'
    + '<div id="ltz-import-result" style="margin-top:12px"></div>'
    + '<div class="row" style="margin-top:20px">'
    + '<button class="btn" onclick="ltzRunImportPreview()">Preview detection</button>'
    + '<button class="btn-ghost" onclick="closeForm()">Cancel</button></div>',
    true);
}
function ltzRunImportPreview() {
  var csv = val("ltz-import-csv");
  if (!csv) { formError(new Error("Paste some CSV rows first.")); return; }
  api("/api/lead-timezones/import-preview",
    { method: "POST", body: { csv: csv } }).then(function (r) {
      var counts = r.counts || {};
      var rows = (r.rows || []).slice(0, 25).map(function (row) {
        return "<tr><td>" + esc(row.email || "") + "</td>"
          + "<td>" + esc(row.timezone || "Unknown") + "</td>"
          + "<td>" + esc(ltzSourceLabel(row.source)) + "</td>"
          + "<td>" + esc(row.confidence || "") + "</td></tr>";
      });
      var box = el("ltz-import-result");
      if (box) {
        box.innerHTML = '<p class="sub">Detected ' + (counts.detected || 0)
          + " of " + (counts.total || 0) + " rows. "
          + (counts.unknown || 0) + " stay unknown.</p>"
          + table(["Email", "Timezone", "Source", "Confidence"], rows);
      }
    }).catch(function (e) { formError(e); });
}
if (window.registerSection) {
  registerSection("lead-timezones", "Lead Timezones", viewLeadTimezones);
}
</script>`;
