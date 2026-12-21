import { groupAddonLines } from "../addon-cart";
import "../addons.css";
import { useEffect, useId, useRef, useState } from "react";
import { chargeLabel, type Bill, type BillCreditNote } from "@masalapos/domain/billing";
import { billChargesGst } from "@masalapos/domain/gst";
import { ApiError, apiFetch, authHeaders, session } from "../api";
import { PAY_MODES, REFUND_REASONS, clampRefundQty, creditPreviewBody, creditReason, defaultRefundRows, packagingTickbox, previewPending, refundRowsError, refundableQty, type PayMode } from "../credit-note-form";
import { printerField as printerRequestField } from "../device-settings";
import { paiseToRupees, rupeesToPaise } from "../money";
import type { Order, OrderItem, PrintJobInfo } from "../types";
import { uuid } from "../uuid";
import { WorkspaceDialog } from "../WorkspaceDialog";

const money = (value: number) => `₹${paiseToRupees(value)}`;
const PIN_INCORRECT = "Admin PIN is incorrect";
type Printer = { id: string; name: string };
type Refundable = Record<PayMode, number> & { total: number };
interface Preview {
  lines: Array<{ orderItemId: string; name: string; qty: number; totalPaise: number }>;
  taxes: Array<{ gstRate: number; taxablePaise: number; cgstPaise: number; sgstPaise: number }>;
  totals: { alcoholTaxPaise?: number; taxablePaise: number; cgstPaise: number; sgstPaise: number; roundingPaise: number; totalPaise: number };
  /** Service and packaging charges credited back, one line each. */
  charges?: Array<{ kind: string; label: string; percentBp?: number; totalPaise: number }>;
  refundable: Refundable;
  /** For a refund: the items' packaging that "Refund packaging" gives back; 0 when there is none. */
  packagingPaise?: number;
}
interface IssuedCredit { bill: Bill; creditNote: BillCreditNote; order: Order }
type RefundDraft = { id: string; mode: PayMode; amount: string };

const modeLabel = (mode: string) => mode.toUpperCase();

