import { useEffect, useRef, useState } from "react";
import { barScope } from "@masalapos/domain/bar-scope";
import { GST_STATES } from "@masalapos/domain/restaurant-profile";
import type { BarMenuState } from "@masalapos/domain";
import { apiFetch } from "../api";
import { paiseToRupees, rupeesToPaise } from "../money";
import { useModules } from "../modules";
import { useNavigationGuard } from "../navigation-guard";
import type { Station } from "../types";
import { WorkspaceDialog } from "../WorkspaceDialog";
import "../bar-setup.css";

type Drink = BarMenuState["drinks"][number];
type Row = { key: number; name: string; ml: string; price: string;
  sealed?: boolean;
  recipe?: { stockItemId: string; quantity: string }[] };

export function BarSetup({ stations, onClose }: { stations: Station[]; onClose: () => void }) {
  const recipesOn = useModules().isActive("recipes");
  const [menu, setMenu] = useState<BarMenuState>();
  const [station, setStation] = useState("");
  const [editing, setEditing] = useState<Drink | "new" | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const next = useRef(0);
  const existing = editing === "new" ? null : editing;
  const dirty = !!editing || (!!menu && station !== (menu.stationId ?? ""));
  const leave = () => !lock.current && (!dirty || window.confirm("Discard unsaved bar changes?"));
  useNavigationGuard(leave);
  useEffect(() => {
    if (!dirty && !busy) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty, busy]);

  useEffect(() => {
    const controller = new AbortController();
    apiFetch<BarMenuState>("/api/bar", { signal: controller.signal }).then(state => {
      setMenu(state); setStation(state.stationId ?? "");
    }).catch(e => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, []);

  async function save(path: string, values: object, method = "PUT") {
    if (lock.current || !menu) return;
    lock.current = true;
    setBusy(true); setError("");
    try {
      const state = await apiFetch<BarMenuState>(path, { method, body: JSON.stringify({ revision: menu.revision, ...values }) });
      setMenu(state); setStation(state.stationId ?? ""); setEditing(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save bar changes.");
    } finally { lock.current = false; setBusy(false); }
  }

  function edit(drink: Drink | "new") {
    setEditing(drink); setError("");
    setRows(drink === "new" ? [{ key: next.current++, name: "", ml: "", price: "" }]
      : drink.servings.map(s => ({ key: next.current++, name: s.name, ml: String(s.volumeMl), price: paiseToRupees(s.pricePaise),
          sealed: !!s.sealed, recipe: (s.recipe ?? []).map(i => ({ stockItemId: i.stockItemId, quantity: String(i.qtyPerSale) })) })));
  }

  function addServing(ml = "") {
    const blank = rows.find(r => !r.name && !r.ml && !r.price);
    if (ml && blank) {
      setRows(rows.map(r => r === blank ? { ...r, name: ml + " ml", ml } : r));
    } else {
      setRows([...rows, { key: next.current++, name: ml ? ml + " ml" : "", ml, price: "" }]);
    }
  }

  const errors = error && <p className="error-message" role="alert">{error}</p>;
  const changed = station !== (menu?.stationId ?? "");
  const [selection, setSelection] = useState<{revision: number; district: string; licenceType: string}>();
  const localBilling = menu?.billing?.compliance?.stateCode === menu?.stateCode ? menu?.billing : undefined;
  const scope = barScope(menu?.regulations.bulletin, selection && selection.revision === menu?.revision ? selection : localBilling?.compliance);
  const ready = menu?.enabled && !busy && !changed;
  return <section className="panel bar-setup">
    <div className="bar-line"><h2>Bar setup</h2>
      <button disabled={busy} onClick={() => { if (leave()) onClose(); }}>Back to products</button>
    </div>
    <p>Configure drinks and prices here. Test ordering sends real printer tickets. Test drinks cannot be billed and do not deduct stock.</p>
    {!editing && errors}
    {!menu && !error && <p>Loading bar settings…</p>}
    {menu && <>
      <div className="bar-line">
        <label>Bar station<select value={station} disabled={busy} onChange={e => setStation(e.target.value)}>
          <option value="">Choose a station</option>
          {stations.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select></label>
        {(!menu.enabled || changed) && <button className="primary" disabled={busy || !station}
          onClick={() => save("/api/bar", { enabled: true, stationId: station, billing: menu.billing && { ...menu.billing, review: undefined }, testOrders: menu.testOrders })}>{menu.enabled ? "Save station" : "Use this station"}</button>}
        {changed && <button disabled={busy} onClick={() => setStation(menu.stationId ?? "")}>Reset</button>}
        {menu.enabled && <button disabled={busy || changed} onClick={() => save("/api/bar", { enabled: false, stationId: null })}>Disconnect station</button>}
      </div>
      {!menu.enabled && <p>Choose a station to edit the bar menu. Saved drafts are retained.</p>}
      {menu.enabled && !menu.billing && <div className="bar-line">
        <strong>{menu.testOrders ? "Dine-in test ordering is on" : "Menu is hidden from orders"}</strong>
        <button disabled={!ready || (!menu.testOrders && !menu.drinks.length)} onClick={() => {
          if (!menu.testOrders && !window.confirm("Show these drinks on dine-in tables? Use a test table. Tickets print, and test drinks must be cancelled before checkout.")) return;
          void save("/api/bar", { enabled: true, stationId: station, testOrders: !menu.testOrders });
        }}>{menu.testOrders ? "Stop test ordering" : "Enable test ordering"}</button>
      </div>}
      <details open={!!menu.regulations.error || scope.reviewRequired || scope.missingDistrict}>
        <summary>Regulatory updates · {menu.regulations.configured ? "Automatic" : "Manual review"}</summary>
        {!menu.regulations.configured && <p>No publisher configured. Maintain local rules and dry dates manually.</p>}
        {menu.regulations.error && <p role="alert">{menu.regulations.error}</p>}
        {menu.regulations.bulletin && <article>
          <strong>Version {menu.regulations.bulletin.version} · {menu.regulations.bulletin.reference}</strong>
          <p>{menu.regulations.bulletin.notice}</p>
          <p>Valid {menu.regulations.bulletin.validFrom} through {menu.regulations.bulletin.validThrough}</p>
          <p>Published dry dates · {scope.dryDates.join(", ") || "None listed"}</p>
          {scope.matches.map((r, i) => <p key={i}>{r.district ?? "All districts"} · {r.licenceType ?? "All licences"} · {r.notice}</p>)}
          {scope.missingDistrict && <p>Enter your district to check local restrictions.</p>}
          {menu.regulations.checkedAt && <p>Last verified {new Date(menu.regulations.checkedAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })} IST</p>}
        </article>}
        {menu.regulations.configured && <button disabled={busy || changed} onClick={() => save("/api/bar/regulations", {}, "POST")}>Check for updates</button>}
      </details>
      {menu.enabled && !menu.testOrders && <>
        {menu.billing && <div className="bar-line">
        <strong>{menu.serviceBlock ? "Service blocked" : "Live billing configured"} · {menu.billing.separateInvoices ? "Separate invoices" : "Combined invoice"} · Default tax {menu.billing.rateBp / 100}% {menu.billing.mode === "included" ? "included" : "added"}</strong>
        <button disabled={!ready} onClick={() => save("/api/bar", { enabled: true, stationId: station })}>Stop new bar orders</button>
        {menu.serviceBlock && <p role="alert">{menu.serviceBlock}</p>}
        {menu.billing.review && <p>Review v{menu.billing.review.version} · {new Date(menu.billing.review.at).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })} IST</p>}
      </div>}
      <details>
        <summary>{menu.billing ? "Review live billing" : "Configure live billing"} · {GST_STATES[menu.stateCode] ?? "Set the outlet state first"}</summary>
        <p>Separate invoices use a second tab on the same table. Restaurant GST settings apply to food and mixers. Discounts, loyalty and service charges exclude alcohol. Live drinks deduct stock when the bill is issued.</p>
        <form key={menu.revision + "-" + menu.regulations.bulletin?.version} onChange={e => {
          const data = new FormData(e.currentTarget);
          setSelection({ revision: menu.revision, district: String(data.get("district") ?? ""), licenceType: String(data.get("licenceType") ?? "") });
        }} onSubmit={e => {
          e.preventDefault();
          const data = new FormData(e.currentTarget);
          void save("/api/bar", { enabled: true, stationId: station, billing: {
            compliance: {
              ...(data.get("district") ? { district: data.get("district") } : {}),
              ...(scope.reviewRequired && menu.regulations.bulletin ? { bulletinVersion: menu.regulations.bulletin.version } : {}),
              stateCode: menu.stateCode, minimumAge: Number(data.get("minimumAge")), licenceNo: data.get("licenceNo"), licenceType: data.get("licenceType"),
              validFrom: data.get("validFrom"), validThrough: data.get("validThrough"), reviewReference: data.get("reviewReference"),
              opens: data.get("opens"), closes: data.get("closes"),
              dryDates: String(data.get("dryDates")).split(/[\s,]+/).filter(Boolean), reviewed: data.has("reviewed"),
            },
            rateBp: Math.round(Number(data.get("rate")) * 100), mode: data.get("mode"),
            ...(data.get("invoices") === "separate" ? { separateInvoices: true, combinedBillConfirmed: false } : { combinedBillConfirmed: true }),
            productRates: Object.fromEntries(menu.drinks.filter(d => d.taxProfile === "alcohol" && data.get("tax-" + d.id))
              .map(d => [d.id, Math.round(Number(data.get("tax-" + d.id)) * 100)])),
          } });
        }}>
          <div className="bar-line">
            <label>Invoices<select required name="invoices" defaultValue={localBilling ? localBilling.separateInvoices ? "separate" : "combined" : ""}>
              <option value="">Choose invoice arrangement</option><option value="combined">Combined invoice</option>
              <option value="separate">Separate alcohol invoice</option>
            </select></label>
            <label>Default alcohol tax (%)<input required defaultValue={localBilling ? localBilling.rateBp / 100 : ""} name="rate" type="number" min="0" max="100" step="0.01" /></label>
            <label>Menu prices<select name="mode" required defaultValue={localBilling?.mode ?? ""}>
              <option value="">Choose tax treatment</option><option value="included">Include alcohol tax</option>
              <option value="exclusive">Add alcohol tax at checkout</option>
            </select></label>
          </div>
          <details><summary>Product tax rates</summary>
            <p>Leave blank to use the default. Enter 0 for an explicit zero rate. Applies to all sizes of the drink.</p>
            <div className="bar-fields">{menu.drinks.filter(d => d.taxProfile === "alcohol").map(d => {
              const rate = localBilling?.productRates?.[d.id];
              return <label key={d.id}>{d.name} (%)<input name={"tax-" + d.id} type="number" min="0" max="100" step="0.01"
                placeholder="Default" defaultValue={rate == null ? "" : rate / 100} /></label>;
            })}</div>
          </details>
          <p>Use the dates when both the licence and local rules apply. Hours repeat daily in IST. For midnight closing enter 24:00. Dry days override overnight hours.</p>
          <ComplianceFields profile={localBilling?.compliance} />
          {scope.matches.map((r, i) => <p key={i}>{r.notice} · Dry dates {r.dryDates.join(", ") || "None"}</p>)}
          {scope.reviewRequired && menu.regulations.bulletin && <label key={JSON.stringify(scope.matches)} className="bar-confirm"><input type="checkbox" required />
            I reviewed bulletin v{menu.regulations.bulletin.version} and updated the outlet rules.</label>}
          <label className="bar-confirm"><input type="checkbox" name="reviewed" required />I verified the licence, minimum age, service hours and dry days for this outlet in {GST_STATES[menu.stateCode]}.</label>
          <label className="bar-confirm"><input type="checkbox" required />I confirm the outlet has approved this invoice arrangement, product rates and charge policy.</label>
          <button className="primary" disabled={!ready || !!menu.regulations.error || !menu.drinks.length || !GST_STATES[menu.stateCode]}>{menu.billing ? "Save reviewed rules" : "Enable live bar billing"}</button>
        </form>
      </details></>}
      <div className="bar-line"><h3>Drinks ({menu.drinks.length})</h3>
        <button className="primary" disabled={!ready || !menu.stocks.length} onClick={() => edit("new")}>New drink</button>
      </div>
      {menu.enabled && !menu.stocks.length && <p>Add stock in Inventory first. Use ml or L for pours and pieces for sealed drinks.</p>}
      {menu.drinks.map(drink => {
        const stock = menu.stocks.find(s => s.id === drink.stockItemId);
        return <article className="bar-line" key={drink.id}>
          <div><strong>{drink.name}</strong> · {drink.category} · {drink.taxProfile === "alcohol" ? "Alcohol" : "Restaurant GST"}
            <p>{stock?.name ?? "Unavailable stock"}</p>
            {drink.servings.map(s => <div key={s.name}>{s.name} · {s.volumeMl} ml · ₹{paiseToRupees(s.pricePaise)} · {s.recipe?.length ? s.recipe.map(i => {
              const ingredient = menu.ingredients.find(item => item.id === i.stockItemId);
              return i.qtyPerSale + " " + ingredient?.unit + " " + ingredient?.name;
            }).join(", ") : s.qtyPerSale + " " + stock?.unit + " of stock"}</div>)}
          </div>
          <button disabled={!ready} onClick={() => edit(drink)}>Edit</button>
          <button disabled={busy || changed} onClick={() => {
            if (window.confirm("Remove " + drink.name + " and all its serving prices?")) void save("/api/bar/drinks/" + drink.id, {}, "DELETE");
          }}>Remove</button>
        </article>;
      })}
      {editing && <WorkspaceDialog open title={existing ? "Edit drink" : "New drink"} busy={busy}
        onClose={() => { if (leave()) { setEditing(null); setError(""); } }}>
        <form className="bar-form" onSubmit={e => {
          e.preventDefault();
          const fields = new FormData(e.currentTarget);
          const servings = rows.map(r => ({ name: r.name, volumeMl: Number(r.ml), pricePaise: rupeesToPaise(r.price), sealed: !!r.sealed && !r.recipe?.length,
            ...(r.recipe?.length ? { recipe: r.recipe.map(i => ({ stockItemId: i.stockItemId, qtyPerSale: Number(i.quantity) })) } : {}) }));
          void save("/api/bar/drinks", { id: existing?.id ?? null, drink: {
            name: fields.get("name"), category: fields.get("category"), stockItemId: fields.get("stock"),
            taxProfile: fields.get("tax"), servings,
          } });
        }}>
          <fieldset disabled={busy}>
            <div className="bar-fields">
              <label>Drink name<input name="name" required maxLength={100} defaultValue={existing?.name} /></label>
              <label>Category<input name="category" required maxLength={60} placeholder="Whisky, beer, mixer…" defaultValue={existing?.category} /></label>
              <label>Tax profile<select name="tax" required defaultValue={existing?.taxProfile ?? ""}>
                <option value="">Choose a profile</option><option value="alcohol">Alcohol</option><option value="restaurant">Restaurant GST</option>
              </select></label>
              <label>Stock item<select name="stock" required defaultValue={existing?.stockItemId ?? ""}>
                <option value="">Choose stock</option>
                {menu.stocks.map(s => <option value={s.id} key={s.id}>{s.name} ({s.unit})</option>)}
              </select></label>
            </div>
            <h3>Serving sizes</h3>
            <p>Each pour uses its volume from the same stock item. For stock in pieces, enter one size per package.</p>
            <div className="bar-line">
              <span>Quick sizes</span>
              {["30", "60", "90", "180", "375", "750"].map(ml =>
                <button type="button" key={ml} disabled={rows.length >= 40 || rows.some(r => r.ml === ml)}
                  onClick={() => addServing(ml)}>+ {ml} ml</button>)}
            </div>
            {rows.map(row => {
              const update = (patch: Partial<Row>) => setRows(prev => prev.map(r => r.key === row.key ? { ...r, ...patch } : r));
              const recipe = row.recipe ?? [];
              return <div key={row.key}><div className="bar-portion">
                <label>Serving<input required maxLength={50} value={row.name} placeholder="Small peg" onChange={e => update({ name: e.target.value })} /></label>
                <label>Volume (ml)<input required type="number" min="1" max="100000" step="1" value={row.ml} onChange={e => update({ ml: e.target.value })} /></label>
                <label>Price (₹)<input required type="number" min="0.01" max="10000000" step="0.01" value={row.price} onChange={e => update({ price: e.target.value })} /></label>
                <button type="button" disabled={rows.length === 1} onClick={() => setRows(rows.filter(r => r.key !== row.key))}>Remove</button>
              </div>
              {!recipe.length && <label className="bar-confirm"><input type="checkbox" checked={!!row.sealed}
                onChange={e => update({ sealed: e.target.checked })} />Sealed bottle eligible for physical return (pieces qualify automatically)</label>}
              {(recipesOn || recipe.length > 0) && <details open={recipe.length > 0}>
                <summary>{recipe.length ? "Custom recipe · " + recipe.length + " ingredients" : "Custom recipe for this size"}</summary>
                <p>Enter the full recipe for one serving, including the primary stock item. Leave empty to use the serving volume.</p>
                {recipe.map((ingredient, index) => {
                  const change = (values: Partial<typeof ingredient>) => update({ recipe: recipe.map((i, n) => n === index ? { ...i, ...values } : i) });
                  const unit = menu.ingredients.find(i => i.id === ingredient.stockItemId)?.unit;
                  return <div className="bar-line" key={index}>
                    <label>Ingredient<select required value={ingredient.stockItemId} onChange={e => change({ stockItemId: e.target.value })}>
                      <option value="">Choose ingredient</option>
                      {menu.ingredients.map(i => <option key={i.id} value={i.id}>{i.name} ({i.unit})</option>)}
                    </select></label>
                    <label>Quantity {unit}<input type="number" required min={unit === "pcs" ? 1 : 0.001} max="1000000"
                      step={unit === "pcs" ? 1 : 0.001} value={ingredient.quantity} onChange={e => change({ quantity: e.target.value })} /></label>
                    <button type="button" onClick={() => update({ recipe: recipe.filter((_, n) => n !== index) })}>Remove ingredient</button>
                  </div>;
                })}
                <button type="button" disabled={recipe.length >= 30} onClick={() => update({ recipe: [...recipe, { stockItemId: "", quantity: "" }] })}>Add ingredient</button>
              </details>}</div>;
            })}
            {errors}
            <div className="bar-line">
              <button type="button" disabled={rows.length >= 40} onClick={() => addServing()}>Add serving</button>
              <button type="submit" className="primary">{busy ? "Saving…" : "Save drink"}</button>
            </div>
          </fieldset>
        </form>
      </WorkspaceDialog>}
    </>}
  </section>;
}

function ComplianceFields({ profile }: { profile: NonNullable<BarMenuState["billing"]>["compliance"] }) {
  return <div className="bar-fields">
    <label>Minimum age for alcohol (years)<input required type="number" min="1" max="120" name="minimumAge" defaultValue={profile?.minimumAge} /></label>
    <label>District on licence<input name="district" maxLength={120} defaultValue={profile?.district} /></label>
    <label>Excise licence type<input required maxLength={120} name="licenceType" defaultValue={profile?.licenceType} /></label>
    <label>Licence number<input required maxLength={120} name="licenceNo" defaultValue={profile?.licenceNo} /></label>
    <label>Valid from<input required type="date" name="validFrom" defaultValue={profile?.validFrom} /></label>
    <label>Valid through<input required type="date" name="validThrough" defaultValue={profile?.validThrough} /></label>
    <label>Opens (IST)<input required type="time" name="opens" defaultValue={profile?.opens} /></label>
    <label>Closes (IST)<input required name="closes" pattern="([01][0-9]|2[0-3]):[0-5][0-9]|24:00" placeholder="HH:MM" defaultValue={profile?.closes} /></label>
    <label>Dry dates (YYYY-MM-DD, comma separated)<textarea name="dryDates" defaultValue={profile?.dryDates.join(", ")} /></label>
    <label>Local approval or rule reference<input required name="reviewReference" maxLength={120} defaultValue={profile?.reviewReference} /></label>
  </div>;
}
