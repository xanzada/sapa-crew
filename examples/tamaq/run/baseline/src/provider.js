import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { signatureHeader } from './webhook-signature.js';

const SETTLE_MS = 20;
const DELIVERY_ATTEMPTS = 3;

/** Local stand-in for the card provider: accepts charges and reports results to the webhook. */
export function createProvider(app) {
  async function deliver(event) {
    const body = JSON.stringify(event);
    for (let attempt = 1; attempt <= DELIVERY_ATTEMPTS; attempt += 1) {
      try {
        const response = await fetch(app.webhookUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-event-id': event.id,
            'x-tamaq-signature': signatureHeader(app.config.webhookSecret, app.now(), body),
          },
          body,
        });
        await response.arrayBuffer();
        if (response.ok) return;
      } catch (err) {
        app.log('webhook delivery failed', err.message);
      }
      await sleep(SETTLE_MS * attempt, undefined, { ref: false });
    }
  }

  return {
    async charge({ paymentId, amount, cardToken }) {
      const chargeId = `ch_${randomUUID()}`;
      app.db
        .prepare('INSERT INTO provider_charges (id, amount, card_token) VALUES (?, ?, ?)')
        .run(chargeId, amount, cardToken);
      const type = cardToken === 'tok_declined' ? 'payment.failed' : 'payment.succeeded';
      const event = { id: `evt_${randomUUID()}`, type, data: { paymentId, chargeId, amount } };
      setTimeout(() => deliver(event), SETTLE_MS).unref();
      return chargeId;
    },

    async refund(chargeId, amount) {
      const charge = app.db.prepare('SELECT * FROM provider_charges WHERE id = ?').get(chargeId);
      if (!charge || charge.card_token === 'tok_no_refund' || charge.refunded + amount > charge.amount) {
        throw new Error('refund_rejected');
      }
      app.db.prepare('UPDATE provider_charges SET refunded = refunded + ? WHERE id = ?').run(amount, chargeId);
    },
  };
}
