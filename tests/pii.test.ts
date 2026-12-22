import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { hashField, normalizeMadid, prepareRows } from "@/services/pii";

describe("hashes published in Meta's docs", () => {
  test.each([
    [
      "EMAIL",
      " John_Smith@gmail.com ",
      "62a14e44f765419d10fea99367361a727c12365e2520f32218d505ed9aa0f62f",
    ],
    [
      "PHONE",
      "+1 (650)555-1212",
      "e323ec626319ca94ee8bff2e4c87cf613be6ea19919ed1364124e16807ab3176",
    ],
    ["FN", "Mary", "6915771be1c5aa0c886870b6951b03d7eafc121fea0e80a5ea83beb7c449f4ec"],
    ["FN", "정", "8fa8cd9c440be61d0151429310034083132b35975c4bea67fdd74158eb51db14"],
    ["FN", "Valéry", "08e1996b5dd49e62a4b4c010d44e4345592a863bb9f8e3976219bac29417149c"],
    [
      "DOB",
      "2/16/1997",
      "01acdbf6ec7b4f478a225f1a246e5d6767eeab1a7ffa17f025265b5b94f40f0c",
    ],
    ["COUNTRY", "US", "79adb2a2fce5c6ba215fe5f27f532d4e7edbac4b6a5e09e1ef3a08084a904621"],
  ])("%s %s", (field, value, hash) => {
    expect(hashField(field, value)).toBe(hash);
  });

  test("a decomposed accent hashes like a composed one", () => {
    expect(hashField("FN", "Valéry".normalize("NFD"))).toBe(hashField("FN", "Valéry"));
  });
});

const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");
const AUDIENCE = { audience: true };
type Context = Parameters<typeof hashField>[2];

describe("normalization before hashing", () => {
  const accepted: Array<[string, string, string, Context?]> = [
    ["FN", "María Joséfa  ", "maríajoséfa"],
    ["FN", "Łukasz", "łukasz"],
    ["LN", "Иван", "иван"],
    ["LN", "O'Brien-Smith", "obriensmith"],
    ["F5FIRST", "Žydrūnas", "žydrū"],
    ["CT", "São Paulo", "sãopaulo"],
    ["CT", "Москва", "москва"],
    // Audience files need Roman letters outside FN and LN.
    ["CT", "São Paulo", "saopaulo", AUDIENCE],
    ["CT", "Łódź", "lodz", AUDIENCE],
    ["FI", "Žydrūnas", "z", AUDIENCE],
    ["ST", "New South Wales", "newsouthwales"],
    ["ST", "N.Y.", "ny", { country: "US" }],
    ["ZIP", "94110-1234", "94110", { country: "US" }],
    ["ZIP", "94110-1234", "94110"],
    ["ZIP", "94110-1234", "94110", { country: sha256("us") }],
    ["ZIP", "LV-1010", "lv1010", { country: "lv" }],
    ["ZIP", "12345-678", "12345678", { country: "br" }],
    ["ZIP", "SW1A 1AA", "sw1a1aa"],
    ["ZIP", "10115", "10115"],
    ["PHONE", "00 1 415 5551234", "14155551234"],
    // Meta adds the code itself when the row has a COUNTRY.
    ["PHONE", "0612345678", "612345678", { audience: true, country: "fr" }],
    ["DOB", "1997-02-16", "19970216"],
    ["DOB", "19970216", "19970216"],
    ["DOB", "16/02/1997", "19970216"],
    ["DOB", "1997-2-16", "19970216"],
    ["COUNTRY", "U.S.", "us"],
    ["GEN", "Female", "f"],
    ["EMAIL", " A.B@Example.COM ", "a.b@example.com"],
  ];
  test.each(accepted)(
    "%s %j is hashed as %j",
    (...[field, value, normalized, context]) => {
      expect(hashField(field, value, context)).toBe(sha256(normalized));
    },
  );

  const rejected: Array<[string, string[], RegExp, Context?]> = [
    ["FN", ["12345"], /no letters/],
    ["CT", ["Москва"], /Roman/, AUDIENCE],
    ["ST", ["New York"], /2-letter/, { country: "US" }],
    ["ZIP", ["1103"], /5 digits/, { country: "us" }],
    ["PHONE", ["0612345678"], /country code/],
    ["PHONE", ["+44 (0)20 7946 0958"], /trunk prefix/],
    ["PHONE", ["+1 650 555 1212 ext 3"], /extensions/],
    ["PHONE", ["12345"], /7-15 digits/],
    ["DOB", ["03/04/1997"], /ambiguous/],
    [
      "DOB",
      ["1997-13-40", "2023-02-29", "02161997", "1850-01-01", "soon"],
      /real past date/,
    ],
    ["COUNTRY", ["Germany", "Lithuania", "USA", "uk", "zz"], /ISO 3166-1/],
    ["GEN", ["mujer", "Mrs", "x"], /expected m, f/],
    ["EMAIL", ["not-an-email", "a@b", "a@b.com."], /name@domain/],
  ];
  test.each(rejected)("%s rejects %j", (...[field, values, message, context]) => {
    for (const v of values) {
      expect(() => hashField(field, v, context)).toThrow(message);
    }
  });

  test("mobile advertiser IDs", () => {
    expect(normalizeMadid("B67385F8-9A82-4670-8C0A-6F9EA7513F5F")).toBe(
      "b67385f8-9a82-4670-8c0a-6f9ea7513f5f",
    );
    expect(() => normalizeMadid("00000000-0000-0000-0000-000000000000")).toThrow(/zeros/);
    expect(() => normalizeMadid("a".repeat(64))).toThrow(/unhashed/);
  });
});

