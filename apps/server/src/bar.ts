import { createHash, timingSafeEqual } from "node:crypto";
import { appendStockMove, BillSettle, uuidv7 } from "@masalapos/domain";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { acceptTransfer, barAmounts, barLine, localBarOrder, transferSchema } from "./bar-billing.js";
import { issueBill, loadBill, settleBill } from "./billing.js";
import { httpError } from "./http-error.js";
import { orderSettings } from "./order-settings.js";
import type { ServerOptions } from "./server.js";

const name = z.string().trim().min(1).max(100);
const ref = z.object({ clientRef: z.uuid() });
const idOf = (req: FastifyRequest) => z.object({ id: z.uuid() }).parse(req.params).id;
const serving = z.object({ name, units: z.int().min(1).max(100000), price: barLine.shape.price });
const tax = z.object({ taxName: barLine.shape.tax_name, taxBp: barLine.shape.tax_bp });
const product = ref.extend({
  ...tax.shape,
  name,
  unit: z.enum(["ml", "pcs"]),
  capacity: serving.shape.units,
  opening: z.int().min(0).max(1_000_000_000),
  servings: z.array(serving).min(1).max(50),
});
type Tab = {
  id: string;
  name: string;
  table_id: string | null;
  state: string;
  target_order: string | null;
  bill_id: string | null;
};
type Line = z.infer<typeof barLine> & { serving_id: string; units: number; move_id: string | null };

