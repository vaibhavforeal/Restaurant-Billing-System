import { config } from '../config';

const both = 'Basic and Pro';
const ink = '#1c1714';

export const modules = [
  { id: 'billing', kind: 'bill', name: 'Billing', plan: both, color: '#f58a07', fg: ink,
    lines: ['Add dishes and review discounts before you issue the bill.', 'Show a UPI QR code on the receipt or split the payment across cash, card and UPI.'] },
  { id: 'tables', kind: 'tables', name: 'Tables', plan: both, color: '#ffc21a', fg: ink,
    lines: ['See which tables are free and which are waiting to pay.', 'Open a table to check the order and running total.'] },
  { id: 'captain', kind: 'captain', name: 'Captain', plan: both, color: '#ffb35c', fg: ink,
    lines: ['Take orders at the table with an Android phone.', 'Send a kitchen order ticket with the guest’s instructions over the restaurant network.'] },
  { id: 'kitchen', kind: 'kitchen', name: 'Kitchen', plan: 'Pro', color: '#ffe2b5', fg: ink,
    lines: ['Read incoming tickets and special requests on the kitchen display.', 'Mark tickets done as dishes leave the kitchen.'] },
  { id: 'stock', kind: 'stock', name: 'Stock', plan: both, color: '#ffd89a', fg: ink,
    lines: ['Check ingredient balances and spot low stock before service.', 'With Pro, link recipes to dishes to track ingredient use and cost.'] },
  { id: 'reports', kind: 'reports', name: 'Reports', plan: both, color: '#c2410c', fg: '#ffffff',
    lines: ['Compare daily sales with the amounts collected by cash, card and UPI.', 'Review GST totals and export reports for your accountant.'] },
  { id: 'orders', kind: 'orders', name: 'Orders', plan: both, color: '#ffca83', fg: ink,
    lines: ['Keep takeaway orders in view from the first ticket to pickup.', 'Enter delivery platform orders manually and reconcile payouts from a CSV file.'] },
];

export const board = {
  heading: 'From the first order to the last bill.',
  tiles: [
    { id: 'qr', name: 'UPI on the bill', line: 'Guests scan to pay the balance due.' },
    { id: 'split', name: 'Split payments', line: 'One bill, several ways to pay.' },
    { id: 'credit', name: 'Credit notes', line: 'Trace a refund to its bill.' },
    { id: 'gst', name: 'GST exports', line: 'Prepare GSTR-1 and GSTR-3B reports.' },
    { id: 'low', name: 'Low stock', line: 'See what needs a refill.' },
    { id: 'loyal', name: 'Loyalty', line: 'Reward returning guests with points.' },
    { id: 'backup', name: 'Local backups', line: 'Keep a copy of restaurant data.' },
  ],
};

export const offline = {
  heading: 'Internet down? Keep taking orders.',
  items: [
    { h: 'At the counter', p: 'The Windows PC runs the restaurant system locally. Keep it switched on throughout service.' },
    { h: 'On the floor', p: 'Keep the restaurant router running. Phones and kitchen screens need the local network to reach the PC.' },
    { h: 'When taking payment', p: 'You can record a sale offline. Confirm UPI or card payments with your payment provider before marking them paid.' },
  ],
};

export const plans = {
  basic: { name: 'Basic', sentence: 'For a counter and a second device.', big: config.deviceLimits.basic + ' devices',
    body: 'Bill guests, manage tables and takeaway orders, track stock and review sales.' },
  pro: { name: 'Pro', sentence: 'For a team working across the floor and kitchen.', big: config.deviceLimits.pro + ' devices',
    body: 'Everything in Basic, plus kitchen displays, guest QR ordering, recipes and dish costing.' },
};

export const faq = [
  { q: 'What equipment do I need?', a: 'Start with a Windows PC. Connect additional counters, Android Captain phones and kitchen screens to the same local network.' },
  { q: 'Which devices count towards my plan?', a: 'The main counter counts as one device. Each additional registered counter, Captain phone or kitchen screen uses another slot.' },
  { q: 'Can I use my receipt printer?', a: 'MasalaPOS supports 58 mm and 80 mm thermal receipts and A4 printing. Bring your printer model to the demo so we can check compatibility.' },
  { q: 'Do delivery orders appear automatically?', a: 'Staff enter delivery orders manually. You can import a CSV file to reconcile payouts.' },
  { q: 'How much does it cost?', a: 'Choose a plan above to ask for pricing on WhatsApp. Tell us how many counters, phones and kitchen screens you use.' },
];
