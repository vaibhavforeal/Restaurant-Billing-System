import { CashDrawer, cashShiftForPayment, currentCashShift } from "./CashDrawer";
import { WorkspaceDialog } from "../WorkspaceDialog";
import { Fragment, useEffect, useId, useImperativeHandle, useRef, useState, type Ref } from "react";
import { BILLING_CANCELLED, holdPrompt } from "../hold-order";
import { createPortal } from "react-dom";
import { chargeLabel, type Bill, type BillCreateInput, type BillTotals } from "@masalapos/domain/billing";
import { ApiError, apiFetch, authHeaders, session } from "../api";
import { billStatusLabel, itemsLeftToRefund } from "../credit-note-form";
import { paiseToRupees, rupeesToPaise } from "../money";
import type { Order, PrintJobInfo } from "../types";
import { uuid } from "../uuid";
import { connectWs } from "../ws";
import { discardRequest, enqueueRequest, outcomeOrSaved, queuedRequests, retryPayment } from "../retry-queue";
import { isUnreachable } from "../offline-cache";
import { SegmentedControl } from "../PosControls";
import { useIntegrations } from "../integrations";
import { UpiQrPreview } from "./UpiQrPreview";
import { BillItemLines, CreditNoteDialog, CreditNoteList } from "./CreditNoteDialog";
import { useShortcutLabels } from "../pos-shortcuts";
import { allowedPayment, preferredPayment, rememberPayment } from "../device-preferences";
import { printerField, shownPrinter, useDeviceSettings } from "../device-settings";
import { useOrderSettings } from "../order-settings";
import { billPaymentLabel, billTaxRates, gstNote, type BillGst, useZomatoStatus, ZOMATO_PILL, zomatoCardAction } from "../zomato-desk";
import "../billing-panel.css";
import "../zomato.css";
import { useCan } from "../permissions";
import { gstinProblem } from "@masalapos/domain/gstin";
import { billChargesGst } from "@masalapos/domain/gst";
import { GST_STATES } from "@masalapos/domain/restaurant-profile";
import { Icon } from "../Icon";
import { showServiceChargeBox } from "../charges-form";

const money = (value: number) => `₹${paiseToRupees(value)}`;
type Preview = BillTotals & { previewKey: string; receipt: Bill["receipt"]; maxRedeemPoints?: number };
const paymentModes = [{ value: "cash", label: "Cash" }, { value: "card", label: "Card" }, { value: "upi", label: "UPI" }] as const;

type PaymentDraft = { id: string; mode: "cash" | "upi" | "card"; amount: string; refNote: string };

export function BillSummary({ value, compact = false, gst }: { value: BillTotals & { receipt?: Bill["receipt"] }; compact?: boolean; gst?: BillGst | undefined }) {
  const rates = billTaxRates(value, gst);
  // Nothing GST-related is shown for a bill issued without GST or one whose GST Zomato pays.
  const alcoholOnly = !!value.receipt?.alcohol && value.receipt.items.every(i => i.alcohol);
  const noGst = alcoholOnly || (gst !== undefined && !billChargesGst(gst));
  // With GST added on the bill, CGST and SGST are lines of the sum rather than a note of what the total contains.
  const added = !noGst && gst?.gstMode === "exclusive";
  const includedPaise = value.cgstPaise + value.sgstPaise;
  const breakdown = <>
    {value.alcohol && <p>Alcohol base {money(value.alcohol.taxablePaise)} · Alcohol tax {money(value.alcohol.taxPaise)}</p>}
    {gst && !alcoholOnly && <p>{gstNote(gst)}</p>}
    {!noGst && <div style={{ overflowX: "auto" }}><table style={{ width: "100%", textAlign: "right", borderSpacing: "8px" }}>
      <thead><tr><th scope="col">GST rate</th><th scope="col">Taxable</th><th scope="col">CGST</th><th scope="col">SGST</th></tr></thead>
      <tbody>{rates.map((t) => <tr key={t.gstRate}><td>{t.gstRate}%</td><td>{money(t.taxablePaise)}</td><td>{money(t.cgstPaise)} ({t.gstRate / 2}%)</td><td>{money(t.sgstPaise)} ({t.gstRate / 2}%)</td></tr>)}</tbody>
    </table></div>}
  </>;
  const offers = value.receipt?.offers ?? [];
  const otherDiscount = value.discountPaise - offers.reduce((sum, offer) => sum + offer.discountPaise, 0);
  const alcohol = value.alcohol ?? value.receipt?.alcohol;
  const amounts = <dl className="pos-totals">
    {alcohol && <><dt>{value.receipt?.barTaxes?.length ? "Other items" : "Restaurant items"}</dt><dd>{money(value.subtotalPaise - alcohol.subtotalPaise)}</dd>
      <dt>Alcohol</dt><dd>{money(alcohol.subtotalPaise)}</dd></>}
    <dt>Subtotal</dt><dd>{money(value.subtotalPaise)}</dd>
    {offers.map((offer, index) => <Fragment key={index}><dt>{offer.name}</dt><dd>−{money(offer.discountPaise)}</dd></Fragment>)}
    {(!offers.length || otherDiscount > 0) && <><dt>Discount</dt><dd>{money(otherDiscount)}</dd></>}
    {(value.charges ?? []).map((c) => <Fragment key={c.kind}><dt>{chargeLabel(c)}</dt><dd>{money(c.amountPaise)}</dd></Fragment>)}{added && <><dt>CGST</dt><dd>{money(value.cgstPaise)}</dd><dt>SGST</dt><dd>{money(value.sgstPaise)}</dd></>}{alcohol && (alcohol.bands ?? [alcohol]).map(band =>
      <Fragment key={band.rateBp}><dt>Alcohol tax {band.rateBp! / 100}% {alcohol.mode === "included" ? "(included)" : "(added)"}</dt>
      <dd>{money(band.taxPaise)}</dd></Fragment>)}
    {value.receipt?.barTaxes?.map(tax => <Fragment key={tax.lineId}><dt>{tax.name} {tax.rateBp / 100}%</dt><dd>{money(tax.amountPaise)}</dd></Fragment>)}
    <dt>Round off</dt><dd>{money(value.roundingPaise)}</dd></dl>;
  const payable = <p className="payable"><span>Payable:</span><strong>{money(value.totalPaise)}</strong></p>;
  const includes = !noGst && !added && includedPaise > 0 && <p className="bill-includes-gst">Includes GST <strong>{money(includedPaise)}</strong></p>;
  return <div className={`bill-summary${compact ? " bill-summary-compact" : ""}`}>
    {compact ? <>{amounts}{payable}{includes}<details className="bill-tax-details"><summary>Tax details</summary>{breakdown}</details></> : <>{amounts}{payable}{includes}{breakdown}</>}
  </div>;
}

