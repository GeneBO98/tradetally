/**
 * Trade-intake webhook management (session auth). Mount at /api/trade-intake
 * after the normal JSON parser and CSRF middleware.
 *
 * Creating/rotating the URL and signing secrets is Pro-only, matching API keys
 * and outbound webhooks (both requiresTier('pro')). Status, the delivery log,
 * and revocation stay available so a downgraded user can see and turn off a
 * URL that is still being called.
 */
const express = require('express');
const { authenticate } = require('../middleware/auth');
const { requiresTier } = require('../middleware/tierAuth');
const controller = require('../controllers/tradeIntake.controller');

const router = express.Router();

router.use(authenticate);

router.get('/status', controller.getStatus);
router.get('/deliveries', controller.listDeliveries);
router.post('/endpoint', requiresTier('pro'), controller.createEndpoint);
router.delete('/endpoint', controller.revokeEndpoint);
router.post('/signing-secret', requiresTier('pro'), controller.createSigningSecret);
router.delete('/signing-secret', controller.deleteSigningSecret);

module.exports = router;
