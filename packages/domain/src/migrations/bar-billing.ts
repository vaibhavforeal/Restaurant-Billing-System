import type { Migration } from "../migrate.js";

export const barBilling: Migration = {
  version: 68, name: "bar-billing",
  up(db) {
    // Existing orders and tickets retain their test status. Null on a money line
    // means a restaurant line, including a genuine zero-rated restaurant item.
    db.exec(`
      ALTER TABLE bar_settings ADD COLUMN billing_json TEXT;
      ALTER TABLE kots ADD COLUMN live_bar INTEGER NOT NULL DEFAULT 0 CHECK(live_bar IN (0,1));
      ALTER TABLE bill_report_lines ADD COLUMN alcohol_tax_paise INTEGER;
      ALTER TABLE credit_note_lines ADD COLUMN alcohol_tax_paise INTEGER;
      CREATE INDEX alcohol_sales ON bill_report_lines(bill_id) WHERE alcohol_tax_paise IS NOT NULL;
      CREATE INDEX alcohol_credits ON credit_note_lines(credit_note_id) WHERE alcohol_tax_paise IS NOT NULL;
    `);
  },
};
