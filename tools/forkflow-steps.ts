// Retired schema steps from 94cce0d (before the v43 baseline). Only the offline upgrade tool uses these.
import type { Migration } from "../packages/domain/src/migrate.js";

const migration026: Migration = {
  version: 26,
  name: "integration-state",
  up(db) {
    // Marketplace on/off switches. No rows are seeded: a missing row means the integration is disabled.
    // Turning an integration off never deletes its data (e.g. zomato_orders stay).
    db.exec(`
      CREATE TABLE integration_state (
        id         TEXT PRIMARY KEY,
        enabled    INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        updated_at INTEGER NOT NULL,
        updated_by TEXT NOT NULL REFERENCES users(id)
      );
    `);
  },
};

const ORDER_COLUMNS = [
  "id", "client_ref", "type", "table_id", "status", "opened_by", "opened_at", "closed_at", "split_label", "price_tier",
  "cancelled_by", "cancel_reason", "captain_id", "captain_name", "merged_into",
].join(", ");

const PAYMENT_COLUMNS = ["id", "bill_id", "mode", "amount_paise", "ref_note", "created_at"].join(", ");

interface ForeignKeyViolation { table: string; rowid: number | null; parent: string; fkid: number }
const violationKey = (v: ForeignKeyViolation) => JSON.stringify([v.table, v.rowid, v.parent, v.fkid]);

/**
 * Zomato desk: widen the `orders.type`, `orders.price_tier` and `payments.mode` CHECKs to
 * allow `zomato`, add the Zomato order ID and status, and add a Zomato price to the menu.
 *
 * SQLite can't ALTER a CHECK, so `orders` and `payments` are rebuilt with the 004 pattern.
 * Column order and defaults match the v26 tables (001 plus the columns 003/016/017/018/024 added);
 * the new columns go last, and each row keeps its rowid. Every child FK says `REFERENCES orders(id)`
 * and none has an ON DELETE action, so with deferred foreign keys the implicit DELETE inside DROP TABLE
 * removes no child row. Nothing references `payments`, and no views or triggers sit on either table.
 *
 * Integrity rests on the final `foreign_key_check`, not on the deferred counter: it must find no
 * violation that was not already there before the rebuild. Older orphans elsewhere in the database
 * (left by a past release with foreign keys off) are not this migration's to fix and must not stop
 * the restaurant from starting; any link the rebuild breaks fails the migration and rolls it back.
 */
