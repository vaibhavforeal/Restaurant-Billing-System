import { AddonChoices, AddonLines } from "../AddonChoices";
import { addonPickProblem, addonTotal, groupAddonLines, pickedAddons, pricedAddonGroups } from "../addon-cart";
import type { AddonGroup, AddonPickerGroup } from "../types";
import { addDraftRows, type DraftItem } from "../order-draft";
import { useEffect, useRef, useState } from "react";
import { priceForTier, PRICE_TIER_LABELS } from "@masalapos/domain/pricing";
import { ApiError, apiFetch, session, type User } from "../api";
import { paiseToRupees } from "../money";
import type { Category, Order, OrderItem, OrderTypeInfo, Product, TableInfo } from "../types";
import { connectWs } from "../ws";
import { uuid } from "../uuid";
import { OrderCustomer } from "./OrderCustomer";
import { CustomerUsual } from "./CustomerUsual";
import { repeatPlan, type LastOrder } from "../customer-usual";
import { BillingPanel } from "./BillingPanel";
import { mergeBlockedReason, mergeRoles } from "../table-transfer";
import { MergeOrderDialog, MoveTableDialog, orderLabel, type MergeChoice } from "./TableTransferDialogs";
import { Icon } from "../Icon";
import { zomatoLabel } from "../zomato-desk";
import { OverflowMenu, QtyStepper, TerminalClock } from "../PosControls";
import { WorkspaceDialog } from "../WorkspaceDialog";
import { readPreference, savePreference, useShortcutLabels } from "../pos-shortcuts";
import { discardRequest, enqueueRequest, outcomeOrSaved, queuedRequests, subscribeQueue, type QueueRequest } from "../retry-queue";
import { isUnreachable, placeholderOrder, readCatalogCopy, readOrderCopy, readMenuInsightsCopy, readOrderSettingsCopy, saveCatalogCopy, saveMenuInsightsCopy, saveOrderCopy, saveOrderSettingsCopy, type CatalogCache, type MenuInsights } from "../offline-cache";
import { withPopularFirst } from "../popular-items";
import { suggestTogether, type DishPairs } from "../ordered-together";
import { BILLING_CANCELLED, heldTargets, holdControls, holdPrompt, holdRefusal, punchItems, releaseCartHolds, sendableLines } from "../hold-order";
import { useNavigationGuard } from "../navigation-guard";
import { ComboChoices, comboChoice, comboPickProblem } from "../ComboChoices";
import { cartRowForKitchen, comboContents, comboExtraPaise, isComboLine, kitchenLines } from "../combo-cart";
import { useIntegrations } from "../integrations";
import "../product-editor.css";
import "../order-screen.css";
import { userCan } from "../permissions";
import { TableSummaryControls } from "./TableSummaryControls";
import "../table-summary-controls.css";
import "../order-summary-cart.css";
import "../order-menu-views.css";

// A status line to show on the next order screen: a merge switches screens, which would otherwise drop it.
let carriedStatus: { orderId: string; text: string; at: number } | null = null;
function carryStatus(orderId: string, text: string, overwrite: boolean) {
  if (overwrite || !carriedStatus || carriedStatus.orderId !== orderId || Date.now() - carriedStatus.at > 5000) carriedStatus = { orderId, text, at: Date.now() };
}
function carriedStatusFor(orderId: string): string {
  return carriedStatus && carriedStatus.orderId === orderId && Date.now() - carriedStatus.at < 5000 ? carriedStatus.text : "";
}

/** How often an open order screen re-reads the menu hints (Popular follows the time of day). */
const INSIGHTS_REFRESH_MS = 15 * 60 * 1000;

function MenuCardPhoto({ src }: { src?: string | null }) {
  const [failed, setFailed] = useState(false);
  if (!src?.startsWith("/api/menu-images/") || failed) {
    return <span className="menu-card-photo menu-card-photo-placeholder" aria-hidden="true">No image</span>;
  }

  return <img className="menu-card-photo" src={src} alt="" loading="lazy" decoding="async" onError={() => setFailed(true)} />;
}

