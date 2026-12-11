const express = require('express');
const router = express.Router();
const propFirmController = require('../controllers/propFirm.controller');
const { authenticate } = require('../middleware/auth');
const { validate, schemas } = require('../middleware/validation');
const { requiresTier } = require('../middleware/tierAuth');

// Apply authentication to all routes
router.use(authenticate);

// List rule profiles with live status (progress, headroom, breaches)
router.get('/profiles', propFirmController.listProfiles);

// Create a rule profile for a trading account
router.post('/profiles', validate(schemas.propFirmProfileCreate), propFirmController.createProfile);

// Partial update of a rule profile
router.put('/profiles/:id', validate(schemas.propFirmProfileUpdate), propFirmController.updateProfile);

// Hypothetical challenge simulation (Monte Carlo over the trader's daily P&L).
// Pro-only like the other simulators; billing-disabled installs pass through.
router.post('/simulate', requiresTier('pro'), validate(schemas.propFirmSimulate), propFirmController.simulateChallenge);

// Delete a rule profile
router.delete('/profiles/:id', propFirmController.deleteProfile);

module.exports = router;
