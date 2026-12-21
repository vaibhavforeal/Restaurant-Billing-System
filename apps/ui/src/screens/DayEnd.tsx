import { Fragment, useEffect, useState } from "react";
import { apiFetch } from "../api";
import { paiseToRupees } from "../money";
import { dayEndCsv, netTaxes, NO_GST_SALES_LABEL, ZOMATO_SUPPLIES_LABEL, type DayEndReport } from "../report-export";
import { downloadText } from "../download";
import { OverflowMenu } from "../PosControls";
import { useAiStatus } from "../ai-status";
import { summaryClipboardText } from "../ai-buttons";
import { aiErrorText, aiRequestInit } from "../ask-chat";
import { AiAnswerCard, AiThinking } from "./AskMasalaPOS";
import { BarReview } from "./BarReview";
import { businessToday } from "../sales-report";
const money = (n: number) => `₹${paiseToRupees(n)}`;
export function DayEnd({ initialDate }: { initialDate?: string | undefined }) {
  const [date, setDate] = useState(() => initialDate ?? businessToday());
  const [report, setReport] = useState<DayEndReport | null>(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [version, setVersion] = useState(0);
  const ai = useAiStatus();
  const [summary, setSummary] = useState<{ busy: boolean; text: string; model: string; error: string; copied: boolean }>({ busy: false, text: "", model: "", error: "", copied: false });
  // A summary belongs to one date.
  useEffect(() => { setSummary({ busy: false, text: "", model: "", error: "", copied: false }); }, [date]);
  async function writeSummary() {
    setSummary((s) => ({ ...s, busy: true, error: "", copied: false }));
    try {
      const reply = await apiFetch<{ text: string; model: string }>("/api/ai/day-summary", aiRequestInit("other", { date }));
      setSummary({ busy: false, text: reply.text, model: reply.model, error: "", copied: false });
    } catch (e) { setSummary((s) => ({ ...s, busy: false, error: aiErrorText(e) })); }
  }
  async function copySummary() {
    const name = await apiFetch<{ settings: { restaurantName: string } }>("/api/settings").then((r) => r.settings.restaurantName).catch(() => "");
    try { await navigator.clipboard.writeText(summaryClipboardText(date, name || "Day summary", summary.text)); setSummary((s) => ({ ...s, copied: true })); }
    catch { setSummary((s) => ({ ...s, error: "Couldn't copy. Select the text and copy it instead." })); }
  }
  useEffect(() => {
    let active = true; setReport(null); setError(""); setMessage("");
    if (!date) return () => { active = false; };
    apiFetch<{ report: DayEndReport }>(`/api/reports/day-end?date=${encodeURIComponent(date)}`).then((r) => { if (active) { setReport(r.report); setError(""); } }).catch((e: unknown) => { if (active) setError(e instanceof Error ? e.message : "Could not load report"); });
    return () => { active = false; };
  }, [date, version]);
  function exportReport() {
    if (!report || report.date !== date) return;
    try {
      downloadText(dayEndCsv(report), `masalapos-day-end-${report.date}.csv`, "text/csv;charset=utf-8");
      setError(""); setMessage(`CSV download started for ${report.date}. Open it in Excel or another spreadsheet.`);
    } catch (e) {
      setMessage(""); setError(e instanceof Error ? e.message : "Could not export report");
    }
  }
  return <section className="legacy-screen">
    <div className="pos-toolbar"><h3>Day-end report</h3>
      <label>Business date <input type="date" value={date} onChange={(e) => { setReport(null); setDate(e.target.value); }} /></label>
      <button disabled={!date} onClick={() => { setReport(null); setVersion((v) => v + 1); }}>Refresh report</button>
      <OverflowMenu label="Export"><button disabled={!report || report.date !== date} onClick={exportReport} title="Download this report as a CSV file for Excel">Export CSV</button></OverflowMenu>
      {ai?.enabled && ai.canAsk && <button disabled={!report || report.date !== date || summary.busy} onClick={() => void writeSummary()}>{summary.busy ? "Writing…" : "Write summary"}</button>}
    </div>
    {summary.busy && <AiThinking text="Writing the day's summary…" />}
    {summary.text && <section className="day-summary" aria-label="AI day summary">
      <AiAnswerCard text={summary.text} model={summary.model} label="MasalaPOS AI · day summary">
        <button onClick={() => void copySummary()}>Copy</button><small className="muted">{summary.copied ? "Copied — paste it into WhatsApp." : "Not saved."}</small>
      </AiAnswerCard>
    </section>}
    {summary.error && <p role="alert" className="ask-error">{summary.error}</p>}
    {error && <p role="alert" style={{ color: "var(--danger-text, crimson)" }}>{error}</p>}
    {message && <p role="status">{message}</p>}
    {report && <>
      <div className="sales-range-caption day-end-caption"><span>{report.date} · Server timezone: {report.timezone}</span></div>
      <BarReview report={report} />
      <div className="pos-report-grid"><section><h3>Bills issued on this date</h3>
      <dl className="pos-totals">
        <dt>Number of bills</dt><dd>{report.sales.billCount}</dd>
        <dt>Sales including GST and rounding</dt><dd>{money(report.sales.totalPaise)}</dd>
        <dt>Discounts</dt><dd>{money(report.sales.discountPaise)}</dd>
        {report.sales.chargesPaise !== 0 && <><dt>Service and packaging charges</dt><dd>{money(report.sales.chargesPaise)}</dd></>}
        <dt>CGST</dt><dd>{money(report.sales.cgstPaise)}</dd><dt>SGST</dt><dd>{money(report.sales.sgstPaise)}</dd>
        <dt>Round off</dt><dd>{money(report.sales.roundingPaise)}</dd>
        <dt>Still unpaid (current)</dt><dd>{money(report.sales.outstandingPaise)}</dd>
        <dt>Orders cancelled on this date</dt><dd>{report.cancellations.orderCount}</dd>
      </dl>
      </section><section><h3>GST breakdown</h3>
      <p>Before credit notes. Zomato bills (Zomato pays their GST) and bills issued without GST (shown on the Sales without GST line) are not included.</p>
      <table style={{ width: "100%", textAlign: "right", borderSpacing: 8 }}><thead><tr><th>Rate</th><th>Taxable</th><th>CGST</th><th>SGST</th></tr></thead><tbody>
        {report.taxes.map((t) => <tr key={t.gstRate}><td>{t.gstRate}%</td><td>{money(t.taxablePaise)}</td><td>{money(t.cgstPaise)}</td><td>{money(t.sgstPaise)}</td></tr>)}
      </tbody></table>
      <p>{ZOMATO_SUPPLIES_LABEL}: <strong>{money(report.zomatoSuppliesPaise)}</strong></p>
      {report.alcohol && <section><h3>Alcohol</h3>
        <p>Sales before tax {money(report.alcohol.basePaise)} · Tax {money(report.alcohol.taxPaise)}</p>
        <p>Credits before tax {money(report.alcohol.creditBasePaise)} · Tax credited {money(report.alcohol.creditTaxPaise)}</p>
        <p>Net alcohol tax <strong>{money(report.alcohol.taxPaise - report.alcohol.creditTaxPaise)}</strong></p>
      </section>}
      <p>{NO_GST_SALES_LABEL}: <strong>{money(report.noGstSalesPaise)}</strong> <small>Gross value of bills issued without GST, before credit notes.</small></p>
      </section><section><h3>Payments received on this date</h3>
      <p>Includes payments for older bills. This can differ from today's issued sales.</p>
      <dl className="pos-totals">{(["cash", "upi", "card"] as const).map((mode) => <Fragment key={mode}><dt>{mode.toUpperCase()}</dt><dd>{money(report.payments.find((p) => p.mode === mode)?.amountPaise ?? 0)}</dd></Fragment>)}</dl>
      <strong>Total received: {money(report.payments.reduce((sum, p) => sum + p.amountPaise, 0))}</strong></section>
      <section aria-label="Credit notes"><h3>Credit notes (voids and refunds)</h3>
      <p>Dated by when the credit note was issued, so earlier days never change.</p>
      <dl className="pos-totals">
        <dt>Credit notes issued</dt><dd>{report.creditNotes.count}</dd>
        <dt>Taxable value</dt><dd>{money(report.creditNotes.taxablePaise)}</dd>
        <dt>CGST</dt><dd>{money(report.creditNotes.cgstPaise)}</dd><dt>SGST</dt><dd>{money(report.creditNotes.sgstPaise)}</dd>
        <dt>Credit note total</dt><dd>{money(report.creditNotes.totalPaise)}</dd>
      </dl>
      {report.creditNotes.taxes.length > 0 && <table style={{ width: "100%", textAlign: "right", borderSpacing: 8 }}><caption>Credited GST per rate</caption><thead><tr><th>Rate</th><th>Taxable</th><th>CGST</th><th>SGST</th></tr></thead><tbody>
        {report.creditNotes.taxes.map((t) => <tr key={t.gstRate}><td>{t.gstRate}%</td><td>{money(t.taxablePaise)}</td><td>{money(t.cgstPaise)}</td><td>{money(t.sgstPaise)}</td></tr>)}
      </tbody></table>}
      <h4>Refunds paid on this date</h4>
      <dl className="pos-totals">{(["cash", "upi", "card"] as const).map((mode) => <Fragment key={mode}><dt>{mode.toUpperCase()}</dt><dd>{money(report.refunds.find((r) => r.mode === mode)?.amountPaise ?? 0)}</dd></Fragment>)}</dl>
      <strong>Total refunded: {money(report.refunds.reduce((sum, r) => sum + r.amountPaise, 0))}</strong></section>
      <section aria-label="Net sales"><h3>Net sales after credit notes</h3>
      <dl className="pos-totals">
        <dt>Net taxable value</dt><dd>{money(report.net.taxablePaise)}</dd>
        <dt>Net CGST</dt><dd>{money(report.net.cgstPaise)}</dd><dt>Net SGST</dt><dd>{money(report.net.sgstPaise)}</dd>
        <dt>Net sales including GST and rounding</dt><dd>{money(report.net.totalPaise)}</dd>
      </dl>
      <table style={{ width: "100%", textAlign: "right", borderSpacing: 8 }}><caption>Net GST per rate</caption><thead><tr><th>Rate</th><th>Taxable</th><th>CGST</th><th>SGST</th></tr></thead><tbody>
        {netTaxes(report.taxes, report.creditNotes.taxes).map((t) => <tr key={t.gstRate}><td>{t.gstRate}%</td><td>{money(t.taxablePaise)}</td><td>{money(t.cgstPaise)}</td><td>{money(t.sgstPaise)}</td></tr>)}
      </tbody></table>
      <h4>Net payments received</h4>
      <p>Payments received minus refunds paid on this date.</p>
      <dl className="pos-totals">{(["cash", "upi", "card"] as const).map((mode) => <Fragment key={mode}><dt>{mode.toUpperCase()}</dt><dd>{money(report.netPayments.find((p) => p.mode === mode)?.amountPaise ?? 0)}</dd></Fragment>)}</dl>
      <strong>Net received: {money(report.netPayments.reduce((sum, p) => sum + p.amountPaise, 0))}</strong>
      <p>Zomato receivable (outstanding): <strong>{money(report.zomatoReceivablePaise)}</strong></p></section></div>
    </>}
  </section>;
}
