const express = require('express');
const router = express.Router();
const gamificationController = require('../controllers/gamification.controller');
const { authenticate, requireAdmin } = require('../middleware/auth');
const { attachTierInfo, requiresTier } = require('../middleware/tierAuth');
const { validate, schemas } = require('../middleware/validation');

// Apply authentication to all routes
router.use(authenticate);
router.use(attachTierInfo);
// Note: Gamification features are available to all users
// Leaderboards use anonymous usernames for privacy protection

// Authenticated, server-verified weekly practice rewards.
router.post('/practice', async (req, res, next) => {
  try {
    res.json(await require('../services/practiceRewards').refresh(req.user.id));
  } catch (error) { next(error); }
});

// Achievement routes
router.get('/achievements', gamificationController.getAvailableAchievements);
router.get('/achievements/earned', gamificationController.getUserAchievements);
router.post('/achievements/check', gamificationController.checkAchievements);

// Challenge routes
router.get('/challenges', gamificationController.getUserChallenges);
router.get('/challenges/active', gamificationController.getActiveChallenges);
router.post('/challenges/:challengeId/join', requiresTier('pro'), gamificationController.joinChallenge);
router.get('/challenges/:challengeId/leaderboard', requiresTier('pro'), gamificationController.getChallengeLeaderboard);

// Leaderboard routes
router.get('/leaderboards', gamificationController.getAllLeaderboards);
router.get('/leaderboards/:key', gamificationController.getLeaderboard);
router.get('/rankings', gamificationController.getUserRankings);
router.get('/rankings/filters', gamificationController.getRankingFilters);

// Privacy settings
router.get('/privacy', gamificationController.getPrivacySettings);
router.put('/privacy', gamificationController.updatePrivacySettings);

// Dashboard and comparison
router.get('/dashboard', gamificationController.getDashboard);
router.get('/peer-comparison', requiresTier('pro'), gamificationController.getPeerComparison);

// Admin routes
router.post('/challenges', requireAdmin, validate(schemas.gamificationChallengeCreate), gamificationController.createChallenge);
router.post('/leaderboards/update', requireAdmin, gamificationController.updateLeaderboards);

// Debug/sync route
router.post('/sync-stats', requireAdmin, gamificationController.syncUserStats);

module.exports = router;
