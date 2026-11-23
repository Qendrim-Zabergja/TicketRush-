'use strict';
// Contract test for the order.paid v1 event (contracts/events/order.paid.v1.schema.json).
// Producer = order-service (events.js), consumer = inventory-worker (order-paid.js).
// Run: npm test   — no Docker needed.
// Demo: rename data.hold_id in services/order-service/events.js → this test fails.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');

const root = path.join(__dirname, '..', '..');
const schema = require(path.join(root, 'contracts/events/order.paid.v1.schema.json'));
const { buildOrderPaid } = require(path.join(root, 'services/order-service/events.js'));
const { parseOrderPaid } = require(path.join(root, 'services/inventory-service/order-paid.js'));

const ajv = new Ajv({ allErrors: true, strict: false });
addFormats(ajv);
const validate = ajv.compile(schema);

const sampleOrder = {
  id: '0b7c9d1e-2f3a-4b5c-8d6e-7f8091a2b3c4',
  eventId: 'concert-2026',
  holdId: '9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d',
  quantity: 2,
  amountCents: 7000,
  buyerEmail: 'buyer@example.com',
};

// What actually travels on the Redis stream (see outbox-relay.js).
const onTheWire = (evt) => ({ message_id: evt.message_id, type: evt.type, payload: JSON.stringify(evt) });

test('producer: order-service builds an order.paid that matches the schema', () => {
  const evt = buildOrderPaid(sampleOrder);
  const ok = validate(evt);
  assert.ok(ok, 'schema errors: ' + JSON.stringify(validate.errors, null, 2));
});

test('consumer: inventory-worker understands what the producer sends', () => {
  const evt = buildOrderPaid(sampleOrder);
  const parsed = parseOrderPaid(onTheWire(evt));
  assert.deepEqual(parsed, {
    messageId: evt.message_id,
    orderId: sampleOrder.id,
    eventId: sampleOrder.eventId,
    holdId: sampleOrder.holdId,
    quantity: sampleOrder.quantity,
  });
});

test('consumer: accepts the example from the schema', () => {
  for (const example of schema.examples) {
    assert.ok(validate(example), 'example must itself be valid');
    assert.doesNotThrow(() => parseOrderPaid(onTheWire(example)));
  }
});

test('consumer: rejects an event without hold_id (contract broken)', () => {
  const evt = buildOrderPaid(sampleOrder);
  delete evt.data.hold_id;
  assert.equal(validate(evt), false);
  assert.throws(() => parseOrderPaid(onTheWire(evt)), /hold_id/);
});

test('every event gets a unique message_id (needed for idempotency)', () => {
  const ids = new Set(Array.from({ length: 1000 }, () => buildOrderPaid(sampleOrder).message_id));
  assert.equal(ids.size, 1000);
});
