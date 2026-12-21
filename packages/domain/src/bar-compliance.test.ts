import { expect, it } from "vitest";
import { BarCompliance, barServiceBlock } from "./bar-compliance.js";
import { GST_STATES } from "./restaurant-profile.js";

const rules = BarCompliance.parse({
  stateCode: "30", minimumAge: 23, licenceType: "Test", licenceNo: "Mock", reviewReference: "Test only", reviewed: true,
  validFrom: "2030-01-01", validThrough: "2030-01-04", opens: "18:00", closes: "01:00", dryDates: ["2030-01-03"],
});
const block = (local: string) => barServiceBlock(rules, "30", Date.parse(local + "+05:30"));

it("uses local dates and half-open hours across midnight", () => {
  expect(block("2029-12-31T23:59")).toMatch(/yet effective/);
  expect(block("2030-01-01T17:59")).toMatch(/hours/);
  expect(block("2030-01-01T18:00")).toBeNull();
  expect(block("2030-01-02T00:59")).toBeNull();
  expect(block("2030-01-02T01:00")).toMatch(/hours/);
  expect(block("2030-01-03T00:00")).toMatch(/dry day/);
  expect(block("2030-01-03T23:59")).toMatch(/dry day/);
  expect(block("2030-01-04T23:59")).toBeNull();
  expect(block("2030-01-05T00:00")).toMatch(/expired/);
});

it("requires a distinct reviewed profile for each supported state or UT", () => {
  for (const stateCode of Object.keys(GST_STATES)) {
    const profile = BarCompliance.parse({ ...rules, stateCode, opens: "10:00", closes: "14:00" });
    expect(barServiceBlock(profile, stateCode, Date.parse("2030-01-02T10:00+05:30"))).toBeNull();
    expect(barServiceBlock(profile, stateCode, Date.parse("2030-01-02T14:00+05:30"))).toMatch(/hours/);
  }
  expect(barServiceBlock(rules, "29")).toMatch(/state/);
  for (const change of [{ minimumAge: 0 }, { minimumAge: 18.5 }, { stateCode: "99" }, { licenceNo: " " }, { reviewed: false }, { opens: "01:00" },
    { closes: "24:01" }, { validThrough: "2029-12-31" }, { dryDates: ["2030-02-29"] }]) {
    expect(BarCompliance.safeParse({ ...rules, ...change }).success).toBe(false);
  }
});
