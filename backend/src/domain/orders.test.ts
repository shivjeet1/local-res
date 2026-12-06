import { test } from "node:test";
import assert from "node:assert/strict";
import { assertTransition, assertOrderEditable, canTransition } from "./orders.js";

test("kitchen can only move sent orders to ready", () => {
  assert.doesNotThrow(() => assertTransition("KITCHEN", "SENT_TO_KITCHEN", "READY"));
  assert.throws(() => assertTransition("KITCHEN", "OPEN", "SENT_TO_KITCHEN"), /cannot move/);
  assert.throws(() => assertTransition("KITCHEN", "READY", "DELIVERED"), /cannot move/);
  assert.equal(canTransition("KITCHEN", "SENT_TO_KITCHEN", "READY"), true);
});

test("staff cannot void and cannot skip the kitchen", () => {
  assert.doesNotThrow(() => assertTransition("STAFF", "OPEN", "SENT_TO_KITCHEN"));
  assert.doesNotThrow(() => assertTransition("STAFF", "READY", "DELIVERED"));
  assert.doesNotThrow(() => assertTransition("STAFF", "DELIVERED", "COMPLETED"));
  assert.throws(() => assertTransition("STAFF", "OPEN", "COMPLETED"), /Invalid status transition/);
  assert.throws(() => assertTransition("STAFF", "OPEN", "VOIDED"), /cannot move/);
});

test("terminal orders cannot change", () => {
  assert.throws(() => assertTransition("ADMIN", "COMPLETED", "OPEN"), /Invalid status transition/);
  assert.throws(() => assertTransition("ADMIN", "VOIDED", "OPEN"), /Invalid status transition/);
});

test("editing is limited to open orders and non-kitchen roles", () => {
  assert.doesNotThrow(() => assertOrderEditable("STAFF", "OPEN"));
  assert.throws(() => assertOrderEditable("STAFF", "SENT_TO_KITCHEN"), /only OPEN/);
  assert.throws(() => assertOrderEditable("KITCHEN", "OPEN"), /cannot modify/);
});
