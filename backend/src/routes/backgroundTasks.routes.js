const router = require('express').Router();
const BackgroundTaskService = require('../services/backgroundTaskService');
const { authenticate } = require('../middleware/auth');
const ensureString = require('../utils/ensureString');

router.use(authenticate);

// How work the user started is going, or null when there is none to show.
router.get('/:kind', async (req, res, next) => {
  try {
    const task = await BackgroundTaskService.get(req.user.id, req.params.kind, ensureString(req.query.subject) || '');
    res.json({ task });
  } catch (error) { next(error); }
});

// The user has seen or used the outcome.
router.delete('/:runId', async (req, res, next) => {
  try {
    await BackgroundTaskService.clear(req.user.id, req.params.runId);
    res.sendStatus(204);
  } catch (error) { next(error); }
});

module.exports = router;
