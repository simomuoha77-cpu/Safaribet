const mongoose = require('mongoose');

const notificationSchema = new mongoose.Schema({
  userId:  { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  type:    {
    type: String,
    enum: ['bet_won', 'bet_lost', 'bet_void', 'cashout', 'deposit_success', 'withdrawal_success',
           'withdrawal_failed', 'promotion', 'system', 'bonus_credited',
           'bet_correction_now_lost', 'bet_correction_now_won', 'bet_correction_adjusted', 'bet_correction_shortfall'],
    required: true
  },
  title:   { type: String, required: true },
  message: { type: String, required: true },
  data:    { type: mongoose.Schema.Types.Mixed }, // e.g. { betCode, amount }
  read:    { type: Boolean, default: false, index: true },
  // Set once Firebase accepted a push for this notification. The Android app uses it to avoid showing a second,
  // local copy of a notification that was already delivered by push. Old notifications simply do not have it.
  pushSentAt: { type: Date },
}, { timestamps: true });

notificationSchema.index({ userId: 1, read: 1, createdAt: -1 });

module.exports = mongoose.model('Notification', notificationSchema);
