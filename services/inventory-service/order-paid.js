'use strict';
// Consumer side of the order.paid v1 contract (contracts/events/order.paid.v1.schema.json).
// Pure function — no I/O — so the contract test can run it without Docker.

class ContractError extends Error {}

function parseOrderPaid(fields) {
  if (!fields || typeof fields.payload !== 'string') throw new ContractError('missing payload');
  let evt;
  try { evt = JSON.parse(fields.payload); } catch { throw new ContractError('payload is not JSON'); }

  if (evt.type !== 'order.paid') throw new ContractError(`unexpected type ${evt.type}`);
  if (evt.version !== 1) throw new ContractError(`unsupported version ${evt.version}`);
  if (typeof evt.message_id !== 'string' || !evt.message_id) throw new ContractError('message_id is required');
  if (fields.message_id && fields.message_id !== evt.message_id) throw new ContractError('message_id mismatch');

  const d = evt.data || {};
  for (const f of ['order_id', 'event_id', 'hold_id']) {
    if (typeof d[f] !== 'string' || !d[f]) throw new ContractError(`data.${f} is required`);
  }
  if (![1, 2].includes(d.quantity)) throw new ContractError('data.quantity must be 1 or 2');

  return {
    messageId: evt.message_id,
    orderId: d.order_id,
    eventId: d.event_id,
    holdId: d.hold_id,
    quantity: d.quantity,
  };
}

module.exports = { parseOrderPaid, ContractError };
