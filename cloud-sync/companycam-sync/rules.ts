// How a QuickBooks customer should look in CompanyCam. A line-by-line port of mapping_rules.py and cc_common.build_target:
// the reasons behind each rule are written there. test/companycam.py checks that both give the same answer.

// deno-lint-ignore no-explicit-any
export type Obj = Record<string, any>;
export const FIELDS = ["name", "email", "phone_number", "is_company", "street_address_1", "street_address_2", "city", "state", "postal_code", "country", "notes"];
export const DEFAULT_EMAIL = "noemailavailable@visionsvcs.com"; // the "<qbo_id>_" email prefix prevents duplicates, so every record needs an email
const NOTES_MARKER = "--- Auto Sync - DO NOT EDIT ---";
const DENVER_ZIPS = ["80206", "80222"];

const STREET_WORDS: Record<string, string> = Object.fromEntries(
  ("ST STREET STR STREET AVE AVENUE AV AVENUE RD ROAD DR DRIVE LN LANE CT COURT CIR CIRCLE CRCL CIRCLE WY WAY BLVD BOULEVARD PL PLACE TER TERRACE " +
    "TERR TERRACE PKWY PARKWAY PKY PARKWAY HL HILL HLS HILLS TRL TRAIL HWY HIGHWAY SQ SQUARE PT POINT CV COVE XING CROSSING MNR MANOR VW VIEW RDG RIDGE " +
    "CRK CREEK CYN CANYON GLN GLEN PK PARK GRV GROVE MDW MEADOW MDWS MEADOWS N NORTH S SOUTH E EAST W WEST NE NORTHEAST NW NORTHWEST SE SOUTHEAST SW SOUTHWEST")
    .split(" ").reduce<string[][]>((a, w, i) => (i % 2 ? a.at(-1)!.push(w) : a.push([w]), a), []));
const DROPPED_WORDS = new Set("UNIT STE SUITE APT APARTMENT BLDG BUILDING NO RM ROOM FL FLOOR US USA UNITEDSTATES".split(" "));

const PROJECT_NOTE = /\s*(?:A\s+)?CompanyCam\s+project\s+was\s+created\s+for\s+this\s+Customer\s*[:.]?\s*(?:\r?\n)?\s*(?:https?:\/\/\S+)?/gi;
const PROJECT_LINK = /\s*https?:\/\/\S*companycam\.com\S*/gi;
const EXTENSION = /\s*(?:x|ext\.?|extension)\s*\.?\s*(\d+)\s*$/i;

export const txt = (v: unknown): string => v == null ? "" : String(v).trim();
const digits = (v: unknown) => txt(v).replace(/\D/g, "");
const lines = (s: string) => { // Python's splitlines()
  const out = s.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/);
  if (out.at(-1) === "") out.pop();
  return out;
};
const cleanName = (v: unknown) => txt(v).replace(/\s+/g, " ").trim().replace(/[,\s]+$/, "");
const nameKey = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/g, "");
const emailRoot = (email: unknown) => txt(email).replace(/^\d+_/, "");
const isBilling = (email: string) => /invoice|accounting/i.test(email.split("@")[0]);

const usPhone = (v: unknown): string => {
  const d = digits(v), n = d.length === 11 && d.startsWith("1") ? d.slice(1) : d;
  return n.length === 10 ? n : "";
};
const samePhone = (a: string, b: string) => {
  const key = (v: string) => { const d = digits(v); return d.length === 11 && d.startsWith("1") ? d.slice(1) : d; };
  return !!key(a) && key(a) === key(b);
};
function parsePhone(raw: string): [string, "clean" | "extension" | "unparseable"] {
  const direct = usPhone(raw);
  if (direct) return [`+1${direct}`, "clean"];
  const m = raw.match(EXTENSION), base = m ? usPhone(raw.slice(0, m.index)) : "";
  return base ? [`+1${base}`, "extension"] : ["", "unparseable"];
}

