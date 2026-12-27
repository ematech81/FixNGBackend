const User = require('../models/User');
const ArtisanProfile = require('../models/ArtisanProfile');
const Subscription = require('../models/Subscription');
const Job = require('../models/Job');
const Complaint = require('../models/Complaint');
const Review = require('../models/Review');
const Announcement = require('../models/Announcement');
const outreach = require('../services/artisanOutreach');
const Notification = require('../models/Notification');
const { emailUser } = require('../utils/emailNotifications');
const { searchableQuery } = require('../utils/artisanVisibility');
const { emitToUser } = require('../socket');
const { notify } = require('./notificationController');

// ─── GET /api/admin/users — List all users with filters ──────────────────────
exports.getUsers = async (req, res) => {
  try {
    const { role, search } = req.query;
    const page  = Math.max(1, parseInt(req.query.page)  || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit) || 30));
    const skip  = (page - 1) * limit;

    const query = {};
    if (role) query.role = role;
    if (search) {
      // Escape regex metacharacters to prevent ReDoS and user enumeration via crafted patterns
      const safe = search.trim().slice(0, 50).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      query.$or = [
        { name: { $regex: safe, $options: 'i' } },
        { phone: { $regex: safe, $options: 'i' } },
        { email: { $regex: safe, $options: 'i' } },
      ];
    }

    const users = await User.find(query)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .select('-password')
      .lean();

    const total = await User.countDocuments(query);

    // Registered users per role (not affected by the search box) for the tab counts
    const [cAll, cCustomer, cArtisan, cAdmin] = await Promise.all([
      User.countDocuments({}),
      User.countDocuments({ role: 'customer' }),
      User.countDocuments({ role: 'artisan' }),
      User.countDocuments({ role: 'admin' }),
    ]);

    res.status(200).json({
      success: true,
      data: users,
      total,
      counts: { all: cAll, customer: cCustomer, artisan: cArtisan, admin: cAdmin },
      pagination: { page, limit, total, hasMore: skip + users.length < total },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: 'Failed to fetch users.' });
  }
};

// ─── GET /api/admin/artisans — List artisans with verification status filter ──
exports.getArtisans = async (req, res) => {
  try {
    const { status, isPro, isVerified, search } = req.query;
    const page  = Math.max(1, parseInt(req.query.page)  || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit) || 30));
    const skip  = (page - 1) * limit;

    const query = {};
    if (status)               query.verificationStatus = status;
    if (req.query.idStatus)   query.idStatus = req.query.idStatus;   // ID review queue: idStatus=pending
    if (isPro === 'true')     query.isPro = true;
    if (isVerified === 'true') query.verificationStatus = 'verified';

    // Search by name or phone via user join
    let userIdFilter = null;
    if (search) {
      const safe = search.trim().slice(0, 50).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const matchedUsers = await User.find({
        $or: [
          { name:  { $regex: safe, $options: 'i' } },
          { phone: { $regex: safe, $options: 'i' } },
        ],
      }).select('_id').lean();
      userIdFilter = matchedUsers.map((u) => u._id);
      query.userId = { $in: userIdFilter };
    }

    const profiles = await ArtisanProfile.find(query)
      .populate('userId', 'name phone email artisanCode createdAt isActive')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();

    const total = await ArtisanProfile.countDocuments(query);

    const data = profiles.map((p) => ({
      artisanProfileId: p._id,
      userId: p.userId?._id,
      name: p.userId?.name,
      phone: p.userId?.phone,
      email: p.userId?.email,
      artisanCode: p.userId?.artisanCode,
      verificationStatus: p.verificationStatus,
      idStatus: p.idStatus || 'none',
      badgeLevel: p.badgeLevel,
      isPro: p.isPro,
      proSource: p.proSource ?? null,
      isSuspended: p.isSuspended,
      isBanned: p.isBanned,
      warningCount: p.warningCount,
      onboardingComplete: p.onboardingComplete,
      stats: p.stats,
      skills: p.skills,
      profilePhoto: p.profilePhoto,
      verificationId: p.verificationId,
      skillVideo: p.skillVideo,
      location: p.location,
      bio: p.bio,
      joinedAt: p.userId?.createdAt,
    }));

    res.status(200).json({
      success: true,
      data,
      total,
      pagination: { page, limit, total },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: 'Failed to fetch artisans.' });
  }
};

