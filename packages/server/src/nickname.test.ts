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

  test("length is 1 to 20 user-visible characters after trimming (CLB-83)", () => {
    expect(accepted("B".repeat(20))).toBe("B".repeat(20));
    rejected("B".repeat(21));
    // A family emoji is 5 code points but one character, so 21 are too many characters, and (CLB-85)
    // 13 are over the 60 code point cap. Twelve fit.
    const family = "👨\u200D👩\u200D👧";
    expect(accepted(family)).toBe(family);
    expect(accepted(family.repeat(12))).toBe(family.repeat(12));
    rejected(family.repeat(13));
    rejected(family.repeat(21));
    // Flags, skin tones, keycaps and accents written as a letter plus a combining mark are one each too.
    expect(accepted("🇬🇧".repeat(20))).toBe("🇬🇧".repeat(20));
    expect(accepted("👩🏽\u200D💻".repeat(15))).toBe("👩🏽\u200D💻".repeat(15)); // 4 code points each, 60 in all
    expect(accepted("#\uFE0F\u20E3".repeat(20))).toBe("#\uFE0F\u20E3".repeat(20));
    expect(accepted("e\u0301".repeat(20))).toBe("e\u0301".repeat(20));
    rejected("e\u0301".repeat(21));
    // A mix: 19 letters and one family emoji is 20.
    expect(accepted("A".repeat(19) + family)).toBe("A".repeat(19) + family);
    rejected("A".repeat(20) + family);
  });

  test("the England, Scotland and Wales flags are accepted (CLB-83)", () => {
    const tags = (code: string) => [...code].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join("");
    const flag = (code: string) => "\u{1F3F4}" + tags(code) + "\u{E007F}";
    for (const code of ["gbeng", "gbsct", "gbwls"]) {
      expect(accepted(flag(code))).toBe(flag(code));
      expect(accepted(`Ada ${flag(code)}`)).toBe(`Ada ${flag(code)}`);
      expect(accepted(`${flag(code)}${flag(code)}`)).toBe(`${flag(code)}${flag(code)}`);
      // Each counts as one character (7 code points, so eight fit under the 60 code point cap).
      expect(accepted(flag(code).repeat(8))).toBe(flag(code).repeat(8));
      rejected(flag(code).repeat(9));
      rejected(flag(code).repeat(21));
    }
    expect(accepted("🏴󠁧󠁢󠁥󠁮󠁧󠁿")).toBe(flag("gbeng")); // pasted from an emoji keyboard
    // The plain black flag is still fine on its own.
    expect(accepted("\u{1F3F4}")).toBe("\u{1F3F4}");
  });

  test("tag characters are still rejected outside those three flags (CLB-83)", () => {
    const tags = (code: string) => [...code].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join("");
    const cancel = "\u{E007F}";
    rejected(`A${tags("gbeng")}${cancel}`); // after a letter
    rejected(`${tags("gbeng")}${cancel}`); // on their own
    rejected(`Ada${cancel}`); // a lone cancel tag
    rejected(`\u{1F3F4}${tags("ustx")}${cancel}`); // a subdivision flag other than the three
    rejected(`\u{1F3F4}${tags("gbeng")}`); // no cancel tag
    rejected(`\u{1F3F4}${tags("gben")}${cancel}`); // incomplete code
    rejected(`\u{1F3F4}${tags("gbeng")}${cancel}${cancel}`); // an extra cancel tag
    rejected(`\u{1F3F4}${tags("gbengx")}${cancel}`); // extra tag letters
    rejected(`\u{1F3F3}${tags("gbeng")}${cancel}`); // white flag instead of black
    rejected(`\u{1F3F4}${tags("GBENG")}${cancel}`); // upper-case tag letters
    rejected(`\u{1F3F4}\u{E0020}${cancel}`); // a tag space
  });

  test("runs of spaces inside a name collapse to one (CLB-83)", () => {
    expect(accepted("Ada   Lovelace")).toBe("Ada Lovelace");
    expect(accepted("  A  B    C  ")).toBe("A B C");
    expect(accepted("Mr.  T")).toBe("Mr. T");
    // Length counts the collapsed form: 42 characters as typed, 14 once collapsed.
    expect(accepted("ab        cd        ef        gh        ij")).toBe("ab cd ef gh ij");
    expect(accepted("A" + " ".repeat(30) + "B".repeat(18))).toBe("A " + "B".repeat(18));
    // Other whitespace is still rejected, not collapsed.
    rejected("A \u00A0 B");
    rejected("A \t B");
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

  test("runs of spaces compare as one space (CLB-83)", () => {
    expect(nicknameKey("Ada  Lovelace")).toBe(nicknameKey("ada lovelace"));
  });

  test("the England flag differs from the plain black flag", () => {
    const england = "🏴󠁧󠁢󠁥󠁮󠁧󠁿";
    expect(nicknameKey(england)).not.toBe(nicknameKey("\u{1F3F4}"));
    expect(nicknameKey(england)).not.toBe(nicknameKey("🏴󠁧󠁢󠁳󠁣󠁴󠁿"));
  });

  test("different names stay different", () => {
    expect(nicknameKey("Ada")).not.toBe(nicknameKey("Adb"));
  });
});