const signature = (a: Obj, city = true) =>
  ["street_address_1", "street_address_2", ...(city ? ["city"] : []), "state", "postal_code", ...(city ? ["country"] : [])].map((f) => txt(a[f])).join(" ")
    .replace(/[^A-Za-z0-9]+/g, " ").toUpperCase().split(" ").filter((w) => w && !DROPPED_WORDS.has(w)).map((w) => STREET_WORDS[w] ?? w).join("");
function sameAddress(a: Obj, b: Obj): boolean {
  const x = signature(a), y = signature(b);
  if (!x || !y) return x === y;
  if (y.startsWith(x)) return true;
  const zip = digits(a.postal_code).slice(0, 5);
  return !!zip && zip === digits(b.postal_code).slice(0, 5) && signature(a, false) === signature(b, false);
}
const addressLine = (a: Obj) => {
  const country = txt(a.country);
  return [txt(a.street_address_1), txt(a.street_address_2), txt(a.city), [txt(a.state), txt(a.postal_code)].filter(Boolean).join(" "),
    country.toUpperCase() !== "US" ? country : ""].filter(Boolean).join(", ");
};

// own QuickBooks -> already in CompanyCam -> parent in QuickBooks -> none
function phone(row: Obj, parent: Obj | null, existing: string): { value: string; notes: string[] } {
  const notes: string[] = [];
  const scan = (source: Obj): string => {
    for (const field of ["primary_phone", "mobile_phone", "alternate_phone"]) {
      const raw = txt(source[field]);
      if (!raw) continue;
      const [value, kind] = parsePhone(raw);
      if (kind === "extension") notes.push(`Phone with extension: ${raw}`);
      if (value) return value;
      notes.push(`Unparseable phone in QuickBooks: ${raw}`);
    }
    return "";
  };
  const value = scan(row) || (existing ? parsePhone(existing)[0] : "") || (parent ? scan(parent) : "");
  if (txt(row.primary_phone)) {
    for (const [label, field] of [["Mobile", "mobile_phone"], ["Alt", "alternate_phone"]]) {
      const other = txt(row[field]) ? parsePhone(txt(row[field]))[0] : "";
      if (other && other !== value) notes.push(`${label}: ${other}`);
    }
  }
  return { value, notes: [...new Set(notes)] };
}

// own QuickBooks (unless it is a billing mailbox and CompanyCam has an email) -> already in CompanyCam -> parent -> the placeholder
function email(row: Obj, parent: Obj | null, existing: string): { root: string; extra: string[] } {
  const split = (v: unknown) => txt(v).split(/[,;]/).map((p) => p.trim()).filter(Boolean);
  const own = split(row.primary_email), kept = emailRoot(existing);
  if (own.length && kept && isBilling(own[0])) return { root: kept, extra: own };
  if (own.length) return { root: own[0], extra: own.slice(1) };
  return { root: kept || split(parent?.primary_email)[0] || DEFAULT_EMAIL, extra: [] };
}

// own shipping -> own billing -> empty. Never the parent's: a subclient has its own job site.
function address(row: Obj): Obj {
  const from = ["ship_addr_", "bill_addr_"].find((p) => txt(row[p + "line1"]));
  if (!from) return { street_address_1: "", street_address_2: "", city: "", state: "", postal_code: "", country: "" };
  const field = (f: string) => txt(row[from + f]);
  let city = field("city"), state = field("state"), zip = digits(field("postal_code")).slice(0, 5);
  if (/^\d/.test(state)) { // a ZIP typed in the state field
    const moved = digits(state).slice(0, 5);
    state = "CO";
    zip ||= moved;
    if (/^[A-Za-z]{2}$/.test(city)) city = DENVER_ZIPS.includes(zip) ? "Denver" : "";
  } else state = ["co", "colorado"].includes(state.toLowerCase().replace(/\.+$/, "")) ? "CO" : state.toUpperCase().replace(/\.+$/, "");
  return { street_address_1: field("line1"), street_address_2: field("line2"), city, state, postal_code: zip, country: field("country") || "US" };
}