// ─── POST /api/admin/artisans/search — Search artisans by code, name, or phone ─
exports.searchArtisans = async (req, res) => {
  try {
    const q = req.body?.q?.trim();
    if (!q) {
      return res.status(400).json({ success: false, message: 'Search query is required.' });
    }

    const safe = q.slice(0, 50).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const filter = { role: 'artisan' };

    if (/^FNG-[A-Za-z0-9]{5}$/.test(q)) {
      filter.artisanCode = q.toUpperCase();
    } else {
      filter.$or = [
        { name: { $regex: safe, $options: 'i' } },
        { phone: { $regex: safe, $options: 'i' } },
      ];
    }

    const users = await User.find(filter)
      .select('name phone email artisanCode isActive createdAt')
      .limit(20)
      .lean();

    const userIds = users.map((u) => u._id);
    const profiles = await ArtisanProfile.find({ userId: { $in: userIds } })
      .select('userId verificationStatus badgeLevel isPro')
      .lean();

    const profileMap = {};
    profiles.forEach((p) => { profileMap[p.userId.toString()] = p; });

    const results = users.map((u) => ({
      userId: u._id,
      name: u.name,
      phone: u.phone,
      email: u.email || null,
      artisanCode: u.artisanCode || null,
      isActive: u.isActive,
      memberSince: u.createdAt,
      profile: profileMap[u._id.toString()]
        ? {
            verificationStatus: profileMap[u._id.toString()].verificationStatus,
            badgeLevel: profileMap[u._id.toString()].badgeLevel,
            isPro: profileMap[u._id.toString()].isPro,
          }
        : null,
    }));

    res.status(200).json({ success: true, data: results });
  } catch (err) {
    console.error('searchArtisans error:', err);
    res.status(500).json({ success: false, message: 'Search failed.' });
  }
};

// ─── GET /api/admin/artisans/:artisanUserId — Full artisan profile for admin ──
exports.getArtisanDetail = async (req, res) => {
  try {
    const profile = await ArtisanProfile.findOne({ userId: req.params.artisanUserId })
      .populate('userId', 'name phone email artisanCode createdAt isActive')
      .lean();

    if (!profile) {
      return res.status(404).json({ success: false, message: 'Artisan not found.' });
    }

    res.status(200).json({ success: true, data: profile });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: 'Failed to fetch artisan.' });
  }
};