export function registerBar(app: FastifyInstance, opts: ServerOptions) {
  const db = app.db;
  const guard = (permission: Parameters<typeof app.requirePermission>[0]) => ({
    preHandler: app.requirePermission(permission),
  });
  const lines = (id: string) =>
    db.prepare("SELECT * FROM bar_lines WHERE tab_id=? ORDER BY id").all(id) as Line[];
  function tab(id: string, open = false) {
    const row = db.prepare("SELECT * FROM bar_tabs WHERE id=?").get(id) as Tab | undefined;
    if (!row) throw httpError(404, "Tab not found");
    if (open && row.state !== "open") throw httpError(409, "Tab is locked or closed");
    return row;
  }
  function once<T>(req: FastifyRequest, body: { clientRef: string }, action: () => T): T {
    const fingerprint = JSON.stringify([req.method, req.url, req.user.id, body]);
    return db
      .transaction(() => {
        const old = db
          .prepare("SELECT fingerprint,result FROM bar_requests WHERE ref=?")
          .get(body.clientRef) as { fingerprint: string; result: string } | undefined;
        if (old) {
          if (old.fingerprint !== fingerprint) throw httpError(409, "Request reference already used");
          return JSON.parse(old.result) as T;
        }
        const result = action();
        db.prepare("INSERT INTO bar_requests VALUES(?,?,?)").run(
          body.clientRef,
          fingerprint,
          JSON.stringify(result),
        );
        return result;
      })
      .immediate();
  }
  function readyLines(id: string) {
    const rows = lines(id);
    if (!rows.length || rows.some((row) => !row.move_id))
      throw httpError(409, "Serve or remove all drafts before checkout");
    return rows.map((row) => barLine.parse(row));
  }
  function checkTotal(id: string) {
    if (lines(id).reduce((sum, row) => sum + barAmounts(row).gross, 0) > 1_000_000_000)
      throw httpError(400, "Tab exceeds the supported amount");
  }

  app.post(
    "/api/bar/products",
    { preHandler: [app.requirePermission("catalog.manage"), app.requirePermission("stock.manage")] },
    async (req) => {
      const body = product.parse(req.body);
      if (
        body.servings.some((s) => s.units > body.capacity) ||
        new Set(body.servings.map((s) => s.name)).size !== body.servings.length ||
        (body.unit === "pcs" && (body.capacity !== 1 || body.servings.some((s) => s.units !== 1)))
      )
        throw httpError(400, "Invalid serving sizes or duplicate serving names");
      return once(req, body, () => {
        const id = uuidv7();
        db.prepare("INSERT INTO stock_items(id,name,unit) VALUES(?,?,?)").run(id, body.name, body.unit);
        db.prepare("INSERT INTO bar_products VALUES(?,?,?,?)").run(
          id,
          body.capacity,
          body.taxName,
          body.taxBp,
        );
        for (const s of body.servings)
          db.prepare("INSERT INTO bar_servings VALUES(?,?,?,?,?)").run(
            uuidv7(),
            id,
            s.name,
            s.units,
            s.price,
          );
        if (body.opening)
          appendStockMove(db, {
            stockItemId: id,
            delta: body.opening,
            actorId: req.user.id,
            reason: "adjustment",
            note: "Opening balance",
          });
        return { id };
      });
    },
  );
  app.get("/api/bar/products", guard("catalog.read"), async () => ({
    products: db
      .prepare(
        "SELECT b.*,s.name,s.unit FROM bar_products b JOIN stock_items s ON s.id=b.id WHERE s.is_active=1 ORDER BY s.name",
      )
      .all(),
    servings: db.prepare("SELECT * FROM bar_servings ORDER BY product_id,units").all(),
  }));
  app.patch("/api/bar/products/:id", guard("catalog.manage"), async (req) => {
    const id = idOf(req),
      body = ref.extend(tax.shape).parse(req.body);
    return once(req, body, () => {
      if (
        !db
          .prepare("UPDATE bar_products SET tax_name=?,tax_bp=? WHERE id=?")
          .run(body.taxName, body.taxBp, id).changes
      )
        throw httpError(404, "Drink not found");
      return { id };
    });
  });
  app.patch("/api/bar/servings/:id", guard("catalog.manage"), async (req) => {
    const id = idOf(req),
      body = ref.extend({ price: serving.shape.price }).parse(req.body);
    return once(req, body, () => {
      if (!db.prepare("UPDATE bar_servings SET price=? WHERE id=?").run(body.price, id).changes)
        throw httpError(404, "Serving not found");
      return { id };
    });
  });
  app.post("/api/bar/tabs", guard("orders.create"), async (req) => {
    const body = ref.extend({ name, tableId: z.string().min(1).nullable().default(null) }).parse(req.body);
    return once(req, body, () => {
      if (
        body.tableId &&
        !db.prepare("SELECT id FROM dining_tables WHERE id=? AND is_active=1").get(body.tableId)
      )
        throw httpError(400, "Unknown table");
      const id = uuidv7();
      db.prepare("INSERT INTO bar_tabs(id,name,table_id,actor,opened,state) VALUES(?,?,?,?,?,'open')").run(
        id,
        body.name,
        body.tableId,
        req.user.id,
        Date.now(),
      );
      return { id };
    });
  });
  app.get("/api/bar/tabs", guard("orders.read"), async () => ({
    tabs: db.prepare("SELECT * FROM bar_tabs WHERE state IN ('open','transferring') ORDER BY opened").all(),
  }));
  app.get("/api/bar/tabs/:id", guard("orders.read"), async (req) => {
    const id = idOf(req),
      rows = lines(id);
    return {
      tab: tab(id),
      lines: rows,
      totalPaise: rows.reduce((sum, row) => sum + barAmounts(row).gross, 0),
    };
  });
  app.post("/api/bar/tabs/:id/lines", guard("orders.update"), async (req) => {
    const id = idOf(req),
      body = ref.extend({ servingId: z.uuid(), qty: barLine.shape.qty }).parse(req.body);
    return once(req, body, () => {
      tab(id, true);
      if (lines(id).length >= 1000) throw httpError(409, "Tab line limit reached");
      const lineId = uuidv7();
      const saved = db
        .prepare(
          `INSERT INTO bar_lines(id,tab_id,serving_id,name,units,qty,price,tax_name,tax_bp)
        SELECT ?,?,v.id,s.name || ' (' || v.name || ')',v.units,?,v.price,b.tax_name,b.tax_bp FROM bar_servings v
        JOIN bar_products b ON b.id=v.product_id JOIN stock_items s ON s.id=b.id WHERE v.id=? AND s.is_active=1`,
        )
        .run(lineId, id, body.qty, body.servingId);
      if (!saved.changes) throw httpError(404, "Serving unavailable");
      checkTotal(id);
      return { id: lineId };
    });
  });
  const lineParams = z.object({ id: z.uuid(), lineId: z.uuid() });
  app.patch("/api/bar/tabs/:id/lines/:lineId", guard("orders.update"), async (req) => {
    const { id, lineId } = lineParams.parse(req.params),
      body = ref.extend({ qty: barLine.shape.qty }).parse(req.body);
    return once(req, body, () => {
      tab(id, true);
      if (
        !db
          .prepare("UPDATE bar_lines SET qty=? WHERE tab_id=? AND id=? AND move_id IS NULL")
          .run(body.qty, id, lineId).changes
      )
        throw httpError(409, "Choose a draft line");
      checkTotal(id);
      return { id: lineId };
    });
  });
  app.delete("/api/bar/tabs/:id/lines/:lineId", guard("orders.update"), async (req) => {
    const { id, lineId } = lineParams.parse(req.params);
    return db
      .transaction(() => {
        tab(id, true);
        if (
          !db.prepare("DELETE FROM bar_lines WHERE id=? AND tab_id=? AND move_id IS NULL").run(lineId, id)
            .changes
        )
          throw httpError(409, "Choose a draft line");
        return { id: lineId };
      })
      .immediate();
  });
  app.post("/api/bar/tabs/:id/cancel", guard("orders.update"), async (req) => {
    const id = idOf(req),
      body = ref.parse(req.body);
    return once(req, body, () => {
      tab(id, true);
      if (lines(id).some((line) => line.move_id)) throw httpError(409, "A served tab must be settled");
      db.prepare("UPDATE bar_tabs SET state='cancelled' WHERE id=?").run(id);
      return { id };
    });
  });
  app.post("/api/bar/tabs/:id/serve", guard("kots.create"), async (req) => {
    const id = idOf(req),
      body = ref.extend({ lineIds: z.array(z.uuid()).min(1).max(1000) }).parse(req.body);
    return once(req, body, () => {
      tab(id, true);
      for (const lineId of new Set(body.lineIds)) {
        const row = db
          .prepare(
            `SELECT l.units*l.qty AS amount,s.id,s.name,s.qty,s.is_active,l.move_id FROM bar_lines l
          JOIN bar_servings v ON v.id=l.serving_id JOIN stock_items s ON s.id=v.product_id WHERE l.id=? AND l.tab_id=?`,
          )
          .get(lineId, id) as
          | {
              amount: number;
              id: string;
              name: string;
              qty: number;
              is_active: number;
              move_id: string | null;
            }
          | undefined;
        if (!row || row.move_id) throw httpError(409, "Round changed. Review draft lines.");
        if (!row.is_active || row.qty < row.amount)
          throw httpError(409, "Insufficient available stock for " + row.name);
        const move = appendStockMove(db, {
          stockItemId: row.id,
          delta: -row.amount,
          actorId: req.user.id,
          reason: "sale",
          note: "Bar tab " + id,
        });
        db.prepare("UPDATE bar_lines SET move_id=? WHERE id=?").run(move, lineId);
      }
      return { served: body.lineIds };
    });
  });
  const cashier = {
    preHandler: [app.requirePermission("bills.create"), app.requirePermission("bills.settle")],
  };
  app.post("/api/bar/tabs/:id/checkout", cashier, async (req) => {
    const id = idOf(req),
      body = BillSettle.extend({ clientRef: z.uuid(), shiftId: z.string().optional() }).parse(req.body);
    const billId = once(req, body, () => {
      const current = tab(id, true),
        drinks = readyLines(id);
      if (body.payments.some((p) => !orderSettings(db).paymentModes.includes(p.mode)))
        throw httpError(409, "Payment method disabled");
      if (body.payments.some((p) => p.mode === "cash") && !body.shiftId)
        throw httpError(400, "Choose a drawer shift for cash checkout");
      const orderId = localBarOrder(db, req.user.id, current.name);
      acceptTransfer(db, { tabId: id, orderId, lines: drinks });
      const { billId } = issueBill(db, orderId, {
        actorId: req.user.id,
        role: req.user.role,
        clientRef: uuidv7(),
        requestJson: "{}",
        discountNote: null,
        discountPaise: 0,
        gstMode: "none",
      });
      settleBill(db, billId, {
        ...body,
        clientRef: uuidv7(),
        actorId: req.user.id,
        requestJson: JSON.stringify(body),
      });
      db.prepare("UPDATE bar_tabs SET state='paid',bill_id=? WHERE id=?").run(billId, id);
      return billId;
    });
    return { bill: loadBill(db, billId) };
  });
  if (!opts.restaurantUrl || !opts.barPairingKey) return;
  const receiver = new URL("/api/bar-transfers", opts.restaurantUrl);
  if (
    receiver.protocol !== "https:" &&
    !(receiver.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(receiver.hostname))
  )
    throw new Error("Restaurant connection requires HTTPS or loopback");
  const key = opts.barPairingKey;
  async function syncTransfer(id: string, orderId: string) {
    const payload = db
      .transaction(() => {
        const current = tab(id);
        if (current.state === "paid" && current.target_order === orderId) return null;
        if (
          current.state !== "open" &&
          !(current.state === "transferring" && current.target_order === orderId)
        )
          throw httpError(409, "Tab is closed or linked elsewhere");
        const drinks = readyLines(id);
        db.prepare("UPDATE bar_tabs SET state='transferring',target_order=? WHERE id=?").run(orderId, id);
        return { tabId: id, orderId, lines: drinks };
      })
      .immediate();
    if (payload) {
      let response: Response;
      try {
        response = await fetch(receiver, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(5000),
          headers: { authorization: "Bearer " + key, "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
      } catch {
        throw httpError(503, "Restaurant unreachable. Retry the same transfer.");
      }
      if (
        response.status === 422 &&
        ((await response.json()) as { code?: string }).code === "bar_target_rejected"
      ) {
        db.prepare(
          "UPDATE bar_tabs SET state='open',target_order=NULL WHERE id=? AND state='transferring' AND target_order=?",
        ).run(id, orderId);
        throw httpError(409, "Restaurant order unavailable. Choose another order.");
      }
      if (!response.ok)
        throw httpError(503, "Restaurant did not confirm the transfer. Retry the same transfer.");
      const { billId } = z.object({ billId: z.uuid().nullable() }).parse(await response.json());
      if (billId)
        db.prepare("UPDATE bar_tabs SET state='paid',bill_id=? WHERE id=? AND target_order=?").run(
          billId,
          id,
          orderId,
        );
    }
    return { tab: tab(id) };
  }
  app.post("/api/bar/tabs/:id/transfer", cashier, async (req) =>
    syncTransfer(idOf(req), z.object({ orderId: z.uuid() }).parse(req.body).orderId),
  );
  let active: Promise<void> | undefined;
  let closing = false;
  async function reconcile() {
    const waiting = db.prepare("SELECT id,target_order FROM bar_tabs WHERE state='transferring'").all() as {
      id: string;
      target_order: string;
    }[];
    for (const row of waiting) {
      if (closing) break;
      try {
        await syncTransfer(row.id, row.target_order);
      } catch (err) {
        app.log.warn({ err, tabId: row.id }, "Bar transfer pending reconciliation");
      }
    }
  }
  const timer = setInterval(() => {
    active ??= reconcile()
      .catch((err) => app.log.warn({ err }, "Bar reconciliation failed"))
      .finally(() => {
        active = undefined;
      });
  }, 15000);
  timer.unref();
  app.addHook("preClose", async () => {
    closing = true;
    clearInterval(timer);
    await active;
  });
}

export function registerBarReceiver(app: FastifyInstance, key: string) {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  app.post(
    "/api/bar-transfers",
    {
      preHandler: async (req) => {
        if (!timingSafeEqual(digest(req.headers.authorization ?? ""), digest("Bearer " + key)))
          throw httpError(401, "Pairing key required");
      },
    },
    async (req, reply) => {
      const payload = transferSchema.parse(req.body),
        db = app.db;
      const accepted = db
        .transaction(() => {
          if (
            db
              .prepare("SELECT 1 FROM bar_rejections WHERE tab_id=? AND order_id=?")
              .get(payload.tabId, payload.orderId)
          )
            return false;
          try {
            acceptTransfer(db, payload);
          } catch (err) {
            if (
              (err as { statusCode?: number }).statusCode !== 409 ||
              db.prepare("SELECT 1 FROM bar_transfers WHERE tab_id=?").get(payload.tabId)
            )
              throw err;
            db.prepare("INSERT INTO bar_rejections VALUES(?,?)").run(payload.tabId, payload.orderId);
            return false;
          }
          return true;
        })
        .immediate();
      if (!accepted) return reply.code(422).send({ error: "Order unavailable", code: "bar_target_rejected" });
      const bill = db
        .prepare("SELECT b.id FROM bills b JOIN bill_settlements s ON s.bill_id=b.id WHERE b.order_id=?")
        .get(payload.orderId) as { id: string } | undefined;
      return { billId: bill?.id ?? null };
    },
  );
}
