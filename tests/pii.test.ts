import { describe, expect, test } from "bun:test";
import {
  hashField,
  hashRow,
  normalizeCity,
  normalizeCountry,
  normalizeDob,
  normalizeEmail,
  normalizeF5,
  normalizeFi,
  normalizeGender,
  normalizeMadid,
  normalizeName,
  normalizePhone,
  normalizeState,
  normalizeZip,
  prepareRows,
} from "@/services/pii";

const AUDIENCE = { audience: true };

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

describe("normalizers", () => {
  test("names keep accents and other scripts, lose punctuation and spaces", () => {
    expect(normalizeName("María Joséfa  ")).toBe("maríajoséfa");
    expect(normalizeName("Łukasz")).toBe("łukasz");
    expect(normalizeName("Иван")).toBe("иван");
    expect(normalizeName("O'Brien-Smith")).toBe("obriensmith");
    expect(normalizeF5("Žydrūnas")).toBe("žydrū");
    expect(() => normalizeName("12345")).toThrow(/no letters/);
  });

  test("audience files need Roman letters outside FN and LN", () => {
    expect(normalizeCity("São Paulo")).toBe("sãopaulo");
    expect(normalizeCity("São Paulo", AUDIENCE)).toBe("saopaulo");
    expect(normalizeCity("Łódź", AUDIENCE)).toBe("lodz");
    expect(normalizeFi("Žydrūnas", AUDIENCE)).toBe("z");
    expect(normalizeCity("Москва")).toBe("москва");
    expect(() => normalizeCity("Москва", AUDIENCE)).toThrow(/Roman/);
  });

  test("state", () => {
    expect(normalizeState("New South Wales")).toBe("newsouthwales");
    expect(normalizeState("N.Y.", { country: "US" })).toBe("ny");
    expect(() => normalizeState("New York", { country: "US" })).toThrow(/2-letter/);
  });

  test("zip", () => {
    expect(normalizeZip("94110-1234", "US")).toBe("94110");
    expect(normalizeZip("94110-1234")).toBe("94110");
    expect(normalizeZip("94110-1234", hashField("COUNTRY", "us"))).toBe("94110");
    expect(normalizeZip("LV-1010", "lv")).toBe("lv1010");
    expect(normalizeZip("12345-678", "br")).toBe("12345678");
    expect(normalizeZip("SW1A 1AA")).toBe("sw1a1aa");
    expect(normalizeZip("10115")).toBe("10115");
    expect(() => normalizeZip("1103", "us")).toThrow(/5 digits/);
  });

  test("phone", () => {
    expect(normalizePhone("00 1 415 5551234")).toBe("14155551234");
    expect(() => normalizePhone("0612345678")).toThrow(/country code/);
    expect(() => normalizePhone("+44 (0)20 7946 0958")).toThrow(/trunk prefix/);
    expect(() => normalizePhone("+1 650 555 1212 ext 3")).toThrow(/extensions/);
    expect(() => normalizePhone("12345")).toThrow(/7-15 digits/);
    // Meta adds the code itself when the row has a COUNTRY.
    expect(normalizePhone("0612345678", { audience: true, country: "fr" })).toBe(
      "612345678",
    );
  });

  test("date of birth", () => {
    for (const v of ["1997-02-16", "19970216", "16/02/1997", "1997-2-16"]) {
      expect(normalizeDob(v)).toBe("19970216");
    }
    expect(() => normalizeDob("03/04/1997")).toThrow(/ambiguous/);
    for (const v of ["1997-13-40", "2023-02-29", "02161997", "1850-01-01", "soon"]) {
      expect(() => normalizeDob(v)).toThrow(/real past date/);
    }
  });

  test("country, gender, email and MADID reject what they can't map", () => {
    expect(normalizeCountry("U.S.")).toBe("us");
    for (const v of ["Germany", "Lithuania", "USA", "uk", "zz"]) {
      expect(() => normalizeCountry(v)).toThrow(/ISO 3166-1/);
    }
    expect(normalizeGender("Female")).toBe("f");
    for (const v of ["mujer", "Mrs", "x"]) {
      expect(() => normalizeGender(v)).toThrow(/expected m, f/);
    }
    expect(normalizeEmail(" A.B@Example.COM ")).toBe("a.b@example.com");
    for (const v of ["not-an-email", "a@b", "a@b.com."]) {
      expect(() => normalizeEmail(v)).toThrow(/name@domain/);
    }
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
  test("hashRow uses the row's COUNTRY and leaves raw columns unhashed", () => {
    const madid = "B67385F8-9A82-4670-8C0A-6F9EA7513F5F";
    const row = hashRow(
      ["ZIP", "COUNTRY", "EXTERN_ID", "MADID", "APPUID", "LOOKALIKE_VALUE"],
      ["94110-1234", "US", "User-42", madid, 1234567890, "44.5"],
    );
    expect(row).toEqual([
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
    expect(() => hashRow(["APPUID"], [2 ** 60])).toThrow(/string/);
  });
});