// ─── POST /api/admin/artisans/:artisanUserId/verify — Verify artisan ──────────
exports.verifyArtisan = async (req, res) => {
  try {
    const profile = await ArtisanProfile.findOne({ userId: req.params.artisanUserId });
    if (!profile) return res.status(404).json({ success: false, message: 'Artisan not found.' });

    profile.verificationStatus = 'verified';
    profile.idStatus = 'approved';        // admin approval is what gives the badge and unlocks Pro
    profile.idRejectionReason = null;
    profile.rejectionReason = null;
    profile.reviewedAt = new Date();
    await profile.save();

    emitToUser(req.params.artisanUserId, 'profile_verified', {
      message: 'Your profile has been verified! You can now receive job requests.',
    });
    notify(req.params.artisanUserId, 'profile_verified',
      'Profile Verified',
      'Congratulations! Your profile has been verified. You can now receive job requests.',
      {}
    );
    emailUser(req.params.artisanUserId, 'artisan_verified');

    res.status(200).json({ success: true, message: 'Artisan verified.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: 'Failed to verify artisan.' });
  }
};

// ─── POST /api/admin/artisans/:artisanUserId/reject — Reject artisan ──────────
exports.rejectArtisan = async (req, res) => {
  try {
    const { reason } = req.body;

    if (!reason?.trim()) {
      return res.status(400).json({ success: false, message: 'Rejection reason is required.' });
    }

    const profile = await ArtisanProfile.findOne({ userId: req.params.artisanUserId });
    if (!profile) return res.status(404).json({ success: false, message: 'Artisan not found.' });

    // Rejecting an ID from the review queue must not hide an otherwise-live profile
    if (profile.idStatus !== 'pending') profile.verificationStatus = 'rejected';
    profile.idStatus = 'rejected';
    profile.idRejectionReason = reason.trim();
    profile.rejectionReason = reason.trim();
    profile.reviewedAt = new Date();
    await profile.save();

    emitToUser(req.params.artisanUserId, 'profile_rejected', {
      reason: profile.rejectionReason,
      message: 'Your profile was not approved. Please review the feedback and resubmit.',
    });
    notify(req.params.artisanUserId, 'profile_rejected',
      'Profile Verification Rejected',
      `Your profile was not approved. Reason: ${profile.rejectionReason}`,
      {}
    );
    emailUser(req.params.artisanUserId, 'artisan_rejected', { reason: profile.rejectionReason });

    res.status(200).json({ success: true, message: 'Artisan rejected.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: 'Failed to reject artisan.' });
  }
};

// ─── POST /api/admin/artisans/:artisanUserId/warn ─────────────────────────────
exports.warnArtisan = async (req, res) => { 
  try {
    const { reason } = req.body;

    if (!reason?.trim()) {
      return res.status(400).json({ success: false, message: 'Warning reason is required.' });
    }
 
    const profile = await ArtisanProfile.findOneAndUpdate(
      { userId: req.params.artisanUserId },
      { $inc: { warningCount: 1 } },
      { new: true }
    );

    if (!profile) return res.status(404).json({ success: false, message: 'Artisan not found.' });

    emitToUser(req.params.artisanUserId, 'account_warning', {
      reason: reason.trim(),
      warningCount: profile.warningCount,
      message: `Warning #${profile.warningCount}: ${reason.trim()}`,
    });
    notify(req.params.artisanUserId, 'account_warning',
      `Account Warning #${profile.warningCount}`,
      reason.trim(),
      {}
    );
    emailUser(req.params.artisanUserId, 'account_warning', { reason: reason.trim(), warningCount: profile.warningCount });

    res.status(200).json({
      success: true,
      message: 'Warning issued.',
      data: { warningCount: profile.warningCount },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: 'Failed to warn artisan.' });
  }
};
 
// ─── POST /api/admin/artisans/:artisanUserId/suspend ──────────────────────────
exports.suspendArtisan = async (req, res) => {
  try {
    const { reason } = req.body;  
 
    if (!reason?.trim()) {
      return res.status(400).json({ success: false, message: 'Suspension reason is required.' });
    }
 
    const profile = await ArtisanProfile.findOneAndUpdate(
      { userId: req.params.artisanUserId },
      { isSuspended: true, suspensionReason: reason.trim() },
      { new: true }
    );

    if (!profile) return res.status(404).json({ success: false, message: 'Artisan not found.' });

    emitToUser(req.params.artisanUserId, 'account_suspended', {
      reason: reason.trim(),
      message: 'Your account has been suspended. Contact support to appeal.',
    });
    notify(req.params.artisanUserId, 'account_suspended',
      'Account Suspended',
      `Your account has been suspended. Reason: ${reason.trim()}`,
      {}
    );
    emailUser(req.params.artisanUserId, 'account_suspended', { reason: reason.trim() });

    res.status(200).json({ success: true, message: 'Artisan suspended.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: 'Failed to suspend artisan.' });
  }
};

// ─── POST /api/admin/artisans/:artisanUserId/unsuspend ────────────────────────
exports.unsuspendArtisan = async (req, res) => {
  try {
    await ArtisanProfile.findOneAndUpdate(
      { userId: req.params.artisanUserId },
      { isSuspended: false, suspensionReason: null }
    );

    emitToUser(req.params.artisanUserId, 'account_unsuspended', {
      message: 'Your suspension has been lifted. You can now receive jobs again.',
    });
    notify(req.params.artisanUserId, 'account_unsuspended',
      'Suspension Lifted',
      'Your account suspension has been lifted. You can now receive job requests again.',
      {}
    );

    res.status(200).json({ success: true, message: 'Artisan unsuspended.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: 'Failed to unsuspend.' });
  }
};

// ─── POST /api/admin/artisans/:artisanUserId/ban ──────────────────────────────
exports.banArtisan = async (req, res) => {
  try {
    const { reason } = req.body;

    if (!reason?.trim()) {
      return res.status(400).json({ success: false, message: 'Ban reason is required.' });
    }

    const profile = await ArtisanProfile.findOneAndUpdate(
      { userId: req.params.artisanUserId },
      { isBanned: true, banReason: reason.trim(), isSuspended: false },
      { new: true }
    );

    if (!profile) return res.status(404).json({ success: false, message: 'Artisan not found.' });

    // Deactivate user account entirely
    await User.findByIdAndUpdate(req.params.artisanUserId, { isActive: false });

    res.status(200).json({ success: true, message: 'Artisan banned and account deactivated.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: 'Failed to ban artisan.' });
  }
};

// ─── GET /api/admin/jobs — View all jobs ─────────────────────────────────────
exports.getJobs = async (req, res) => {
  try {
    const { status } = req.query;
    const page  = Math.max(1, parseInt(req.query.page)  || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit) || 30));
    const skip  = (page - 1) * limit;

    const query = {};
    if (status) query.status = status;

    const jobs = await Job.find(query)
      .populate('customerId', 'name phone')
      .populate('assignedArtisanId', 'name phone')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();

    const total = await Job.countDocuments(query);

    res.status(200).json({
      success: true,
      data: jobs,
      pagination: { page, limit, total },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: 'Failed to fetch jobs.' });
  }
};

// ─── GET /api/admin/complaints — View all complaints ─────────────────────────
exports.getComplaints = async (req, res) => {
  try {
    const { status } = req.query;
    const page  = Math.max(1, parseInt(req.query.page)  || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit) || 30));
    const skip  = (page - 1) * limit;

    const query = {};
    if (status) query.status = status;

    const complaints = await Complaint.find(query)
      .populate('submittedBy', 'name phone role')
      .populate('againstUserId', 'name phone role')
      .populate('jobId', 'category status createdAt')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();

    const total = await Complaint.countDocuments(query);

    res.status(200).json({
      success: true,
      data: complaints,
      pagination: { page, limit, total },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: 'Failed to fetch complaints.' });
  }
};

// ─── POST /api/admin/complaints/:complaintId/resolve ──────────────────────────
exports.resolveComplaint = async (req, res) => {
  try {
    const { resolution, status } = req.body;

    const validStatuses = ['resolved', 'dismissed', 'under_review'];
    if (status && !validStatuses.includes(status)) {
      return res.status(400).json({ success: false, message: 'Invalid status.' });
    }

    const complaint = await Complaint.findByIdAndUpdate(
      req.params.complaintId,
      {
        status: status || 'resolved',
        resolution: resolution?.trim() || null,
        resolvedBy: req.user._id,
        resolvedAt: new Date(),
      },
      { new: true }
    );

    if (!complaint) return res.status(404).json({ success: false, message: 'Complaint not found.' });

    res.status(200).json({ success: true, message: 'Complaint updated.', data: complaint });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: 'Failed to update complaint.' });
  }
};

// ─── POST /api/admin/jobs/:jobId/resolve-dispute ─────────────────────────────
exports.resolveDispute = async (req, res) => {
  try {
    const { resolution } = req.body;

    if (!resolution?.trim()) {
      return res.status(400).json({ success: false, message: 'Resolution is required.' });
    }

    const job = await Job.findById(req.params.jobId);
    if (!job) return res.status(404).json({ success: false, message: 'Job not found.' });

    if (job.status !== 'disputed') {
      return res.status(400).json({ success: false, message: 'Job is not in disputed state.' });
    }

    job.dispute.resolution = resolution.trim();
    job.dispute.resolvedAt = new Date();
    job.dispute.resolvedBy = req.user._id;
    job.status = 'completed';
    await job.save();

    // Notify both parties
    const notifyIds = [job.customerId.toString()];
    if (job.assignedArtisanId) notifyIds.push(job.assignedArtisanId.toString());

    notifyIds.forEach((id) => {
      emitToUser(id, 'dispute_resolved', {
        jobId: job._id,
        resolution: resolution.trim(),
        message: 'The admin has resolved your dispute.',
      });
      notify(id, 'dispute_resolved',
        'Dispute Resolved',
        `Your dispute has been resolved. Resolution: ${resolution.trim()}`,
        { jobId: job._id.toString() }
      );
    });

    res.status(200).json({ success: true, message: 'Dispute resolved.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: 'Failed to resolve dispute.' });
  }
};

// ─── GET /api/admin/users/list — Paginated user list with role filter ─────────
// Distinct from /api/admin/users so it can include artisan isPro info
exports.listUsers = async (req, res) => {
  try {
    const { role, isPro } = req.query;
    const page  = Math.max(1, parseInt(req.query.page)  || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit) || 50));
    const skip  = (page - 1) * limit;

    const userQuery = {};
    if (role === 'customer') userQuery.role = 'customer';
    if (role && role !== 'customer') userQuery.role = role;

    const users = await User.find(userQuery)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit))
      .select('-password')
      .lean();

    const total = await User.countDocuments(userQuery);

    // For artisans, attach profile info (skills, verificationStatus, isPro)
    let result = users;
    if (role === 'artisan' || !role) {
      const artisanIds = users.filter((u) => u.role === 'artisan').map((u) => u._id);
      const profiles = await ArtisanProfile.find({ userId: { $in: artisanIds } })
        .select('userId skills verificationStatus badgeLevel isPro proSource isSuspended')
        .lean();
      const profileMap = {};
      profiles.forEach((p) => { profileMap[p.userId.toString()] = p; });

      result = users.map((u) => {
        const profile = profileMap[u._id.toString()];
        return {
          ...u,
          skills: profile?.skills || [],
          verificationStatus: profile?.verificationStatus || null,
          badgeLevel: profile?.badgeLevel || null,
          isPro: profile?.isPro || false,
          proSource: profile?.proSource || null,
          isSuspended: profile?.isSuspended || false,
        };
      });

      // Filter by isPro if requested
      if (isPro === 'true') {
        result = result.filter((u) => u.isPro);
      }
    }

    res.status(200).json({
      success: true,
      data: result,
      pagination: { page, limit, total },
    });
  } catch (err) {
    console.error('listUsers error:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch users.' });
  }
};

// ─── POST /api/admin/users/:userId/toggle-active — Enable / disable a user ────
exports.toggleUserActive = async (req, res) => {
  try {
    const user = await User.findById(req.params.userId);
    if (!user) return res.status(404).json({ success: false, message: 'User not found.' });

    // Prevent admin from disabling themselves
    if (user._id.toString() === req.user._id.toString()) {
      return res.status(400).json({ success: false, message: 'You cannot disable your own account.' });
    }

    user.isActive = !user.isActive;
    await user.save();

    // Cancel any open jobs belonging to this user when deactivating
    if (!user.isActive) {
      await Job.updateMany(
        {
          $or: [{ customerId: user._id }, { assignedArtisanId: user._id }],
          status: { $in: ['pending', 'accepted', 'in-progress'] },
        },
        { $set: { status: 'cancelled' } }
      );
    }

    const action = user.isActive ? 'enabled' : 'disabled';
    res.status(200).json({
      success: true,
      message: `User account ${action}.`,
      data: { isActive: user.isActive },
    });
  } catch (err) {
    console.error('toggleUserActive error:', err);
    res.status(500).json({ success: false, message: 'Failed to update user status.' });
  }
};

// ─── POST /api/admin/artisans/:artisanUserId/grant-pro ────────────────────────
// Admin manually grants Pro status to an artisan (bypasses subscription)
exports.grantPro = async (req, res) => {
  try {
    const profile = await ArtisanProfile.findOneAndUpdate(
      { userId: req.params.artisanUserId },
      {
        isPro: true,
        proSource: 'admin',
        proGrantedBy: req.user._id,
        proGrantedAt: new Date(),
      },
      { new: true }
    );

    if (!profile) return res.status(404).json({ success: false, message: 'Artisan not found.' });

    notify(req.params.artisanUserId, 'badge_upgraded',
      'You\'re now a Pro! ⭐',
      'Congratulations! You have been granted Pro status on FixNG. Your profile now appears first in search results.',
      {}
    );

    res.status(200).json({ success: true, message: 'Pro status granted.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: 'Failed to grant Pro status.' });
  }
};

// ─── POST /api/admin/artisans/:artisanUserId/revoke-pro ───────────────────────
// Admin revokes Pro status (works for both subscription and admin grants)
exports.revokePro = async (req, res) => {
  try {
    const profile = await ArtisanProfile.findOneAndUpdate(
      { userId: req.params.artisanUserId },
      { isPro: false, proSource: null, proGrantedBy: null, proGrantedAt: null },
      { new: true }
    );

    if (!profile) return res.status(404).json({ success: false, message: 'Artisan not found.' });

    notify(req.params.artisanUserId, 'account_warning',
      'Pro Status Removed',
      'Your Pro status on FixNG has been removed.',
      {}
    );

    res.status(200).json({ success: true, message: 'Pro status revoked.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: 'Failed to revoke Pro status.' });
  }
};

// ─── POST /api/admin/cleanup-trials ──────────────────────────────────────────
// One-time cleanup: removes auto-created trial subscriptions and revokes the
// Pro status they granted. Safe to call multiple times (idempotent).
exports.cleanupTrials = async (req, res) => {
  try {
    const trials = await Subscription.find({ status: 'trial' }).lean();

    let revoked = 0;
    for (const trial of trials) {
      await Subscription.deleteOne({ _id: trial._id });
      const updated = await ArtisanProfile.findOneAndUpdate(
        { userId: trial.artisanId, proSource: 'subscription' },
        { isPro: false, proSource: null, proGrantedAt: null, proGrantedBy: null }
      );
      if (updated) revoked++;
    }

    res.status(200).json({
      success: true,
      message: `Removed ${trials.length} trial subscription(s) and revoked Pro from ${revoked} artisan(s).`,
      data: { trialsRemoved: trials.length, proRevoked: revoked },
    });
  } catch (err) {
    console.error('cleanupTrials error:', err);
    res.status(500).json({ success: false, message: 'Cleanup failed.' });
  }
};

// ─── Customer moderation ──────────────────────────────────────────────────────

exports.warnCustomer = async (req, res) => {
  try {
    const { reason } = req.body;
    if (!reason?.trim()) return res.status(400).json({ success: false, message: 'Warning reason is required.' });
    const user = await User.findByIdAndUpdate(
      req.params.userId,
      { $inc: { warningCount: 1 } },
      { new: true }
    );
    if (!user) return res.status(404).json({ success: false, message: 'Customer not found.' });
    notify(req.params.userId, 'account_warning',
      `Account Warning #${user.warningCount}`,
      reason.trim(), {}
    );
    emailUser(req.params.userId, 'account_warning', { reason: reason.trim(), warningCount: user.warningCount });
    res.status(200).json({ success: true, message: 'Warning issued.', data: { warningCount: user.warningCount } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: 'Failed to warn customer.' });
  }
};

exports.suspendCustomer = async (req, res) => {
  try {
    const { reason } = req.body;
    if (!reason?.trim()) return res.status(400).json({ success: false, message: 'Suspension reason is required.' });
    const user = await User.findByIdAndUpdate(
      req.params.userId,
      { isSuspended: true, suspensionReason: reason.trim() },
      { new: true }
    );
    if (!user) return res.status(404).json({ success: false, message: 'Customer not found.' });
    notify(req.params.userId, 'account_suspended',
      'Account Suspended',
      reason.trim(), {}
    );
    emailUser(req.params.userId, 'account_suspended', { reason: reason.trim() });
    res.status(200).json({ success: true, message: 'Customer suspended.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: 'Failed to suspend customer.' });
  }
};

exports.unsuspendCustomer = async (req, res) => {
  try {
    const user = await User.findByIdAndUpdate(
      req.params.userId,
      { isSuspended: false, suspensionReason: null },
      { new: true }
    );
    if (!user) return res.status(404).json({ success: false, message: 'Customer not found.' });
    notify(req.params.userId, 'account_unsuspended',
      'Account Reinstated',
      'Your account has been reinstated. You can now use FixNG again.', {}
    );
    res.status(200).json({ success: true, message: 'Customer unsuspended.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: 'Failed to unsuspend customer.' });
  }
};

// ─── GET /api/admin/stats — Dashboard overview ────────────────────────────────
exports.getDashboardStats = async (req, res) => {
  try {
    const [
      totalUsers,
      totalArtisans,
      pendingVerifications,
      totalJobs,
      activeJobs,
      openComplaints,
      incompleteProfiles,
      idVerified,
    ] = await Promise.all([
      User.countDocuments({ role: { $in: ['customer', 'artisan'] } }),
      // The SAME rule the public search uses (utils/artisanVisibility.js), so this number always
      // equals the "N artisans available" customers see.
      ArtisanProfile.countDocuments(await searchableQuery()),
      ArtisanProfile.countDocuments({ idStatus: 'pending' }),
      Job.countDocuments(),
      Job.countDocuments({ status: { $in: ['pending', 'accepted', 'in-progress'] } }),
      Complaint.countDocuments({ status: 'open' }),
      ArtisanProfile.countDocuments({ verificationStatus: 'incomplete' }),
      ArtisanProfile.countDocuments({ idStatus: 'approved' }),
    ]);

    res.status(200).json({
      success: true,
      data: {
        totalUsers,
        totalVerifiedArtisans: totalArtisans,
        pendingVerifications,
        totalJobs,
        activeJobs,
        openComplaints,
        incompleteProfiles,
        idVerified,
      },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: 'Failed to fetch stats.' });
  }
};


// ─── Incomplete-profile artisans (hidden from customers) ──────────────────────
const EMAIL_COOLDOWN_MS = 24 * 60 * 60 * 1000;   // never email the same artisan twice within 24 h

/** Those with an email who haven't been reminded in the last 24 h. */
const pickEmailable = (targets) =>
  targets.filter(({ user, profile }) =>
    user.email && Date.now() - new Date(profile.outreach?.lastReminderAt || 0).getTime() > EMAIL_COOLDOWN_MS);

/** Send one by one (Brevo-friendly) without blocking the request. Records the result on the announcement. */
const runEmailQueue = (queue, announcementId) => {
  (async () => {
    let sent = 0;
    for (const t of queue) {
      try { await outreach.sendCompleteProfile(t); sent += 1; }
      catch (e) { console.error('[incomplete-email] failed:', e.message); }
      await new Promise((r) => setTimeout(r, 400));
    }
    console.log(`[incomplete-email] ${sent}/${queue.length} sent`);
    if (announcementId) await Announcement.updateOne({ _id: announcementId }, { $set: { emailedCount: sent } }).catch(() => {});
  })().catch((e) => console.error('[incomplete-email] error:', e.message));
};

// ─── GET /api/admin/artisans/incomplete — who is hidden and what is missing ───
exports.getIncompleteArtisans = async (req, res) => {
  try {
    const targets = await outreach.findAllIncomplete();
    const data = targets
      .map(({ user, profile }) => ({
        userId: user._id,
        name: user.name,
        phone: user.phone,
        email: user.email || null,
        joinedAt: user.createdAt,
        missing: outreach.missingSteps(profile),
        reminderCount: profile.outreach?.reminderCount || 0,
        lastReminderAt: profile.outreach?.lastReminderAt || null,
      }))
      .sort((a, b) => new Date(b.joinedAt) - new Date(a.joinedAt));
    res.json({
      success: true,
      data,
      total: data.length,
      withEmail: data.filter((d) => d.email).length,
      emailable: pickEmailable(targets).length,
    });
  } catch (err) {
    console.error('getIncompleteArtisans error:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch incomplete artisans.' });
  }
};

// ─── POST /api/admin/artisans/incomplete/email — email every incomplete artisan ─
exports.emailIncompleteArtisans = async (req, res) => {
  try {
    const queue = pickEmailable(await outreach.findAllIncomplete());
    runEmailQueue(queue, null);
    res.json({ success: true, message: queue.length ? `Emailing ${queue.length} artisan(s) now.` : 'Nobody to email (everyone with an email was reminded in the last 24 hours).', data: { emailing: queue.length } });
  } catch (err) {
    console.error('emailIncompleteArtisans error:', err);
    res.status(500).json({ success: false, message: 'Failed to send emails.' });
  }
};

// ─── POST /api/admin/announce — Broadcast announcement to all users (or by role)
exports.broadcastAnnouncement = async (req, res) => {
  try {
    const { title, body, targetRole } = req.body;

    if (!title?.trim() || !body?.trim()) {
      return res.status(400).json({ success: false, message: 'Title and body are required.' });
    }

    const validRoles = ['all', 'artisan', 'customer', 'incomplete'];
    const role = validRoles.includes(targetRole) ? targetRole : 'all';

    // 'incomplete' = artisans who haven't finished onboarding (hidden from customers)
    let incompleteTargets = [];
    let users;
    if (role === 'incomplete') {
      incompleteTargets = await outreach.findAllIncomplete();
      users = incompleteTargets.map((t) => ({ _id: t.user._id }));
    } else {
      const userQuery = role === 'all' ? {} : { role };
      users = await User.find(userQuery).select('_id').lean();
    }

    const announcement = await Announcement.create({
      title: title.trim(),
      body: body.trim(),
      targetRole: role,
      sentBy: req.user?._id,
      recipientCount: users.length,
    });

    // Create a notification for every matched user — batch in chunks to avoid memory spikes
    const CHUNK = 200;
    for (let i = 0; i < users.length; i += CHUNK) {
      const chunk = users.slice(i, i + CHUNK);
      await Promise.all(
        chunk.map((u) =>
          notify(u._id, 'announcement', title.trim(), body.trim(), {
            announcementId: announcement._id.toString(),
          })
        )
      );
    }

    // Optional: also email the incomplete artisans who have an email (runs in the background)
    let emailing = 0;
    if (role === 'incomplete' && req.body.sendEmail) {
      const queue = pickEmailable(incompleteTargets);
      emailing = queue.length;
      runEmailQueue(queue, announcement._id);
    }

    res.status(200).json({
      success: true,
      message: `Announcement sent to ${users.length} user(s).${emailing ? ` Emailing ${emailing} of them now.` : ''}`,
      data: { count: users.length, targetRole: role, announcementId: announcement._id, emailing },
    });
  } catch (err) {
    console.error('broadcastAnnouncement error:', err);
    res.status(500).json({ success: false, message: 'Failed to send announcement.' });
  }
};

// ─── GET /api/admin/announcements — Announcement history (newest first) ───────
exports.getAnnouncements = async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 20, 100);
    const announcements = await Announcement.find()
      .sort({ createdAt: -1 })
      .limit(limit)
      .populate('sentBy', 'name')
      .lean();
    res.json({ success: true, data: announcements });
  } catch (err) {
    console.error('getAnnouncements error:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch announcements.' });
  }
};

// ─── DELETE /api/admin/announcements/:id — Remove it and every user's copy ────
exports.deleteAnnouncement = async (req, res) => {
  try {
    const { id } = req.params;
    const announcement = await Announcement.findByIdAndDelete(id);
    if (!announcement) {
      return res.status(404).json({ success: false, message: 'Announcement not found.' });
    }
    // Removes the in-app notification and the pinned home-screen banner for every user.
    // Push notifications already delivered to devices cannot be recalled.
    const { deletedCount } = await Notification.deleteMany({
      type: 'announcement',
      'data.announcementId': id,
    });
    res.json({
      success: true,
      message: `Announcement deleted (${deletedCount} user copies removed).`,
    });
  } catch (err) {
    console.error('deleteAnnouncement error:', err);
    res.status(500).json({ success: false, message: 'Failed to delete announcement.' });
  }
};
