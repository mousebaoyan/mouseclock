// The keys of the fields of design §8.2 as programs keep them, a part each for the fields made of
// parts, in the order lists give them; "dates" stands for the other dates, each `dates:` and its
// label.
const KEYS = [
  "apply:start",
  "apply:end",
  "apply:rolling",
  "apply_url",
  "event:start",
  "event:end",
  "event:mode",
  "event:place",
  "dates",
  "degrees",
  "majors",
  "requirements",
  "materials",
  "assessment",
  "quota",
  "benefits",
  "contacts",
];

function rank(key: string) {
  return KEYS.indexOf(key.startsWith("dates:") ? "dates" : key);
}

export function inFieldOrder(keys: Iterable<string>) {
  return [...keys].toSorted((a, b) => rank(a) - rank(b));
}
