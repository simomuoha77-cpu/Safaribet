const mongoose = require('mongoose');

/**
 * Outbox of push notifications that could not be sent immediately (send budget used up, FCM temporarily
 * unavailable, or a bulk announcement). The every-minute Cron Trigger drains it (job "push").
 *
 * Why it exists: Cloudflare Workers allow only a small number of outgoing requests per invocation (50 on the free
 * plan). Sending a push is one outgoing request, so a settlement run that wins 100 bets must not spend the budget
 * that the settlement lookups need. Anything beyond the small immediate budget is parked here and delivered by the
 * next minute's own invocation. Rows delete themselves after 2 days (TTL index).
 *
 * NEW collection: nothing existing is modified.
 */
const pushJobSchema = new mongoose.Schema({
  notificationId: { type: mongoose.Schema.Types.ObjectId, index: true },   // the MongoDB notification this push belongs to (history is untouched)
  userId:   { type: mongoose.Schema.Types.ObjectId, required: true },
  type:     { type: String, default: 'system' },
  title:    { type: String, required: true },
  body:     { type: String, default: '' },
  data:     { type: mongoose.Schema.Types.Mixed },                       // small string map sent as the FCM data payload
  tokens:   { type: [String], default: [] },                             // retry only these devices (empty = every device of the user)
  state:    { type: String, enum: ['pending', 'sent', 'failed'], default: 'pending' },
  attempts: { type: Number, default: 0 },
  nextAttemptAt: { type: Date, default: Date.now },
  lastError: { type: String, default: '' },
  createdAt: { type: Date, default: Date.now, index: { expires: 60 * 60 * 24 * 2 } },
});
pushJobSchema.index({ state: 1, nextAttemptAt: 1 });

module.exports = mongoose.models.PushJob || mongoose.model('PushJob', pushJobSchema);
