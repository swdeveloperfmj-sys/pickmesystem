import React, { useEffect, useState } from "react";
import { api } from "./api";

function decodeApplicationServerKey(value) {
  const padded = `${value}${"=".repeat((4 - value.length % 4) % 4)}`;
  const binary = atob(padded.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

export default function StaffSettings({ Icon, canBook = false }) {
  const [pushConfig, setPushConfig] = useState(null);
  const [supported, setSupported] = useState(true);
  const [deviceSubscription, setDeviceSubscription] = useState(null);
  const [registered, setRegistered] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  async function refreshPushStatus() {
    setLoading(true);
    setError("");
    if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window) || !window.isSecureContext) {
      setSupported(false);
      setLoading(false);
      return;
    }
    try {
      const config = await api("/transport/push/config");
      setPushConfig(config);
      const registration = await navigator.serviceWorker.getRegistration() || await navigator.serviceWorker.register("/service-worker.js");
      const subscription = await registration.pushManager.getSubscription();
      setDeviceSubscription(subscription);
      if (subscription) {
        const status = await api("/transport/push/subscriptions/check", { endpoint: subscription.endpoint });
        setRegistered(status.registered);
      } else {
        setRegistered(false);
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { refreshPushStatus(); }, []);

  async function enablePush() {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      if (!pushConfig?.enabled || !pushConfig.publicKey) throw new Error("Device notifications are not configured on the CTMS server yet.");
      let permission = Notification.permission;
      if (permission === "default") permission = await Notification.requestPermission();
      if (permission !== "granted") throw new Error("Notifications are blocked for this site. Allow them in your browser or device settings, then try again.");
      const registration = await navigator.serviceWorker.ready;
      let subscription = await registration.pushManager.getSubscription();
      if (!subscription) {
        subscription = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: decodeApplicationServerKey(pushConfig.publicKey),
        });
      }
      await api("/transport/push/subscriptions", subscription.toJSON());
      setDeviceSubscription(subscription);
      setRegistered(true);
      setMessage("Notifications are active for your account on this browser.");
    } catch (err) {
      setError(err.message || "Could not enable device notifications. Check the browser's notification settings and try again.");
    } finally {
      setBusy(false);
    }
  }

  async function disablePush() {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const registration = await navigator.serviceWorker.getRegistration();
      const subscription = await registration?.pushManager.getSubscription();
      if (subscription) {
        await api("/transport/push/subscriptions", { endpoint: subscription.endpoint }, "DELETE");
        await subscription.unsubscribe();
      }
      setDeviceSubscription(null);
      setRegistered(false);
      setMessage("Notifications are turned off for this browser.");
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const permissionDenied = supported && "Notification" in window && Notification.permission === "denied";
  return <section className="page-enter" aria-labelledby="staff-settings-title">
    <div className="page-heading"><h1 id="staff-settings-title">Settings</h1><p className="muted">{canBook ? "Manage device notifications and PickMe booking tools." : "Manage device notifications for transport requests."}</p></div>
    <div className="staff-settings-stack">
      <section className="staff-guidelines staff-push-card" aria-label="Device notifications">
        <span className="staff-support-icon"><Icon type="trip" /></span>
        <div className="staff-support-copy">
          <div className="staff-support-title"><h2>Device notifications</h2></div>
          <p>{canBook
            ? "Get alerts when approved requests need booking and when a booking-related update needs your attention, including while CTMS is closed. Enable each browser or device separately."
            : "Get transport request updates on this device, including when CTMS is closed. Each browser or device must be enabled separately."}</p>
          {loading ? <p role="status">Checking this browser…</p>
            : !supported ? <p role="status">This browser needs HTTPS and notification support to receive device alerts.</p>
              : !pushConfig?.enabled ? <p role="status">The CTMS server has not enabled device notifications yet.</p>
                : registered ? <p role="status">Notifications are active for your account on this browser.</p>
                  : deviceSubscription ? <p role="status">This browser has a notification subscription that needs to be linked to your account.</p>
                    : permissionDenied ? <p role="status">Notifications are blocked. Allow them in your browser or device settings to continue.</p>
                      : <p role="status">Notifications are off for this browser.</p>}
          {message && <p role="status">{message}</p>}
          {error && <p role="alert" className="error">{error}</p>}
          <p className="muted">Notification visibility and delivery while the browser is closed also depend on browser and device settings.</p>
        </div>
        {!loading && supported && (pushConfig?.enabled || deviceSubscription) && ((registered || (deviceSubscription && (!pushConfig?.enabled || permissionDenied)))
          ? <button className="secondary" type="button" disabled={busy} onClick={disablePush}>{busy ? "Updating…" : "Turn off"}</button>
          : <button className="primary" type="button" disabled={busy || permissionDenied} onClick={enablePush}>{busy ? "Enabling…" : "Enable on this device"}</button>)}
      </section>
      {canBook && <section className="staff-guidelines" aria-label="PickMe booking extension">
        <span className="staff-support-icon"><Icon type="trip" /></span>
        <div className="staff-support-copy">
          <div className="staff-support-title"><h2>PickMe booking extension</h2></div>
          <p>Download the Chrome extension to fill approved ride details in PickMe.</p>
          <p><strong>Important:</strong> Chrome cannot install the ZIP directly. Extract it first.</p>
          <details open><summary>Install in Chrome</summary><ol>
            <li>Download the ZIP, right-click it, and choose <strong>Extract All</strong> into a folder you will keep.</li>
            <li>Open <code>chrome://extensions</code> in Chrome and turn on Developer mode.</li>
            <li>Click <strong>Load unpacked</strong>. In the folder picker, select the extracted extension folder and click <strong>Select Folder</strong>. The picker only shows folders, so you will not see <code>manifest.json</code> there; do not select the ZIP file.</li>
            <li>Confirm <strong>CTMS PickMe Booking Helper</strong> appears in the extensions list, then refresh CTMS.</li>
            <li>Sign in to PickMe in the same Chrome profile, then click Book on an approved Ride request.</li>
          </ol><p>To show the extension button in Chrome's toolbar, open the Extensions menu and pin CTMS PickMe Booking Helper. Review locations, vehicle and pickup time in PickMe before booking. This version supports CTMS on localhost or 127.0.0.1, port 5173.</p></details>
        </div>
        <a className="secondary extension-download" href={`${import.meta.env.BASE_URL}downloads/ctms-pickme-booking.zip`} download="ctms-pickme-booking.zip">Download extension ZIP</a>
      </section>}
    </div>
  </section>;
}
