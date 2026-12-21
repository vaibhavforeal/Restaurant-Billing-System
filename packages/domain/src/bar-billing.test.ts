import { expect, it } from "vitest";
import { calculateMixedBill } from "./billing.js";

it("separates included alcohol tax from food GST and charges only restaurant items", () => {
  const bill = calculateMixedBill([{ pricePaise: 11000, qty: 1, gstRate: 5 }], 11250,
    { rateBp: 1250, mode: "included" }, 1000, "exclusive", "off",
    [{ kind: "service", label: "Service", gstRate: 5, bp: 1000 }]);
  expect(bill.alcohol).toMatchObject({ taxPaise: 1250, taxablePaise: 10000 });
  expect(bill.charges?.[0]?.amountPaise).toBe(1000);
  expect(bill.taxes).toEqual([{ gstRate: 5, taxablePaise: 11000, cgstPaise: 275, sgstPaise: 275 }]);
  expect(bill.totalPaise).toBe(22800);
});

it("rounds a combined payable only once and separates zero-rated food", () => {
  const bill = calculateMixedBill([{ pricePaise: 1049, qty: 1, gstRate: 0 }], 1049,
    { rateBp: 0, mode: "exclusive" }, 0, "included", "rupee", []);
  expect(bill.totalPaise).toBe(2100);
  expect(bill.roundingPaise).toBe(2);
  expect(bill.taxes[0]?.taxablePaise).toBe(1049);
  expect(bill.alcohol?.taxPaise).toBe(0);
});

it("handles alcohol alone, rejects discounts and enforces amount bounds", () => {
  const price = (amount: number, discount = 0) => calculateMixedBill([], amount, { rateBp: 1250, mode: "exclusive" },
    discount, "none", "off", []);
  expect(price(10004)).toMatchObject({ totalPaise: 11255, alcohol: { taxPaise: 1251 }, taxes: [] });
  expect(() => price(500, 1)).toThrow();
  expect(() => price(1_000_000_000)).toThrow();
});

it("groups included product rates before rounding and preserves explicit zero", () => {
  const result = calculateMixedBill([], [{ rateBp: 0, subtotalPaise: 1000 }, { rateBp: 2000, subtotalPaise: 1200 },
    { rateBp: 2000, subtotalPaise: 600 }], { mode: "included", rateBp: 1500 }, 0, "none", "off", []);
  expect(result.totalPaise).toBe(2800);
  expect(result.alcohol).toMatchObject({ taxablePaise: 2500, taxPaise: 300,
    bands: [{ rateBp: 0, taxPaise: 0 }, { rateBp: 2000, taxPaise: 300 }] });
});
