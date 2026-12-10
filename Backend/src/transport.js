import express from "express";
import mongoose from "mongoose";
import { rateLimit } from "express-rate-limit";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { createHmac, randomUUID } from "node:crypto";
import { z } from "zod";
import { User, Department, TransportRequest, WebPushSubscription, PushNotification } from "./models.js";
import { sopConfig, transportPermissions, canRequest, canApprove, canBook, eligibleVehicles } from "./sop.js";
import { sidebarAccess, hasAccess, assignedApproverAllowed } from "./access.js";
import { queueTransportSms } from "./sms.js";
import { queueTransportPush } from "./push.js";

const fail = (status, message) => { const error = new Error(message); error.status = status; throw error; };
const id = z.string().regex(/^[a-f\d]{24}$/i, "Invalid record ID");
const text = z.string().trim().min(2).max(500);
const contact = z.string().regex(/^\d{7,15}$/, "Contact number must contain 7 to 15 digits");
const pushEndpoint = z.url().max(2048).refine((value) => new URL(value).protocol === "https:", "Push subscription endpoint must use HTTPS");
const pushEndpointInput = z.object({ endpoint: pushEndpoint }).strict();
const pushSubscriptionInput = z.object({
  endpoint: pushEndpoint,
  expirationTime: z.number().nonnegative().nullable().optional(),
  keys: z.object({ p256dh: z.string().min(16).max(256), auth: z.string().min(8).max(256) }).strict(),
}).strict();
const requestInput = z.object({
  service: z.enum(["RIDE", "FLASH"]),
  requesterDesignation: z.string().trim().max(100).default(""), requesterContact: contact, departmentId: id,
  passengerCount: z.number().int().min(0).max(10),
  pickupAt: z.iso.datetime({ offset: true }), pickup: text, stopover: z.string().trim().max(500).default(""), stopovers: z.array(text).max(10).default([]), destination: text,
  vehicle: z.enum(sopConfig.vehicles), deliveryRoute: z.enum(["BETWEEN_FACTORIES", "CUSTOMER_DELIVERY", "OTHER"]).default("OTHER"),
  purpose: text, justification: z.string().trim().max(500).default(""),
  passengers: z.array(z.object({ name: text, designation: z.string().trim().max(100).default("") }).strict()).max(10).default([]),
  receiverName: z.string().trim().max(100).default(""), receiverContact: z.string().trim().max(30).default(""), itemDetails: z.string().trim().max(500).default(""),
  groupCarEligible: z.boolean().default(false),
  version: z.number().int().min(0).optional(),
}).strict();
const actionInput = z.object({
  action: z.enum(["APPROVE", "REJECT", "RETURN", "START_BOOKING", "BOOK", "COMPLETE_BOOKING", "COMPLETE", "CANCEL", "CONFIRM_CANCEL", "REQUEST_CHANGE", "CONFIRM_CHANGE", "REPORT_ISSUE"]),
  version: z.number().int().min(0), note: z.string().trim().max(1000).default(""),
  approvalShared: z.boolean().optional(), externalActionConfirmed: z.boolean().optional(),
  bookingReference: z.string().trim().max(100).optional(), driverDetails: z.string().trim().max(500).optional(),
  bookingAmount: z.number().positive().max(999999999.99).refine((value) => Math.abs(value * 100 - Math.round(value * 100)) < 0.0001, "Enter an amount with at most two decimal places").optional(),
  routeVerified: z.boolean().optional(), completionMessageChecked: z.boolean().optional(),
}).strict();
const moveToActiveInput = z.object({ version: z.number().int().min(0), reason: z.string().trim().min(2).max(1000), confirmation: z.literal(true) }).strict();
const active = (user) => user && user.isActive && user.status === "ACTIVE";
const staffProfile = (user, department) => ({ id: user.id, fullName: user.fullName, username: user.username, contact: user.contact || "", designation: user.designation || "", role: user.role, sidebarAccess: sidebarAccess(user), departmentId: department?.id || "", department: department?.name || "", permissions: transportPermissions(user), sopAcknowledgedAt: user.sopAcknowledgedAt });
const publicRequest = (record) => ({ ...record.toObject(), id: record.id });
const event = (user, action, note = "") => ({ action, actor: user._id, actorName: user.fullName, at: new Date(), note });
const notice = (pickup) => { if (new Date(pickup).getTime() - Date.now() < 30 * 60000) fail(400, "The request and approval must be shared at least 30 minutes before pickup. Choose a later pickup time."); };
function whatsapp(record) {
  const person = record.requesterDetails;
  const time = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Colombo", dateStyle: "medium", timeStyle: "short" }).format(record.pickupAt);
  const stops = Array.isArray(record.stopovers) && record.stopovers.length ? record.stopovers : record.stopover ? [record.stopover] : [];
  const rows = ["FMJ Corporate Transport", `Service: PickMe ${record.service === "RIDE" ? "Ride" : "Flash"}`,
    `Requester: ${person.fullName} | ${person.designation} | ${person.contact}`, `Department: ${person.department}`, `Location: ${person.workLocation}`,
    `Approver: ${record.approverDetails.fullName} | ${record.approverDetails.designation}`, `Pickup: ${time} (Sri Lanka)`,
    `Pickup location: ${record.pickup}`, ...(record.service === "FLASH" ? (stops.length ? stops.map((stop, index) => `Stop ${index + 1}: ${stop}`) : ["Stops: None"]) : [`Stopover: ${stops[0] || "None"}`]), `Destination: ${record.destination}`, `Vehicle: ${record.vehicle.replaceAll("_", " ")}`,
    `Official purpose / justification: ${record.purpose || record.justification}`];
  if (record.service === "RIDE") rows.push(`Passengers (${record.passengerCount ?? record.passengers.length}): ${record.passengers.map((person) => `${person.name} (${person.designation})`).join(", ")}`);
  else rows.push(`Receiver: ${record.receiverName} | ${record.receiverContact}`, `Items/samples: ${record.itemDetails}`);
  if (record.approvalSharedAt) rows.push(`Approved by: ${record.approverDetails.approvedBy || record.approverDetails.fullName}`, `Approval recorded: ${record.approvalSharedAt.toISOString()}`);
  return rows.join("\n");
}

