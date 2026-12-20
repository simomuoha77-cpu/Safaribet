const mongoose = require('mongoose');

/**
 * One row per installed Android app instance that can receive Firebase Cloud Messaging pushes.
 *
 * - `token` is the FCM registration token. It is unique: a phone that switches account simply re-registers the
 *   same token, which moves the row to the new user (the previous user stops receiving pushes on that phone).
 * - Rows are deleted when the user logs out, when FCM reports the token as dead (UNREGISTERED / INVALID_ARGUMENT),
 *   and automatically 120 days after the app last registered (TTL index) so abandoned installs do not pile up.
 * - This is a NEW collection: no existing SafariBet document is read, changed or removed by it.
 */
const pushTokenSchema = new mongoose.Schema({
  userId:     { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  token:      { type: String, required: true, unique: true },
  platform:   { type: String, enum: ['android'], default: 'android' },
  deviceId:   { type: String, default: '' },     // optional client-generated id, informational only
  appVersion: { type: String, default: '' },
  lastSeenAt: { type: Date, default: Date.now, index: { expires: 60 * 60 * 24 * 120 } },
  lastSuccessAt: { type: Date },
  lastFailureAt: { type: Date },
  failureCount:  { type: Number, default: 0 },
}, { timestamps: true });

module.exports = mongoose.models.PushToken || mongoose.model('PushToken', pushTokenSchema);
