import { sendNotification, setVapidDetails } from "web-push";
import { PushNotification, User, WebPushSubscription } from "./models.js";
import { canApprove, canBook } from "./sop.js";

const labels = {
  SUBMITTED: "submitted",
  RESUBMITTED: "updated",
  APPROVE: "approved",
  REJECT: "rejected",
  RETURN: "returned for correction",
  START_BOOKING: "booking started",
  BOOK: "booked",
  COMPLETE_BOOKING: "completed",
  COMPLETE: "completed",
  CANCEL: "cancelled",
  CONFIRM_CANCEL: "cancellation confirmed",
  REQUEST_CHANGE: "change requested",
  CONFIRM_CHANGE: "returned for correction",
  REPORT_ISSUE: "issue reported",
};

function messageFor(record, action, audience) {
  if (audience === "approver") return "A transport request needs your review. Sign in to CTMS.";
  if (audience === "booking") return "An approved transport request needs booking attention. Sign in to CTMS.";
  const state = action === "SUBMITTED" && record.status === "APPROVED"
    ? "automatically approved"
    : labels[action] || "updated";
  return `Your transport request was ${state}. Sign in to CTMS to review it.`;
}

export async function queueTransportPush(record, action, config, session) {
  if (!config.WEB_PUSH_ENABLED) return;
  const approvers = [record.approver, ...(record.approvers || [])].filter(Boolean).map(String);
  const submission = ["SUBMITTED", "RESUBMITTED"].includes(action);
  const notifyBooking = record.status === "APPROVED" ||
    ["BOOK", "COMPLETE_BOOKING", "COMPLETE", "CONFIRM_CANCEL", "REQUEST_CHANGE", "CONFIRM_CHANGE", "REPORT_ISSUE"].includes(action) ||
    (action === "CANCEL" && record.history.some((entry) => ["APPROVE", "AUTO_APPROVED", "BOOK"].includes(entry.action)));
  const userQuery = User.find({
    isActive: true,
    status: "ACTIVE",
    role: { $ne: "SUPER_ADMIN" },
    $or: [
      { _id: { $in: [record.requester, ...approvers] } },
      ...(notifyBooking ? [{ sidebarAccess: "BOOKINGS" }, { sidebarAccess: { $exists: false }, role: "OPERATOR" }] : []),
    ],
  });
  if (session) userQuery.session(session);
  const users = await userQuery;
  const userById = new Map(users.map((user) => [String(user._id), user]));
  const subscriptionQuery = WebPushSubscription.find({ user: { $in: users.map((user) => user._id) } });
  if (session) subscriptionQuery.session(session);
  const subscriptions = await subscriptionQuery;
  const jobs = [];
  for (const subscription of subscriptions) {
    const user = userById.get(String(subscription.user));
    if (!user) continue;
    const audience = String(user._id) === String(record.requester) ? "requester"
      : approvers.includes(String(user._id)) && canApprove(user) && (!submission || record.status === "PENDING_APPROVAL") ? "approver"
      : notifyBooking && canBook(user) ? "booking" : null;
    if (!audience) continue;
    jobs.push({
      request: record._id,
      version: record.version,
      recipient: user._id,
      subscription: subscription._id,
      audience,
      action,
      message: messageFor(record, action, audience),
    });
  }
  if (jobs.length) await PushNotification.insertMany(jobs, session ? { session } : {});
}

export function createWebPushSender(config) {
  setVapidDetails(
    config.WEB_PUSH_VAPID_SUBJECT,
    config.WEB_PUSH_VAPID_PUBLIC_KEY,
    config.WEB_PUSH_VAPID_PRIVATE_KEY,
  );
  return (subscription, payload) => sendNotification(subscription, JSON.stringify(payload), {
    TTL: 3600,
    urgency: "normal",
  });
}

export async function processPushQueue(send, limit = 30) {
  const now = new Date();
  await PushNotification.updateMany(
    { status: "SENDING", attemptedAt: { $lt: new Date(now.getTime() - 120000) }, attempts: { $lt: 3 } },
    { $set: { status: "PENDING", availableAt: now, outcome: "RETRY_INTERRUPTED_SEND" } },
  );
  await PushNotification.updateMany(
    { status: "SENDING", attemptedAt: { $lt: new Date(now.getTime() - 120000) }, attempts: { $gte: 3 } },
    { $set: { status: "UNKNOWN", outcome: "INTERRUPTED_SEND" } },
  );

  for (let i = 0; i < limit; i++) {
    const job = await PushNotification.findOneAndUpdate(
      { status: "PENDING", availableAt: { $lte: new Date() } },
      { $set: { status: "SENDING", attemptedAt: new Date() }, $inc: { attempts: 1 } },
      { sort: { availableAt: 1, createdAt: 1 }, returnDocument: "after" },
    );
    if (!job) break;

    const [user, subscription] = await Promise.all([
      User.findById(job.recipient),
      WebPushSubscription.findById(job.subscription),
    ]);
    const allowed = user && user.isActive && user.status === "ACTIVE" && user.role !== "SUPER_ADMIN" &&
      (job.audience === "requester" || (job.audience === "approver" ? canApprove(user) : canBook(user)));
    if (!allowed || !subscription || String(subscription.user) !== String(job.recipient)) {
      await PushNotification.updateOne({ _id: job._id }, { $set: { status: "SKIPPED", outcome: "RECIPIENT_UNAVAILABLE" } });
      continue;
    }

    try {
      const section = job.audience === "requester" ? "REQUESTS" : job.audience === "approver" ? "APPROVALS" : "BOOKINGS";
      await send({ endpoint: subscription.endpoint, keys: subscription.keys }, {
        title: "Transport request update",
        body: job.message,
        tag: `ctms-${job.request}-${job.version}`,
        url: `/transport?request=${encodeURIComponent(String(job.request))}&section=${section}`,
      });
      await PushNotification.updateOne({ _id: job._id }, { $set: { status: "SENT", outcome: "PUSH_SERVICE_ACCEPTED" } });
    } catch (error) {
      if ([404, 410].includes(error?.statusCode)) {
        await WebPushSubscription.deleteOne({ _id: subscription._id });
        await PushNotification.updateOne({ _id: job._id }, { $set: { status: "SKIPPED", outcome: "SUBSCRIPTION_EXPIRED" } });
        continue;
      }
      const attempts = job.attempts;
      if (attempts < 3) {
        const delay = Math.min(5 * 60 * 1000, 15000 * (2 ** (attempts - 1)));
        await PushNotification.updateOne({ _id: job._id }, { $set: {
          status: "PENDING",
          availableAt: new Date(Date.now() + delay),
          outcome: "RETRYABLE_PUSH_ERROR",
        } });
      } else {
        await PushNotification.updateOne({ _id: job._id }, { $set: { status: "FAILED", outcome: "PUSH_DELIVERY_FAILED" } });
      }
    }
  }
}

export function startWebPushWorker(config) {
  if (!config.WEB_PUSH_ENABLED) {
    console.log("Web Push notifications disabled. Configure WEB_PUSH_ENABLED to enable.");
    return async () => {};
  }
  const send = createWebPushSender(config);
  let running;
  const tick = () => {
    if (!running) running = processPushQueue(send).catch(() => console.error("Web Push queue processing failed.")).finally(() => { running = null; });
  };
  const timer = setInterval(tick, 3000);
  timer.unref();
  tick();
  return async () => { clearInterval(timer); await running; };
}