export function registerTransport(app, { config, requireSuperAdmin }) {
  const cookieSameSite =
    config.NODE_ENV === "production" ? "none" : "strict";
  const dummyHash = bcrypt.hashSync(randomUUID(), 12);
  const passwordSetupLimiter = rateLimit({ windowMs: 15 * 60000, limit: 10 });
  const pushSubscriptionLimiter = rateLimit({ windowMs: 15 * 60000, limit: 30 });
  const passwordSetupInput = z.object({
    token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    password: z.string().min(6).refine((value) => Buffer.byteLength(value, "utf8") <= 72,
      "Password must fit within 72 UTF-8 bytes"),
  }).strict();
  app.post("/api/transport/auth/set-password", passwordSetupLimiter, async (req, res) => {
    const { token, password } = passwordSetupInput.parse(req.body);
    const tokenHash = createHmac("sha256", config.JWT_SECRET)
      .update(`ctms-password-setup:${token}`)
      .digest("hex");
    const user = await User.findOneAndUpdate({
      passwordSetupTokenHash: tokenHash,
      passwordSetupExpiresAt: { $gt: new Date() },
    }, {
      $set: { passwordHash: await bcrypt.hash(password, 12) },
      $unset: { passwordSetupTokenHash: 1, passwordSetupExpiresAt: 1 },
    }, { returnDocument: "after" });
    if (!user) fail(400, "This password setup link is invalid or expired. Ask your administrator to send a new one.");
    res.json({ message: "Password set. You can now sign in." });
  });
  app.post("/api/transport/auth/login", rateLimit({ windowMs: 15 * 60000, limit: 10 }), async (req, res) => {
    const body = z.object({ username: z.string().trim().toLowerCase().min(1).max(40), password: z.string().min(1).max(200) }).strict().parse(req.body);
    const user = await User.findOne({ username: body.username }).select("+passwordHash +passwordSetupTokenHash");
    const valid = await bcrypt.compare(body.password, user?.passwordHash || dummyHash);
    if (valid && user?.passwordSetupTokenHash) {
      fail(403, "Set your password using the link sent to your phone before signing in.");
    }
    if (!valid || !active(user) || user.role === "SUPER_ADMIN") fail(401, "Invalid credentials or account unavailable.");
    const token = jwt.sign({ role: user.role }, config.JWT_SECRET, { subject: user.id, expiresIn: config.JWT_EXPIRES_IN, issuer: "ctms", audience: "ctms-staff", algorithm: "HS256" });
    const { exp } = jwt.decode(token);
    res.cookie("ctms_staff", token, { httpOnly: true, secure: config.NODE_ENV === "production", sameSite: cookieSameSite, path: "/api/transport", maxAge: Math.max(0, exp * 1000 - Date.now()) });
    res.json({ user: staffProfile(user) });
  });
  async function requireStaff(req, _res, next) {
    try {
      const payload = jwt.verify(req.cookies.ctms_staff || "", config.JWT_SECRET, { issuer: "ctms", audience: "ctms-staff", algorithms: ["HS256"] });
      const user = await User.findById(payload.sub);
      if (!active(user) || user.role === "SUPER_ADMIN" || user.role !== payload.role) throw new Error("account");
      req.user = user;
      next();
    } catch { next(Object.assign(new Error("Staff sign-in is required."), { status: 401 })); }
  }
  const router = express.Router();
  router.get("/me", async (req, res) => res.json({ user: staffProfile(req.user, req.user.department && await Department.findById(req.user.department)) }));
  router.post("/auth/logout", (_req, res) => {
    res.clearCookie("ctms_staff", { httpOnly: true, secure: config.NODE_ENV === "production", sameSite: cookieSameSite, path: "/api/transport" });
    res.sendStatus(204);
  });
  router.get("/config", (_req, res) => res.json(sopConfig));
  router.get("/push/config", (_req, res) => res.json({
    enabled: config.WEB_PUSH_ENABLED,
    publicKey: config.WEB_PUSH_ENABLED ? config.WEB_PUSH_VAPID_PUBLIC_KEY : "",
  }));
  router.post("/push/subscriptions/check", pushSubscriptionLimiter, async (req, res) => {
    const { endpoint } = pushEndpointInput.parse(req.body);
    const registered = Boolean(await WebPushSubscription.exists({ user: req.user._id, endpoint }));
    res.json({ registered });
  });
  router.post("/push/subscriptions", pushSubscriptionLimiter, async (req, res) => {
    if (!config.WEB_PUSH_ENABLED) fail(503, "Device notifications are not configured yet.");
    const data = pushSubscriptionInput.parse(req.body);
    const subscription = await WebPushSubscription.findOneAndUpdate(
      { endpoint: data.endpoint },
      { $set: { user: req.user._id, endpoint: data.endpoint, expirationTime: data.expirationTime ?? null, keys: data.keys } },
      { upsert: true, returnDocument: "after", runValidators: true, setDefaultsOnInsert: true },
    );
    res.json({ subscribed: true, id: subscription.id });
  });
  router.delete("/push/subscriptions", pushSubscriptionLimiter, async (req, res) => {
    const { endpoint } = pushEndpointInput.parse(req.body);
    const subscription = await WebPushSubscription.findOneAndDelete({ user: req.user._id, endpoint });
    if (subscription) await PushNotification.deleteMany({ subscription: subscription._id, status: "PENDING" });
    res.sendStatus(204);
  });
  router.get("/departments", async (_req, res) => res.json({ departments: (await Department.find().sort({ name: 1 })).map((department) => ({ id: department.id, name: department.name })) }));
  router.post("/acknowledge", async (req, res) => {
    z.object({ acknowledged: z.literal(true) }).strict().parse(req.body);
    const user = await User.findByIdAndUpdate(req.user._id, { $set: { sopAcknowledgedAt: new Date() } }, { returnDocument: "after" });
    res.json({ user: staffProfile(user, user.department && await Department.findById(user.department)) });
  });
  router.get("/approvers", async (req, res) => {
    const users = await User.find({ isActive: true, status: "ACTIVE", role: { $ne: "SUPER_ADMIN" }, $or: [{ sidebarAccess: "APPROVALS" }, { sidebarAccess: { $exists: false }, role: { $in: ["MANAGER", "ADMIN"] } }] });
    res.json({ approvers: users.filter((user) => canApprove(user) && user.id !== req.user.id && assignedApproverAllowed(req.user, user)).map((user) => ({ id: user.id, fullName: user.fullName })) });
  });
  const visible = (user) => user.role === "SUPER_ADMIN" || canBook(user) ? {} : { $or: [{ requester: user._id }, { approver: user._id }, { approvers: user._id }] };
  const reviews = (record, user) => [record.approver, ...(record.approvers || [])].some((approver) => String(approver) === user.id) && canApprove(user);
  router.get("/approvals/pending-count", async (req, res) => {
    if (!canApprove(req.user)) fail(403, "Approval access is required.");
    const count = await TransportRequest.countDocuments({
      status: "PENDING_APPROVAL",
      $or: [{ approver: req.user._id }, { approvers: req.user._id }],
    });
    res.set("Cache-Control", "no-store").json({ count });
  });
  router.get("/bookings/pending-count", async (req, res) => {
    if (!canBook(req.user)) fail(403, "Booking access is required.");
    const count = await TransportRequest.countDocuments({ status: "APPROVED", bookingStartedAt: null });
    res.set("Cache-Control", "no-store").json({ count });
  });
  async function assignedApprovers(user) {
    if (!user.approvers?.length) fail(400, "Your administrator must assign an approver before you can request transport.");
    const people = await User.find({ _id: { $in: user.approvers } });
    const approvers = people.filter((approver) => active(approver) && canApprove(approver) && approver.id !== user.id && approver.role !== "SUPER_ADMIN" && assignedApproverAllowed(user, approver));
    if (!approvers.length) fail(400, "Your assigned approvers are not available. Ask your administrator to update the approver assignment.");
    return approvers;
  }
  router.use("/requests", (req, _res, next) => {
    if (req.user.role !== "SUPER_ADMIN" && !sidebarAccess(req.user).length) fail(403, "Your administrator has not granted transport workspace access.");
    next();
  });
  router.get("/requests", async (req, res) => {
    const records = await TransportRequest.find(visible(req.user)).sort({ createdAt: -1 });
    res.json({ requests: records.map(publicRequest) });
  });
  router.get("/requests/:id/message", async (req, res) => {
    const record = await TransportRequest.findOne({ _id: id.parse(req.params.id), ...visible(req.user) });
    if (!record) fail(404, "Request not found.");
    res.json({ text: whatsapp(record) });
  });
  async function submit(req, res, update) {
    const user = req.user;
    if (!canRequest(user)) fail(403, "Sign in with your staff account to submit your own request.");
    if (!user.sopAcknowledgedAt) fail(400, "Read and acknowledge the SOP before requesting transport.");
    const data = requestInput.parse(req.body);
    const department = user.department ? await Department.findById(user.department) : null;
    if (!department) fail(400, "Your account must have an assigned department before requesting transport.");
    notice(data.pickupAt);
    const autoApprove = canApprove(user);
    const approvers = autoApprove ? [] : await assignedApprovers(user);
    if (data.service === "RIDE") {
      if (!data.passengers.length || !data.passengers.some((person) => person.name.toLowerCase() === user.fullName.toLowerCase())) fail(400, "Ride passenger details must include you.");
      if (data.passengerCount < 1) fail(400, "Ride requests require at least one passenger.");
      if (new Set(data.passengers.map((person) => person.name.toLowerCase())).size !== data.passengers.length) fail(400, "List each passenger once.");
    } else {
      text.parse(data.receiverName); contact.parse(data.receiverContact); text.parse(data.itemDetails);
      if (data.passengers.length || data.passengerCount !== 0) fail(400, "Flash requests are for item/sample delivery, not passengers.");
    }
    const eligible = eligibleVehicles({ ...data, category: ["MANAGER", "ADMIN"].includes(user.role) ? "MANAGER" : "EXECUTIVE_OR_BELOW" });
    if (!eligible.includes(data.vehicle)) fail(400, `Annexure B permits: ${eligible.join(", ")} for this request.`);
    const { version, requesterDesignation, requesterContact, departmentId, ...details } = data;
    const approvedAt = autoApprove ? new Date() : null;
    const approverDetails = autoApprove
      ? { fullName: user.fullName, designation: user.designation || "", approvedBy: user.fullName }
      : { fullName: approvers.map((approver) => approver.fullName).join(", "), designation: approvers.map((approver) => approver.designation).filter(Boolean).join(", ") };
    const values = { ...details, pickupAt: new Date(data.pickupAt), requester: user._id, approver: autoApprove ? user._id : null, approvers: approvers.map((approver) => approver._id),
      requesterDetails: { id: user.id, fullName: user.fullName, username: user.username, designation: user.designation || "", contact: requesterContact, departmentId: department.id, department: department.name, workLocation: user.workLocation || "" }, approverDetails,
      status: autoApprove ? "APPROVED" : "PENDING_APPROVAL", requestSharedAt: null, approvalSharedAt: approvedAt, bookingReference: "", bookingAmount: null, driverDetails: "", bookingRecordedBy: null, bookingStartedAt: null };
    const history = [
      event(user, update ? "RESUBMITTED" : "SUBMITTED", update ? "" : "Request submitted."),
      ...(autoApprove ? [event(user, "AUTO_APPROVED", "Automatically approved because the requester has approval access.")] : []),
    ];
    const record = await mongoose.connection.transaction(async (session) => {
      let saved;
      if (update) {
        if (version === undefined) fail(400, "A request version is required when editing. Refresh first.");
        saved = await TransportRequest.findOneAndUpdate({ _id: id.parse(req.params.id), requester: user._id, version, status: { $in: ["PENDING_APPROVAL", "RETURNED", "REJECTED"] } },
          { $set: values, $inc: { version: 1 }, $push: { history: { $each: history } } }, { returnDocument: "after", session });
        if (!saved) fail(409, "This request cannot be edited now. Refresh its status.");
      } else [saved] = await TransportRequest.create([{ ...values, history }], { session });
      await queueTransportSms(saved, update ? "RESUBMITTED" : "SUBMITTED", config, session);
      await queueTransportPush(saved, update ? "RESUBMITTED" : "SUBMITTED", config, session);
      return saved;
    });
    res.status(update ? 200 : 201).json({ request: publicRequest(record) });
  }
  router.post("/requests", (req, res) => submit(req, res, false));
  router.put("/requests/:id", (req, res) => submit(req, res, true));
  router.post("/requests/:id/action", async (req, res) => {
    const data = actionInput.parse(req.body);
    const user = req.user;
    if (user.role === "SUPER_ADMIN") fail(403, "Use the responsible employee's own account to perform this workflow action.");
    const record = await TransportRequest.findOne({ _id: id.parse(req.params.id), ...visible(user) });
    if (!record) fail(404, "Request not found.");
    const own = String(record.requester) === user.id && hasAccess(user, "REQUESTS");
    const assigned = reviews(record, user);
    const booking = canBook(user) && user.role !== "SUPER_ADMIN";
    const status = record.status;
    let nextStatus;
    const changes = {};
    const reason = () => { if (data.note.length < 2) fail(400, "Enter a reason or details for this action."); };
    switch (data.action) {
      case "APPROVE":
        if (!assigned || status !== "PENDING_APPROVAL") fail(403, "Only an approver assigned to this requester can approve a pending request.");
        notice(record.pickupAt);
        if (!data.approvalShared) fail(400, "Confirm your approval has been shared in WhatsApp.");
        changes.approver = user._id;
        changes.approverDetails = { ...record.approverDetails, approvedBy: user.fullName, fullName: user.fullName, designation: user.designation || record.approverDetails.designation || "" };
        changes.approvalSharedAt = new Date(); nextStatus = "APPROVED"; break;
      case "REJECT":
        if (!assigned || status !== "PENDING_APPROVAL") fail(403, "Only the assigned approver can reject this request.");
        reason(); nextStatus = "REJECTED"; break;
      case "RETURN":
        if (!(booking || assigned) || !["PENDING_APPROVAL", "APPROVED"].includes(status)) fail(403, "This request cannot be returned by your account.");
        reason(); nextStatus = "RETURNED"; break;
      case "START_BOOKING":
        if (!booking) fail(403, "Only booking staff can start a booking.");
        if (status !== "APPROVED") fail(403, "Only approved requests can be started.");
        if (record.bookingStartedAt) fail(409, "Booking has already started. Refresh the request.");
        if (record.pickupAt <= new Date()) fail(400, "Pickup time has passed. Return this request for rescheduling.");
        changes.bookingStartedAt = new Date(); nextStatus = status; break;
      case "BOOK":
        if (!booking) fail(403, "Only booking staff can record a booking.");
        if (status !== "APPROVED") fail(403, "Only approved requests can be booked.");
        if (record.pickupAt <= new Date()) fail(400, "Pickup time has passed. Return this request for rescheduling.");
        if (!data.externalActionConfirmed || data.bookingAmount == null) fail(400, "Enter the booking amount and confirm the actual booking is complete.");
        changes.bookingReference = data.bookingReference || ""; changes.bookingAmount = data.bookingAmount; changes.driverDetails = ""; changes.bookingRecordedBy = user._id; nextStatus = "BOOKED"; break;
      case "COMPLETE_BOOKING":
        if (!booking) fail(403, "Only booking staff can complete a booking.");
        if (!(status === "BOOKED" || (status === "APPROVED" && record.bookingStartedAt))) fail(403, "There is no active booking to complete.");
        if (!data.externalActionConfirmed || data.bookingAmount == null) fail(400, "Enter the booking amount and confirm the booking is complete.");
        changes.bookingAmount = data.bookingAmount;
        changes.bookingRecordedBy = user._id;
        nextStatus = "COMPLETED"; break;
      case "COMPLETE":
        if (!own || status !== "BOOKED") fail(403, "Only the requester can confirm a booked trip is complete.");
        if (!data.routeVerified || !data.completionMessageChecked) fail(400, "Verify pickup, route and destination, and check the completion message first.");
        nextStatus = "COMPLETED"; break;
      case "CANCEL":
        if (!own || ["COMPLETED", "CANCELLED", "CANCELLATION_REQUESTED"].includes(status)) fail(403, "This request cannot be cancelled by your account.");
        reason(); nextStatus = ["BOOKED", "CHANGE_REQUESTED"].includes(status) ? "CANCELLATION_REQUESTED" : "CANCELLED"; break;
      case "CONFIRM_CANCEL":
        if (!booking || status !== "CANCELLATION_REQUESTED" || !data.externalActionConfirmed) fail(403, "The Administrative Assistant must confirm cancellation in PickMe first.");
        reason(); nextStatus = "CANCELLED"; break;
      case "REQUEST_CHANGE":
        if (!own || status !== "BOOKED") fail(403, "Only the requester can report a change to a booked trip.");
        reason(); nextStatus = "CHANGE_REQUESTED"; break;
      case "CONFIRM_CHANGE":
        if (!booking || status !== "CHANGE_REQUESTED" || !data.externalActionConfirmed) fail(403, "The Administrative Assistant must resolve the existing PickMe booking first.");
        reason(); nextStatus = "RETURNED"; break;
      case "REPORT_ISSUE":
        if (!own || !["BOOKED", "CHANGE_REQUESTED", "CANCELLATION_REQUESTED"].includes(status)) fail(403, "Only the requester can report an issue with an active booking.");
        reason(); nextStatus = status; break;
    }
    const updated = await mongoose.connection.transaction(async (session) => {
      // Commit the request and debit together; concurrent bookings cannot overspend.
      let charged = record.budgetChargedCents || 0;
      if (["BOOK", "COMPLETE_BOOKING"].includes(data.action)) charged = Math.round(data.bookingAmount * 100);
      if (["CONFIRM_CANCEL", "CONFIRM_CHANGE"].includes(data.action)) charged = 0;
      const delta = charged - (record.budgetChargedCents || 0);
      if (delta !== 0) {
        const department = await Department.findOneAndUpdate({
          _id: record.requesterDetails.departmentId,
          ...(delta > 0 ? { $expr: { $lte: [{ $add: [{ $ifNull: ["$spentCents", 0] }, delta] }, { $round: [{ $multiply: [{ $ifNull: ["$budget", 0] }, 100] }, 0] }] } } : {}),
        }, { $inc: { spentCents: delta } }, { session, returnDocument: "after" });
        if (!department) {
          const current = await Department.findById(record.requesterDetails.departmentId).session(session);
          if (!current) fail(400, "The request's department is unavailable. Contact your administrator before recording this booking.");
          const available = Math.round((current.budget || 0) * 100) - (current.spentCents || 0);
          fail(400, `Insufficient department balance. Available: LKR ${(available / 100).toFixed(2)}. Additional amount required: LKR ${(delta / 100).toFixed(2)}. Please ask your administrator to top up ${current.name} by at least LKR ${((delta - available) / 100).toFixed(2)} before saving this booking.`);
        }
      }
      changes.budgetChargedCents = charged;
      const result = await TransportRequest.findOneAndUpdate({ _id: record._id, version: data.version, status },
      { $set: { ...changes, status: nextStatus }, $inc: { version: 1 }, $push: { history: event(user, data.action, ["BOOK", "COMPLETE_BOOKING"].includes(data.action) ? `Booking amount: LKR ${data.bookingAmount.toFixed(2)}.${data.bookingReference ? ` PickMe reference: ${data.bookingReference}.` : ""}` : data.note) } }, { returnDocument: "after", session });
      if (!result) fail(409, "This request changed. Refresh before trying again.");
      await queueTransportSms(result, data.action, config, session);
      await queueTransportPush(result, data.action, config, session);
      return result;
    });
    res.json({ request: publicRequest(updated) });
  });
  const superAdminTransportActions = express.Router();
  superAdminTransportActions.post("/requests/:id/move-to-active", async (req, res) => {
    if (req.user.role !== "SUPER_ADMIN") fail(403, "Only a Super Administrator can move an overdue request to Active bookings.");
    const data = moveToActiveInput.parse(req.body);
    const requestId = id.parse(req.params.id);
    const movedAt = new Date();
    const record = await TransportRequest.findOne({
      _id: requestId, version: data.version, status: "APPROVED", bookingStartedAt: null, pickupAt: { $lte: movedAt },
    });
    if (!record) {
      const current = await TransportRequest.findById(requestId).select("status version bookingStartedAt pickupAt");
      if (!current) fail(404, "Request not found.");
      if (current.status !== "APPROVED" || current.bookingStartedAt || current.version !== data.version) fail(409, "This request changed or is no longer awaiting booking. Refresh the list and try again.");
      if (current.pickupAt > movedAt) fail(400, "This option is available after the pickup time has passed.");
      fail(409, "This request changed or is no longer awaiting booking. Refresh the list and try again.");
    }
    const updated = await TransportRequest.findOneAndUpdate(
      { _id: requestId, version: data.version, status: "APPROVED", bookingStartedAt: null, pickupAt: { $lte: movedAt } },
      { $set: { bookingStartedAt: movedAt }, $inc: { version: 1 }, $push: { history: event(req.user, "MOVE_TO_ACTIVE", data.reason) } },
      { returnDocument: "after" },
    );
    if (!updated) fail(409, "This request changed. Refresh the list and try again.");
    res.set("Cache-Control", "no-store").json({ request: publicRequest(updated) });
  });

  app.use("/api/transport", requireStaff, router);
  app.use("/api/super-admin/transport", requireSuperAdmin, superAdminTransportActions);
  app.use("/api/super-admin/transport", requireSuperAdmin, (req, _res, next) => {
    if (!["GET", "HEAD"].includes(req.method)) fail(403, "Super Administrator monitoring is read-only. Use the responsible staff account for actions.");
    next();
  }, router);
}
