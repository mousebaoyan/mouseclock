import { pinyin } from "pinyin-pro";

// Use the full name for polyphonic words such as 重庆 and 长安; only the initial travels to
// the browser. Non-alphabetic names are collected after Z.
export function schoolInitial(name: string) {
  const first = pinyin(name.trim(), { pattern: "first", toneType: "none", type: "array" })[0];
  const initial = first.slice(0, 1).toUpperCase();
  return /^[A-Z]$/.test(initial) ? initial : "#";
}
