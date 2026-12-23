import { TIYN, percentOf } from './money.js';

export const MIN_SUBTOTAL = 2000 * TIYN;
const FREE_DELIVERY_FROM = 8000 * TIYN;

const lineTotal = (line) => line.unitPrice * line.quantity;

export const subtotalOf = (lines) => lines.reduce((sum, line) => sum + lineTotal(line), 0);

function promoDiscountFor(promo, lines, subtotal) {
  if (!promo) return 0;
  if (promo.kind === 'fixed') return Math.min(promo.value, subtotal);
  return lines.reduce((sum, line) => sum + percentOf(lineTotal(line), promo.value), 0);
}

export function priceOrder({ lines, promo, personalPercent, tariff }) {
  const subtotal = subtotalOf(lines);
  const promoDiscount = promoDiscountFor(promo, lines, subtotal);
  const personalDiscount = percentOf(subtotal - promoDiscount, personalPercent);
  const deliveryFee = subtotal >= FREE_DELIVERY_FROM ? 0 : tariff;
  return {
    subtotal,
    promoDiscount,
    personalDiscount,
    deliveryFee,
    total: subtotal - promoDiscount - personalDiscount + deliveryFee,
  };
}