// Above the marker belongs to people. Below it is rebuilt every time, so the same data always gives the same text.
function notes(existing: unknown, qbo: unknown, displaced: string[], extraEmails: string[], phoneNotes: string[]): string {
  const human = txt(existing).split(NOTES_MARKER)[0].trimEnd();
  const own = txt(qbo).replace(PROJECT_NOTE, "").replace(PROJECT_LINK, "").replace(/\n{3,}/g, "\n\n").trim();
  const block = [own, ...displaced, extraEmails.length ? `Additional emails: ${extraEmails.join(", ")}` : "", ...phoneNotes].map(txt).filter(Boolean);
  if (!block.length) return human;
  const below = new Set(block.flatMap(lines).map((l) => l.trim()).filter(Boolean));
  const kept = lines(human).filter((l) => !below.has(l.trim())).join("\n").replace(/\n{3,}/g, "\n\n").trim();
  const machine = `${NOTES_MARKER}\n${block.join("\n")}`;
  return kept ? `${kept}\n\n${machine}` : machine;
}

export function currentValues(cust: Obj): Obj {
  const a = cust.address || {};
  return { name: txt(cust.name), email: txt(cust.email), phone_number: txt(cust.phone_number), is_company: cust.is_company ? "TRUE" : "FALSE",
    street_address_1: txt(a.street_address_1), street_address_2: txt(a.street_address_2), city: txt(a.city), state: txt(a.state),
    postal_code: txt(a.postal_code), country: txt(a.country), notes: txt(cust.notes) };
}

export function buildTarget(row: Obj, parent: Obj | null, old: Obj): Obj {
  const display = cleanName(row.display_name), parentName = cleanName(parent?.display_name), company = cleanName(row.company_name);
  const name = row.job && parentName ? `${display} / ${parentName}` : display;
  const mail = email(row, parent, old.email), call = phone(row, parent, old.phone_number), place = address(row);
  // a real value that QuickBooks replaces is kept in the notes; a change of formatting is not
  const displaced: string[] = [];
  if (old.name && nameKey(old.name) !== nameKey(name)) displaced.push(`Previously in CompanyCam: ${old.name}`);
  const oldRoot = emailRoot(old.email);
  if (oldRoot && oldRoot.toLowerCase() !== mail.root.toLowerCase()) displaced.push(`Previous CompanyCam email: ${oldRoot}`);
  if (old.phone_number && !samePhone(old.phone_number, call.value)) displaced.push(`Previous CompanyCam phone: ${old.phone_number}`);
  const line = addressLine(old);
  if (line && !sameAddress(old, place)) displaced.push(`Previous CompanyCam address: ${line}`);
  return { name, email: `${txt(row.qbo_id)}_${mail.root}`, phone_number: call.value, is_company: company && company.toLowerCase() === display.toLowerCase() ? "TRUE" : "FALSE",
    ...place, notes: notes(old.notes, row.notes, displaced, mail.extra, call.notes) };
}

// An address CompanyCam already refused is never sent again: the placeholder goes instead.
export const withPlaceholder = (target: Obj): Obj => ({ ...target, email: `${target.email.split("_")[0]}_${DEFAULT_EMAIL}` });
export const withoutRefused = (target: Obj, refused: unknown): Obj =>
  txt(refused) && target.email.toLowerCase() === txt(refused).toLowerCase() ? withPlaceholder(target) : target;

// All eleven fields every time. The address always goes, so one cleared in QuickBooks is cleared in CompanyCam. Contacts are never touched.
export const payload = (t: Obj): Obj => ({ customer: { name: t.name, email: t.email, phone_number: t.phone_number, is_company: t.is_company === "TRUE", notes: t.notes,
  address: Object.fromEntries(["street_address_1", "street_address_2", "city", "state", "postal_code", "country"].map((f) => [f, t[f]])) } });
