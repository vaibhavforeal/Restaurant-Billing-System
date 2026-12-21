import { dayEndCsv, type DayEndReport } from "../report-export";
import { downloadText } from "../download";
import { paiseToRupees } from "../money";

const money = (value: number) => `₹${paiseToRupees(value)}`;

export function BarReview({ report, drawer = false }: { report: DayEndReport; drawer?: boolean }) {
  const bar = report.bar;
  if (!bar) return null;
  return <section aria-label="Bar reconciliation">
    <h3>Bar reconciliation · {report.date}</h3>
    <p>{bar.openTabs} open tabs · {bar.pendingServings} unsent servings · {bar.unpaidBills} unpaid bills</p>
    <div className="sales-report-table" role="region" aria-label="Bar sales by serving" tabIndex={0}>
      <table>
        <thead><tr><th>Serving</th><th>Tax profile</th><th>Sold</th><th>Credited</th><th>Net base</th><th>Net tax</th><th>Net sales</th></tr></thead>
        <tbody>{bar.sales.map((s,i) => <tr key={i}>
          <td>{s.name}</td><td>{s.profile}</td><td>{s.sold}</td><td>{s.credited}</td>
          <td>{money(s.basePaise)}</td><td>{money(s.taxPaise)}</td><td>{money(s.grossPaise-s.creditPaise)}</td>
        </tr>)}</tbody>
      </table>
    </div>
    <p>Bar sales after credits <strong>{money(bar.sales.reduce((n,s) => n+s.grossPaise-s.creditPaise,0))}</strong>.
      Payments cover whole bills, including food.</p>
    {!!bar.stock?.length && <>
      <div className="sales-report-table" role="region" aria-label="Bar stock counts" tabIndex={0}>
        <table>
          <thead><tr><th>Stock</th><th>Bar sold</th><th>Waste</th><th>Returned</th><th>Expected</th><th>Last count</th><th>Variance</th><th>Review</th></tr></thead>
          <tbody>{bar.stock.map(s => <tr key={s.id}>
            <td>{s.name} ({s.unit})</td><td>{s.sold}</td><td>{s.waste}</td><td>{s.returned}</td>
            <td>{s.expected}</td><td>{s.counted ?? "—"}</td><td>{s.counted === null ? "—" : s.variance}</td>
            <td>{s.needsCount ? <strong>{s.counted === null ? "Count needed" : "Recount needed"}</strong>
              : s.differences ? <strong>Check differences</strong> : "Matched"}</td>
          </tr>)}</tbody>
        </table>
      </div>
      <p>Expected stock includes shared outlet movements and waste before count adjustments. Variance adds all count adjustments for the day.
        Record final counts in Inventory → Bar stock before the business date changes.</p>
    </>}
    {drawer && <>
      <p>Outlet net sales {money(report.net.totalPaise)} · Net payments {report.netPayments.map(p => p.mode + " " + money(p.amountPaise)).join(", ") || "—"}</p>
      <button type="button" onClick={() => downloadText(dayEndCsv(report), `masalapos-day-end-${report.date}.csv`, "text/csv;charset=utf-8")}>Export day-end CSV</button>
    </>}
  </section>;
}
