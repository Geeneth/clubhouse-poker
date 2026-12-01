import { describe, expect, test } from "vitest";
import { checkNickname, nicknameKey } from "./nickname";

const accepted = (n: string) => {
  const r = checkNickname(n);
  if (!r.ok) throw new Error(`expected ${JSON.stringify(n)} to be accepted: ${r.message}`);
  return r.name;
};
const rejected = (n: unknown) => expect(checkNickname(n).ok, JSON.stringify(n)).toBe(false);

describe("checkNickname", () => {
  test("ordinary names, spaces, punctuation and accents are accepted and trimmed", () => {
    expect(accepted("  Ada  ")).toBe("Ada");
    expect(accepted("Mr. T")).toBe("Mr. T");
    expect(accepted("José-María")).toBe("José-María");
    expect(accepted("李小龙")).toBe("李小龙");
    expect(accepted("x")).toBe("x");
  });

  test("names made of NUL characters are rejected (the original bug)", () => {
    rejected("\u0000\u0000");
    rejected("A\u0000");
  });

  test("zero-width spaces and other format characters are rejected", () => {
    rejected("A\u200B");
    rejected("\u200B");
    rejected("A\u200C");
    rejected("A\uFEFFB"); // a leading BOM is trimmed like whitespace, so test it inside
    rejected("A\u00AD");
    rejected("A\u2060");
  });

  test("direction overrides are rejected", () => {
    rejected("\u202Eevil");
    rejected("a\u202Db");
    rejected("\u2066x\u2069");
    rejected("a\u200Fb");
  });

  test("newlines, tabs and whitespace other than a plain space are rejected inside a name", () => {
    rejected("a\nb");
    rejected("a\r\nb");
    rejected("a\tb");
    rejected("a\u00A0b");
    rejected("a\u3000b");
    rejected("a\u2028b");
  });

  test("other invisible characters are rejected", () => {
    rejected("\u3164"); // Hangul filler
    rejected("A\uFE00"); // a non-emoji variation selector
    rejected("\u2800"); // blank braille pattern
    rejected("\uD800"); // lone surrogate
  });

  test("a name needs at least one visible character", () => {
    rejected("");
    rejected("   ");
    rejected("\u0301"); // a combining mark on nothing
  });

  test("family and heart emoji are accepted", () => {
    expect(accepted("👨\u200D👩\u200D👧")).toBe("👨\u200D👩\u200D👧");
    expect(accepted("❤\uFE0F")).toBe("❤\uFE0F");
    expect(accepted("Ada ❤\uFE0F")).toBe("Ada ❤\uFE0F");
    expect(accepted("🏳\uFE0F\u200D🌈")).toBe("🏳\uFE0F\u200D🌈");
    expect(accepted("👩🏽\u200D💻")).toBe("👩🏽\u200D💻");
    expect(accepted("#\uFE0F\u20E3")).toBe("#\uFE0F\u20E3");
  });

  test("the joiner and emoji selector are rejected when not next to an emoji", () => {
    rejected("A\u200DB");
    rejected("A\uFE0F");
    rejected("\u200D👩");
    rejected("👩\u200D");
    rejected("👩\u200D\u200D👧");
    rejected("1\u200D2");
    rejected("\uFE0F");
  });

  test("length is 1 to 20 code points after trimming", () => {
    expect(accepted("B".repeat(20))).toBe("B".repeat(20));
    rejected("B".repeat(21));
    // The family emoji is 5 code points, so four fit and five don't.
    expect(accepted("👨\u200D👩\u200D👧".repeat(4))).toBe("👨\u200D👩\u200D👧".repeat(4));
    rejected("👨\u200D👩\u200D👧".repeat(5));
  });

  test("non-strings are rejected", () => {
    rejected(undefined);
    rejected(7);
    rejected(null);
  });
});

describe("nicknameKey", () => {
  test("fullwidth letters and case match the plain name", () => {
    expect(nicknameKey("Ａ")).toBe(nicknameKey("A"));
    expect(nicknameKey("ａｄａ")).toBe(nicknameKey("ADA"));
  });

  test("an emoji with or without its selector matches", () => {
    expect(nicknameKey("❤\uFE0F")).toBe(nicknameKey("❤"));
  });

  test("different names stay different", () => {
    expect(nicknameKey("Ada")).not.toBe(nicknameKey("Adb"));
  });
});