const WHEN_BACK = "it reaches the hub when the connection returns";

export function BillingPanel({ order, hasDraft, onChanged, onPrepare, heldCount = 0, onFireHeld, disabled = false, onBusyChange, onGoToTables, onClosed, role, checkoutRef, checkoutLabel, summaryFooter = false, onTotalChange }: { order: Order; hasDraft: boolean; onChanged: () => Promise<void>; onPrepare?: (() => Promise<void>) | undefined; /** Dishes held back from the kitchen; billing asks to fire them first. */ heldCount?: number; onFireHeld?: (() => Promise<void>) | undefined; disabled?: boolean; onBusyChange?: (busy: boolean) => void; onGoToTables?: (() => void) | undefined; /** A Zomato order was picked up and closed: the screen should go back. */ onClosed?: (() => void) | undefined; /** Whether an admin PIN is needed to approve a void, refund or large discount. */ role?: "admin" | "cashier" | "waiter" | "kitchen" | undefined; checkoutRef?: Ref<() => void>; checkoutLabel?: string | undefined; summaryFooter?: boolean; onTotalChange?: (total: number | null) => void }) {
  const { shortcut, shortcutProps } = useShortcutLabels();
  const checkoutQueueIds = useRef<string[]>([]);
  const [bill, setBill] = useState<Bill | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [discount, setDiscount] = useState("0");
  const [reason, setReason] = useState("");
  const [approverPin, setApproverPin] = useState("");
  const [redeem, setRedeem] = useState("");
  // A GST invoice to a registered business: its GSTIN, legal name and address print on the bill (B2B in GSTR-1).
  const [business, setBusiness] = useState(false);
  const [buyerGstin, setBuyerGstin] = useState("");
  const [buyerName, setBuyerName] = useState("");
  const [buyerAddress, setBuyerAddress] = useState("");
  // The restaurant's service charge is on by default for dine-in; the cashier can take it off one bill.
  const [serviceCharge, setServiceCharge] = useState(true);
  // Set once a preview of this order carried a service charge, so the box stays when a new preview is pending.
  const [serviceDue, setServiceDue] = useState(false);
  useEffect(() => { setBusiness(false); setBuyerGstin(""); setBuyerName(""); setBuyerAddress(""); setServiceCharge(true); setServiceDue(false); }, [order.id]);
  const can = useCan();
  const crm = useIntegrations().isEnabled("crm");
  // The most points the last preview allowed on this bill; kept while the cashier edits the amount.
  const [redeemCap, setRedeemCap] = useState<number | null>(null);
  useEffect(() => setRedeemCap(null), [order.customer?.id]);
  const [printers, setPrinters] = useState<Array<{ id: string; name: string }>>([]);
  // Null until the list has loaded, so a counter that is offline does not take its printer for a switched-off one.
  const [activePrinters, setActivePrinters] = useState<Array<{ id: string; name: string }> | null>(null);
  // This device's bill printer and starting payment method come from the main PC. The cashier may pick another printer
  // for the bill in hand; the next order starts on the device's printer again.
  const device = useDeviceSettings();
  const devicePrinterId = device.settings.billPrinterId;
  const [printerChoice, setPrinterChoice] = useState<string | undefined>(undefined);
  useEffect(() => setPrinterChoice(undefined), [order.id]);
  const printerId = shownPrinter(printerChoice, devicePrinterId, activePrinters);
  const paymentStart = useRef(device.settings.paymentStart);
  paymentStart.current = device.settings.paymentStart;
  const [payments, setPayments] = useState<PaymentDraft[]>([]);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const [openingCash, setOpeningCash] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [html, setHtml] = useState("");
  const [showQr, setShowQr] = useState(false);
  const [frameReady, setFrameReady] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
  const createRequest = useRef<BillCreateInput | null>(null);
  const settlement = useRef<{ clientRef: string; fingerprint: string } | null>(null);
  const billRevision = useRef(0);
  const [job, setJob] = useState<PrintJobInfo | null>(null);
  const [creditKind, setCreditKind] = useState<"void" | "refund" | null>(null);
  const { paymentModes: takenModes } = useOrderSettings();
  const taken = useRef(takenModes);
  taken.current = takenModes;
  const modeOptions = paymentModes.filter((option) => takenModes.includes(option.value));
  const startMode = () => allowedPayment(preferredPayment(paymentStart.current), taken.current);
  const [quickMode, setQuickMode] = useState<PaymentDraft["mode"]>(startMode);
  // The device's starting method can reach this panel after it opened, or change while it is open. It applies until the
  // cashier picks a method for this order.
  const modeChosen = useRef(false);
  useEffect(() => { modeChosen.current = false; }, [order.id]);
  useEffect(() => { if (!modeChosen.current) setQuickMode(startMode()); }, [device.settings.paymentStart]);
  // A method switched off in Settings while this bill is open moves to one the counter still takes.
  useEffect(() => {
    setQuickMode((mode) => allowedPayment(mode, takenModes));
    setPayments((rows) => rows.map((row) => takenModes.includes(row.mode) || takenModes.length === 0 ? row : { ...row, mode: takenModes[0]! }));
  }, [takenModes]);
  const [cashReceived, setCashReceived] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const dialogTitle = useRef<HTMLHeadingElement>(null);
  const options = useRef<HTMLDetailsElement>(null);
  const dialogTitleId = useId();
  const [quickSettlement, setQuickSettlement] = useState(false);
  const quick = !!onPrepare || quickSettlement;
  useEffect(() => { onTotalChange?.(bill?.totalPaise ?? preview?.totalPaise ?? null); }, [bill?.totalPaise, preview?.totalPaise, onTotalChange]);
  const zomatoStatus = useZomatoStatus();
  const zomatoLock = useRef(false);
  const blocked = busy || disabled;
  const itemsKey = JSON.stringify(order.items);

  function openDialog(showOptions = false) {
    if (showOptions && options.current) options.current.open = true;
    if (dialog.current && !dialog.current.open) {
      dialog.current.showModal();
      dialogTitle.current?.focus();
    }
  }
  function closeDialog() {
    if (!lock.current && !disabled) dialog.current?.close();
  }
  function goToTables() {
    if (lock.current || disabled || bill?.status !== "paid" || order.type !== "dine_in" || !onGoToTables) return;
    dialog.current?.close();
    onGoToTables();
  }
  useEffect(() => { if (error) openDialog(); }, [error]);

  function acceptBill(value: Bill | null) {
    billRevision.current++;
    setBill(value);
    if (value && value.status === "unpaid") setPayments((p) => p.length ? p : value.totalPaise ? [{ id: uuid(), mode: startMode(), amount: paiseToRupees(value.totalPaise), refNote: "" }] : []);
  }
  useEffect(() => {
    let active = true;
    const revision = billRevision.current;
    Promise.all([
      apiFetch<{ bill: Bill | null }>(`/api/orders/${order.id}/bill`),
      apiFetch<{ printers: Array<{ id: string; name: string }> }>("/api/billing-printers"),
    ]).then(([b, p]) => {
      if (!active) return;
      if (revision === billRevision.current) acceptBill(b.bill);
      setPrinters(p.printers);
      setActivePrinters(p.printers);
    }).catch((e: unknown) => {
      // Offline (or an order the hub has not received yet) there is simply no bill to show.
      if (!active || isUnreachable(e) || (e instanceof ApiError && e.status === 404)) return;
      setError(e instanceof Error ? e.message : "Failed to load billing");
    });
    return () => { active = false; };
  }, [order.id, order.status]);
  useEffect(() => { setPreview(null); createRequest.current = null; }, [itemsKey, hasDraft, discount, reason, approverPin, redeem, order.customer?.id, business, buyerGstin, buyerName, buyerAddress, serviceCharge]);
  useEffect(() => { setHtml(""); setFrameReady(false); }, [bill?.id, bill?.status]);
  useEffect(() => { setShowQr(false); }, [bill?.id, bill?.status]);
  useEffect(() => {
    if (!bill || !job || (job.status !== "queued" && job.status !== "printing")) return;
    let active = true;
    const refresh = () => {
      apiFetch<{ jobs: PrintJobInfo[] }>(`/api/bills/${bill.id}/print-jobs`).then((r) => {
        const current = r.jobs.find((j) => j.id === job.id);
        if (active && current) setJob(current);
      }).catch(() => { /* reconnect or next poll will recover */ });
    };
    refresh(); const timer = setInterval(refresh, 1500);
    return () => { active = false; clearInterval(timer); };
  }, [bill?.id, job?.id, job?.status]);
  useEffect(() => connectWs({
    onEvent: (event, data) => {
      if (event === "print.job") {
        const next = (data as { job: PrintJobInfo }).job;
        setJob((prev) => prev?.id === next.id ? next : prev);
      }
    }, onStatus: () => {}, onAuthFail: () => session.clear(),
  }), []);

  async function run(action: () => Promise<void>) {
    if (lock.current || disabled) return;
    openDialog();
    lock.current = true; setBusy(true); onBusyChange?.(true); setError(""); setMessage("");
    try { await action(); }
    catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
      // Resolve an ambiguous response from the persisted bill before another attempt.
      try { acceptBill((await apiFetch<{ bill: Bill | null }>(`/api/orders/${order.id}/bill`)).bill); } catch { /* retain the retryable request */ }
      try { await onChanged(); } catch { /* preserve the last confirmed view until reconnect */ }
      if (e instanceof Error && e.message.includes("review a fresh bill preview")) {
        // These writes were refused by the hub. Clear this checkout from the queue before repricing.
        for (const id of checkoutQueueIds.current) discardRequest(id);
        checkoutQueueIds.current = [];
        createRequest.current = null;
        setPreview(null);
        try { await getPreview(false); } catch (refreshError) { setError(refreshError instanceof Error ? refreshError.message : "Refresh the bill preview"); }
      }
    } finally { lock.current = false; setBusy(false); onBusyChange?.(false); }
  }
  async function getPreview(prepare = true) {
    const discountPaise = rupeesToPaise(discount);
    if (discountPaise === null) throw new Error("Enter a valid discount amount");
    if (discountPaise > 0 && !reason.trim()) throw new Error("Enter a discount reason");
    if (prepare && onPrepare) {
      setMessage("Saving your takeaway and sending kitchen items…");
      await onPrepare();
    } else if (prepare && heldCount > 0 && onFireHeld) {
      if (!window.confirm(holdPrompt(heldCount))) throw new Error(BILLING_CANCELLED);
      setMessage("Sending held dishes to the kitchen…");
      await onFireHeld();
    }
    const pin = discountPaise > 0 ? approverPin.trim() : "";
    const redeemPoints = redeem.trim() ? Number(redeem) : 0;
    if (!Number.isInteger(redeemPoints) || redeemPoints < 0) throw new Error("Enter whole points to redeem");
    const buyer = business ? { gstin: buyerGstin.trim().toUpperCase(), name: buyerName.trim(), address: buyerAddress.trim() } : null;
    if (buyer) {
      const problem = gstinProblem(buyer.gstin);
      if (problem) throw new Error(`Buyer's GSTIN: ${problem}`);
      if (!buyer.name) throw new Error("Enter the business's legal name");
    }
    const [{ preview: value }] = await Promise.all([apiFetch<{ preview: Preview }>(`/api/orders/${order.id}/bill-preview`, {
      method: "POST", body: JSON.stringify({ discountPaise, discountNote: reason, ...(pin ? { approverPin: pin } : {}), ...(redeemPoints ? { redeemPoints } : {}), ...(buyer ? { buyer } : {}), serviceCharge }),
    }), can("bills.settle") ? currentCashShift().catch(() => null) : null]);
    setPreview(value);
    if (value.charges?.some((c) => c.kind === "service")) setServiceDue(true);
    setRedeemCap(value.maxRedeemPoints ?? null);
    setMessage(""); setCashReceived("");
    createRequest.current = { clientRef: uuid(), previewKey: value.previewKey, discountPaise, discountNote: reason.trim(), ...printerField(printerId, devicePrinterId), redeemPoints, buyer, serviceCharge, removedOfferIds: [], ...(pin ? { approverPin: pin } : {}) };
  }
  async function issue() {
    if (!createRequest.current || hasDraft) throw new Error("Review the bill preview first");
    const issuing = enqueueRequest<{ bill: Bill; job: PrintJobInfo | null; printError?: string | null }>({ path: `/api/orders/${order.id}/bill`, body: createRequest.current, label: "Issue bill" });
    checkoutQueueIds.current = [issuing.id];
    const outcome = await outcomeOrSaved(issuing);
    if (outcome.saved) { setPreview(null); setMessage(`Bill saved on this device · ${WHEN_BACK}.`); return; }
    const { bill: value, job: printJob, printError } = outcome.value;
    acceptBill(value); setPreview(null); setApproverPin(""); setRedeem(""); setJob(printJob);
    setMessage(`Bill ${value.invoiceNo} issued. Record payment below.${printError ? ` ${printError}. Use Print receipt to try again.` : ""}`);
    await onChanged();
  }
  async function issueAndPay() {
    const request = createRequest.current;
    if (!request || !preview || hasDraft) throw new Error("Review the takeaway total first");
    const received = cashReceived.trim() ? rupeesToPaise(cashReceived) : preview.totalPaise;
    if (quickMode === "cash" && (received === null || received < preview.totalPaise)) throw new Error("Cash received must cover the total");
    const rows = preview.totalPaise ? [{ mode: quickMode, amountPaise: preview.totalPaise, refNote: "" }] : [];
    const shiftId = rows.some(row => row.mode === "cash") ? await cashShiftForPayment() : undefined;
    if (shiftId === null) { setOpeningCash(true); return; }
    const fingerprint = JSON.stringify({ rows, shiftId });
    if (settlement.current?.fingerprint !== fingerprint) settlement.current = { clientRef: uuid(), fingerprint };
    const handle = enqueueRequest<{ bill: Bill; job: PrintJobInfo | null; printError: string | null }>({
      path: `/api/orders/${order.id}/checkout`, lane: order.id, label: "Checkout payment",
      body: { ...request, settlement: { clientRef: settlement.current.clientRef, payments: rows, shiftId } },
    });
    checkoutQueueIds.current = [handle.id];
    const paying = await outcomeOrSaved(handle);
    setPreview(null);
    setPayments(rows.map((row) => ({ id: uuid(), mode: row.mode, amount: paiseToRupees(row.amountPaise), refNote: row.refNote })));
    if (paying.saved) { setMessage("Payment pending sync."); return; }
    acceptBill(paying.value.bill);
    setJob(paying.value.job);
    setMessage(`Payment recorded.${quickMode === "cash" && received !== null && received > paying.value.bill.totalPaise ? ` Change: ${money(received - paying.value.bill.totalPaise)}.` : ""}`);
    if (paying.value.printError) setError(paying.value.printError);
    try { await onChanged(); }
    catch { setError("Payment is recorded. Reopen the order if its status has not refreshed."); }
  }
  const savedPayment = bill?.status === "unpaid" ? queuedRequests().find(entry =>
    entry.lane === order.id && entry.path.endsWith("/settle")) : undefined;

  async function resumePayment() {
    if (!bill || !savedPayment) return;
    const current = await apiFetch<{ bill: Bill }>(`/api/bills/${bill.id}`);
    if (current.bill.status !== "unpaid") { acceptBill(current.bill); await onChanged(); return; }
    if (!await cashShiftForPayment()) { setOpeningCash(true); return; }
    const retried = await outcomeOrSaved(retryPayment(savedPayment.id));
    if (retried.saved) { setMessage("Payment pending sync."); return; }
    acceptBill(retried.value.bill);
    setMessage("Payment recorded.");
    await onChanged();
  }
  async function settle() {
    if (!bill) return;
    const rows = payments.map((p) => {
      const amountPaise = rupeesToPaise(p.amount);
      if (!amountPaise) throw new Error("Each payment amount must be positive");
      return { mode: p.mode, amountPaise, refNote: p.refNote };
    });
    if (rows.reduce((sum, p) => sum + p.amountPaise, 0) !== bill.totalPaise) throw new Error("Payments must exactly match the bill total");
    const shiftId = rows.some(row => row.mode === "cash") ? await cashShiftForPayment() : undefined;
    if (shiftId === null) { setOpeningCash(true); return; }
    const fingerprint = JSON.stringify({rows, shiftId});
    if (settlement.current?.fingerprint !== fingerprint) settlement.current = { clientRef: uuid(), fingerprint };
    const outcome = await outcomeOrSaved(enqueueRequest<{ bill: Bill }>({ path: `/api/bills/${bill.id}/settle`, body: { clientRef: settlement.current.clientRef, payments: rows, shiftId }, label: "Record payment", lane: order.id }));
    if (outcome.saved) { setMessage("Payment pending sync."); return; }
    const value = outcome.value.bill;
    acceptBill(value); setMessage("Payment recorded. This group is settled."); await onChanged();
  }
  function creditIssued(result: { bill: Bill }) {
    acceptBill(result.bill);
    onChanged().catch(() => { /* the order refreshes on the next update */ });
  }
  async function advanceZomato() {
    const { status } = zomatoCardAction(order);
    if (!status || blocked || hasDraft || zomatoLock.current) return;
    zomatoLock.current = true; onBusyChange?.(true);
    let applied = false;
    try { applied = await zomatoStatus.advance(order, status); }
    finally { zomatoLock.current = false; onBusyChange?.(false); }
    if (!applied) return;
    try { await onChanged(); } catch { /* the order refreshes on the next update */ }
    if (status === "picked_up") onClosed?.();
  }
  async function reloadBill() {
    try { acceptBill((await apiFetch<{ bill: Bill | null }>(`/api/orders/${order.id}/bill`)).bill); } catch { /* keep the last confirmed bill */ }
    try { await onChanged(); } catch { /* keep the last confirmed order */ }
  }
  async function viewReceipt() {
    if (!bill) return;
    const response = await fetch(`/api/bills/${bill.id}/receipt`, { headers: authHeaders() });
    if (response.status === 401) session.clear();
    if (!response.ok) throw new ApiError(response.status, "Could not load receipt");
    setFrameReady(false); setHtml(await response.text());
  }
  function changePrinter(value: string) {
    setPrinterChoice(value);
    setPreview(null); createRequest.current = null;
  }
  const entered = payments.reduce((sum, p) => sum + (rupeesToPaise(p.amount) ?? 0), 0);
  const quickReceived = cashReceived.trim() ? rupeesToPaise(cashReceived) : preview?.totalPaise ?? 0;
  const cashValid = quickMode !== "cash" || (quickReceived !== null && quickReceived >= (preview?.totalPaise ?? 0));
  const previewDisabled = blocked || (!quick && hasDraft) || (!hasDraft && !order.items.some((item) => item.status !== "cancelled"));
  useImperativeHandle(checkoutRef, () => () => {
    if (blocked) return;
    setQuickSettlement(false);
    if (bill) openDialog();
    else if (!previewDisabled && order.status === "open") void run(getPreview);
  });
  const previewLabel = quick ? busy ? "Preparing checkout…" : preview ? "Refresh total" : "Checkout" : "Preview bill";
  const totals = bill ?? preview;
  const canShowQr = !!bill && bill.status === "unpaid" && !!bill.receipt.upiId && bill.totalPaise > 0;
  const canGoToTables = bill?.status === "paid" && order.type === "dine_in" && !!onGoToTables;
  // Zomato bills are never printed and never credited: Zomato issues the customer invoice and handles refunds.
  const zomatoBill = bill?.receipt.orderType === "zomato";
  const zomatoDesk = order.type === "zomato";
  const zomatoAction = zomatoCardAction(order);
  const zomatoPill = order.zomatoStatus ?? "new";
  const canVoid = !!bill && !zomatoBill && can("bills.refund") && bill.status !== "void" && bill.refundState !== "refunded";
  const refundablePaidBill = canVoid && bill?.status === "paid" && bill.totalPaise > 0;
  const canRefund = refundablePaidBill && itemsLeftToRefund(order.items, bill.refundedQty);
  // Every item refunded with the packaging kept: only a void can return the rest.
  const onlyVoidLeft = refundablePaidBill && !canRefund;
  // A cancelled order with no bill has nothing to bill; a voided bill on a cancelled order stays viewable.
  if (order.status === "cancelled" && !bill) return null;
  return <section aria-label="Billing" className="billing-panel billing-footer">
    {bill && !summaryFooter && <div className="billing-footer-total"><span>Bill {bill.invoiceNo}<span className={`status ${bill.status} refund-${bill.refundState}`}>{billStatusLabel(bill)}</span></span><strong>{money(bill.totalPaise)}</strong></div>}
    {summaryFooter && <div className="table-bill-actions">
      <button type="button" disabled={blocked || !!bill} title="Discount and bill options" onClick={() => { setQuickSettlement(false); openDialog(true); }}><span aria-hidden="true">%</span><span>Discount</span></button>
      <button type="button" disabled={blocked || !bill || !can("bills.print")} title={bill ? "Open receipt and print options" : "Issue the bill before printing"} onClick={() => void run(viewReceipt)}><Icon name="printer" size={18} /><span>Print</span></button>
      <button type="button" disabled={previewDisabled || !can("bills.settle") || (!!bill && bill.status !== "unpaid")} title="Review a single payment and confirm receipt" onClick={() => { setQuickSettlement(true); if (bill) openDialog(); else void run(getPreview); }}><span aria-hidden="true">₹</span><span>Quick settle</span></button>
      <button type="button" className="primary" {...shortcutProps("billing")} disabled={bill ? blocked : previewDisabled} onClick={() => { setQuickSettlement(false); if (bill) openDialog(); else void run(getPreview); }}><Icon name="logout" size={18} /><span>{bill?.status === "paid" ? "View bill" : "Checkout"}</span></button>
    </div>}
    {!summaryFooter && <div className="billing-footer-actions">
      {!bill && order.status === "open" && zomatoDesk && <>
        <span className={`zomato-desk-pill is-${zomatoPill}`}>{ZOMATO_PILL[zomatoPill]}</span>
        <button className="primary pos-pay" disabled={blocked || hasDraft || zomatoAction.status === null || zomatoStatus.busyId !== null} onClick={() => void advanceZomato()}>{zomatoStatus.busyId !== null ? "Saving…" : zomatoAction.label}</button>
      </>}
      {!bill && order.status === "open" && !zomatoDesk && <>
        <button {...shortcutProps("discount")} title={shortcut("discount", "Discount and printer options")} disabled={blocked} onClick={() => openDialog(true)}>{shortcut("discount", "Discount")}</button>
        <button className="primary pos-pay" {...shortcutProps("billing")} title={shortcut("billing", "Review total and payment")} disabled={previewDisabled} onClick={() => void run(getPreview)}>{quick && busy ? "Preparing…" : shortcut("billing", checkoutLabel ?? (quick ? "Pay" : "Preview bill"))}</button>
      </>}
      {bill && <button className="primary pos-pay" {...shortcutProps("billing")} title={shortcut("billing", "Open bill / payment")} disabled={busy} onClick={() => openDialog()}>{bill.status === "unpaid" ? "Record payment" : "View bill"}</button>}
      {canShowQr && <button disabled={blocked} onClick={() => setShowQr(true)}>Show UPI QR</button>}
      {canGoToTables && <button className="primary" disabled={blocked} onClick={goToTables}>Go to tables</button>}
    </div>}
    {!bill && order.status === "open" && zomatoDesk && <>
      {zomatoStatus.error && <p className="error-message" role="alert">{zomatoStatus.error}</p>}
      {hasDraft ? <p className="billing-zomato-hint">Punch or remove the items in your cart first.</p> : zomatoAction.status === null && <p className="billing-zomato-hint">Add items to hand this order over.</p>}
    </>}
    {error && <button className="billing-attention" onClick={() => openDialog()}>Billing needs attention</button>}
    {createPortal(<dialog ref={dialog} className="billing-dialog" aria-labelledby={dialogTitleId} onCancel={(event) => { if (lock.current || disabled) event.preventDefault(); }}>
      <header className="billing-dialog-header">
        <h2 ref={dialogTitle} id={dialogTitleId} tabIndex={-1}>{bill ? `Bill ${bill.invoiceNo} — ${billStatusLabel(bill)}` : quickSettlement ? "Quick settlement" : quick ? "Takeaway checkout" : "Billing"}</h2>
        {!bill && <button {...shortcutProps("discount")} title={shortcut("discount", "Discount and printer options")} disabled={blocked} onClick={() => { openDialog(true); options.current?.querySelector("input")?.focus(); }}>{shortcut("discount", "Discount")}</button>}
        <button disabled={blocked} onClick={closeDialog} aria-label="Close billing">Close</button>
      </header>
      {openingCash && <WorkspaceDialog open className="cash-drawer-dialog" title="Open day cash" onClose={() => setOpeningCash(false)}>
        <CashDrawer canSettle canCloseDay={false} canReadReports={false} onOpened={() => { setOpeningCash(false); setMessage("Drawer opened. Confirm payment to finish checkout."); }} />
      </WorkspaceDialog>}
      <div className="billing-dialog-body">
        {error && <p className="billing-error" role="alert">{error}</p>}
        {message && <p className="billing-message" role="status">{message}</p>}
        <div className={`billing-dialog-grid${totals ? "" : " billing-awaiting-preview"}`}>
          <div className="billing-review">
            {totals?.alcohol && <p className="billing-note">Discounts, loyalty and service charges exclude alcohol.</p>}
            {totals && <BillSummary value={totals} compact gst={totals.receipt} />}
            {showServiceChargeBox({ billed: !!bill, open: order.status === "open", orderType: order.type, serviceDue, serviceCharge }) &&
              <label className="billing-check"><input type="checkbox" checked={serviceCharge} disabled={blocked} onChange={(e) => setServiceCharge(e.target.checked)} /> Service charge</label>}
            {totals?.receipt.buyer && <p className="billing-note">GST invoice to <strong>{totals.receipt.buyer.name}</strong> · GSTIN {totals.receipt.buyer.gstin}</p>}
            {bill?.discountNote && <p className="billing-note">Discount reason: {bill.discountNote}</p>}
            {bill && <BillItemLines items={order.items} refundedQty={bill.refundedQty} showRefunded={bill.creditNotes.length > 0} />}
            {!zomatoBill && <details ref={options} className="billing-options" open={!totals}>
              <summary>Bill options</summary>
              <div className="billing-options-fields">
                <label>Receipt printer <select value={printerId} onChange={(e) => changePrinter(e.target.value)} disabled={blocked}>
                  <option value="">Browser / A4 receipt</option>{printers.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select></label>
                {!bill && order.status === "open" && <>
                  <label>Discount (₹) <input type="number" min="0" step="0.01" value={discount} onChange={(e) => setDiscount(e.target.value)} disabled={blocked} /></label>
                  <label className="billing-wide-field">Discount reason <input maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} disabled={blocked} /></label>
                  {crm && order.customer && order.customer.pointsBalance > 0 && <label>Redeem points (has {order.customer.pointsBalance}{redeemCap !== null && redeemCap < order.customer.pointsBalance ? `, up to ${redeemCap} on this bill` : ""}) <input type="number" min="0" max={Math.min(order.customer.pointsBalance, redeemCap ?? order.customer.pointsBalance)} step="1" value={redeem} onChange={(e) => setRedeem(e.target.value)} disabled={blocked} /></label>}
                  <label className="billing-wide-field billing-check"><input type="checkbox" checked={business} disabled={blocked} onChange={(e) => {
                    setBusiness(e.target.checked);
                    // A business customer on the order fills in their GSTIN; the cashier can still change it.
                    if (e.target.checked && !buyerGstin && order.customer?.gstin) { setBuyerGstin(order.customer.gstin); setBuyerName(order.customer.legalName ?? ""); }
                  }} /> GST invoice for a business (buyer's GSTIN)</label>
                  {business && <BuyerFields gstin={buyerGstin} name={buyerName} address={buyerAddress} disabled={blocked}
                    onGstin={setBuyerGstin} onName={setBuyerName} onAddress={setBuyerAddress} />}
                  {role !== "admin" && <label className="billing-wide-field">Admin PIN (only for a discount above your limit) <input type="password" inputMode="numeric" autoComplete="off" maxLength={6} value={approverPin} onChange={(e) => setApproverPin(e.target.value)} disabled={blocked} /></label>}
                </>}
              </div>
            </details>}
            {!bill && order.status === "open" && <>
              {hasDraft && !quick && <p className="billing-note">Punch or remove the items in your cart before billing.</p>}
              <button {...(!preview ? shortcutProps("billing") : {})} title={!preview ? shortcut("billing", "Refresh server total") : "Refresh server total"} className={preview ? "billing-refresh" : "primary billing-refresh"} disabled={previewDisabled} onClick={() => void run(getPreview)}>{previewLabel}</button>
            </>}
          </div>
          {preview && !bill && <div className="billing-payment">
            <BillItemLines items={order.items} refundedQty={{}} showRefunded={false} />
            {quick ? <fieldset disabled={blocked} className="quick-payment"><legend>Payment received</legend>
              <div className="billing-payment-fields">
                <div className="billing-wide-field"><span className="pos-field-label">Payment method</span><SegmentedControl label="Payment method" value={quickMode} options={modeOptions} onChange={(mode) => { modeChosen.current = true; setQuickMode(mode); rememberPayment(mode); }} /></div>
                {quickMode === "cash" && <label>Cash received (₹)<input type="number" min={paiseToRupees(preview.totalPaise)} step="0.01" placeholder={paiseToRupees(preview.totalPaise)} value={cashReceived} onChange={(event) => setCashReceived(event.target.value)} /></label>}
              </div>
              {quickMode === "cash" && <div className="cash-chips" aria-label="Cash quick amounts">{[preview.totalPaise, ...[50000, 100000, 200000].filter((amount) => amount > preview.totalPaise)].map((amount, index) => <button key={amount} onClick={() => setCashReceived(paiseToRupees(amount))}>{index === 0 ? "Exact" : money(amount)}</button>)}</div>}
              {quickMode === "cash" && <>
                <div className="billing-cash-keypad" role="group" aria-label="Cash received keypad">
                  {["7", "8", "9", "4", "5", "6", "1", "2", "3", ".", "0", "⌫"].map((key) =>
                    <button type="button" key={key} aria-label={key === "⌫" ? "Delete last digit" : undefined}
                      onClick={() => setCashReceived((value) => {
                        if (key === "⌫") return value.slice(0, -1) || "0";
                        const next = (value === "0" && key !== "." ? "" : value) + key;
                        if (next === ".") return "0.";
                        return /^\d{1,10}(?:\.\d{0,2})?$/.test(next) ? next : value;
                      })}>{key}</button>)}
                </div>
                <p className="billing-change" role="status">{cashValid ? "Change" : "Still due"}: {money(Math.abs((quickReceived ?? 0) - preview.totalPaise))}</p>
              </>}
              {quickMode === "upi" && preview.receipt.upiId && preview.totalPaise > 0 && <>
                <p className="billing-note">Issue the bill to show the UPI QR.</p>
                <button disabled={blocked || hasDraft} onClick={() => void run(issue)}>{printerId ? "Print UPI bill" : "Issue UPI bill"}</button>
              </>}
              <button className="primary pos-pay" {...shortcutProps("billing")} title={shortcut("billing", "Issue bill and record received payment")} disabled={blocked || hasDraft || !cashValid} onClick={() => void run(issueAndPay)}>{shortcut("billing", printerId ? "Pay & print" : "Record payment")}</button>
            </fieldset> : <div className="billing-issue"><p>Issuing freezes the items and totals.</p><button className="primary pos-pay" {...shortcutProps("billing")} title={shortcut("billing", "Issue the reviewed bill")} disabled={blocked || hasDraft} onClick={() => void run(issue)}>{shortcut("billing", printerId ? "Save & print bill" : "Issue bill")}</button></div>}
          </div>}
          {bill && <div className="billing-payment">
            {savedPayment && <div>
              <p role="status">{savedPayment.error ?? "Payment pending sync."}</p>
              {savedPayment.error?.includes("Open a drawer shift") &&
                <button disabled={blocked} onClick={() => void run(resumePayment)}>Retry saved cash payment · {money(bill.totalPaise)}</button>}
            </div>}
            {bill.status === "unpaid" && !savedPayment && <fieldset disabled={busy} className="billing-payment-form"><legend>Record payment</legend>
              {canShowQr && <><button onClick={() => setShowQr(true)}>Show UPI QR</button><p className="billing-note">Verify payment in your UPI app before settling.</p></>}
              {payments.map((p, index) => <div key={p.id} className="billing-payment-row">
                <div className="billing-wide-field"><span className="pos-field-label">Mode {index + 1}</span><SegmentedControl label={`Mode ${index + 1}`} value={p.mode} options={modeOptions} onChange={(mode) => { setPayments((rows) => rows.map((r) => r.id === p.id ? { ...r, mode } : r)); rememberPayment(mode); }} /></div>
                <label>Amount {index + 1} (₹) <input type="number" min="0.01" step="0.01" value={p.amount} onChange={(e) => setPayments((rows) => rows.map((r) => r.id === p.id ? { ...r, amount: e.target.value } : r))} /></label>
                <label>Reference {index + 1} <input maxLength={200} value={p.refNote} onChange={(e) => setPayments((rows) => rows.map((r) => r.id === p.id ? { ...r, refNote: e.target.value } : r))} /></label>
                <button className="billing-remove-payment" aria-label={`Remove payment ${index + 1}`} onClick={() => setPayments((rows) => rows.filter((r) => r.id !== p.id))}>Remove</button>
              </div>)}
              {bill.totalPaise > 0 && <button disabled={payments.length >= 20} onClick={() => setPayments((rows) => [...rows, { id: uuid(), mode: "upi", amount: paiseToRupees(Math.max(0, bill.totalPaise - entered)), refNote: "" }])}>Split payment</button>}
              <p className="billing-remaining">Remaining: {money(bill.totalPaise - entered)}</p>
              <button className="primary pos-pay" {...shortcutProps("billing")} title={shortcut("billing", "Record the entered payment amounts")} disabled={entered !== bill.totalPaise} onClick={() => void run(settle)}>{shortcut("billing", "Settle bill")}</button>
            </fieldset>}
            {bill.status === "void" && <p className="billing-note" role="status">This bill is void.</p>}
            {bill.status === "paid" && <p className="billing-paid">Paid: {bill.payments.length ? bill.payments.map((p) => `${billPaymentLabel(p.mode)} ${money(p.amountPaise)}`).join(" + ") : "No payment due"}</p>}
            <div className="billing-receipt-actions">
              {canGoToTables && <button className="primary" disabled={blocked} onClick={goToTables}>Go to tables</button>}
              <button disabled={busy} onClick={() => void run(viewReceipt)}>View receipt</button>
              {printerId && !zomatoBill && <button disabled={busy} onClick={() => void run(async () => {
                const result = await apiFetch<{ job: PrintJobInfo }>(`/api/bills/${bill.id}/print`, { method: "POST", body: JSON.stringify(printerField(printerId, devicePrinterId)) });
                setJob(result.job); setMessage("Receipt queued for printing.");
              })}>Print receipt</button>}
              {html && !zomatoBill && <button disabled={!frameReady} onClick={() => frame.current?.contentWindow?.print()}>Print / save PDF</button>}
              {canRefund && <button disabled={blocked} onClick={() => setCreditKind("refund")}>Refund items</button>}
              {canVoid && <button className="billing-void" disabled={blocked} onClick={() => setCreditKind("void")}>Void bill</button>}
            </div>
            {onlyVoidLeft && <p className="billing-refund-hint muted">All items are refunded. The packaging was kept; void the bill to return it.</p>}
            <CreditNoteList notes={bill.creditNotes} printers={printers} printerId={printerId} devicePrinterId={devicePrinterId} />
            {job && <p className="billing-print-status" role="status">Receipt print: {job.status === "done" ? "submitted" : job.status}{job.error ? ` — ${job.error}. Check the paper before reprinting. An admin can retry the affected copy in Settings.` : ""}{job.copyCount > 1 ? ` · ${job.copyCount} copies requested; each copy is tracked in Settings.` : ""}</p>}
          </div>}
        </div>
        {html && <iframe className="billing-receipt-frame" ref={frame} title={`Receipt for bill ${bill?.invoiceNo}`} sandbox="allow-same-origin allow-modals" srcDoc={html} onLoad={() => setFrameReady(true)} />}
      </div>
    </dialog>, document.body)}
    {bill && <UpiQrPreview billId={bill.id} open={showQr && canShowQr} onClose={() => setShowQr(false)} />}
    {bill && !zomatoBill && can("bills.refund") && <CreditNoteDialog kind={creditKind} bill={bill} items={order.items} role={role ?? "cashier"} printers={printers} printerId={printerId} devicePrinterId={devicePrinterId} onClose={() => setCreditKind(null)} onIssued={creditIssued} onStale={() => void reloadBill()} />}
  </section>;
}

