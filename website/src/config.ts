// One place for the facts the owner may change before launch.
export const config = {
  name: 'MasalaPOS',
  // WhatsApp number, digits only with country code (owner, 2026-11-06).
  whatsapp: '918073417810',
  whatsappDisplay: '+91 80734 17810',
  email: 'lead@masalapos.com' as string | null,
  deviceLimits: { basic: 2, pro: 5 },
};

export const waLink = (text: string) =>
  `https://wa.me/${config.whatsapp}?text=${encodeURIComponent(text)}`;
