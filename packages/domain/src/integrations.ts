import { moduleDef } from "./modules.js";
import { z } from "zod";
import type { Feature } from "./licensing.js";

/** Static registry of integrations and add-ons the Marketplace can turn on or off. Only on/off state is stored (integration_state). */
export type IntegrationId = "zomato" | "swiggy" | "kds" | "crm" | "dynamicReports" | "offers" | "barBilling";
export type IntegrationStatus = "available" | "coming_soon";

export interface IntegrationDef {
  id: IntegrationId;
  name: string;
  description: string;
  category: "delivery" | "kitchen" | "customers" | "insights" | "billing";
  status: IntegrationStatus;
  /** Page the "Set up" action opens once the integration is on; null when there is nothing to configure yet. */
  setupPage: "zomato" | null;
  /** Licence feature the plan must include before this can be turned on; absent when every plan has it. */
  feature?: Feature;
}

export interface IntegrationInfo extends IntegrationDef {
  enabled: boolean;
  /** False when the installation's plan lacks `feature`; the stored switch is kept but has no effect. */
  licensed: boolean;
  updatedAt: number | null;
}

export const INTEGRATIONS: readonly IntegrationDef[] = [
  {
    id: "zomato",
    name: "Zomato",
    description: "Receive Zomato delivery orders, review them and bill them from the counter.",
    category: "delivery",
    status: "available",
    setupPage: "zomato",
  },
  {
    id: "swiggy",
    name: "Swiggy",
    description: "Receive Swiggy delivery orders alongside your dine-in and takeaway orders.",
    category: "delivery",
    status: "coming_soon",
    setupPage: null,
  },
  {
    id: "kds",
    name: "Kitchen Display (KDS)",
    description: "Show KOTs on kitchen screens and tablets so the kitchen can see what to cook and mark tickets done.",
    category: "kitchen",
    status: "available",
    setupPage: null,
    feature: "kds",
  },
  {
    id: "crm",
    name: "CRM & Loyalty",
    description: "Customer profiles, loyalty points and tiers, customer-type discounts, feedback on receipts, segments and customer insights.",
    category: "customers",
    status: "available",
    setupPage: null,
  },
  {
    id: "dynamicReports",
    name: "Dynamic Reports",
    description: "Build your own Home dashboard: drag, resize and choose the sales, item and live service widgets you want, each with its own period.",
    category: "insights",
    status: "available",
    setupPage: null,
  },
  {
    id: "offers",
    name: "Offers",
    description: "Offers that apply on bills by themselves: buy X get Y, item and category discounts, and bill discounts above a minimum.",
    category: "customers",
    status: "available",
    setupPage: null,
  },
  {
    id: "barBilling",
    name: moduleDef("barBilling").name,
    description: moduleDef("barBilling").description,
    category: "billing",
    status: "available",
    setupPage: null,
  },
];

export const IntegrationToggle = z.object({ enabled: z.boolean() }).strict();
export type IntegrationToggleInput = z.infer<typeof IntegrationToggle>;

export function isIntegrationId(id: string): id is IntegrationId {
  return INTEGRATIONS.some((integration) => integration.id === id);
}
