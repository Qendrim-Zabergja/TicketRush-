'use strict';
// Producer side of the order.paid v1 contract (contracts/events/order.paid.v1.schema.json).
// Pure function — no I/O — so the contract test can run it without Docker.
const crypto = require('node:crypto');

function buildOrderPaid(order, now = new Date()) {
  return {
    message_id: crypto.randomUUID(),
    type: 'order.paid',
    version: 1,
    occurred_at: now.toISOString(),
    data: {
      order_id: order.id,
      event_id: order.eventId,
      hold_id: order.holdId,
      quantity: order.quantity,
      amount_cents: order.amountCents,
      buyer_email: order.buyerEmail,
    },
  };
}

module.exports = { buildOrderPaid };
