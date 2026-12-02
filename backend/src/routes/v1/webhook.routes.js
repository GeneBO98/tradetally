const express = require('express');
const router = express.Router();
const webhookV1Controller = require('../../controllers/v1/webhook.controller');
const { flexibleAuth, requireApiScope } = require('../../middleware/apiKeyAuth');
const { requiresTier } = require('../../middleware/tierAuth');
const { validate, schemas } = require('../../middleware/validation');

// Webhooks are a Pro-only integration feature. Session users and API keys
// (Zapier REST hooks) can manage them. API keys need trades:write as well as
// trades:read for every route: a read-only key must not be able to point
// events at a new URL, remove the user's existing webhooks, or read their
// destination URLs and custom headers (GET / returns both). Session users
// skip scope checks.
router.use(flexibleAuth);
router.use(requireApiScope('trades:read'));
router.use(requireApiScope('trades:write'));
router.use(requiresTier('pro'));

router.get('/', webhookV1Controller.listWebhooks);
router.post('/', validate(schemas.createWebhook), webhookV1Controller.createWebhook);
router.put('/:id', validate(schemas.updateWebhook), webhookV1Controller.updateWebhook);
router.delete('/:id', webhookV1Controller.deleteWebhook);
router.post('/:id/test', webhookV1Controller.testWebhook);
router.get('/:id/deliveries', webhookV1Controller.listWebhookDeliveries);

module.exports = router;