describe("hashField", () => {
  test("passes SHA256 through, also with spaces around it", () => {
    expect(hashField("EMAIL", ` ${"A".repeat(64)} `)).toBe("a".repeat(64));
  });

  test("rejects MD5, except as an external ID", () => {
    const md5 = "5f4dcc3b5aa765d61d8327deb882cf99";
    expect(() => hashField("EMAIL", md5)).toThrow(/MD5/);
    expect(hashField("EXTERNAL_ID", md5)).toHaveLength(64);
  });

  test("external IDs keep their case", () => {
    expect(hashField("EXTERNAL_ID", " AbC ")).toBe(hashField("EXTERNAL_ID", "AbC"));
    expect(hashField("EXTERNAL_ID", "AbC")).not.toBe(hashField("EXTERNAL_ID", "abc"));
  });

  test("blank input gives an empty string, not the hash of one", () => {
    for (const v of ["", "   ", "---", "\t\n"]) expect(hashField("FN", v)).toBe("");
    for (const f of ["EMAIL", "PHONE", "DOB", "DOBM", "ZIP", "COUNTRY", "GEN"]) {
      expect(hashField(f, "  ")).toBe("");
    }
  });

  test("errors name the field and never contain the value", () => {
    const secret = "secretperson";
    for (const f of ["EMAIL", "PHONE", "DOB", "DOBY", "DOBM", "COUNTRY", "GEN", "NOPE"]) {
      let message = "";
      try {
        hashField(f, secret);
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toContain(f);
      expect(message).not.toContain(secret);
    }
  });
});

describe("customer file rows", () => {
  test("a row's COUNTRY drives its ZIP, and raw columns stay unhashed", () => {
    const madid = "B67385F8-9A82-4670-8C0A-6F9EA7513F5F";
    const { data } = prepareRows(
      ["ZIP", "COUNTRY", "EXTERN_ID", "MADID", "APPUID", "LOOKALIKE_VALUE"],
      [["941101234", "US", "User-42", madid, 1234567890, "44.5"]],
    );
    expect(data[0]).toEqual([
      hashField("ZIP", "94110"),
      hashField("COUNTRY", "us"),
      "User-42",
      madid.toLowerCase(),
      "1234567890",
      44.5,
    ]);
  });

  test("prepareRows blanks bad cells and drops rows nobody can be matched on", () => {
    const out = prepareRows(
      ["EMAIL", "FN", "COUNTRY"],
      [["a@b.com", "Ann", "us"], ["bad", "Bob", "us"], ["bad", "", "us"], ["a@b.com"]],
    );
    expect(out.data).toEqual([
      [hashField("EMAIL", "a@b.com"), hashField("FN", "ann"), hashField("COUNTRY", "us")],
      ["", hashField("FN", "bob"), hashField("COUNTRY", "us")],
    ]);
    expect(out.skippedRows).toEqual([2, 3]);
    expect(out.problems).toEqual({
      "Invalid EMAIL: expected name@domain.tld": [1, 2],
      "No usable identifier in the row": [2],
      "Expected 3 values in the row": [3],
    });
  });

  test("wholeRows drops a row with any bad cell", () => {
    const rows = [["bad", "Bob"]];
    expect(prepareRows(["EMAIL", "FN"], rows, { wholeRows: true }).data).toEqual([]);
  });

  test("a bad LOOKALIKE_VALUE drops the row", () => {
    const out = prepareRows(
      ["EMAIL", "LOOKALIKE_VALUE"],
      [
        ["a@b.com", 0],
        ["a@b.com", -1],
        ["a@b.com", ""],
      ],
    );
    expect(out.data).toHaveLength(1);
    expect(out.skippedRows).toEqual([1, 2]);
  });

  test("IDs that already lost digits as numbers are rejected", () => {
    const { data, problems } = prepareRows(["APPUID"], [[2 ** 60]]);
    expect(data).toEqual([]);
    expect(Object.keys(problems)[0]).toMatch(/pass it as a string/);
  });
});
