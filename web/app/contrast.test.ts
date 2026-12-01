import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

// Each colour of text in app.css against each surface it is put on, in both themes, at the 4.5:1
// WCAG asks of text under 18px. Changing the colours, say for another palette, can't lose it.

type Rgb = [number, number, number];

const css = readFileSync(new URL("app.css", import.meta.url), "utf8");

function colours(selector: string) {
  const start = css.indexOf(`${selector} {`);
  const block = css.slice(start, css.indexOf("\n}", start));
  return new Map(
    [...block.matchAll(/--([\w-]+): (#[0-9a-f]{6});/g)].map(([, name, hex]): [string, Rgb] => [
      name,
      [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)],
    ]),
  );
}

// What a colour at `share` over another shows, as /8 and the like and color-mix in srgb make it.
function over(top: Rgb, below: Rgb, share: number): Rgb {
  const at = (i: 0 | 1 | 2) => top[i] * share + below[i] * (1 - share);
  return [at(0), at(1), at(2)];
}

function luminance(rgb: Rgb) {
  const [r, g, b] = rgb.map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: Rgb, b: Rgb) {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

describe.each([
  ["light", ":root"],
  ["dark", ':root[data-theme="dark"]'],
])("%s colours", (_theme, selector) => {
  const c = colours(selector);
  const get = (name: string) => {
    const rgb = c.get(name);
    if (!rgb) throw new Error(`--${name} is missing`);
    return rgb;
  };
  // Where text goes: the page, a card, a popup, a search box, a block inside a card (bg-muted/70),
  // a row or button under the pointer (accent) and a picked row or chip.
  const surfaces: [string, Rgb][] = [
    ["page", get("background")],
    ["card", get("card")],
    ["popup", get("popover")],
    ["search box", get("muted")],
    ["block in a card", over(get("muted"), get("card"), 0.7)],
    ["hovered", get("accent")],
    ["picked", get("primary-soft")],
  ];
  const texts = [
    "foreground",
    "muted-foreground",
    "subtle-foreground",
    "primary",
    "success",
    "warning",
    "destructive",
  ];
  const tags = [...c.keys()].filter((name) => name.startsWith("tag-"));
  const pairs: [string, Rgb, Rgb][] = [
    ...texts.flatMap((text) =>
      surfaces.map(([where, bg]): [string, Rgb, Rgb] => [`${text} on ${where}`, get(text), bg]),
    ),
    // Notices: text in a tone on a wash of it (bg-success/8 and the like), on the page, a card or
    // a block inside one.
    ...["success", "warning", "destructive"].flatMap((tone) =>
      surfaces
        .filter(([where]) => ["page", "card", "block in a card"].includes(where))
        .map(([where, bg]): [string, Rgb, Rgb] => [
          `${tone} on its notice on ${where}`,
          get(tone),
          over(get(tone), bg, 0.08),
        ]),
    ),
    // Tags: their wash is mixed with the card's colour (.tag), as is a picked chip's (.tinted). A
    // chip of a hue has its words in it, on a card or the page, and under the pointer.
    ...tags.flatMap((tag): [string, Rgb, Rgb][] => [
      [`${tag} on its tag`, get(tag), over(get(tag), get("card"), 0.12)],
      [`${tag} on a card`, get(tag), get("card")],
      [`${tag} on the page`, get(tag), get("background")],
      [`${tag} on a hovered chip`, get(tag), get("accent")],
    ]),
    ...["primary", "primary-hover"].map((bg): [string, Rgb, Rgb] => [
      `primary-foreground on ${bg}`,
      get("primary-foreground"),
      get(bg),
    ]),
    ...["destructive", "destructive-hover"].map((bg): [string, Rgb, Rgb] => [
      `destructive-foreground on ${bg}`,
      get("destructive-foreground"),
      get(bg),
    ]),
  ];

  test.each(pairs)("%s", (_, text, bg) => {
    expect(contrast(text, bg)).toBeGreaterThanOrEqual(4.5);
  });
});