/** The business buyer's details, checked as they are typed: a GSTIN that fails the check character is usually a typing mistake. */
function BuyerFields({ gstin, name, address, disabled, onGstin, onName, onAddress }: {
  gstin: string; name: string; address: string; disabled: boolean;
  onGstin: (v: string) => void; onName: (v: string) => void; onAddress: (v: string) => void;
}) {
  const value = gstin.trim().toUpperCase();
  const problem = value.length >= 15 ? gstinProblem(value) : null;
  const state = !problem && value.length === 15 ? GST_STATES[value.slice(0, 2)] : undefined;
  const hintId = useId();
  return <>
    <label className="billing-wide-field">Buyer's GSTIN <input value={gstin} maxLength={15} autoCapitalize="characters" spellCheck={false} disabled={disabled}
      aria-invalid={problem ? true : undefined} aria-describedby={hintId} onChange={(e) => onGstin(e.target.value.toUpperCase())} />
      <small id={hintId} role={problem ? "alert" : undefined}>{problem ?? (state ? `Registered in ${state}` : "15 characters, e.g. 29AABCU9603R1ZJ")}</small></label>
    <label className="billing-wide-field">Business legal name <input value={name} maxLength={100} disabled={disabled} onChange={(e) => onName(e.target.value)} /></label>
    <label className="billing-wide-field">Business address (optional) <input value={address} maxLength={200} disabled={disabled} onChange={(e) => onAddress(e.target.value)} /></label>
  </>;
}