/** Print or view the slip of one credit note. `selectable` lets the cashier pick the printer; otherwise `printerId` is used as is. */
export function CreditNoteActions({ note, printers, printerId, devicePrinterId, selectable = false, printLabel = "Print credit note" }: {
  note: Pick<BillCreditNote, "id" | "creditNoteRef">; printers: Printer[]; printerId: string;
  /** This device's own bill printer: the main PC uses it when the print request names none. */
  devicePrinterId: string | null; selectable?: boolean; printLabel?: string;
}) {
  const [chosen, setChosen] = useState(() => printers.some((p) => p.id === printerId) ? printerId : "");
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [html, setHtml] = useState("");
  const [frameReady, setFrameReady] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
  const printerField = useId();
  const target = selectable ? chosen : printers.some((p) => p.id === printerId) ? printerId : "";

  async function run(action: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError(""); setMessage("");
    try { await action(); }
    catch (e) { setError(e instanceof Error ? e.message : "Request failed"); }
    finally { lock.current = false; setBusy(false); }
  }
  const print = () => run(async () => {
    const result = await apiFetch<{ job: PrintJobInfo }>(`/api/credit-notes/${note.id}/print`, { method: "POST", body: JSON.stringify(printerRequestField(target, devicePrinterId)) });
    setMessage(`${note.creditNoteRef} queued for printing${result.job.printerName ? ` on ${result.job.printerName}` : ""}.`);
  });
  const view = () => run(async () => {
    const response = await fetch(`/api/credit-notes/${note.id}/receipt`, { headers: authHeaders() });
    if (response.status === 401) session.clear();
    if (!response.ok) throw new ApiError(response.status, "Could not load the credit note");
    setFrameReady(false); setHtml(await response.text());
  });
  return <div className="credit-note-actions">
    <div className="credit-note-buttons">
      {selectable && printers.length > 0 && <label htmlFor={printerField}>Printer <select id={printerField} value={chosen} disabled={busy} onChange={(e) => setChosen(e.target.value)}>
        <option value="">Choose a printer</option>{printers.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select></label>}
      {target && <button type="button" className={selectable ? "primary" : ""} disabled={busy} aria-label={`${printLabel} ${note.creditNoteRef}`} onClick={() => void print()}>{printLabel}</button>}
      <button type="button" disabled={busy} aria-label={`View ${note.creditNoteRef}`} onClick={() => void view()}>View</button>
      {html && <button type="button" disabled={!frameReady} onClick={() => frame.current?.contentWindow?.print()}>Print / save PDF</button>}
      {html && <button type="button" onClick={() => setHtml("")}>Hide</button>}
    </div>
    {error && <p className="billing-error" role="alert">{error}</p>}
    {message && <p className="billing-message" role="status">{message}</p>}
    {html && <iframe className="billing-receipt-frame" ref={frame} title={`Credit note ${note.creditNoteRef}`} sandbox="allow-same-origin allow-modals" srcDoc={html} onLoad={() => setFrameReady(true)} />}
  </div>;
}

/** Credit notes of a bill, newest last: number, date, kind, amount, reason, who requested and approved, and a reprint. */
export function CreditNoteList({ notes, printers, printerId, devicePrinterId }: { notes: BillCreditNote[]; printers: Printer[]; printerId: string; devicePrinterId: string | null }) {
  if (!notes.length) return null;
  return <section className="credit-note-list" aria-label="Credit notes">
    <h3>Credit notes</h3>
    <ul>{notes.map((note) => <li key={note.id}>
      <div className="credit-note-head"><strong>{note.creditNoteRef}</strong><span>{new Date(note.createdAt).toLocaleString()}</span><span className="credit-note-kind">{note.kind === "void" ? "Void" : "Refund"}</span><strong className="pos-money">{money(note.totalPaise)}</strong></div>
      <p>Reason: {note.reason}</p>
      <p className="muted">Requested by {note.requestedByName} · Approved by {note.approvedByName}{note.refunds.length > 0 && ` · Refunded ${note.refunds.map((r) => `${modeLabel(r.mode)} ${money(r.amountPaise)}`).join(" + ")}`}</p>
      <CreditNoteActions note={note} printers={printers} printerId={printerId} devicePrinterId={devicePrinterId} printLabel="Reprint" />
    </li>)}</ul>
  </section>;
}

/** The items of an issued bill with how many were billed and refunded. */
export function BillItemLines({ items, refundedQty, showRefunded }: { items: OrderItem[]; refundedQty: Record<string, number>; showRefunded: boolean }) {
  // A combo is billed and refunded as one line; the items in it are not lines of their own.
  const billed = groupAddonLines(items.filter((item) => item.status !== "cancelled" && !item.parentItemId));
  if (!billed.length) return null;
  return <section className="bill-item-lines" aria-label="Billed items">
    <h3>Items</h3>
    <ul>{billed.map((item) => <li key={item.id} className={item.addonOfItemId ? "addon-line" : ""}><span>{item.addonOfItemId ? "+ " : ""}{item.name}</span><span className="pos-money">{money(item.qty * item.pricePaise)}</span><span className="muted">{item.qty} billed{showRefunded ? ` · ${refundedQty[item.id] ?? 0} refunded` : ""}</span></li>)}</ul>
  </section>;
}

export function CreditNoteDialog({ kind, bill, items, role, printers, printerId, devicePrinterId, onClose, onIssued, onStale }: {
  kind: "void" | "refund" | null;
  bill: Bill;
  items: OrderItem[];
  role: "admin" | "cashier" | "waiter" | "kitchen";
  printers: Printer[];
  printerId: string;
  devicePrinterId: string | null;
  onClose: () => void;
  onIssued: (result: IssuedCredit) => void;
  /** The server says the bill changed: reload it. */
  onStale: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const title = `${kind === "refund" ? "Refund items" : "Void bill"} · Bill ${bill.invoiceNo}`;
  return <WorkspaceDialog open={kind !== null} title={title} className="credit-note-dialog" busy={busy} onClose={onClose}>
    {kind && <CreditBody kind={kind} bill={bill} items={items} role={role} printers={printers} printerId={printerId} devicePrinterId={devicePrinterId} onBusyChange={setBusy} onClose={onClose} onIssued={onIssued} onStale={onStale} />}
  </WorkspaceDialog>;
}

function CreditBody({ kind, bill, items, role, printers, printerId, devicePrinterId, onBusyChange, onClose, onIssued, onStale }: {
  kind: "void" | "refund"; bill: Bill; items: OrderItem[]; role: "admin" | "cashier" | "waiter" | "kitchen"; printers: Printer[]; printerId: string; devicePrinterId: string | null;
  onBusyChange: (busy: boolean) => void; onClose: () => void; onIssued: (result: IssuedCredit) => void; onStale: () => void;
}) {
  const billable = groupAddonLines(items.filter((item) => item.status !== "cancelled" && !item.parentItemId));
  const unpaid = bill.status === "unpaid";
  const [qty, setQty] = useState<Record<string, number>>({});
  const [pick, setPick] = useState("");
  const [detail, setDetail] = useState("");
  const [pin, setPin] = useState("");
  const [preview, setPreview] = useState<(Preview & { key: string }) | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [previewError, setPreviewError] = useState("");
  const [tick, setTick] = useState(0);
  const [refundPackaging, setRefundPackaging] = useState(true);
  // The packaging on offer for these lines; it does not depend on the tickbox, so ticking keeps the box in place.
  const [packagingOffer, setPackagingOffer] = useState<{ linesKey: string; paise: number } | null>(null);
  // The lines the last preview finished for, with or without an error.
  const [settledLinesKey, setSettledLinesKey] = useState<string | null>(null);
  const [rows, setRows] = useState<RefundDraft[]>([]);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const attempt = useRef<{ clientRef: string; fingerprint: string } | null>(null);
  const [error, setError] = useState("");
  const [result, setResult] = useState<IssuedCredit | null>(null);
  const ids = { reason: useId(), pin: useId() };

  const lines = billable.map((item) => ({ orderItemId: item.id, qty: qty[item.id] ?? 0 })).filter((line) => line.qty > 0);
  const linesKey = JSON.stringify(lines);
  const needsItems = kind === "refund";
  const key = JSON.stringify({ lines, refundPackaging });
  const tickbox = packagingTickbox(packagingOffer, linesKey, previewPending(lines.length, linesKey, settledLinesKey));

  useEffect(() => {
    if (result) return;
    setPreview(null); setPreviewError("");
    if (needsItems && !lines.length) { setLoadingPreview(false); return; }
    let active = true;
    setLoadingPreview(true);
    apiFetch<{ preview: Preview }>(`/api/bills/${bill.id}/credit-preview`, { method: "POST", body: JSON.stringify(creditPreviewBody(kind, lines, refundPackaging)) })
      .then((r) => { if (active) { setPreview({ ...r.preview, key }); setPackagingOffer({ linesKey, paise: r.preview.packagingPaise ?? 0 }); } })
      .catch((e: unknown) => { if (active) setPreviewError(e instanceof Error ? e.message : "Could not work out the credit"); })
      .finally(() => { if (active) { setLoadingPreview(false); setSettledLinesKey(linesKey); } });
    return () => { active = false; };
  }, [kind, key, tick, bill.id, result]);

  // A paid void gives back all the money still held; a refund gives back the credit note total; an unpaid void refunds nothing.
  const refundTotal = !preview || unpaid ? 0 : kind === "void" ? preview.refundable.total : preview.totals.totalPaise;
  useEffect(() => {
    if (!preview) { setRows([]); return; }
    setRows(defaultRefundRows(bill.payments, preview.refundable, refundTotal).map((row) => ({ id: uuid(), mode: row.mode, amount: paiseToRupees(row.amountPaise) })));
  }, [preview]);

  const parsed = rows.map((row) => ({ ...row, amountPaise: rupeesToPaise(row.amount) }));
  const rowsError = !preview || unpaid ? null
    : parsed.some((row) => row.amountPaise === null) ? "Enter a valid refund amount"
    : refundRowsError(parsed.filter((row) => row.amountPaise).map((row) => ({ mode: row.mode, amountPaise: row.amountPaise! })), refundTotal, preview.refundable);
  const reason = creditReason(pick, detail);
  // Anyone but an admin needs an admin's PIN to void or refund, even with the permission.
  const needsPin = role !== "admin";
  const pinValid = !needsPin || /^\d{4,6}$/.test(pin);
  const ready = !!preview && preview.key === key && !loadingPreview && !rowsError && reason.length > 0 && reason.length <= 200 && pinValid && (!needsItems || lines.length > 0);
  const confirmLabel = busy ? "Saving…" : kind === "void" ? "Void bill" : preview ? `Refund ${money(preview.totals.totalPaise)} as credit note` : "Refund as credit note";

  function changeBusy(value: boolean) { setBusy(value); onBusyChange(value); }
  async function submit() {
    if (lock.current || !ready || !preview) return;
    const refunds = unpaid ? [] : parsed.filter((row) => row.amountPaise).map((row) => ({ mode: row.mode, amountPaise: row.amountPaise! }));
    const request = { reason, refunds, ...(needsItems ? { lines, refundPackaging } : {}) };
    // A retry of the same request replays; a changed request needs its own reference.
    const fingerprint = JSON.stringify({ kind, ...request });
    if (attempt.current?.fingerprint !== fingerprint) attempt.current = { clientRef: uuid(), fingerprint };
    lock.current = true; changeBusy(true); setError("");
    try {
      const issued = await apiFetch<{ bill: Bill; creditNote: BillCreditNote; order: Order }>(`/api/bills/${bill.id}/${kind}`, {
        method: "POST", body: JSON.stringify({ clientRef: attempt.current.clientRef, ...request, ...(needsPin ? { approverPin: pin } : {}) }),
      }, { keepSessionOnMessage: PIN_INCORRECT });
      setResult(issued); setPin("");
      onIssued(issued);
    } catch (e) {
      const status = e instanceof ApiError ? e.status : 0;
      const message = e instanceof Error ? e.message : "Request failed";
      if (status === 401) setPin("");
      // A conflict, or no answer at all (network error or timeout: the credit note may have been saved anyway), reloads the
      // bill and the preview so a saved credit note shows before anyone edits and resubmits under a new reference.
      if (status === 409 || status === 0) { setTick((n) => n + 1); onStale(); }
      setError(status === 429 ? "Too many wrong PINs — wait a moment and try again."
        : status === 0 ? "No answer from the server. The bill was reloaded — check its credit notes before trying again." : message);
    } finally { lock.current = false; changeBusy(false); }
  }

  function setRow(id: string, patch: Partial<RefundDraft>) { setRows((all) => all.map((row) => row.id === id ? { ...row, ...patch } : row)); }
  function addRow() {
    if (!preview) return;
    const mode = PAY_MODES.find((m) => preview.refundable[m] > 0 && !rows.some((row) => row.mode === m)) ?? PAY_MODES.find((m) => preview.refundable[m] > 0);
    if (!mode) return;
    const entered = parsed.reduce((sum, row) => sum + (row.amountPaise ?? 0), 0);
    setRows((all) => [...all, { id: uuid(), mode, amount: paiseToRupees(Math.max(0, refundTotal - entered)) }]);
  }

  if (result) {
    const note = result.creditNote;
    return <div className="credit-note-result">
      <p className="billing-message" role="status">Credit note {note.creditNoteRef} issued for {money(note.totalPaise)}.{note.refunds.length > 0 && ` Refunded ${note.refunds.map((r) => `${modeLabel(r.mode)} ${money(r.amountPaise)}`).join(" + ")}.`}</p>
      <CreditNoteActions note={note} printers={printers} printerId={printerId} devicePrinterId={devicePrinterId} selectable />
      <div className="credit-note-footer"><button type="button" className="primary" onClick={onClose}>Done</button></div>
    </div>;
  }

  return <form className="credit-note-form" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
    {error && <p className="billing-error" role="alert">{error}</p>}
    {kind === "void" && unpaid && <p>This cancels the bill and frees the table</p>}
    {kind === "void" && !unpaid && <p>This voids the whole bill and refunds the money still held. Items already refunded are not refunded again.</p>}

    {needsItems && <fieldset disabled={busy}><legend>Items to refund</legend>
      <ul className="credit-note-items">{billable.map((item) => {
        const refunded = bill.refundedQty[item.id] ?? 0;
        const left = refundableQty(item.qty, refunded);
        const value = qty[item.id] ?? 0;
        const set = (next: number) => setQty((all) => ({ ...all, [item.id]: clampRefundQty(next, item.qty, refunded) }));
        return <li key={item.id} className={item.addonOfItemId ? "addon-line" : ""}>
          <div><strong>{item.addonOfItemId ? "+ " : ""}{item.name}</strong><span className="muted"> {item.qty} billed · {refunded} refunded{left === 0 ? " · nothing left to refund" : ""}</span></div>
          <div className="credit-note-stepper">
            <button type="button" aria-label={`Fewer ${item.name}`} disabled={value <= 0} onClick={() => set(value - 1)}>−</button>
            <input type="number" inputMode="numeric" min={0} max={left} step={1} aria-label={`Quantity to refund of ${item.name}`} value={value} disabled={left === 0} onChange={(e) => set(Number(e.target.value))} />
            <button type="button" aria-label={`More ${item.name}`} disabled={value >= left} onClick={() => set(value + 1)}>+</button>
            <button type="button" aria-label={`All remaining ${item.name}`} disabled={left === 0 || value === left} onClick={() => set(left)}>All remaining</button>
          </div>
        </li>;
      })}</ul>
    </fieldset>}

    <fieldset disabled={busy}><legend>Reason</legend>
      <div className="credit-note-reasons" role="group" aria-label="Quick reasons">{REFUND_REASONS.map((r) => <button type="button" key={r} aria-pressed={pick === r} onClick={() => setPick(r)}>{r}</button>)}</div>
      <label htmlFor={ids.reason}>{pick && pick !== "Other" ? "Details (optional)" : "Reason (required)"}
        <input id={ids.reason} maxLength={180} value={detail} onChange={(e) => setDetail(e.target.value)} />
      </label>
    </fieldset>

    <section className="credit-note-preview" aria-label="Credit preview" aria-live="polite">
      <h3>Credit note</h3>
      {needsItems && tickbox && <label className="credit-note-packaging">
        <input type="checkbox" checked={refundPackaging} disabled={busy} onChange={(e) => setRefundPackaging(e.target.checked)} />
        <span>Refund packaging{tickbox.amountPaise !== null && ` (${money(tickbox.amountPaise)})`}</span>
      </label>}
      {loadingPreview && <p role="status">Working out the credit…</p>}
      {previewError && <p className="billing-error" role="alert">{previewError}</p>}
      {preview && preview.key === key && <>
        <ul>{preview.lines.map((line) => <li key={line.orderItemId} className={items.find((item) => item.id === line.orderItemId)?.addonOfItemId ? "addon-line" : ""}><span>{items.find((item) => item.id === line.orderItemId)?.addonOfItemId ? "+ " : ""}{line.qty} × {line.name}</span><span className="pos-money">{money(line.totalPaise)}</span></li>)}{(preview.charges ?? []).map((c) => <li key={c.kind}><span>{chargeLabel(c)}</span><span className="pos-money">{money(c.totalPaise)}</span></li>)}</ul>
        <dl className="pos-totals">
          {!billChargesGst(bill.receipt) ? <><dt>Item value</dt><dd>{money(preview.totals.taxablePaise)}</dd></> : <>
            <dt>Taxable value</dt><dd>{money(preview.totals.taxablePaise)}</dd>
            <dt>CGST</dt><dd>{money(preview.totals.cgstPaise)}</dd>
            <dt>SGST</dt><dd>{money(preview.totals.sgstPaise)}</dd>
          </>}
          {preview.totals.alcoholTaxPaise !== undefined && <><dt>Alcohol tax</dt><dd>{money(preview.totals.alcoholTaxPaise)}</dd></>}
          <dt>Round off</dt><dd>{money(preview.totals.roundingPaise)}</dd>
          <dt>Credit total</dt><dd><strong>{money(preview.totals.totalPaise)}</strong></dd>
        </dl>
      </>}
    </section>

    {preview && !unpaid && refundTotal > 0 && <fieldset disabled={busy} className="credit-note-refunds"><legend>Refund to guest</legend>
      {rows.map((row, index) => <div key={row.id} className="credit-note-refund-row">
        <label>Method {index + 1}<select value={row.mode} onChange={(e) => setRow(row.id, { mode: e.target.value as PayMode })}>{PAY_MODES.map((m) => <option key={m} value={m}>{modeLabel(m)} (up to {money(preview.refundable[m])})</option>)}</select></label>
        <label>Amount {index + 1} (₹)<input type="number" min="0.01" step="0.01" value={row.amount} onChange={(e) => setRow(row.id, { amount: e.target.value })} /></label>
        <button type="button" aria-label={`Remove refund method ${index + 1}`} onClick={() => setRows((all) => all.filter((r) => r.id !== row.id))}>Remove</button>
      </div>)}
      <button type="button" disabled={rows.length >= PAY_MODES.length} onClick={addRow}>Add refund method</button>
      <p className="billing-remaining">To refund: {money(refundTotal)}</p>
      {rowsError && <p className="billing-error" role="alert">{rowsError}</p>}
    </fieldset>}

    {needsPin && <fieldset disabled={busy}><legend>Admin approval</legend>
      <label htmlFor={ids.pin}>Admin PIN<input id={ids.pin} type="password" inputMode="numeric" autoComplete="off" maxLength={6} value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))} /></label>
      <p className="muted">An admin must approve this {kind === "void" ? "void" : "refund"}.</p>
    </fieldset>}

    <div className="credit-note-footer">
      <button type="button" disabled={busy} onClick={onClose}>Cancel</button>
      <button type="submit" className="primary" disabled={!ready || busy}>{confirmLabel}</button>
    </div>
  </form>;
}