describe("checkNickname caps (CLB-85)", () => {
  const lengthMsg = "Nicknames must be 1 to 20 characters.";
  const tooLong = (n: string) => {
    const r = checkNickname(n);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toBe(lengthMsg);
  };
  const ok = (n: string) => expect(checkNickname(n).ok, JSON.stringify(n)).toBe(true);

  const family = "\u{1F468}\u{1F3FD}‍\u{1F469}\u{1F3FD}‍\u{1F467}\u{1F3FD}‍\u{1F466}\u{1F3FD}";
  const tag = (code: string) => [...code].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join("");
  const subFlag = (code: string) => "\u{1F3F4}" + tag(code) + "\u{E007F}";

  test("accepts a four-person family with skin tones (11 code points, 1 character)", () => {
    expect([...family].length).toBe(11);
    ok(family);
  });
  test("accepts England, Scotland and Wales flags", () => {
    for (const code of ["gbeng", "gbsct", "gbwls"]) ok(subFlag(code));
  });
  test("accepts country flags", () => {
    ok("\u{1F1FA}\u{1F1F8}");
    ok("\u{1F1F1}\u{1F1F0}");
  });
  test("accepts accented names, precomposed and decomposed", () => {
    for (const n of ["Zoë", "Renée", "Zoë", "Renée"]) ok(n);
  });
  test("accepts exactly 60 code points", () => {
    ok("a\u0301\u0302".repeat(20)); // 20 characters of 3 code points
  });

  test("rejects more than 60 code points in total", () => {
    // 20 characters of 4 code points each = 80 code points
    tooLong("á̂̃".repeat(20));
    // 20 letters with 19 marks each (400 code points)
    tooLong(("a" + "́".repeat(19)).repeat(20));
  });
  test("rejects a character with more than 12 code points", () => {
    tooLong("a" + "́".repeat(12)); // 13 code points
    tooLong("a" + "́".repeat(399));
    tooLong("ᄀ".repeat(300));
  });
  test("rejects 133 men joined by ZWJ", () => {
    tooLong(Array(133).fill("\u{1F468}").join("‍"));
  });
  test("accepts a character of exactly 12 code points", () => {
    ok("a" + "́".repeat(11));
  });
  test("counts code points after trimming and collapsing spaces", () => {
    // 18 characters of 3 code points, a space and "b": 20 characters, 56 code points once trimmed and collapsed.
    ok("  " + "a\u0301\u0302".repeat(18) + "   b  ");
  });

  test("nicknameKey is unchanged by the caps", () => {
    expect(nicknameKey("Zoë")).toBe(nicknameKey("ZOË"));
  });
});
