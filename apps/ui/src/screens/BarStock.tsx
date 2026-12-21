import { useEffect, useRef, useState } from "react";
import { apiFetch, session } from "../api";
import { uuid } from "../uuid";
import { connectWs } from "../ws";
import { WorkspaceDialog } from "../WorkspaceDialog";
import "../bar-stock.css";

type Stock = {
  id: string; name: string; unit: string; version: number; qty: number; openQty: number;
  expected: number; received: number; sold: number; waste: number; returned: number;
};
type Count = { name: string; unit: string; previous: number; quantity: number; note: string; actor: string; at: number };
type Balance = { date: string; items: Stock[]; counts: Count[] };
type ReturnLine = { orderItemId: string; name: string; stockItemId: string; version: number; unit: string; perServing: number; remaining: number };
type Action = { kind: "purchase" | "wastage" | "count"; item: Stock } | { kind: "return"; line: ReturnLine };
const titles = { purchase: "Receive stock", wastage: "Record waste", count: "Physical count", return: "Return sealed stock" };
const round = (n: number) => Math.round(n * 1000) / 1000;
const failure = (e: unknown) => e instanceof Error ? e.message : "Stock request failed";

export function BarStock({ canManage, refresh, onBusy, onDirty }: {
  canManage: boolean; refresh: number; onBusy: (v: boolean) => void; onDirty: (v: boolean) => void;
}) {
  const [data, setData] = useState<Balance>();
  const [tick, setTick] = useState(0);
  const [action, setAction] = useState<Action | null>(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [lines, setLines] = useState<ReturnLine[]>([]);
  const [amount, setAmount] = useState("");
  const [size, setSize] = useState("");
  const [loose, setLoose] = useState("");
  const lock = useRef(false);
  const intent = useRef("");
  const reload = () => setTick(v => v + 1);
  useEffect(() => connectWs({
    onEvent: event => { if (event === "order.updated") reload(); },
    onStatus: up => { if (up) reload(); }, onAuthFail: () => session.clear(),
  }), []);
  const [loadError, setLoadError] = useState("");
  useEffect(() => {
    let active = true;
    apiFetch<Balance>("/api/bar/stock").then(result => {
      if (active) { setData(result); setLoadError(""); }
    }).catch(e => { if (active) setLoadError(failure(e)); });
    return () => { active = false; };
  }, [tick, refresh]);

  function edit(next: Action | null) {
    setAction(next); onDirty(!!next); setAmount(""); setSize(""); setLoose(""); setError("");
    if (next) { intent.current = uuid(); setMessage(""); }
  }
  async function run(task: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true; setBusy(true); onBusy(true); setError(""); setMessage("");
    try { await task(); } catch (e) { setError(failure(e)); }
    finally { lock.current = false; setBusy(false); onBusy(false); }
  }
  const item = action && action.kind !== "return" ? action.item : null;
  const liquid = item?.unit === "ml" || item?.unit === "L";
  const bottles = liquid && (action?.kind === "purchase" || action?.kind === "count");
  const quantity = bottles ? round((Number(amount) * Number(size) + Number(loose)) / (item?.unit === "L" ? 1000 : 1)) : Number(amount);
  const stale = item && data?.items.find(i => i.id === item.id)?.version !== item.version;
  async function submit(note: string) {
    if (!action) return;
    const id = action.kind === "return" ? action.line.stockItemId : action.item.id;
    const expectedVersion = action.kind === "return" ? action.line.version : action.item.version;
    const manual = action.kind === "purchase" || action.kind === "wastage";
    const path = manual ? "/api/stock-items/" + id + "/movements" : "/api/bar/stock/" + id;
    const body = { clientRef: intent.current, expectedVersion, quantity, note,
      ...(manual ? { reason: action.kind } : {}), ...(action.kind === "return" ? { orderItemId: action.line.orderItemId } : {}) };
    await apiFetch(path, { method: "POST", body: JSON.stringify(body) });
    setMessage(titles[action.kind] + " saved."); setLines([]); edit(null); reload();
  }
  return <div id="inventory-bar-panel" role="tabpanel" aria-labelledby="inventory-bar-tab" className="bar-stock panel">
    <div className="bar-stock-head"><h3>Bar stock · {data?.date}</h3><button disabled={busy} onClick={reload}>Refresh</button></div>
    <p>Received, sold, returned and wasted quantities cover this business day. Expected stock is the current balance less all sent, unbilled drinks. Purchases and waste include shared kitchen stock.</p>
    {(loadError || (!action && error)) && <p role="alert" className="error-message">{loadError || error}</p>}
    {message && <p role="status">{message}</p>}
    {data && !data.items.length && <p>Link drinks to stock in Catalog → Bar setup to start tracking pours.</p>}
    {!!data?.items.length && <div className="bar-stock-scroll">
      <table><thead><tr>{["Stock", "Received", "Sold", "Returned", "Waste", "Balance", "Open pours", "Expected", ...(canManage ? ["Actions"] : [])]
        .map(h => <th key={h}>{h}</th>)}</tr></thead><tbody>
        {data.items.map(i => <tr key={i.id}>
          <th scope="row">{i.name} ({i.unit})</th><td>{i.received}</td><td>{i.sold}</td><td>{i.returned}</td><td>{i.waste}</td>
          <td>{i.qty}</td><td>{i.openQty}</td><td><strong className={i.expected < 0 ? "danger-text" : ""}>{i.expected}</strong></td>
          {canManage && <td><div className="bar-stock-actions">
            <button disabled={busy} onClick={() => edit({ kind: "purchase", item: i })}>Receive</button>
            <button disabled={busy} onClick={() => edit({ kind: "wastage", item: i })}>Waste</button>
            <button disabled={busy || i.openQty > 0} title={i.openQty ? "Bill or cancel open pours first" : "Physical count"}
              onClick={() => edit({ kind: "count", item: i })}>Count</button>
          </div></td>}
        </tr>)}
      </tbody></table>
    </div>}
    {data?.items.some(i => i.openQty > 0) && <p>Bill or cancel open pours before counting those ingredients.</p>}
    {canManage && <details><summary>Physical returns</summary>
      <p>Use only for sealed, resalable servings from a bill. Refunds and voids do not return stock. Custom recipes cannot be returned.</p>
      <form className="bar-stock-actions" onSubmit={e => {
        e.preventDefault();
        const invoice = String(new FormData(e.currentTarget).get("invoice")).trim();
        setLines([]);
        void run(async () => {
          const result = await apiFetch<{ lines: ReturnLine[] }>("/api/bar/returns?invoice=" + encodeURIComponent(invoice));
          const available = result.lines.filter(l => l.remaining > 0);
          if (!available.length) setMessage("No eligible returns on this invoice.");
          setLines(available);
        });
      }}>
        <label>Invoice number<input name="invoice" required disabled={busy} onChange={() => setLines([])} /></label>
        <button disabled={busy}>Find servings</button>
      </form>
      {lines.map(line => <p key={line.orderItemId}>{line.name} · {line.remaining} remaining <button disabled={busy}
        onClick={() => edit({ kind: "return", line })}>Return</button></p>)}
    </details>}
    {!!data?.counts.length && <><h3>Physical counts</h3>
      {data.counts.map((c, index) => <p key={index}>{new Date(c.at).toLocaleTimeString()} · {c.name} · {c.previous} → {c.quantity} {c.unit}
        {" "}· Variance {round(c.quantity - c.previous)} {c.unit} · {c.actor} · {c.note}</p>)}</>}
    {action && <WorkspaceDialog open title={titles[action.kind]} busy={busy} onClose={() => edit(null)}>
      <form className="bar-stock-form" onSubmit={e => {
        e.preventDefault();
        const note = String(new FormData(e.currentTarget).get("note")).trim();
        void run(() => submit(note));
      }}>
        <strong>{action.kind === "return" ? action.line.name : action.item.name}</strong>
        {bottles && <label>Bottle size (ml)<input required type="number" min="1" step="1" max="100000" value={size} onChange={e => setSize(e.target.value)} /></label>}
        <label>{bottles ? "Full bottles" : action.kind === "return" ? "Sealed servings" : "Quantity (" + item?.unit + ")"}
          <input type="number" required min={action.kind === "count" ? 0 : bottles || item?.unit === "pcs" || action.kind === "return" ? 1 : 0.001}
            max={action.kind === "return" ? action.line.remaining : 1000000000}
            step={bottles || item?.unit === "pcs" || action.kind === "return" ? 1 : 0.001} value={amount} onChange={e => setAmount(e.target.value)} /></label>
        {bottles && action.kind === "count" && <label>Loose stock (ml)<input type="number" min="0" step="1" value={loose} onChange={e => setLoose(e.target.value)} /></label>}
        {item && <p>{quantity} {item.unit}{action.kind === "count" && " · Variance " + round(quantity - item.qty) + " " + item.unit}</p>}
        {action.kind === "return" && <label><input type="checkbox" required /> Confirm sealed stock received · {round(quantity * action.line.perServing)} {action.line.unit}</label>}
        <label>Reason or reference<input name="note" required maxLength={160} /></label>
        {stale && <p role="alert">Stock changed. Close and reopen to review the new balance.</p>}
        {error && <p className="error-message" role="alert">{error}</p>}
        <button className="primary" disabled={busy || !!stale || !canManage}>Save</button>
      </form>
    </WorkspaceDialog>}
  </div>;
}