const migration027: Migration = {
  version: 27,
  name: "zomato-desk",
  up(db) {
    const originalDefer = db.pragma("defer_foreign_keys", { simple: true }) as number;
    const existing = new Set((db.pragma("foreign_key_check") as ForeignKeyViolation[]).map(violationKey));
    db.pragma("defer_foreign_keys = 1");

    try {
      db.exec(`
        CREATE TABLE orders_new (
          id              TEXT PRIMARY KEY,
          client_ref      TEXT NOT NULL UNIQUE,
          type            TEXT NOT NULL CHECK (type IN ('dine_in','parcel','zomato')),
          table_id        TEXT REFERENCES dining_tables(id),
          status          TEXT NOT NULL DEFAULT 'open'
                          CHECK (status IN ('open','billed','settled','cancelled')),
          opened_by       TEXT NOT NULL REFERENCES users(id),
          opened_at       INTEGER NOT NULL,
          closed_at       INTEGER,
          split_label     TEXT,
          price_tier      TEXT NOT NULL DEFAULT 'non_ac' CHECK (price_tier IN ('non_ac','ac','takeaway','zomato')),
          cancelled_by    TEXT REFERENCES users(id),
          cancel_reason   TEXT,
          captain_id      TEXT REFERENCES users(id),
          captain_name    TEXT,
          merged_into     TEXT REFERENCES orders(id),
          zomato_order_id TEXT,
          zomato_status   TEXT CHECK (zomato_status IN ('preparing','ready','picked_up')),
          CHECK ((type = 'zomato') = (zomato_order_id IS NOT NULL))
        );
        INSERT INTO orders_new (rowid, ${ORDER_COLUMNS}) SELECT rowid, ${ORDER_COLUMNS} FROM orders;
        DROP TABLE orders;
        ALTER TABLE orders_new RENAME TO orders;
        CREATE INDEX idx_orders_status ON orders(status);
        CREATE INDEX idx_orders_table ON orders(table_id);
        CREATE UNIQUE INDEX orders_zomato_order_id ON orders(zomato_order_id) WHERE type = 'zomato';

        CREATE TABLE payments_new (
          id           TEXT PRIMARY KEY,
          bill_id      TEXT NOT NULL REFERENCES bills(id),
          mode         TEXT NOT NULL CHECK (mode IN ('cash','upi','card','zomato')),
          amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
          ref_note     TEXT,
          created_at   INTEGER NOT NULL
        );
        INSERT INTO payments_new (rowid, ${PAYMENT_COLUMNS}) SELECT rowid, ${PAYMENT_COLUMNS} FROM payments;
        DROP TABLE payments;
        ALTER TABLE payments_new RENAME TO payments;
        CREATE INDEX idx_payments_bill ON payments(bill_id);
        CREATE INDEX idx_payments_created ON payments(created_at);
      `);

      for (const table of ["products", "variants"]) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN zomato_price_paise INTEGER
          CHECK (zomato_price_paise IS NULL OR (typeof(zomato_price_paise) = 'integer' AND zomato_price_paise >= 0))`);
      }

      // Rowids are kept by the copy, so a violation present before the rebuild has the same key after it.
      const violations = (db.pragma("foreign_key_check") as ForeignKeyViolation[]).filter((v) => !existing.has(violationKey(v)));
      if (violations.length > 0) {
        throw new Error(`migration 027: foreign_key_check failed: ${JSON.stringify(violations.slice(0, 5))}`);
      }
    } finally {
      db.pragma(`defer_foreign_keys = ${originalDefer}`);
    }
  },
};

/**
 * Zomato desk: the minutes after punch-in at which a Zomato order card turns amber and red.
 * Defaults are 15 and 25; the restaurant changes them in Marketplace, Zomato, Settings.
 */
const migration028: Migration = {
  version: 28,
  name: "zomato-age-thresholds",
  up(db) {
    db.exec(`
      ALTER TABLE zomato_settings ADD COLUMN warn_minutes INTEGER NOT NULL DEFAULT 15 CHECK (warn_minutes BETWEEN 1 AND 240);
      ALTER TABLE zomato_settings ADD COLUMN late_minutes INTEGER NOT NULL DEFAULT 25 CHECK (late_minutes BETWEEN 1 AND 240);
    `);
  },
};

const migration029: Migration = {
  version: 29,
  name: "receipt-styles",
  up(db) {
    db.exec("ALTER TABLE settings ADD COLUMN receipt_style TEXT NOT NULL DEFAULT 'classic' CHECK (receipt_style IN ('classic', 'modern', 'heritage', 'compact'))");
  },
};

/** Regular GST registration, or the composition scheme, whose bills of supply carry no GST. */
const migration030: Migration = {
  version: 30,
  name: "gst-scheme",
  up(db) {
    db.exec("ALTER TABLE settings ADD COLUMN gst_scheme TEXT NOT NULL DEFAULT 'regular' CHECK (gst_scheme IN ('regular', 'composition'))");
  },
};

/**
 * Two GST modes and a restaurant default rate. Settings lose `tax_inclusive` and `gst_scheme`;
 * a composition restaurant becomes "none", everyone else "included". A product at the default
 * rate (5) becomes null so it follows the restaurant default; other rates stay as overrides.
 */
const migration031: Migration = {
  version: 31,
  name: "simple-gst",
  up(db) {
    db.exec(`
      ALTER TABLE settings ADD COLUMN gst_mode TEXT NOT NULL DEFAULT 'included' CHECK (gst_mode IN ('included', 'none'));
      ALTER TABLE settings ADD COLUMN gst_rate INTEGER NOT NULL DEFAULT 5 CHECK (gst_rate IN (5, 12, 18));
      UPDATE settings SET gst_mode = CASE gst_scheme WHEN 'composition' THEN 'none' ELSE 'included' END;
      ALTER TABLE settings DROP COLUMN tax_inclusive;
      ALTER TABLE settings DROP COLUMN gst_scheme;

      ALTER TABLE products ADD COLUMN gst_rate_new REAL CHECK (gst_rate_new IS NULL OR gst_rate_new IN (0, 5, 12, 18, 28));
      UPDATE products SET gst_rate_new = gst_rate WHERE gst_rate <> 5;
      ALTER TABLE products DROP COLUMN gst_rate;
      ALTER TABLE products RENAME COLUMN gst_rate_new TO gst_rate;

      ALTER TABLE guest_requests DROP COLUMN tax_inclusive;
    `);
  },
};

/**
 * Discount limits become data. `discount_caps` holds one percentage per role (NULL = unlimited) and
 * `users.max_discount_percent` optionally overrides it for one person. The cashier's 10% limit used to live in
 * code (`roles.ts`); the seed keeps today's behaviour. A discount above the limit needs an admin PIN, recorded in
 * `bills.discount_approved_by`.
 */
const migration032: Migration = {
  version: 32,
  name: "discount-caps",
  up(db) {
    db.exec(`
      CREATE TABLE discount_caps (
        role TEXT PRIMARY KEY CHECK (role IN ('admin', 'cashier', 'waiter', 'kitchen')),
        max_percent REAL CHECK (max_percent IS NULL OR (max_percent >= 0 AND max_percent <= 100))
      );
      INSERT INTO discount_caps (role, max_percent) VALUES ('admin', NULL), ('cashier', 10), ('waiter', 0), ('kitchen', 0);
      ALTER TABLE users ADD COLUMN max_discount_percent REAL CHECK (max_discount_percent IS NULL OR (max_discount_percent >= 0 AND max_discount_percent <= 100));
      ALTER TABLE bills ADD COLUMN discount_approved_by TEXT REFERENCES users(id);
    `);
  },
};

/**
 * Editing an item after it reached the kitchen. `kot_edits` is the append-only history of every edit.
 * A quantity cut splits the removed part into its own cancelled item, so cancellation reports and bills stay
 * correct, and returns its stock with a `cancel_reversal` move whose `partial_of` names the sale move it reduces.
 * `settings.kot_edit_print`: 'ask' lets staff choose whether to print the edit slip, 'always' / 'never' decide for them.
 */
const migration033: Migration = {
  version: 33,
  name: "kot-edits",
  up(db) {
    db.exec(`
      ALTER TABLE stock_moves ADD COLUMN partial_of TEXT REFERENCES stock_moves(id);
      CREATE INDEX idx_stock_moves_partial ON stock_moves(partial_of) WHERE partial_of IS NOT NULL;
      ALTER TABLE settings ADD COLUMN kot_edit_print TEXT NOT NULL DEFAULT 'ask' CHECK (kot_edit_print IN ('ask', 'always', 'never'));
      CREATE TABLE kot_edits (
        id                TEXT PRIMARY KEY,
        order_item_id     TEXT NOT NULL REFERENCES order_items(id),
        order_id          TEXT NOT NULL REFERENCES orders(id),
        kot_id            TEXT REFERENCES kots(id),
        old_qty           INTEGER NOT NULL,
        new_qty           INTEGER NOT NULL CHECK (new_qty > 0 AND new_qty <= old_qty),
        old_note          TEXT,
        new_note          TEXT,
        reason            TEXT,
        cancelled_item_id TEXT REFERENCES order_items(id),
        printed           INTEGER NOT NULL CHECK (printed IN (0, 1)),
        created_at        INTEGER NOT NULL,
        created_by        TEXT NOT NULL REFERENCES users(id),
        client_ref        TEXT NOT NULL UNIQUE,
        request_json      TEXT NOT NULL
      );
      CREATE INDEX idx_kot_edits_order ON kot_edits(order_id);
      CREATE TRIGGER kot_edits_no_update BEFORE UPDATE ON kot_edits BEGIN SELECT RAISE(ABORT, 'KOT edit history is append-only'); END;
      CREATE TRIGGER kot_edits_no_delete BEFORE DELETE ON kot_edits BEGIN SELECT RAISE(ABORT, 'KOT edit history is append-only'); END;
    `);
  },
};

/**
 * Order types become a master list. The three built-in types keep the ids of the legacy `orders.type` values
 * ('dine_in', 'parcel', 'zomato'), which still drive behaviour (table, takeaway pricing, Zomato desk). A restaurant adds
 * its own takeaway or delivery types (e.g. "Home delivery"); those orders are `type = 'parcel'` and record the chosen type
 * in `orders.order_type_id` with a name snapshot for slips and bills. A NULL `order_type_id` means the built-in type named
 * by `orders.type`.
 */
const migration034: Migration = {
  version: 34,
  name: "order-types",
  up(db) {
    db.exec(`
      CREATE TABLE order_types (
        id         TEXT PRIMARY KEY,
        name       TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (length(trim(name)) > 0),
        kind       TEXT NOT NULL CHECK (kind IN ('dine_in', 'takeaway', 'delivery', 'aggregator')),
        is_active  INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
        is_system  INTEGER NOT NULL DEFAULT 0 CHECK (is_system IN (0, 1)),
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      INSERT INTO order_types (id, name, kind, is_system, sort_order, created_at) VALUES
        ('dine_in', 'Dine-in', 'dine_in', 1, 0, 0),
        ('parcel', 'Takeaway', 'takeaway', 1, 1, 0),
        ('zomato', 'Zomato', 'aggregator', 1, 2, 0);
      ALTER TABLE orders ADD COLUMN order_type_id TEXT REFERENCES order_types(id);
      ALTER TABLE orders ADD COLUMN order_type_name TEXT;
      CREATE INDEX idx_orders_order_type ON orders(order_type_id) WHERE order_type_id IS NOT NULL;
    `);
  },
};

/**
 * Cash drawer shifts and day close. A cashier opens a shift with a float, records pay-ins and pay-outs, and closes it
 * by counting the drawer; expected cash and the variance are saved at close. A shift is written once at open and once at
 * close, then never changes. `day_closes` records an admin closing a business date, with the day-end report saved as it
 * was at that moment.
 */
const migration035: Migration = {
  version: 35,
  name: "shifts-and-day-close",
  up(db) {
    db.exec(`
      CREATE TABLE shifts (
        id                  TEXT PRIMARY KEY,
        cashier_id          TEXT NOT NULL REFERENCES users(id),
        opened_at           INTEGER NOT NULL,
        opening_float_paise INTEGER NOT NULL CHECK (opening_float_paise >= 0),
        open_client_ref     TEXT NOT NULL UNIQUE,
        closed_at           INTEGER,
        closed_by           TEXT REFERENCES users(id),
        counted_cash_paise  INTEGER CHECK (counted_cash_paise IS NULL OR counted_cash_paise >= 0),
        expected_cash_paise INTEGER,
        variance_paise      INTEGER,
        close_note          TEXT,
        close_client_ref    TEXT UNIQUE,
        CHECK ((closed_at IS NULL) = (counted_cash_paise IS NULL)),
        CHECK ((closed_at IS NULL) = (expected_cash_paise IS NULL))
      );
      CREATE UNIQUE INDEX idx_shifts_one_open ON shifts(cashier_id) WHERE closed_at IS NULL;
      CREATE INDEX idx_shifts_opened ON shifts(opened_at);
      CREATE TRIGGER shifts_closed_final BEFORE UPDATE ON shifts WHEN OLD.closed_at IS NOT NULL BEGIN SELECT RAISE(ABORT, 'a closed shift cannot change'); END;
      CREATE TRIGGER shifts_no_delete BEFORE DELETE ON shifts BEGIN SELECT RAISE(ABORT, 'shift history is append-only'); END;

      CREATE TABLE cash_movements (
        id           TEXT PRIMARY KEY,
        shift_id     TEXT NOT NULL REFERENCES shifts(id),
        kind         TEXT NOT NULL CHECK (kind IN ('pay_in', 'pay_out')),
        amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
        reason       TEXT NOT NULL,
        created_at   INTEGER NOT NULL,
        created_by   TEXT NOT NULL REFERENCES users(id),
        client_ref   TEXT NOT NULL UNIQUE,
        request_json TEXT NOT NULL
      );
      CREATE INDEX idx_cash_movements_shift ON cash_movements(shift_id);
      CREATE TRIGGER cash_movements_no_update BEFORE UPDATE ON cash_movements BEGIN SELECT RAISE(ABORT, 'cash movements are append-only'); END;
      CREATE TRIGGER cash_movements_no_delete BEFORE DELETE ON cash_movements BEGIN SELECT RAISE(ABORT, 'cash movements are append-only'); END;

      CREATE TABLE day_closes (
        business_date TEXT PRIMARY KEY CHECK (business_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
        closed_at     INTEGER NOT NULL,
        closed_by     TEXT NOT NULL REFERENCES users(id),
        note          TEXT,
        report_json   TEXT NOT NULL,
        client_ref    TEXT NOT NULL UNIQUE
      );
      CREATE TRIGGER day_closes_no_update BEFORE UPDATE ON day_closes BEGIN SELECT RAISE(ABORT, 'a closed day cannot change'); END;
      CREATE TRIGGER day_closes_no_delete BEFORE DELETE ON day_closes BEGIN SELECT RAISE(ABORT, 'a closed day cannot change'); END;
    `);
  },
};

/**
 * Customers, customer types with discount slabs, and loyalty points.
 * - A customer is identified by a 10-digit mobile number. A customer type (e.g. "Regular", "Staff") carries slabs: from a
 *   minimum bill subtotal, a percent off, optionally only between two dates. The best slab the bill qualifies for applies.
 * - `loyalty_ledger` is the append-only points history; a customer's balance is the sum of their rows. Points are earned on
 *   a bill's total at issue, can be redeemed as a discount, and are reversed by voids and refunds.
 * - A bill records its customer and the parts of its discount that came from the slab and from points, so the single
 *   `bills.discount_paise` (which GST, report lines and credit notes already use) stays the whole discount.
 */
const migration036: Migration = {
  version: 36,
  name: "customers-and-loyalty",
  up(db) {
    db.exec(`
      CREATE TABLE customer_types (
        id         TEXT PRIMARY KEY,
        name       TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (length(trim(name)) > 0),
        is_active  INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
        created_at INTEGER NOT NULL
      );
      CREATE TABLE customer_type_slabs (
        id              TEXT PRIMARY KEY,
        type_id         TEXT NOT NULL REFERENCES customer_types(id),
        min_bill_paise  INTEGER NOT NULL CHECK (min_bill_paise >= 0),
        percent         REAL NOT NULL CHECK (percent > 0 AND percent <= 100),
        valid_from      TEXT CHECK (valid_from IS NULL OR valid_from GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
        valid_to        TEXT CHECK (valid_to IS NULL OR valid_to GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
        CHECK (valid_from IS NULL OR valid_to IS NULL OR valid_from <= valid_to)
      );
      CREATE INDEX idx_customer_type_slabs_type ON customer_type_slabs(type_id);
      CREATE TABLE customers (
        id         TEXT PRIMARY KEY,
        name       TEXT NOT NULL CHECK (length(trim(name)) > 0),
        phone      TEXT NOT NULL UNIQUE CHECK (phone GLOB '[6-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]'),
        type_id    TEXT REFERENCES customer_types(id),
        notes      TEXT,
        created_at INTEGER NOT NULL,
        created_by TEXT NOT NULL REFERENCES users(id)
      );
      CREATE INDEX idx_customers_name ON customers(name COLLATE NOCASE);
      CREATE TABLE loyalty_ledger (
        id          TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL REFERENCES customers(id),
        kind        TEXT NOT NULL CHECK (kind IN ('earn', 'redeem', 'reverse', 'adjust')),
        points      INTEGER NOT NULL CHECK (points <> 0),
        bill_id     TEXT REFERENCES bills(id),
        credit_note_id TEXT REFERENCES credit_notes(id),
        note        TEXT,
        created_at  INTEGER NOT NULL,
        created_by  TEXT NOT NULL REFERENCES users(id),
        client_ref  TEXT UNIQUE
      );
      CREATE INDEX idx_loyalty_customer ON loyalty_ledger(customer_id);
      CREATE INDEX idx_loyalty_bill ON loyalty_ledger(bill_id) WHERE bill_id IS NOT NULL;
      CREATE TRIGGER loyalty_ledger_no_update BEFORE UPDATE ON loyalty_ledger BEGIN SELECT RAISE(ABORT, 'loyalty history is append-only'); END;
      CREATE TRIGGER loyalty_ledger_no_delete BEFORE DELETE ON loyalty_ledger BEGIN SELECT RAISE(ABORT, 'loyalty history is append-only'); END;
      CREATE TABLE loyalty_settings (
        id                  INTEGER PRIMARY KEY CHECK (id = 1),
        enabled             INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
        points_per_100      INTEGER NOT NULL DEFAULT 1 CHECK (points_per_100 BETWEEN 1 AND 100),
        point_value_paise   INTEGER NOT NULL DEFAULT 100 CHECK (point_value_paise BETWEEN 1 AND 10000),
        min_redeem_points   INTEGER NOT NULL DEFAULT 0 CHECK (min_redeem_points >= 0)
      );
      INSERT INTO loyalty_settings (id) VALUES (1);
      ALTER TABLE orders ADD COLUMN customer_id TEXT REFERENCES customers(id);
      ALTER TABLE bills ADD COLUMN customer_id TEXT REFERENCES customers(id);
      ALTER TABLE bills ADD COLUMN customer_discount_paise INTEGER NOT NULL DEFAULT 0 CHECK (customer_discount_paise >= 0);
      ALTER TABLE bills ADD COLUMN points_redeemed INTEGER NOT NULL DEFAULT 0 CHECK (points_redeemed >= 0);
      ALTER TABLE bills ADD COLUMN points_value_paise INTEGER NOT NULL DEFAULT 0 CHECK (points_value_paise >= 0);
      CREATE INDEX idx_bills_customer ON bills(customer_id) WHERE customer_id IS NOT NULL;
    `);
  },
};

/** The desktop auto-update channel chosen by the admin: stable releases, or patch (hotfix pre-releases as well). */
const migration037: Migration = {
  version: 37,
  name: "update-channel",
  up(db) {
    db.exec("ALTER TABLE settings ADD COLUMN update_channel TEXT NOT NULL DEFAULT 'stable' CHECK (update_channel IN ('stable', 'patch'))");
  },
};

/**
 * Saved custom reports: a name plus the JSON definition (data source, columns, filters, grouping, sort) built in the report
 * builder. Reports are shared by everyone who may read reports; only admins write them. The definition is only ever field ids from
 * the fixed catalogue in custom-reports.ts, resolved to SQL on the server, so nothing stored here is executed as SQL.
 */
const migration038: Migration = {
  version: 38,
  name: "custom-reports",
  up(db) {
    db.exec(`
      CREATE TABLE saved_reports (
        id          TEXT PRIMARY KEY,
        name        TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (length(trim(name)) > 0),
        config_json TEXT NOT NULL CHECK (json_valid(config_json)),
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL,
        created_by  TEXT NOT NULL REFERENCES users(id)
      );
    `);
  },
};

const LEDGER_COLUMNS = ["id", "customer_id", "kind", "points", "bill_id", "credit_note_id", "note", "created_at", "created_by", "client_ref"].join(", ");

/**
 * CRM and loyalty: customer profiles, tags, optional spend-based tiers, points expiry, saved segments and bill feedback.
 * - Customers gain profile fields (email, birthday, anniversary, gender), a marketing opt-in and an active flag. A birthday
 *   or anniversary is `YYYY-MM-DD`, or `--MM-DD` when the year is not known.
 * - `loyalty_ledger` is rebuilt to allow `expire` rows and to carry `expires_at` on earned points. Rows written before this
 *   migration keep `expires_at = NULL` and never expire. Nothing references the ledger, so the rebuild is a plain copy;
 *   the append-only triggers are dropped first and recreated on the new table.
 * - Tiers are optional (`tiers_enabled`): a customer's tier is worked out from their spend over the last
 *   `tier_window_months`, never stored, and multiplies the points they earn.
 * - A bill gets a `feedback_token` at issue while feedback is on; the receipt's QR code links to it.
 */
const migration039: Migration = {
  version: 39,
  name: "crm-loyalty",
  up(db) {
    db.exec(`
      ALTER TABLE customers ADD COLUMN email TEXT CHECK (email IS NULL OR email LIKE '%_@_%');
      ALTER TABLE customers ADD COLUMN birth_date TEXT CHECK (birth_date IS NULL OR birth_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]' OR birth_date GLOB '--[0-1][0-9]-[0-3][0-9]');
      ALTER TABLE customers ADD COLUMN anniversary_date TEXT CHECK (anniversary_date IS NULL OR anniversary_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]' OR anniversary_date GLOB '--[0-1][0-9]-[0-3][0-9]');
      ALTER TABLE customers ADD COLUMN gender TEXT CHECK (gender IS NULL OR gender IN ('female', 'male', 'other'));
      ALTER TABLE customers ADD COLUMN marketing_opt_in INTEGER NOT NULL DEFAULT 0 CHECK (marketing_opt_in IN (0, 1));
      ALTER TABLE customers ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1));
      ALTER TABLE customers ADD COLUMN updated_at INTEGER;
      CREATE TABLE customer_tags (
        customer_id TEXT NOT NULL REFERENCES customers(id),
        tag         TEXT NOT NULL COLLATE NOCASE CHECK (length(trim(tag)) > 0),
        PRIMARY KEY (customer_id, tag)
      );
      CREATE INDEX idx_customer_tags_tag ON customer_tags(tag);

      DROP TRIGGER loyalty_ledger_no_update;
      DROP TRIGGER loyalty_ledger_no_delete;
      CREATE TABLE loyalty_ledger_new (
        id          TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL REFERENCES customers(id),
        kind        TEXT NOT NULL CHECK (kind IN ('earn', 'redeem', 'reverse', 'adjust', 'expire')),
        points      INTEGER NOT NULL CHECK (points <> 0),
        bill_id     TEXT REFERENCES bills(id),
        credit_note_id TEXT REFERENCES credit_notes(id),
        note        TEXT,
        created_at  INTEGER NOT NULL,
        created_by  TEXT NOT NULL REFERENCES users(id),
        client_ref  TEXT UNIQUE,
        expires_at  INTEGER CHECK (expires_at IS NULL OR points > 0)
      );
      INSERT INTO loyalty_ledger_new (rowid, ${LEDGER_COLUMNS}) SELECT rowid, ${LEDGER_COLUMNS} FROM loyalty_ledger;
      DROP TABLE loyalty_ledger;
      ALTER TABLE loyalty_ledger_new RENAME TO loyalty_ledger;
      CREATE INDEX idx_loyalty_customer ON loyalty_ledger(customer_id);
      CREATE INDEX idx_loyalty_bill ON loyalty_ledger(bill_id) WHERE bill_id IS NOT NULL;
      CREATE INDEX idx_loyalty_expiry ON loyalty_ledger(expires_at) WHERE expires_at IS NOT NULL;
      CREATE TRIGGER loyalty_ledger_no_update BEFORE UPDATE ON loyalty_ledger BEGIN SELECT RAISE(ABORT, 'loyalty history is append-only'); END;
      CREATE TRIGGER loyalty_ledger_no_delete BEFORE DELETE ON loyalty_ledger BEGIN SELECT RAISE(ABORT, 'loyalty history is append-only'); END;

      ALTER TABLE loyalty_settings ADD COLUMN expiry_months INTEGER NOT NULL DEFAULT 0 CHECK (expiry_months BETWEEN 0 AND 120);
      ALTER TABLE loyalty_settings ADD COLUMN tiers_enabled INTEGER NOT NULL DEFAULT 0 CHECK (tiers_enabled IN (0, 1));
      ALTER TABLE loyalty_settings ADD COLUMN tier_window_months INTEGER NOT NULL DEFAULT 12 CHECK (tier_window_months BETWEEN 1 AND 60);
      ALTER TABLE loyalty_settings ADD COLUMN max_redeem_percent INTEGER NOT NULL DEFAULT 100 CHECK (max_redeem_percent BETWEEN 1 AND 100);
      ALTER TABLE loyalty_settings ADD COLUMN feedback_enabled INTEGER NOT NULL DEFAULT 0 CHECK (feedback_enabled IN (0, 1));
      CREATE TABLE loyalty_tiers (
        id              TEXT PRIMARY KEY,
        name            TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (length(trim(name)) > 0),
        min_spend_paise INTEGER NOT NULL CHECK (min_spend_paise >= 0),
        earn_multiplier REAL NOT NULL DEFAULT 1 CHECK (earn_multiplier >= 1 AND earn_multiplier <= 10),
        is_active       INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
        created_at      INTEGER NOT NULL
      );

      CREATE TABLE customer_segments (
        id          TEXT PRIMARY KEY,
        name        TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (length(trim(name)) > 0),
        filter_json TEXT NOT NULL CHECK (json_valid(filter_json)),
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL,
        created_by  TEXT NOT NULL REFERENCES users(id)
      );

      ALTER TABLE bills ADD COLUMN feedback_token TEXT;
      CREATE UNIQUE INDEX idx_bills_feedback_token ON bills(feedback_token) WHERE feedback_token IS NOT NULL;
      CREATE TABLE customer_feedback (
        id          TEXT PRIMARY KEY,
        bill_id     TEXT NOT NULL UNIQUE REFERENCES bills(id),
        customer_id TEXT REFERENCES customers(id),
        overall     INTEGER NOT NULL CHECK (overall BETWEEN 1 AND 5),
        food        INTEGER CHECK (food IS NULL OR food BETWEEN 1 AND 5),
        service     INTEGER CHECK (service IS NULL OR service BETWEEN 1 AND 5),
        ambience    INTEGER CHECK (ambience IS NULL OR ambience BETWEEN 1 AND 5),
        comment     TEXT CHECK (comment IS NULL OR length(comment) <= 1000),
        source      TEXT NOT NULL CHECK (source IN ('qr', 'staff')),
        created_at  INTEGER NOT NULL,
        created_by  TEXT REFERENCES users(id),
        CHECK ((source = 'staff') = (created_by IS NOT NULL))
      );
      CREATE INDEX idx_customer_feedback_created ON customer_feedback(created_at);
      CREATE INDEX idx_customer_feedback_customer ON customer_feedback(customer_id) WHERE customer_id IS NOT NULL;
    `);
  },
};

/**
 * CRM & Loyalty becomes a Marketplace add-on (integration id `crm`). An installation that already uses customers or
 * loyalty points keeps them: the switch starts on, recorded against the first admin. Everyone else starts with it off.
 */
const migration040: Migration = {
  version: 40,
  name: "crm-integration",
  up(db) {
    const inUse = db.prepare("SELECT EXISTS (SELECT 1 FROM customers) OR EXISTS (SELECT 1 FROM loyalty_settings WHERE enabled = 1) AS used").get() as { used: number };
    const admin = db.prepare("SELECT id FROM users WHERE role = 'admin' ORDER BY created_at, id LIMIT 1").get() as { id: string } | undefined;
    if (!inUse.used || !admin) return;
    db.prepare("INSERT OR IGNORE INTO integration_state (id, enabled, updated_at, updated_by) VALUES ('crm', 1, ?, ?)").run(Date.now(), admin.id);
  },
};

/**
 * Per-person permission changes on top of a staff member's role: `allowed` 1 adds a permission the role lacks, 0 removes
 * one it has. Only real differences from the role are stored. Admins are never restricted and managing staff or settings
 * stays admin-only; the server enforces both, so this table only holds grantable permissions.
 */
const migration041: Migration = {
  version: 41,
  name: "staff-permissions",
  up(db) {
    db.exec(`
      CREATE TABLE user_permissions (
        user_id    TEXT NOT NULL REFERENCES users(id),
        permission TEXT NOT NULL CHECK (permission GLOB '[a-z]*.[a-z_]*' AND permission NOT IN ('users.manage', 'settings.manage')),
        allowed    INTEGER NOT NULL CHECK (allowed IN (0, 1)),
        updated_at INTEGER NOT NULL,
        updated_by TEXT NOT NULL REFERENCES users(id),
        PRIMARY KEY (user_id, permission)
      );
    `);
  },
};

/**
 * Combos. A combo is a product of kind 'combo', so it keeps the category, prices, GST rate, photo and availability of
 * any product. Its slots (`combo_groups`) list the items it can hold (`combo_options`): a slot whose minimum equals its
 * option count is fixed and always included. A combo on an order is one priced line; the items in it are ₹0 lines
 * whose `parent_item_id` names that line, so each goes to its own kitchen station and takes its own recipe stock.
 * `bill_report_lines.parent_order_item_id` keeps that link in the sales reports.
 */
const migration042: Migration = {
  version: 42,
  name: "combos",
  up(db) {
    db.exec(`
      ALTER TABLE products ADD COLUMN kind TEXT NOT NULL DEFAULT 'item' CHECK (kind IN ('item', 'combo'));
      CREATE TABLE combo_groups (
        id          TEXT PRIMARY KEY,
        combo_id    TEXT NOT NULL REFERENCES products(id),
        name        TEXT NOT NULL,
        min_picks   INTEGER NOT NULL CHECK (min_picks >= 0),
        max_picks   INTEGER NOT NULL CHECK (max_picks >= 1 AND max_picks >= min_picks),
        sort_order  INTEGER NOT NULL
      );
      CREATE INDEX idx_combo_groups_combo ON combo_groups(combo_id, sort_order);
      CREATE TABLE combo_options (
        id                 TEXT PRIMARY KEY,
        group_id           TEXT NOT NULL REFERENCES combo_groups(id),
        product_id         TEXT NOT NULL REFERENCES products(id),
        variant_id         TEXT REFERENCES variants(id),
        qty                INTEGER NOT NULL DEFAULT 1 CHECK (qty >= 1),
        extra_price_paise  INTEGER NOT NULL DEFAULT 0 CHECK (extra_price_paise >= 0),
        sort_order         INTEGER NOT NULL
      );
      CREATE INDEX idx_combo_options_group ON combo_options(group_id, sort_order);
      CREATE INDEX idx_combo_options_product ON combo_options(product_id);
      ALTER TABLE order_items ADD COLUMN parent_item_id TEXT REFERENCES order_items(id);
      CREATE INDEX idx_order_items_parent ON order_items(parent_item_id) WHERE parent_item_id IS NOT NULL;
      ALTER TABLE bill_report_lines ADD COLUMN parent_order_item_id TEXT;
    `);
  },
};

/**
 * Remote support. `settings.remote_support_enabled` lets an admin refuse every remote-access request without being asked (on by default:
 * each session still needs someone at the PC to allow it). `remote_support_log` is the restaurant's own record of every request, its
 * answer and how the session ended, kept on the PC whatever MasalaPOS's records say.
 */
const migration043: Migration = {
  version: 43,
  name: "remote-support",
  up(db) {
    db.exec(`
      ALTER TABLE settings ADD COLUMN remote_support_enabled INTEGER NOT NULL DEFAULT 1 CHECK (remote_support_enabled IN (0, 1));
      CREATE TABLE remote_support_log (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id  TEXT NOT NULL,
        at          INTEGER NOT NULL,
        event       TEXT NOT NULL CHECK (event IN ('requested', 'allowed', 'refused', 'started', 'ended')),
        agent_name  TEXT,
        actor_name  TEXT,
        detail      TEXT
      );
      CREATE INDEX idx_remote_support_log_at ON remote_support_log(at);
    `);
  },
};

export const steps = [migration026, migration027, migration028, migration029, migration030, migration031, migration032, migration033, migration034, migration035, migration036, migration037, migration038, migration039, migration040, migration041, migration042, migration043];
