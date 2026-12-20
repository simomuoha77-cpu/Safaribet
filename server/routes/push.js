'use strict';
const express = require('express');
const rateLimit = require('express-rate-limit');
const auth = require('../middleware/auth');
const PushToken = require('../models/PushToken');
const fcm = require('../services/fcmService');
const pushService = require('../services/pushService');
const router = express.Router();

/**
 * Android push-notification device registration (Firebase Cloud Messaging).
 *
 *   POST /api/push/register    (login required)  { token, deviceId?, appVersion? }  save / refresh this phone's FCM token
 *   POST /api/push/unregister  (token only)      { token }                          forget this phone (logout, token refresh)
 *   GET  /api/push/status      (login required)                                     is push set up, how many devices
 *   POST /api/push/test        (login required)                                     send a test push to my own devices
 *
 * Only a NEW collection (PushToken) is written. Notification history, wallets, bets etc. are never touched here.
 */

const MAX_DEVICES_PER_USER = 10;
const TOKEN_RE = /^[A-Za-z0-9_:.\-]{60,4096}$/;     // FCM registration tokens: url-safe characters, ~150-200 long
const SAFE_ID_RE = /^[A-Za-z0-9_\-]{1,100}$/;

const perUser = (req) => (req.user && req.user._id) ? 'u:' + req.user._id : 'ip:' + req.ip;
const registerLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 30, keyGenerator: perUser, validate: false, standardHeaders: true, legacyHeaders: false, message: { success: false, message: 'Too many requests. Try again shortly.' } });
const unregisterLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 60, validate: false, standardHeaders: true, legacyHeaders: false, message: { success: false, message: 'Too many requests. Try again shortly.' } });
const testLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 5, keyGenerator: perUser, validate: false, standardHeaders: true, legacyHeaders: false, message: { success: false, message: 'Too many test notifications. Wait a few minutes.' } });

function cleanToken(v) { return typeof v === 'string' && TOKEN_RE.test(v.trim()) ? v.trim() : null; }

router.post('/register', auth, registerLimiter, async (req, res) => {
  try {
    const token = cleanToken(req.body && req.body.token);
    if (!token) return res.status(400).json({ success: false, message: 'A valid device token is required.' });
    const platform = req.body.platform === undefined || req.body.platform === 'android' ? 'android' : null;
    if (!platform) return res.status(400).json({ success: false, message: 'Only Android devices are supported.' });
    const deviceId = typeof req.body.deviceId === 'string' && SAFE_ID_RE.test(req.body.deviceId) ? req.body.deviceId : '';
    const appVersion = typeof req.body.appVersion === 'string' ? req.body.appVersion.replace(/[^0-9A-Za-z.\-_]/g, '').slice(0, 30) : '';

    const update = { $set: { userId: req.user._id, platform, deviceId, appVersion, lastSeenAt: new Date(), failureCount: 0 } };
    try { await PushToken.findOneAndUpdate({ token }, update, { upsert: true, new: true }); }
    catch (e) { if (e && e.code === 11000) await PushToken.findOneAndUpdate({ token }, update, { new: true }); else throw e; }   // two requests raced on the unique index

    // keep at most MAX_DEVICES_PER_USER phones per account: forget the ones not seen for longest
    const mine = await PushToken.find({ userId: req.user._id }).sort({ lastSeenAt: -1 }).select('_id').lean();
    if (mine.length > MAX_DEVICES_PER_USER) await PushToken.deleteMany({ _id: { $in: mine.slice(MAX_DEVICES_PER_USER).map(r => r._id) } });

    res.json({ success: true, configured: fcm.isConfigured() });
  } catch (e) {
    console.error('[push/register]', e && e.message);
    res.status(500).json({ success: false, message: 'Could not register this device for notifications.' });
  }
});

// Token only (no login needed): at logout the login session may already be gone, and an FCM token is a long random value
// that only the phone itself knows, so possessing it is the proof. Idempotent: an unknown token is still "success".
router.post('/unregister', unregisterLimiter, async (req, res) => {
  try {
    const token = cleanToken(req.body && req.body.token);
    if (!token) return res.status(400).json({ success: false, message: 'A valid device token is required.' });
    await PushToken.deleteOne({ token });
    res.json({ success: true });
  } catch (e) {
    console.error('[push/unregister]', e && e.message);
    res.status(500).json({ success: false, message: 'Could not update notification settings.' });
  }
});

router.get('/status', auth, async (req, res) => {
  try {
    const devices = await PushToken.countDocuments({ userId: req.user._id });
    res.json({ success: true, configured: fcm.isConfigured(), devices });
  } catch (e) { res.status(500).json({ success: false, message: 'Could not read notification status.' }); }
});

router.post('/test', auth, testLimiter, async (req, res) => {
  try {
    const r = await pushService.sendTest(req.user._id);
    if (!r.configured) return res.status(503).json({ success: false, message: 'Push notifications are not configured on the server yet.' });
    if (!r.devices) return res.status(404).json({ success: false, message: 'No registered device for this account. Open the Android app while logged in first.' });
    res.json({ success: true, devices: r.devices, sent: r.sent, invalid: r.invalid, failed: r.failed });
  } catch (e) {
    console.error('[push/test]', e && e.message);
    res.status(500).json({ success: false, message: 'Could not send a test notification.' });
  }
});

module.exports = router;