export function OrderScreen({ user, orderId, onBack, onOpenOrder, quickBilling = false, onNextTakeaway, onHold, captain = false }: { user: User; orderId: string; onBack: () => void; onOpenOrder: (orderId: string) => void; quickBilling?: boolean; onNextTakeaway?: () => void; onHold?: () => void; captain?: boolean }) {
  const crm = useIntegrations().isEnabled("crm");
  const { shortcut, shortcutProps } = useShortcutLabels();
  const draftKey = `masalapos.draft.${user.id}.${orderId}`;
  function readDraft(): DraftItem[] {
    try { return JSON.parse(localStorage.getItem(draftKey) ?? "[]"); } catch { return []; }
  }
  const [order, setOrder] = useState<Order | null>(null);
  const [captains, setCaptains] = useState<Array<{ id: string; name: string }>>([]);
  /** Active takeaway and delivery types; the picker shows only when the restaurant added its own. */
  const [takeawayTypes, setTakeawayTypes] = useState<OrderTypeInfo[]>([]);
  const [captainPickerOpen, setCaptainPickerOpen] = useState(false);
  const [captainError, setCaptainError] = useState("");
  const [categories, setCategories] = useState<Category[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [photoAttempt, retryMenuPhotos] = useState(0);
  const [selectedCat, setSelectedCat] = useState<string | null>(null);
  const [draft, setDraft] = useState<DraftItem[]>(readDraft);
  /** Hold orders (Settings): the last value from the hub, kept on the device for offline use. */
  const [holdOrders, setHoldOrders] = useState(() => readOrderSettingsCopy(user.id)?.holdOrders ?? true);
  const [popularIds, setPopularIds] = useState<string[]>(() => readMenuInsightsCopy(user.id)?.popularProductIds ?? []);
  const [pairs, setPairs] = useState<DishPairs>(() => readMenuInsightsCopy(user.id)?.pairs ?? {});
  const [, refreshQueue] = useState(0);
  /** When the screen shows this device's saved copy because the hub cannot be reached: the time of that copy. */
  const [copyAt, setCopyAt] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const actionLock = useRef(false);
  const billingLock = useRef(false);
  const reloadRevision = useRef(0);
  const [billingBusy, setBillingBusy] = useState(false);
  const [search, setSearch] = useState("");
  const [menuView, setMenuView] = useState<"grid" | "list" | "tile">(() => {
    const saved = readPreference("masalapos.menu-view", "grid");
    return saved === "list" || saved === "tile" ? saved : "grid";
  });
  const [mobilePane, setMobilePane] = useState<"menu" | "cart">("menu");
  const cartItems = useRef<HTMLDivElement>(null);
  const menuSearch = useRef<HTMLInputElement>(null);
  const menuResults = useRef<HTMLDivElement>(null);
  const [barChange, setBarChange] = useState<{ item: OrderItem; keep: number } | null>(null);
  const [noteEditor, setNoteEditor] = useState<{ clientRef: string; name: string; note: string; savedItemId?: string } | null>(null);
  /** The combo whose slots staff are choosing before it goes in the cart. */
  const [addonGroupsByProduct, setAddonGroupsByProduct] = useState<Record<string, AddonPickerGroup[]>>({});
  const [addonPicking, setAddonPicking] = useState<{ productId: string; variantId: string | null; name: string; pricePaise: number; picks: string[] } | null>(null);
  const [comboPicking, setComboPicking] = useState<{ product: Product; picks: string[] } | null>(null);
  const [message, setMessage] = useState(() => carriedStatusFor(orderId));
  const [transferDialog, setTransferDialog] = useState<"move" | "merge" | null>(null);
  const [transferError, setTransferError] = useState("");
  const [transferSignal, setTransferSignal] = useState(0);
  const transferRefs = useRef(new Map<string, string>());
  useEffect(() => {
    if (order?.type !== "parcel" || order.status !== "open") return;
    let active = true;
    apiFetch<{ orderTypes: OrderTypeInfo[] }>("/api/order-types")
      .then(({ orderTypes }) => { if (active) setTakeawayTypes(orderTypes.filter((t) => t.isActive && (t.kind === "takeaway" || t.kind === "delivery"))); })
      .catch(() => { /* the picker stays hidden; the order keeps its type */ });
    return () => { active = false; };
  }, [order?.id, order?.type, order?.status]);
  // Another device (or this one) folded this order into a different bill: follow it.
  const mergedInto = order?.mergedInto ?? null;
  useEffect(() => {
    if (!mergedInto) return;
    let current = true;
    apiFetch<{ order: Order }>(`/api/orders/${mergedInto}`).then(({ order: receiving }) => {
      if (!current) return;
      const label = orderLabel(receiving);
      // Unsaved cart items belong to this order's draft key and would be orphaned: say so, then drop them.
      const lostCart = readDraft().length > 0;
      const text = lostCart
        ? `This bill was merged into ${label}. Your unsaved items were not added — add them again on the combined bill.`
        : `Merged into ${label}`;
      if (lostCart) localStorage.removeItem(draftKey);
      setMessage(text);
      carryStatus(mergedInto, text, false);
      onOpenOrder(mergedInto);
    }).catch(() => { if (current) setMessage("This order was merged into another bill. Return to tables to find it."); });
    return () => { current = false; };
  }, [mergedInto]);
  useEffect(() => { if (!captain && order?.status === "open") menuSearch.current?.focus(); }, [order?.id, captain]);
  const focusCartOnSwitch = useRef(false);
  useEffect(() => {
    if (mobilePane === "cart" && focusCartOnSwitch.current) {
      cartItems.current?.focus();
      focusCartOnSwitch.current = false;
    }
  }, [mobilePane]);
  const isQuick = quickBilling && order?.type === "parcel" && userCan(user, "bills.settle");
  const locked = pending || billingBusy;
  const canLeave = () => {
    if (!actionLock.current && !billingLock.current) return true;
    window.alert("Wait for this order or payment to finish saving before leaving.");
    return false;
  };
  useNavigationGuard(canLeave);
  /** Hold saves the cart to the hub first, so any counter or captain tablet can pick the order up. */
  async function holdOrder() {
    if (!canLeave()) return;
    if (isQuick && queuedRequests(user.id).some((request) => request.lane === orderId)) {
      setError("Review this order's saved actions before holding it and starting another takeaway.");
      return;
    }
    if (readDraft().length) {
      actionLock.current = true; setPending(true); setError("");
      try { await punchDraft(); }
      catch (error) { setError(error instanceof Error ? error.message : "Could not save this cart. Please retry."); return; }
      finally { actionLock.current = false; setPending(false); }
    }
    try {
      if (isQuick && onHold) onHold(); else onBack();
    } catch (error) { setError(error instanceof Error ? error.message : "Could not hold this order. Please retry."); }
  }
  useEffect(() => {
    if (!locked) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [locked]);

  /** This order's saved actions as the screen needs them: cart rows and kitchen items already saved, item changes waiting. */
  function laneState() {
    const entries = queuedRequests(user.id).filter((r) => r.lane === orderId);
    const bodyOf = (r: { body: string }): { items?: Array<{ clientRef: string }>; itemRefs?: string[] } => { try { return JSON.parse(r.body); } catch { return {}; } };
    return {
      entries,
      needsReview: entries.some((r) => r.status === "attention"),
      punchedRefs: new Set(entries.filter((r) => r.draftKey === draftKey).flatMap((r) => (bodyOf(r).items ?? []).map((item) => item.clientRef))),
      kitchenRefs: new Set(entries.filter((r) => r.path.endsWith("/send")).flatMap((r) => bodyOf(r).itemRefs ?? [])),
      itemActions: new Map(entries.flatMap((r) => { const m = /^\/api\/order-items\/([^/]+)\//.exec(r.path); return m ? [[m[1]!, r.label] as const] : []; })),
    };
  }
  const lane = laneState();
  const queuedRefs = lane.punchedRefs;

  /** Sends an action through the saved-actions queue. `null`: saved on this device, sent when the hub is back. */
  async function queued<T>(request: QueueRequest): Promise<T | null> {
    const outcome = await outcomeOrSaved(enqueueRequest<T>(request));
    return outcome.saved ? null : outcome.value;
  }
  /** Shows a change the hub has not confirmed yet, and keeps it in this device's copy of the order. */
  function keepLocally(next: Order) { setOrder(next); saveOrderCopy(user.id, next); }
  const WHEN_BACK = "sends when the connection returns";
  const SAVED_NOT_BILLED = "Saved on this device. Connect to the hub to review the bill.";

  function show(current: Order, catalog: Omit<CatalogCache, "at">) {
    setOrder(current);
    setAddonGroupsByProduct(Object.fromEntries(catalog.products.map((product) => [product.id, pricedAddonGroups(product, catalog.addonGroups ?? [], catalog.products, current.priceTier)])));
    setCaptains(catalog.captains);
    setCategories(catalog.categories.filter((cat) => cat.isActive));
    setProducts(catalog.products.filter((prod) => prod.isActive).map((prod) => ({ ...prod,
      pricePaise: priceForTier(prod, current.priceTier),
      variants: prod.variants.map((variant) => ({ ...variant, pricePaise: priceForTier(variant, current.priceTier) })),
    })));
    setSelectedCat(cur => cur === "all" || catalog.categories.some(c => c.id === cur && c.isActive) ? cur : catalog.categories.find(c => c.isActive)?.id ?? null);
  }

  async function reload() {
    const revision = ++reloadRevision.current;
    let loaded: [{ order: Order }, { categories: Category[] }, { products: Product[]; barProducts?: Product[] }, { captains: Array<{ id: string; name: string }> }, { groups: AddonGroup[] }];
    try {
      loaded = await Promise.all([
        apiFetch<{ order: Order }>(`/api/orders/${orderId}`),
        apiFetch<{ categories: Category[] }>("/api/categories"),
        apiFetch<{ products: Product[]; barProducts?: Product[] }>("/api/products?bar=1"),
        apiFetch<{ captains: Array<{ id: string; name: string }> }>("/api/captains"),
        apiFetch<{ groups: AddonGroup[] }>("/api/addon-groups"),
      ]);
    } catch (error) {
      // Unreachable hub, or an order started offline that the hub has not received yet: work from this device's copy.
      const notYetSent = error instanceof ApiError && error.status === 404 && queuedRequests(user.id).some((r) => r.path === "/api/orders" && r.lane === orderId);
      const copy = readOrderCopy(user.id, orderId), catalog = readCatalogCopy(user.id);
      if (!(isUnreachable(error) || notYetSent) || !copy || !catalog) throw error;
      if (revision !== reloadRevision.current) return;
      show(copy.order, catalog);
      setCopyAt(copy.at);
      return;
    }
    if (revision !== reloadRevision.current) return;
    const [o, c, p, staff, addons] = loaded;
    const catalog = { addonGroups: addons.groups, categories: c.categories, products: p.products, captains: staff.captains };
    saveOrderCopy(user.id, o.order); saveCatalogCopy(user.id, catalog);
    setCopyAt(null);
    // Keep the shared offline food catalogue free of test drinks and takeaway leakage.
    const drinks = o.order.type === "dine_in" ? p.barProducts ?? [] : [];
    const barCategories = [...new Map(drinks.map(d => [d.categoryId, {
      id: d.categoryId, name: "Bar · " + d.barCategory, isActive: true, sortOrder: 0,
    }])).values()];
    show(o.order, { ...catalog, categories: [...catalog.categories, ...barCategories], products: [...catalog.products, ...drinks] });
  }

  // Hold orders turned off: release cart rows held earlier, or every punch of this cart would be refused.
  useEffect(() => {
    if (holdOrders) return;
    const released = releaseCartHolds(readDraft());
    if (released.changed) saveDraft(released.rows);
  }, [holdOrders]);

  function loadOrderSettings() {
    apiFetch<{ holdOrders: boolean }>("/api/order-settings")
      .then((settings) => { setHoldOrders(settings.holdOrders); saveOrderSettingsCopy(user.id, settings); })
      .catch(() => { /* keep the last known value */ });
  }

  /** Popular badges are a hint: if the hub cannot be reached the last known list stays. */
  function loadMenuInsights() {
    apiFetch<MenuInsights>("/api/menu/insights")
      .then((insights) => { setPopularIds(insights.popularProductIds); setPairs(insights.pairs ?? {}); saveMenuInsightsCopy(user.id, insights); })
      .catch(() => { /* keep the last known list */ });
  }

  useEffect(() => {
    reload().catch(() => setError("Failed to load order"));
    loadOrderSettings();
    loadMenuInsights();
    // Popular follows the clock, so a screen left open picks up the next hour's best-sellers.
    const insightsTimer = window.setInterval(loadMenuInsights, INSIGHTS_REFRESH_MS);
    const refresh = () => { setDraft(readDraft()); refreshQueue((v) => v + 1); };
    const unsub = subscribeQueue(refresh);
    const acknowledged = () => { refresh(); void reload().catch(() => {}); };
    window.addEventListener("masalapos:ack", acknowledged);
    const dispose = connectWs({
      onEvent: (event, data) => {
        if (event === "order.updated" && (data as { order: Order }).order.id === orderId) void reload().catch(() => {});
        if (event === "table.changed") void reload().catch(() => {});
        if (event === "stock.changed" || event === "catalog.changed") void reload().catch(() => {});
        if (event === "catalog.changed") loadMenuInsights();
        if (event === "settings.changed") { loadOrderSettings(); loadMenuInsights(); }
        if (event === "kot.updated" && (data as { kot: { orderId: string } }).kot.orderId === orderId) void reload().catch(() => {});
      },
      onStatus: (connected) => {
        if (connected) {
          retryMenuPhotos((attempt) => attempt + 1);
          void reload().catch(() => {});
          loadOrderSettings();
        }
      },
      onAuthFail: () => session.clear(),
    });
    return () => { reloadRevision.current++; dispose(); unsub(); window.clearInterval(insightsTimer); window.removeEventListener("masalapos:ack", acknowledged); };
  }, [orderId, draftKey, captain]);

  function saveDraft(next: DraftItem[]): boolean {
    try {
      localStorage.setItem(draftKey, JSON.stringify(next));
      setDraft(next); return true;
    } catch { setError("Cannot save this cart on the device. Free browser storage before adding items."); return false; }
  }

  async function run(action: () => Promise<unknown>) {
    if (actionLock.current || billingLock.current) return;
    actionLock.current = true; setPending(true); setError(""); setMessage("");
    try {
      await action();
      await reload().catch((e) => { if (!isUnreachable(e)) throw e; });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally { actionLock.current = false; setPending(false); }
  }

  function chooseOrderType(orderTypeId: string) {
    if (!order || orderTypeId === order.orderTypeId) return;
    void run(async () => {
      const result = await queued<{ order: Order }>({ method: "PATCH", path: `/api/orders/${order.id}/order-type`, body: { orderTypeId }, label: "Change order type" });
      if (result) { setOrder(result.order); setMessage(`Order type: ${result.order.orderTypeName ?? "Takeaway"}`); return; }
      const name = takeawayTypes.find((t) => t.id === orderTypeId)?.name ?? order.orderTypeName;
      keepLocally({ ...order, orderTypeId, orderTypeName: name });
      setMessage(`Order type ${name ?? ""} saved · ${WHEN_BACK}`);
    });
  }

  function chooseCaptain(captainId: string | null) {
    if (!order || actionLock.current || billingLock.current) return;
    if (captainId === (order.captainId ?? null)) { setCaptainPickerOpen(false); return; }
    setCaptainError("");
    void run(async () => {
      try {
        const result = await queued<{ order: Order }>({
          method: "PATCH", path: `/api/orders/${order.id}/captain`, body: { captainId, expectedCaptainId: order.captainId ?? null }, label: "Change captain",
        });
        setCaptainPickerOpen(false);
        if (result) { setOrder(result.order); setMessage(captainId ? "Captain saved for this order." : "Captain removed from this order."); return; }
        keepLocally({ ...order, captainId, captainName: captainId ? captains.find((c) => c.id === captainId)?.name ?? (captainId === user.id ? user.name : null) : null });
        setMessage(`Captain change saved · ${WHEN_BACK}`);
      } catch (error) {
        setCaptainError(error instanceof Error ? error.message : "Could not save captain. Please retry.");
        // Refresh stale assignments after conflicts without hiding the original error.
        await reload().catch(() => {});
        throw error;
      }
    });
  }

  function addToDraft(productId: string, variantId: string | null, name: string, pricePaise: number, combo?: Pick<DraftItem, "comboPicks" | "contents">, addonPicks?: string[]) {
    if (actionLock.current || billingLock.current) return;
    const product = products.find((value) => value.id === productId);
    if (!product?.isActive || product.isSoldOut) { setError("This dish is unavailable for new orders."); return; }
    if (product.addonOnly) { setError("This product can only be added under a dish."); return; }
    if (product.barCategory && !variantId) { setError("Select a serving size."); return; }
    const groups = addonGroupsByProduct[productId] ?? [];
    if (groups.length && addonPicks === undefined) { setAddonPicking({ productId, variantId, name, pricePaise, picks: [] }); return; }
    const problem = addonPickProblem(groups, addonPicks ?? []);
    if (problem) { setError(problem); return; }
    if (addRowsToDraft([{ productId, variantId, name, pricePaise, qty: 1, ...(product.minimumAge ? { minimumAge: product.minimumAge } : {}), ...combo, ...(addonPicks ? { addonPicks, addons: pickedAddons(groups, addonPicks) } : {}) }])) setMessage("");
  }

  /** Puts dishes in the cart together (one tap, or Repeat last order); false when nothing could be added. */
  function addRowsToDraft(rows: Array<Omit<DraftItem, "clientRef" | "note">>): boolean {
    if (actionLock.current || billingLock.current || !rows.length) return false;
    const soldOut = rows.find((row) => products.find((product) => product.id === row.productId)?.isSoldOut);
    if (soldOut) { setError(`${soldOut.name} is sold out and cannot be added to a new order.`); return false; }
    if (queuedRequests(user.id).some((r) => (r.path === `/api/orders/${orderId}/bill` || r.path === `/api/orders/${orderId}/checkout`) && !r.error)) {
      setError("A bill is queued for this order. Wait for it to finish before starting another order."); return false;
    }
    return saveDraft(addDraftRows(readDraft(), rows, laneState().punchedRefs, uuid));
  }

  /** Repeat last order: the customer's previous bill back in the cart at today's prices, naming what could not go in. */
  function repeatLastOrder(last: LastOrder) {
    const { rows, skipped } = repeatPlan(last, products.map((product) => ({ ...product, addonGroupIds: (addonGroupsByProduct[product.id] ?? []).map((group) => group.id) })));
    const added = addRowsToDraft(rows);
    const count = rows.reduce((sum, row) => sum + row.qty, 0);
    const notAdded = skipped.length ? `Not added: ${skipped.join(", ")}.` : "";
    if (added) setMessage(`Added ${count} item${count === 1 ? "" : "s"} from bill #${last.billNo}.${notAdded ? ` ${notAdded}` : ""}`);
    else if (!rows.length && notAdded) setMessage(notAdded);
  }

  /** A combo goes in the cart once its slots are chosen; one with only fixed items goes straight in. */
  function chooseCombo(product: Product) {
    if (actionLock.current || billingLock.current) return;
    const groups = product.combo ?? [];
    if (comboPickProblem(groups, []) === null) { addCombo(product, []); return; }
    setComboPicking({ product, picks: [] });
  }

  function addCombo(product: Product, picks: string[]) {
    const chosen = comboChoice(product.combo ?? [], picks);
    if (!chosen) return;
    addToDraft(product.id, null, product.name, product.pricePaise + chosen.extraPaise,
      { comboPicks: picks, contents: chosen.items.map((item) => item.qty > 1 ? `${item.qty} × ${item.name}` : item.name) });
    setComboPicking(null);
  }

  function updateDraft(clientRef: string, update: Partial<Pick<DraftItem, "qty" | "note" | "held">>) {
    if (actionLock.current || billingLock.current) return;
    if (!queuedRefs.has(clientRef)) saveDraft(readDraft().map((item) => (item.clientRef === clientRef ? { ...item, ...update } : item)));
  }

  function removeDraft(clientRef: string) {
    if (actionLock.current || billingLock.current) return;
    if (!queuedRefs.has(clientRef)) saveDraft(readDraft().filter((row) => row.clientRef !== clientRef));
  }

  /** Adds the cart to the order. `saved`: the hub does not have every row yet (they are saved on this device). */
  async function punchDraft(): Promise<{ saved: boolean }> {
    const current = readDraft();
    const already = laneState().punchedRefs;
    const fresh = current.filter((d) => !already.has(d.clientRef));
    if (!fresh.length) return { saved: current.length > 0 };
    const items = punchItems(fresh, message => window.confirm(message));
    if (!saveDraft(current)) throw new Error("Cart could not be saved");
    const result = await queued({ path: `/api/orders/${orderId}/items`, body: { items }, label: `Add ${items.length} ${items.length === 1 ? "item" : "items"}`, draftKey });
    setDraft(readDraft());
    return { saved: result === null || already.size > 0 };
  }

  function punch() {
    if (!draft.length) return;
    void run(async () => { if ((await punchDraft()).saved) setMessage(`Items saved on this device · ${WHEN_BACK}`); });
  }

  /**
   * Adds the cart and sends everything waiting for a kitchen station. Works from this device's copy when the hub is
   * unreachable: items are named by the references the counter gave them, so the send can wait behind the punch.
   */
  async function sendPending(label: string): Promise<{ kots: number; printErrors: string[]; saved: boolean; none: boolean }> {
    if (!order) throw new Error("Order is still loading");
    if (laneState().needsReview) throw new Error("A saved action for this order needs review first. Open Saved actions above.");
    const cart = readDraft();
    const punched = await punchDraft();
    let current = order, catalog = products;
    if (!punched.saved) {
      try {
        const [o, p] = await Promise.all([apiFetch<{ order: Order }>(`/api/orders/${orderId}`), apiFetch<{ products: Product[] }>("/api/products")]);
        current = o.order; catalog = p.products;
      } catch (error) { if (!isUnreachable(error) && !(error instanceof ApiError && error.status === 404)) throw error; }
    }
    if (current.status !== "open") throw new Error("This order is no longer open. Return to tables to check its status.");
    const waiting = laneState().kitchenRefs;
    // A combo is named by its own line; the hub sends the kitchen dishes in it.
    // Held dishes wait for Fire.
    const pendingItems = sendableLines(current.items, catalog).filter((item) => !(item.clientRef && waiting.has(item.clientRef)));
    const onOrder = new Set(current.items.map((item) => item.clientRef));
    const itemRefs = [
      ...pendingItems.flatMap((item) => item.clientRef ? [item.clientRef] : []),
      ...cart.filter((row) => !row.held && cartRowForKitchen(row, catalog) && !onOrder.has(row.clientRef) && !waiting.has(row.clientRef)).map((row) => row.clientRef),
    ];
    const itemIds = pendingItems.filter((item) => !item.clientRef).map((item) => item.id);
    const outcome = { kots: 0, printErrors: [] as string[], saved: punched.saved, none: !itemRefs.length && !itemIds.length };
    for (const items of [itemIds.length ? { itemIds } : null, itemRefs.length ? { itemRefs } : null]) {
      if (!items) continue;
      const sent = await queued<{ kots: Array<{ id: string }>; printErrors?: string[] }>({ path: `/api/orders/${orderId}/send`, body: { clientRef: uuid(), ...items }, label });
      if (!sent) { outcome.saved = true; continue; }
      outcome.kots += sent.kots.length; outcome.printErrors.push(...(sent.printErrors ?? []));
    }
    return outcome;
  }

  async function prepareCheckout() {
    if (actionLock.current) throw new Error("Wait for the order to finish saving");
    actionLock.current = true; setPending(true); setError("");
    try {
      // Held dishes are cooked before the customer pays: ask, then fire them.
      const waiting = order ? heldTargets(order.items, readDraft(), products).count : 0;
      if (waiting > 0) {
        if (!window.confirm(holdPrompt(waiting))) throw new Error(BILLING_CANCELLED);
        if ((await fireHeld()).saved) throw new Error(SAVED_NOT_BILLED);
      }
      const sent = await sendPending("Send takeaway to kitchen");
      if (sent.saved) throw new Error(SAVED_NOT_BILLED);
      await reload();
    } finally { actionLock.current = false; setPending(false); }
  }

  function cancelItem(item: OrderItem) {
    if (actionLock.current || billingLock.current) return;
    if (item.status === "pending") {
      if (!window.confirm(`Cancel ${item.name}?`)) return;
      void run(() => cancelSaved(item, {}));
    } else if (item.status === "sent") {
      if (!userCan(user, "orders.cancel_sent")) return;
      if (item.barPolicy) { setBarChange({ item, keep: 0 }); return; }
      const reason = window.prompt(`Cancel ${item.name}?\nReason (required):`);
      if (!reason?.trim()) return;
      void run(() => cancelSaved(item, { reason: reason.trim() }));
    }
  }

  async function cancelSaved(item: OrderItem, body: { reason?: string }) {
    const result = await queued({ path: `/api/order-items/${item.id}/cancel`, body, label: `Cancel ${item.name}`, lane: orderId });
    if (result === null) setMessage(`Cancel of ${item.name} saved · ${WHEN_BACK}`);
  }

  /** Change a sent item's note, or (admin/cashier) cut its quantity. The removed units are cancelled with the reason. */
  function editSentItem(item: OrderItem) {
    if (actionLock.current || billingLock.current || item.status !== "sent") return;
    if (item.barPolicy) { setBarChange({ item, keep: item.qty }); return; }
    const canCut = userCan(user, "orders.cancel_sent");
    let qty = item.qty;
    if (canCut && item.qty > 1) {
      const raw = window.prompt(`${item.name}: new quantity (1 to ${item.qty}). To add more, add the dish again.`, String(item.qty));
      if (raw === null) return;
      qty = Number(raw.trim());
      if (!Number.isInteger(qty) || qty < 1 || qty > item.qty) { setError(`Enter a quantity from 1 to ${item.qty}`); return; }
    }
    const noteInput = window.prompt(`${item.name}: cooking note (leave blank for none)`, item.note ?? "");
    if (noteInput === null) return;
    const note = noteInput.trim() || null;
    if (qty === item.qty && note === (item.note ?? null)) return;
    let reason: string | undefined;
    if (qty < item.qty) {
      const value = window.prompt(`Reason for removing ${item.qty - qty} × ${item.name} (required):`);
      if (!value?.trim()) return;
      reason = value.trim();
    }
    void run(async () => {
      let rule: "ask" | "always" | "never" = "ask";
      try { ({ print: rule } = await apiFetch<{ print: "ask" | "always" | "never" }>("/api/kot-edit-settings")); }
      catch (error) { if (!isUnreachable(error)) throw error; }
      const print = rule === "ask" ? window.confirm("Print a CHANGED slip to the kitchen?") : rule === "always";
      const result = await queued<{ printError: string | null }>({ path: `/api/order-items/${item.id}/edit-sent`, lane: orderId, label: `Change ${item.name}`, body: {
        clientRef: uuid(), ...(qty !== item.qty ? { qty, reason } : {}), ...(note !== (item.note ?? null) ? { note } : {}), print,
      } });
      setMessage(result ? `${item.name} updated${result.printError ? `. Slip not printed: ${result.printError}` : ""}` : `Change to ${item.name} saved · ${WHEN_BACK}`);
    });
  }

  function sendToKitchen() {
    void run(async () => {
      const sent = await sendPending(sendLabel);
      if (sent.saved) setMessage(sent.none ? `Items saved on this device · ${WHEN_BACK}` : "Saved on this device · the ticket prints when the connection returns");
      else if (sent.none) setMessage("Order saved. No items are waiting for a kitchen ticket.");
      else setMessage(`Sent ${barPending ? ticketLabel : "to kitchen"} · ${sent.kots} ${sent.kots === 1 ? "ticket" : "tickets"}${sent.printErrors.length ? `. Not printed: ${sent.printErrors.join("; ")}` : ""}`);
    });
  }

  /** Sends held dishes to the kitchen. Named by reference where they have one, so a fire can wait behind an offline punch. */
  async function fireTargets(targets: { itemIds: string[]; itemRefs: string[] }): Promise<{ saved: boolean; kots: number; printErrors: string[] }> {
    const outcome = { saved: false, kots: 0, printErrors: [] as string[] };
    for (const items of [targets.itemIds.length ? { itemIds: targets.itemIds } : null, targets.itemRefs.length ? { itemRefs: targets.itemRefs } : null]) {
      if (!items) continue;
      const sent = await queued<{ kots: Array<{ id: string }>; printErrors?: string[] }>({ path: `/api/orders/${orderId}/send`, body: { clientRef: uuid(), ...items, fire: true }, label: "Fire held items" });
      if (!sent) { outcome.saved = true; continue; }
      outcome.kots += sent.kots.length; outcome.printErrors.push(...(sent.printErrors ?? []));
    }
    return outcome;
  }

  /** Saves the cart, then fires every held dish (on the order and in the cart). Targets are read before the punch clears the cart. */
  async function fireHeld(): Promise<{ saved: boolean; kots: number; printErrors: string[] }> {
    if (!order) throw new Error("Order is still loading");
    if (laneState().needsReview) throw new Error("A saved action for this order needs review first. Open Saved actions above.");
    const targets = heldTargets(order.items, readDraft(), products);
    const punched = await punchDraft();
    const fired = await fireTargets(targets);
    return { ...fired, saved: fired.saved || punched.saved };
  }

  function fireMessage(fired: { saved: boolean; kots: number; printErrors: string[] }) {
    setMessage(fired.saved ? "Fire saved · prints when the connection returns"
      : `Fired · ${fired.kots} ${fired.kots === 1 ? "ticket" : "tickets"}${fired.printErrors.length ? `. Not printed: ${fired.printErrors.join("; ")}` : ""}`);
  }

  function fireAll() { void run(async () => fireMessage(await fireHeld())); }

  function fireItem(item: OrderItem) {
    void run(async () => fireMessage(await fireTargets(item.clientRef ? { itemIds: [], itemRefs: [item.clientRef] } : { itemIds: [item.id], itemRefs: [] })));
  }

  /** Holds a saved dish back from the kitchen, or releases it for the next KOT. */
  function toggleHeld(item: OrderItem) {
    const held = !item.held;
    const label = `${held ? "Hold" : "Release"} ${item.name}`;
    void run(async () => {
      const request = enqueueRequest({ method: "PATCH", path: `/api/order-items/${item.id}`, body: { held }, lane: orderId, label });
      try {
        if ((await outcomeOrSaved(request)).saved) setMessage(`${label} saved · ${WHEN_BACK}`);
      } catch (error) {
        const words = error instanceof Error ? holdRefusal(error.message, item.name) : null;
        if (!words) throw error;
        // Retrying cannot change the answer: drop the action so it does not hold up this order's KOT and Fire.
        discardRequest(request.id);
        await reload().catch(() => {});
        throw new Error(words);
      }
    });
  }

  async function newSplit() {
    if (actionLock.current || billingLock.current || !order) return;
    actionLock.current = true; setPending(true); setError("");
    try {
      // The counter chooses the new order's id, so the split opens at once even while the hub is unreachable.
      const id = uuid(), clientRef = uuid();
      const created = await queued<{ order: Order }>({ path: "/api/orders", body: { id, clientRef, type: "dine_in", tableId: order.tableId }, label: `New split on ${orderLabel(order)}` });
      if (!created) saveOrderCopy(user.id, placeholderOrder({ id, clientRef, userId: user.id, type: "dine_in",
        table: order.tableId ? { id: order.tableId, name: order.tableName ?? "", priceTier: order.priceTier as TableInfo["priceTier"] } : null }));
      onOpenOrder(id);
    } catch (e) { setError(e instanceof Error ? e.message : "Request failed"); }
    finally { actionLock.current = false; setPending(false); }
  }

  function openTransfer(kind: "move" | "merge") {
    if (actionLock.current || billingLock.current) return;
    setTransferError("");
    setTransferDialog(kind);
  }

  /** One lock and one client reference per intent; a retry of the same intent reuses its reference. */
  async function transfer(intent: string, request: (clientRef: string) => Promise<void>) {
    if (actionLock.current || billingLock.current) return;
    actionLock.current = true; setPending(true); setError(""); setMessage(""); setTransferError("");
    const clientRef = transferRefs.current.get(intent) ?? uuid();
    transferRefs.current.set(intent, clientRef);
    try {
      await request(clientRef);
      transferRefs.current.delete(intent);
    } catch (e) {
      if (e instanceof ApiError) transferRefs.current.delete(intent);
      setTransferError(e instanceof Error ? e.message : "Request failed");
      setTransferSignal((v) => v + 1);
      await reload().catch(() => {});
    } finally { actionLock.current = false; setPending(false); }
  }

  const printNote = (printErrors: string[]) => printErrors.length ? `. Not printed: ${printErrors.join("; ")}` : "";

  function moveTable(table: TableInfo) {
    if (!order) return;
    const kitchenInformed = order.kots.some((kot) => !kot.doneAt);
    void transfer(`move:${order.id}:${table.id}`, async (clientRef) => {
      const result = await apiFetch<{ order: Order; printErrors: string[] }>(`/api/orders/${order.id}/move`, {
        method: "POST", body: JSON.stringify({ clientRef, tableId: table.id }),
      });
      setOrder(result.order);
      setTransferDialog(null);
      setMessage(`Moved to ${table.name}${kitchenInformed ? " · kitchen notified" : ""}${printNote(result.printErrors)}`);
      await reload();
    });
  }

  /** Unsaved cart rows and queued requests this device holds for an order (same keys `readDraft` uses). */
  function heldCart(id: string) {
    let foldedDraftCount = 0;
    try {
      const rows: unknown = JSON.parse(localStorage.getItem(`masalapos.draft.${user.id}.${id}`) ?? localStorage.getItem(`masalapos.draft.${id}`) ?? "[]");
      foldedDraftCount = Array.isArray(rows) ? rows.length : 0;
    } catch { /* an unreadable draft is shown as empty, so it cannot block either */ }
    const foldedQueuedCount = queuedRequests(user.id).filter((request) => request.lane === id).length;
    return { foldedDraftCount, foldedQueuedCount };
  }

  function mergeOrders(choice: MergeChoice) {
    if (!order) return;
    // The order folded in is the one that stops existing; the other order keeps the bill. Only the folded
    // order's cart would be orphaned, so that is the cart that must be empty.
    const { keepsBill, foldedIn } = mergeRoles(order.id, choice);
    const blocked = mergeBlockedReason(heldCart(foldedIn));
    if (blocked) { setTransferError(blocked); return; }
    void transfer(`merge:${foldedIn}:${keepsBill}`, async (clientRef) => {
      const result = await apiFetch<{ order: Order; printErrors: string[] }>(`/api/orders/${foldedIn}/merge`, {
        method: "POST", body: JSON.stringify({ clientRef, targetOrderId: keepsBill }),
      });
      const text = `Merged · ${orderLabel(result.order)} billed together${printNote(result.printErrors)}`;
      setTransferDialog(null);
      if (keepsBill === order.id) { setOrder(result.order); setMessage(text); await reload().catch(() => {}); return; }
      carryStatus(keepsBill, text, true);
      onOpenOrder(keepsBill);
    });
  }

  function cancelOrder() {
    if (actionLock.current || billingLock.current || !window.confirm("Cancel this entire order?")) return;
    void run(async () => {
      await queued({ path: `/api/orders/${orderId}/cancel`, body: {}, label: "Cancel order" });
      onBack();
    });
  }

  function addNote(clientRef: string) {
    const row = readDraft().find((item) => item.clientRef === clientRef);
    if (row) setNoteEditor({ clientRef, name: row.name, note: row.note });
  }

  async function updatePendingItem(itemId: string, update: { qty?: number; note?: string | null }) {
    if (!order) return;
    const result = await queued<{ order: Order }>({ method: "PATCH", path: `/api/order-items/${itemId}`, body: update, lane: orderId, label: "Update order item" });
    if (result) keepLocally(result.order);
    else setMessage(`Item change saved · ${WHEN_BACK}`);
  }

  if (!order) return <p className="loading-state" role="status">Loading order…</p>;
  const useOrderControls = !captain && order.type !== "zomato";
  const query = search.toLocaleLowerCase().trim();
  // The items inside a combo show under its line, not as lines of their own.
  const lines = groupAddonLines(order.items.filter((item) => !item.parentItemId));
  const popular = new Set(popularIds);
  // "Goes well with": dishes often on the same bill as what this order already has, added in the size most ordered.
  const suggestions = order.status !== "open" ? [] : suggestTogether([...lines.filter((item) => !item.addonOfItemId && item.status !== "cancelled"), ...draft], pairs, products).flatMap(({ productId, variantId }): Array<{ productId: string; variantId: string | null; name: string; pricePaise: number }> => {
    const dish = products.find((p) => p.id === productId);
    if (!dish || dish.addonOnly || dish.kind === "combo") return [];
    const sizes = dish.variants.filter((v) => v.isActive);
    const size = sizes.find((v) => v.id === variantId) ?? sizes[0];
    if (!size) return dish.variants.length ? [] : [{ productId, variantId: null, name: dish.name, pricePaise: dish.pricePaise }];
    return [{ productId, variantId: size.id, name: `${dish.name} (${size.name})`, pricePaise: size.pricePaise }];
  });
  const activeProducts = withPopularFirst(products.filter((p) => !p.addonOnly && (selectedCat === "all" || p.categoryId === selectedCat) && `${p.name} ${p.variants.map((v) => v.name).join(" ")}`.toLocaleLowerCase().includes(query)), popularIds);
  const separateDrinks = lines.filter(i => i.alcohol && i.barPolicy?.separateInvoices && i.status !== "cancelled");
  const needsSeparateBill = order.status === "open" && separateDrinks.length > 0 && lines.some(i => !i.alcohol && i.status !== "cancelled");
  const barTab = lines.some(i => i.bar && i.status !== "cancelled") || draft.some(d => d.productId.startsWith("bar:"));
  const barTest = lines.some(i => i.bar && !i.barPolicy && i.status !== "cancelled") ||
    draft.some(d => d.productId.startsWith("bar:") && !d.variantId?.startsWith("live:"));
  const barPending = lines.some(i => i.bar && i.status === "pending" && !i.held) ||
    draft.some(d => d.productId.startsWith("bar:") && !d.held);
  const foodPending = sendableLines(order.items, products).some(i => !i.bar) ||
    draft.some(d => !d.held && !d.productId.startsWith("bar:") && cartRowForKitchen(d, products));
  const ticketLabel = barPending ? foodPending ? "KOT + BOT" : "BOT" : "KOT";
  const sendLabel = barPending ? foodPending ? "Send to kitchen and bar" : "Send to bar" : "Send to kitchen";
  const hasSentItems = order.items.some((i) => i.status === "sent");
  const canCancelOrder = order.status === "open" && !hasSentItems;
  const total = order.items.filter((i) => i.status !== "cancelled").reduce((sum, i) => sum + i.pricePaise * i.qty, 0);
  // Drafts can survive a menu edit or application upgrade. Only saved order
  // lines have a price snapshot; show current service prices for unsaved lines.
  const pricedDraft = draft.map((item) => {
    const product = products.find((p) => p.id === item.productId);
    const priced = item.variantId ? product?.variants.find((v) => v.id === item.variantId) : product;
    const extra = product?.combo && item.comboPicks ? comboExtraPaise(product.combo, item.comboPicks) : 0;
    return { ...item, addons: pickedAddons(addonGroupsByProduct[item.productId] ?? [], item.addonPicks ?? []), pricePaise: priced ? priced.pricePaise + extra : item.pricePaise };
  });
  const draftTotal = order.status === "open" ? pricedDraft.reduce((sum, item) => sum + (item.pricePaise + addonTotal(item.addons)) * item.qty, 0) : 0;
  const itemCount = (order.status === "open" ? draft.reduce((sum, item) => sum + item.qty, 0) : 0) + lines.filter((item) => !item.addonOfItemId && item.status !== "cancelled").reduce((sum, item) => sum + item.qty, 0);
  const hasKitchenPending = sendableLines(order.items, products).length > 0;
  /** KOT has something to do: an un-held cart row, or a saved kitchen dish that is not held. */
  const canSendKitchen = draft.some((row) => !row.held) || hasKitchenPending;
  const held = heldTargets(order.items, draft, products);
  const { showHold, showFire } = holdControls(holdOrders, held.count);
  const kitchenLineIds = new Set(kitchenLines(order.items, products).map((item) => item.id));
  const kotDone = (item: OrderItem) => order.kots.some((kot) => kot.id === item.kotId && kot.doneAt);
  // A combo is ready when every kitchen dish in it is.
  const itemStatus = (item: OrderItem) => {
    if (!captain || item.status !== "sent") return item.status;
    const cooked = order.items.filter((held) => held.parentItemId === item.id && held.status !== "cancelled" && held.kotId);
    return (cooked.length ? cooked.every(kotDone) : kotDone(item)) ? "ready" : item.status;
  };

  const compactDineIn = useOrderControls && order.type === "dine_in";
  const headerInMenu = (isQuick || compactDineIn) && order.status === "open" && lane.entries.length === 0;
  const orderHeader = <div className="page-header order-header">
      {captain && <button className="captain-back" {...shortcutProps("tables")} title={shortcut("tables", "Return to tables")} aria-label="Return to tables" disabled={locked} onClick={() => { if (canLeave()) onBack(); }}>←</button>}
      <div><h2>{order.type === "dine_in" ? `${orderLabel(order)} · ${order.splitLabel ?? "A"}` : order.type === "zomato" ? zomatoLabel(order.zomatoOrderId) : order.orderTypeName ?? "Takeaway"}<span className={`status ${order.status}`}>{order.status}</span>{lane.entries.length > 0 && <span className={`status saved-actions${lane.needsReview ? " attention" : ""}`} title="Saved on this device, waiting to reach the hub">{lane.needsReview ? "Needs review" : `${lane.entries.length} saved`}</span>}</h2>
        {/* Captains serve their own tables; reassigning is a counter decision. */}
        {!useOrderControls && (user.role === "waiter" && order.type === "dine_in" && order.status === "open" && !order.captainName ? <div className="order-captain-picker">
          <span>Captain</span>
          <button type="button" disabled={locked} onClick={() => chooseCaptain(user.id)}>Assign to me</button>
        </div> : user.role !== "waiter" && order.type === "dine_in" && order.status === "open" ? <div className="order-captain-picker">
          <span>Captain</span>
          <button type="button" aria-label="Captain for this order" aria-haspopup="dialog" aria-expanded={captainPickerOpen} disabled={locked}
            onClick={() => { setCaptainError(""); setCaptainPickerOpen(true); }}>
            <span>{order.captainName || "Select captain"}</span><span aria-hidden="true">⌄</span>
          </button>
        </div> : order.captainName && <p className="muted">Captain: {order.captainName}</p>)}
        {!captain && !useOrderControls && crm && <OrderCustomer order={order} canAdd={userCan(user, "customers.manage")} disabled={locked} onSaved={(saved) => { setOrder(saved); setMessage(saved.customer ? `Customer: ${saved.customer.name}` : "Customer removed."); }} />}
        {!captain && crm && order.status === "open" && order.customer && userCan(user, "customers.read") && <CustomerUsual customer={order.customer} products={products} disabled={locked}
          onOrder={new Set([...lines.filter((item) => !item.addonOfItemId && item.status !== "cancelled").map((item) => item.productId), ...draft.map((item) => item.productId)])}
          onAdd={(product, variant) => product.kind === "combo" ? chooseCombo(product) : addToDraft(product.id, variant?.id ?? null, variant ? `${product.name} (${variant.name})` : product.name, variant ? variant.pricePaise : product.pricePaise)}
          onRepeat={repeatLastOrder} />}
        {!useOrderControls && order.type === "parcel" && order.status === "open" && takeawayTypes.length > 1 && <label className="order-type-picker">Order type <select value={order.orderTypeId} disabled={locked} onChange={(e) => chooseOrderType(e.target.value)}>
          {takeawayTypes.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </select></label>}
        {isQuick && order.status === "open" && <p className="muted">Checkout sends kitchen items automatically.</p>}</div>
      {captain ? <OverflowMenu label="More">
        {order.status === "open" && showHold && <button {...shortcutProps("hold")} title={shortcut("hold", "Save this order for any device and return to tables")} disabled={locked} onClick={() => void holdOrder()}>Hold & return to tables</button>}
        {order.status === "open" && draft.length > 0 && <button disabled={locked} {...shortcutProps("save_items")} title={shortcut("save_items", "Save without sending to kitchen")} onClick={punch}>Save items only</button>}
        {order.type === "dine_in" && order.status === "open" && <button disabled={locked} onClick={() => void newSplit()}>New split on this table</button>}
        {order.type === "dine_in" && order.status === "open" && <button disabled={locked} onClick={() => openTransfer("move")}>Move table…</button>}
        {order.type === "dine_in" && order.status === "open" && <button disabled={locked} onClick={() => openTransfer("merge")}>Merge…</button>}
        {canCancelOrder && <button disabled={locked} onClick={cancelOrder}>Cancel order</button>}
      </OverflowMenu> : <div className="actions">
      {!isQuick && !compactDineIn && <>
        <TerminalClock />
        <span className="pos-order-meta">{PRICE_TIER_LABELS[order.priceTier]} · {user.name}</span>
      </>}
      {!useOrderControls && order.status === "open" && showHold && <button {...shortcutProps("hold")} title={shortcut("hold", isQuick ? "Keep this order in My Orders and start a takeaway for the next customer" : "Save this order for any device and return to tables")} disabled={locked} onClick={() => void holdOrder()}>{shortcut("hold", "Hold")}</button>}
      {order.type === "dine_in" && order.status === "open" && <OverflowMenu label="Table actions">
        <button onClick={() => void newSplit()} disabled={locked}>+ Split</button>
        <button onClick={() => openTransfer("move")} disabled={locked}>Move table…</button>
        <button onClick={() => openTransfer("merge")} disabled={locked}>Merge…</button>
      </OverflowMenu>}
      {!isQuick && !compactDineIn && <button title="Return to the previous screen" disabled={locked} onClick={() => { if (canLeave()) onBack(); }}>← Back</button>}
      </div>}
    </div>;

  return <section className={`screen order-screen${useOrderControls ? " order-with-summary" : ""}${headerInMenu ? " order-header-in-menu" : ""}`}>
    {!headerInMenu && orderHeader}
    <WorkspaceDialog open={captainPickerOpen} title="Choose captain" className="order-captain-dialog" busy={locked}
      onClose={() => { if (!actionLock.current && !billingLock.current) setCaptainPickerOpen(false); }}>
      <p>Captain for {orderLabel(order)} · {order.splitLabel ?? "A"}</p>
      {captainError && <div className="error-message" role="alert">{captainError}</div>}
      {order.status !== "open" ? <p role="status">This order is no longer open. Captain assignment is closed.</p> : <>
        {order.captainId && !captains.some((c) => c.id === order.captainId) && <p className="muted">{order.captainName} is inactive. Choose another captain or remove the assignment.</p>}
        {!captains.length && <p className="muted">No active captains. Add or activate a Captain / waiter in Users &amp; captains.</p>}
        <div className="order-captain-options" role="group" aria-label="Available captains" aria-busy={pending}>
          {captains.map((c) => <button type="button" key={c.id} disabled={locked} aria-pressed={order.captainId === c.id} onClick={() => chooseCaptain(c.id)}>
            <span>{c.name}</span>{order.captainId === c.id && <span className="muted">Selected</span>}
          </button>)}
          <button type="button" disabled={locked} aria-pressed={!order.captainId} onClick={() => chooseCaptain(null)}>
            <span>No captain</span>{!order.captainId && <span className="muted">Selected</span>}
          </button>
        </div>
        {pending && <p role="status">Saving captain…</p>}
      </>}
    </WorkspaceDialog>
    <MoveTableDialog open={transferDialog === "move" && order.status === "open"} order={order} busy={locked} error={transferError} refreshSignal={transferSignal}
      onClose={() => { if (!actionLock.current && !billingLock.current) setTransferDialog(null); }} onConfirm={moveTable} />
    <MergeOrderDialog open={transferDialog === "merge" && order.status === "open"} order={order} busy={locked} error={transferError} refreshSignal={transferSignal}
      onClose={() => { if (!actionLock.current && !billingLock.current) setTransferDialog(null); }} onConfirm={mergeOrders} />
    <div className="error-message" role="alert">{error}</div>
    {copyAt !== null && <p className="alert offline-banner" role="status">Working offline · showing this device's copy from {new Date(copyAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}. Actions are saved and sent when the connection returns.</p>}
    {order.status !== "settled" && order.status !== "cancelled" && order.stockWarnings?.length > 0 && <details className="alert order-stock-warning">
      <summary>Low stock · {order.stockWarnings.length} ingredients. Ordering is still available.</summary><ul>{order.stockWarnings.map((item) => <li key={item.id}>{item.name}: {item.qty} {item.unit} remaining</li>)}</ul>
    </details>}
    {order.status === "open" && <div className="order-pane-switch" aria-label="Order view">
      <button aria-pressed={mobilePane === "menu"} aria-controls="order-menu" onClick={() => setMobilePane("menu")}>Menu</button>
      <button aria-pressed={mobilePane === "cart"} aria-controls="order-cart" onClick={() => setMobilePane("cart")}>Order · {itemCount}</button>
    </div>}
    <div className={`order-layout ${order.status === "open" ? `show-${mobilePane}` : "closed-order"}`}>
      {order.status === "open" && <section className={`menu-browser menu-view-${menuView}`} id="order-menu" aria-label="Menu">
        <div className="menu-toolbar">
          {headerInMenu && orderHeader}
          <div className="menu-heading"><h3>Menu</h3><span>{PRICE_TIER_LABELS[order.priceTier]} prices · {activeProducts.length} dishes</span></div>
          <div className="search-field"><Icon name="search" size={16} /><input ref={menuSearch} autoFocus={!captain} aria-label="Search menu" placeholder={captain ? "Search dishes or variants" : "Search items · Enter to add"} value={search} onChange={(e) => { setSearch(e.target.value); if (e.target.value) setSelectedCat("all"); }} onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Enter") {
              event.preventDefault();
              const first = menuResults.current?.querySelector<HTMLButtonElement>("button.menu-card:not(:disabled)");
              if (first?.dataset.bar) first.focus(); else first?.click();
            }
            if (event.key === "Escape") { event.preventDefault(); setSearch(""); }
          }} /></div>
          <div className="menu-view-controls" role="group" aria-label="Menu view">
            {(["grid", "list", "tile"] as const).map((view) => <button type="button" key={view} aria-pressed={menuView === view} aria-label={`${view[0]!.toUpperCase()}${view.slice(1)} view`} onClick={() => { setMenuView(view); savePreference("masalapos.menu-view", view); }}>
              <Icon name={view} size={18} /><span>{view[0]!.toUpperCase()}{view.slice(1)}</span>
            </button>)}
          </div>
        </div>
        <div className="category-rail" role="group" aria-label="Menu categories">
          <button aria-pressed={selectedCat === "all"} onClick={() => setSelectedCat("all")}>All items</button>
          {categories.map((category) => <button key={category.id} title={category.name} aria-pressed={selectedCat === category.id} onClick={() => setSelectedCat(category.id)}>{category.name}</button>)}
        </div>
        <div className="menu-results" ref={menuResults} role="region" tabIndex={0} aria-label="Menu items"><div className="menu-grid">{activeProducts.flatMap((p) => {
          const variants = p.variants.filter(v => v.isActive && (!p.barCategory || !query ||
            (p.name + " " + v.name).toLocaleLowerCase().includes(query)));
          const isPopular = popular.has(p.id);
          function card(key: string, pricePaise: number, onAdd: () => void, portion?: string, portionLabel = portion) {
            const price = `₹${paiseToRupees(pricePaise)}`;
            return <button key={key} data-bar={p.barCategory} className={`menu-card${p.isSoldOut ? " sold-out" : ""}${isPopular ? " popular" : ""}`} disabled={p.isSoldOut || locked}
              aria-label={portionLabel ? `${p.isSoldOut ? "Sold out:" : "Add"} ${p.name}, ${portionLabel}, ${price}` : undefined} onClick={onAdd}>
              <div className="menu-card-top">
                {p.barCategory ? <span className="menu-popular-label">BAR{!p.barLive && " · TEST"}</span> :
                  <span className={`veg-indicator ${p.isVeg ? "" : "non-veg"}`}>{p.isVeg ? "VEG" : "NON-VEG"}</span>}
                {isPopular && <span className="menu-popular-label">Popular</span>}
                {p.isSoldOut && <span className="menu-sold-out-label">Sold out</span>}
              </div>
              <MenuCardPhoto key={`${photoAttempt}:${p.photoUrl}`} src={p.photoUrl} />
              <div className="menu-card-name">{p.name}{portion !== undefined && <small className="menu-card-portion">{portion}</small>}</div>
              <div className="menu-card-bottom"><span>{price}</span><span className="add-indicator"><Icon name="plus" size={16} /></span></div>
            </button>;
          }
          if (p.kind === "combo") return [card(p.id, p.pricePaise, () => chooseCombo(p), "Combo", "combo")];
          if (p.barCategory && !variants.length) return [];
          if (variants.length) return variants.map((v) => card(`${p.id}.${v.id}`, v.pricePaise, () => addToDraft(p.id, v.id, `${p.name} (${v.name})`, v.pricePaise), v.name));
          return [card(p.id, p.pricePaise, () => addToDraft(p.id, null, p.name, p.pricePaise))];
        })}</div>
        {!activeProducts.length && <div className="empty-state"><Icon name="search" size={32} /><h3>No menu items found</h3></div>}</div>
      </section>}
      <aside className="order-cart" id="order-cart" aria-label="Current order">
        {needsSeparateBill && <div>
          <p>Send all drinks, then split the tab. Bill and settle each tab separately.</p>
          <button className="primary" disabled={locked || !!draft.length || !!lane.entries.length || separateDrinks.some(i => i.status !== "sent")}
            onClick={() => void run(async () => {
              const itemIds = separateDrinks.map(i => i.id).sort();
              const key = "alcohol:" + itemIds.join(",");
              const clientRef = transferRefs.current.get(key) ?? uuid();
              transferRefs.current.set(key, clientRef);
              const result = await apiFetch<{ order: Order; alcoholOrder: Order }>(`/api/orders/${order.id}/separate-alcohol`,
                { method: "POST", body: JSON.stringify({ itemIds, clientRef }) });
              transferRefs.current.delete(key);
              setOrder(result.order);
              setMessage("Alcohol moved to tab " + result.alcoholOrder.splitLabel + ". Bill this tab, then open the alcohol tab from Tables.");
            })}>Separate alcohol invoice</button>
        </div>}
        <div className="cart-heading"><h3>{barTab ? "Running tab" : "Current order"} <span>{itemCount} {itemCount === 1 ? "item" : "items"}</span></h3><Icon name={order.type === "dine_in" ? "tables" : "bag"} size={17} /></div>
        {useOrderControls && <TableSummaryControls key={order.id} user={user} order={order} disabled={locked}
          onHoldOrder={() => void holdOrder()}
          onBusyChange={(value) => { actionLock.current = value; setPending(value); }}
          onSaved={async (saved) => { keepLocally(saved); if (saved.type !== order.type || saved.priceTier !== order.priceTier) await reload(); }}
          onRefresh={reload} onClose={() => { if (canLeave()) onBack(); }}
          onDeleteOrder={async (reason) => { await queued({ path: `/api/orders/${orderId}/cancel`, body: { reason }, label: "Cancel order" }); if (!saveDraft([])) throw new Error("Order cancelled, but the local cart could not be cleared."); }} />}
        <div className="cart-items" ref={cartItems} role="region" tabIndex={0} aria-label="Order items">
        {useOrderControls && order.notes && <p className="table-order-note"><strong>Order notes</strong>{order.notes}</p>}
        {order.status === "open" && (draft.length > 0 || order.items.length === 0) && <div className="cart-section">
          <h3>{captain ? "Not sent" : "Cart"} ({draft.length} items)</h3>
          {pricedDraft.map((d) => <div className="cart-row draft-row" key={d.clientRef}>
            <button className="cart-item-name" title={d.note ? d.name + ": " + d.note : "Add note for " + d.name} aria-label={"Note for " + d.name} disabled={locked || queuedRefs.has(d.clientRef)} onClick={() => addNote(d.clientRef)}><strong>{d.name}</strong><AddonLines addons={d.addons} qty={d.qty} />{d.contents && <small className="cart-combo-contents">{d.contents.join(", ")}</small>}{d.note ? <small>{d.note}</small> : <small>Add notes</small>}</button>
            <QtyStepper name={d.name} value={d.qty} disabled={locked || queuedRefs.has(d.clientRef)} onChange={(qty) => updateDraft(d.clientRef, { qty })} />
            <span className="pos-money">₹{paiseToRupees(d.pricePaise * d.qty)}{useOrderControls && <small>₹{paiseToRupees(d.pricePaise)} each</small>}</span>
            {showHold && cartRowForKitchen(d, products) && !(useOrderControls && d.held) && <button className="cart-hold" aria-pressed={!!d.held} title={d.held ? `Release ${d.name} for the next KOT` : `Hold ${d.name} back from the kitchen`} aria-label={`${d.held ? "Release" : "Hold"} ${d.name}`} disabled={locked || queuedRefs.has(d.clientRef)} onClick={() => updateDraft(d.clientRef, { held: !d.held })}>{d.held ? "Held" : "Hold"}</button>}
            <button className="cart-remove" title={"Remove " + d.name} aria-label={"Remove " + d.name} disabled={locked || queuedRefs.has(d.clientRef)} onClick={() => removeDraft(d.clientRef)}>×</button>
            {useOrderControls && d.held && <button className="order-held-banner" aria-label={`Release ${d.name}`} disabled={locked || queuedRefs.has(d.clientRef)} onClick={() => updateDraft(d.clientRef, { held: false })}><Icon name="pause" size={16} />Item on hold. Tap here to release</button>}
            {queuedRefs.has(d.clientRef) && <small className="cart-row-notice">{lane.kitchenRefs.has(d.clientRef) ? "Saved · sends when back online" : "Saved to send"}</small>}
          </div>)}
        </div>}
        {lines.length > 0 && <div className="cart-section">
          <h3>{captain ? "Saved items" : "Punched items"}</h3>
          {lines.map((item) => <div className="cart-row saved-row" key={item.id} style={{ opacity: item.status === "cancelled" ? .5 : 1 }}>
            <div className="saved-item-name"><strong className={item.addonOfItemId ? "addon-line" : ""}>{item.addonOfItemId ? "+ " : ""}{item.qty} × {item.name}</strong>{item.bar && item.kotId && <small>BOT #{order.kots.find(k => k.id === item.kotId)?.kotNo}{!item.barPolicy && " · TEST"}</small>}{isComboLine(order.items, item) && <small className="cart-combo-contents">{comboContents(order.items, item).join(", ")}</small>}<span className={`status ${item.held && item.status === "pending" ? "held" : itemStatus(item)}`}>{item.held && item.status === "pending" ? "held" : itemStatus(item)}</span>{item.note && <small>{item.note}</small>}{item.cancelReason && <small className="danger-text">Cancelled: {item.cancelReason}</small>}{lane.itemActions.has(item.id) ? <small className="cart-row-notice">{lane.itemActions.get(item.id)} · saved</small> : item.clientRef && lane.kitchenRefs.has(item.clientRef) && <small className="cart-row-notice">Kitchen send saved</small>}</div>
            {useOrderControls && order.status === "open" && item.status === "pending" && !item.addonOfItemId && <QtyStepper name={item.name} value={item.qty} disabled={locked || lane.itemActions.has(item.id)} onChange={(qty) => { if (qty !== item.qty) void run(() => updatePendingItem(item.id, { qty })); }} />}
            <span className="pos-money">₹{paiseToRupees(item.pricePaise * item.qty)}{useOrderControls && <small>₹{paiseToRupees(item.pricePaise)} each</small>}</span>
            {useOrderControls && order.status === "open" && item.status === "pending" && <button className="saved-item-note" aria-label={`Note for ${item.name}`} disabled={locked || lane.itemActions.has(item.id)} onClick={() => setNoteEditor({ clientRef: item.id, savedItemId: item.id, name: item.name, note: item.note ?? "" })}><Icon name="note" size={14} />{item.note ? "Edit notes" : "Add notes"}</button>}
            {order.status === "open" && item.status === "pending" && !item.addonOfItemId && item.held && <button className="saved-item-fire" title={`Send ${item.name} to the kitchen now`} aria-label={`Fire ${item.name}`} disabled={locked} onClick={() => fireItem(item)}>Fire</button>}
            {order.status === "open" && item.status === "pending" && !item.addonOfItemId && showHold && (item.held || kitchenLineIds.has(item.id)) && !(useOrderControls && item.held) && <button className="cart-hold" aria-pressed={!!item.held} title={item.held ? `Release ${item.name} for the next KOT` : `Hold ${item.name} back from the kitchen`} aria-label={`${item.held ? "Release" : "Hold"} ${item.name}`} disabled={locked} onClick={() => toggleHeld(item)}>{item.held ? "Held" : "Hold"}</button>}
            {order.status === "open" && item.status === "sent" && !item.addonOfItemId && !order.items.some((child) => child.addonOfItemId === item.id) && !isComboLine(order.items, item) && <button className="saved-item-edit" title={"Change " + item.name} aria-label={"Change " + item.name} disabled={locked} onClick={() => editSentItem(item)}>Edit</button>}
            {order.status === "open" && item.status !== "cancelled" && (item.status === "pending" || userCan(user, "orders.cancel_sent")) && <button className="saved-item-cancel" title={"Cancel " + item.name} aria-label={"Cancel " + item.name} disabled={locked} onClick={() => cancelItem(item)}>×</button>}
            {useOrderControls && order.status === "open" && item.status === "pending" && !item.addonOfItemId && item.held && <button className="order-held-banner" aria-label={`Release ${item.name}`} disabled={locked || lane.itemActions.has(item.id)} onClick={() => toggleHeld(item)}><Icon name="pause" size={16} />Item on hold. Tap here to release</button>}
          </div>)}
        </div>}
        </div>
        <div className="cart-footer">
        {suggestions.length > 0 && <div className="cart-suggestions" role="group" aria-labelledby="cart-suggestions-title"><span id="cart-suggestions-title">Goes well with this order</span>
          <div>{suggestions.map((dish) => <button key={dish.productId} disabled={locked} aria-label={`Also add ${dish.name}, ₹${paiseToRupees(dish.pricePaise)}`} onClick={() => addToDraft(dish.productId, dish.variantId, dish.name, dish.pricePaise)}><Icon name="plus" size={14} />{dish.name}<span className="pos-money">₹{paiseToRupees(dish.pricePaise)}</span></button>)}</div>
        </div>}
        {message && <p className="captain-message" role="status"><Icon name="check" size={16} />{message}</p>}
        <div className="cart-total">{useOrderControls && <p className="order-total-count">Total number of items <strong>{itemCount}</strong></p>}<div><span>Items subtotal</span><span>₹{paiseToRupees(total + draftTotal)}</span></div>{order.status === "open" && draft.length > 0 && <p>Includes ₹{paiseToRupees(draftTotal)} in cart</p>}</div>
        {order.status === "open" && (captain ? <div className="cart-actions captain-send"><button className="primary button-icon" {...shortcutProps("send_kitchen")} title={shortcut("send_kitchen", sendLabel)} onClick={sendToKitchen} disabled={locked || !canSendKitchen}><Icon name="kitchen" size={16} />{pending ? "Saving & sending…" : sendLabel}</button>{showFire && <button className="fire-held" disabled={locked} onClick={fireAll}>Fire all held ({held.count})</button>}</div> : <div className="cart-actions">
          {(useOrderControls || (!isQuick && draft.length > 0)) && <button className="primary" {...shortcutProps("save_items")} title={shortcut("save_items", "Save draft items to order")} onClick={punch} disabled={locked || !draft.length}>{shortcut("save_items", useOrderControls ? "Save order" : "Punch")}</button>}
          {!isQuick && <button className="primary soft button-icon" {...shortcutProps("send_kitchen")} title={shortcut("send_kitchen", sendLabel)} onClick={sendToKitchen} disabled={locked || !canSendKitchen}><Icon name="kitchen" size={15} />{shortcut("send_kitchen", ticketLabel)}</button>}
          {showFire && <button className="fire-held" disabled={locked} onClick={fireAll}>Fire all held ({held.count})</button>}
          {!useOrderControls && canCancelOrder && <button className="text-button" onClick={cancelOrder} disabled={locked}>Cancel order</button>}
        </div>)}
        {barTest && <p className="table-order-blocker">Bar test tab · Cancel test drinks before checkout.</p>}
        {!barTest && !captain && userCan(user, "bills.create") && <BillingPanel checkoutLabel={useOrderControls ? "Checkout" : undefined} role={user.role} order={order} hasDraft={draft.length > 0} onChanged={reload} onPrepare={isQuick ? prepareCheckout : undefined} heldCount={held.count} onFireHeld={async () => { if ((await fireHeld()).saved) throw new Error(SAVED_NOT_BILLED); await reload(); }} disabled={pending} onGoToTables={order.type === "dine_in" ? () => { if (canLeave()) onBack(); } : undefined} onClosed={() => { if (canLeave()) onBack(); }} onBusyChange={(value) => { billingLock.current = value; setBillingBusy(value); }} />}
        {isQuick && order.status === "settled" && onNextTakeaway && <button className="primary next-takeaway" {...shortcutProps("takeaway")} title={shortcut("takeaway", "Next takeaway")} disabled={locked} onClick={() => { if (canLeave()) onNextTakeaway(); }}>Next takeaway</button>}
        </div>
      </aside>
    </div>
    {order.status === "open" && mobilePane === "menu" && <button className="mobile-cart-link" onClick={() => { focusCartOnSwitch.current = true; setMobilePane("cart"); }}><span>{captain ? "Review order" : "View cart"} · {itemCount} items</span><strong>₹{paiseToRupees(total + draftTotal)}</strong></button>}
    <WorkspaceDialog open={addonPicking !== null} title={addonPicking ? `Add-ons · ${addonPicking.name}` : "Choose add-ons"} className="combo-dialog" busy={locked} onClose={() => setAddonPicking(null)}>
      {addonPicking && (() => {
        const groups = addonGroupsByProduct[addonPicking.productId] ?? [];
        const product = products.find((value) => value.id === addonPicking.productId);
        const problem = !product || product.isSoldOut || product.addonOnly ? "This dish is unavailable." : addonPickProblem(groups, addonPicking.picks);
        return <form onSubmit={(event) => { event.preventDefault(); if (locked || problem) return; addToDraft(addonPicking.productId, addonPicking.variantId, addonPicking.name, addonPicking.pricePaise, undefined, addonPicking.picks); setAddonPicking(null); }}>
          <AddonChoices groups={groups} picks={addonPicking.picks} disabled={locked} onChange={(picks) => setAddonPicking({ ...addonPicking, picks })} />
          <div className="combo-dialog-footer"><p role="status">{problem ?? "Ready to add"}</p><button className="primary" disabled={locked || !!problem}>Add · ₹{paiseToRupees(addonPicking.pricePaise + addonTotal(pickedAddons(groups, addonPicking.picks)))}</button></div>
        </form>;
      })()}
    </WorkspaceDialog>
    <WorkspaceDialog open={comboPicking !== null} title={comboPicking ? `Choose · ${comboPicking.product.name}` : "Choose combo items"} className="combo-dialog" busy={locked} onClose={() => setComboPicking(null)}>
      {comboPicking && (() => {
        const groups = comboPicking.product.combo ?? [];
        const problem = comboPickProblem(groups, comboPicking.picks);
        const price = comboPicking.product.pricePaise + comboExtraPaise(groups, comboPicking.picks);
        return <form onSubmit={(event) => { event.preventDefault(); if (!locked) addCombo(comboPicking.product, comboPicking.picks); }}>
          <ComboChoices groups={groups} picks={comboPicking.picks} disabled={locked} money={(paise) => `₹${paiseToRupees(paise)}`} onChange={(picks) => setComboPicking({ ...comboPicking, picks })} />
          <div className="combo-dialog-footer"><p role="status">{problem ?? "Ready to add"}</p>
            <div><button type="button" onClick={() => setComboPicking(null)}>Cancel</button> <button className="primary" disabled={locked || problem !== null}>Add · ₹{paiseToRupees(price)}</button></div></div>
        </form>;
      })()}
    </WorkspaceDialog>
    {barChange && <WorkspaceDialog open title={barChange.item.name} onClose={() => setBarChange(null)} busy={locked}>
      <form className="bar-stock-form" onSubmit={event => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        const { item, keep } = barChange;
        const removing = keep < item.qty;
        const removed = removing ? { reason: String(fields.get("reason")).trim(), barDisposition: fields.get("disposition"), expectedQty: item.qty } : {};
        const note = String(fields.get("note") ?? "").trim() || null;
        if (!removing && note === item.note) { setBarChange(null); return; }
        const path = "/api/order-items/" + item.id + (keep ? "/edit-sent" : "/cancel");
        const body = keep ? { clientRef: uuid(), ...removed, ...(removing ? { qty: keep } : {}), note, print: true } : removed;
        setBarChange(null);
        void run(async () => {
          const result = await queued<{ printError?: string }>({ path, body, lane: orderId, label: "Change " + item.name });
          setMessage(!result ? "Drink change saved · " + WHEN_BACK : result.printError ?? "Bar ticket updated.");
        });
      }}>
        {userCan(user, "orders.cancel_sent") && <label>Servings to keep on the tab
          <select value={barChange.keep} onChange={e => setBarChange({ ...barChange, keep: Number(e.target.value) })}>
            {Array.from({ length: barChange.item.qty + 1 }, (_, qty) => <option value={qty} key={qty}>{qty || "0 · Cancel all"}</option>)}
          </select></label>}
        {barChange.keep > 0 && <label>Bar instructions<input name="note" maxLength={200} defaultValue={barChange.item.note ?? ""} /></label>}
        {barChange.keep < barChange.item.qty && <>
          <label>Removed servings ({barChange.item.qty - barChange.keep})
            <select required name="disposition" defaultValue="">
              <option value="">Choose what happened</option>
              <option value="unpoured">Unpoured · No stock change</option>
              <option value="wasted" disabled={!userCan(user, "stock.manage")}>Poured and discarded · Record waste</option>
            </select></label>
          {!userCan(user, "stock.manage") && <p>A stock manager must cancel poured drinks.</p>}
          <label>Reason<input name="reason" maxLength={200} required /></label>
        </>}
        <button className="primary" disabled={locked}>{barChange.keep ? "Save changes" : "Cancel drinks"}</button>
      </form>
    </WorkspaceDialog>}
    <WorkspaceDialog open={noteEditor !== null} title={`Cooking note${noteEditor ? ` · ${noteEditor.name}` : ""}`} onClose={() => setNoteEditor(null)} busy={locked} className="captain-dialog captain-note-dialog">
      {noteEditor && <form onSubmit={(event) => { event.preventDefault(); if (locked || queuedRefs.has(noteEditor.clientRef)) return;
        if (noteEditor.savedItemId) { const { savedItemId, note } = noteEditor; void run(async () => { await updatePendingItem(savedItemId, { note: note.trim() || null }); setNoteEditor(null); }); }
        else { updateDraft(noteEditor.clientRef, { note: noteEditor.note.trim() }); setNoteEditor(null); }
      }}>
        <label>Instructions for the kitchen<textarea aria-label="Cooking instructions" maxLength={200} rows={3} disabled={locked} value={noteEditor.note} onChange={(event) => setNoteEditor({ ...noteEditor, note: event.target.value })} /></label>
        <div className="captain-note-chips">{["Less spicy", "No onion", "No garlic"].map((note) => <button type="button" key={note} disabled={locked} onClick={() => setNoteEditor({ ...noteEditor, note: [noteEditor.note, note].filter(Boolean).join(", ").slice(0, 200) })}>{note}</button>)}</div>
        <small>{noteEditor.note.length}/200</small><div className="captain-note-actions"><button type="button" onClick={() => setNoteEditor(null)}>Cancel</button><button className="primary" disabled={locked}>Save note</button></div>
      </form>}
    </WorkspaceDialog>
  </section>;
}
