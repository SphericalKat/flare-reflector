// Maps ISO 3166-1 alpha-2 country codes (from Cloudflare request.cf.country) to the
// 3-digit ISO numeric IDs used by world-atlas TopoJSON (countries-110m.json).

const regionNames = new Intl.DisplayNames(["en"], { type: "region" });

export function countryName(code: string): string {
  if (!code || code === "XX" || code === "T1") {
    return code === "T1" ? "Tor" : "Unknown";
  }
  try {
    return regionNames.of(code.toUpperCase()) ?? code;
  } catch {
    return code;
  }
}

export const ALPHA2_TO_NUMERIC: Readonly<Record<string, string>> = {
  AF: "004", AL: "008", DZ: "012", AO: "024", AQ: "010", AR: "032", AM: "051", AU: "036",
  AT: "040", AZ: "031", BS: "044", BH: "048", BD: "050", BY: "112", BE: "056", BZ: "084",
  BJ: "204", BT: "064", BO: "068", BA: "070", BW: "072", BR: "076", BN: "096", BG: "100",
  BF: "854", BI: "108", KH: "116", CM: "120", CA: "124", CF: "140", TD: "148", CL: "152",
  CN: "156", CO: "170", CG: "178", CD: "180", CR: "188", CI: "384", HR: "191", CU: "192",
  CY: "196", CZ: "203", DK: "208", DJ: "262", DO: "214", EC: "218", EG: "818", SV: "222",
  GQ: "226", ER: "232", EE: "233", SZ: "748", ET: "231", FK: "238", FJ: "242", FI: "246",
  FR: "250", TF: "260", GA: "266", GM: "270", GE: "268", DE: "276", GH: "288", GR: "300", GL: "304",
  GT: "320", GN: "324", GW: "624", GY: "328", HT: "332", HN: "340", HK: "344", HU: "348",
  IS: "352", IN: "356", ID: "360", IR: "364", IQ: "368", IE: "372", IL: "376", IT: "380",
  JM: "388", JP: "392", JO: "400", KZ: "398", KE: "404", KP: "408", KR: "410", KW: "414",
  KG: "417", LA: "418", LV: "428", LB: "422", LS: "426", LR: "430", LY: "434", LT: "440",
  LU: "442", MK: "807", MG: "450", MW: "454", MY: "458", MV: "462", ML: "466", MT: "470",
  MR: "478", MU: "480", MX: "484", MD: "498", MN: "496", ME: "499", MA: "504", MZ: "508",
  MM: "104", NA: "516", NP: "524", NL: "528", NC: "540", NZ: "554", NI: "558", NE: "562",
  NG: "566", NO: "578", OM: "512", PK: "586", PS: "275", PA: "591", PG: "598", PY: "600",
  PE: "604", PH: "608", PL: "616", PT: "620", PR: "630", QA: "634", RO: "642", RU: "643",
  RW: "646", SA: "682", SN: "686", RS: "688", SL: "694", SG: "702", SK: "703", SI: "705",
  SB: "090", SO: "706", ZA: "710", SS: "728", ES: "724", LK: "144", SD: "729", SR: "740",
  SE: "752", CH: "756", SY: "760", TW: "158", TJ: "762", TZ: "834", TH: "764", TL: "626",
  TG: "768", TT: "780", TN: "788", TR: "792", TM: "795", UG: "800", UA: "804", AE: "784",
  GB: "826", US: "840", UY: "858", UZ: "860", VU: "548", VE: "862", VN: "704", EH: "732",
  YE: "887", ZM: "894", ZW: "716",
};
