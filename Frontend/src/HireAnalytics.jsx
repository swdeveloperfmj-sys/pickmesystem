import React, { useEffect, useMemo, useState } from "react";
import { api } from "./api";

const money = (cents) => new Intl.NumberFormat("en-LK", { style: "currency", currency: "LKR" }).format((cents || 0) / 100);

function currentSriLankaMonth() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en", {
    timeZone: "Asia/Colombo", year: "numeric", month: "2-digit",
  }).formatToParts(new Date()).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}`;
}

export default function HireAnalytics() {
  const [month, setMonth] = useState(currentSriLankaMonth);
  const [metric, setMetric] = useState("hires");
  const [search, setSearch] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [data, setData] = useState({ users: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    api(`/super-admin/dashboard/transport-analytics?month=${encodeURIComponent(month)}`)
      .then((result) => { if (active) setData(result); })
      .catch((err) => { if (active) setError(err.message); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [month, refresh]);

  const users = useMemo(() => data.users.filter((user) =>
    `${user.fullName} ${user.username} ${user.department}`.toLowerCase().includes(search.trim().toLowerCase())), [data.users, search]);
  const chartUsers = [...users]
    .filter((user) => metric === "hires" ? user.hires > 0 : user.spendCents > 0)
    .sort((a, b) => metric === "hires" ? b.hires - a.hires || a.fullName.localeCompare(b.fullName) : b.spendCents - a.spendCents || a.fullName.localeCompare(b.fullName))
    .slice(0, 12);
  const maxValue = Math.max(1, ...chartUsers.map((user) => metric === "hires" ? user.hires : user.spendCents));
  const totalHires = users.reduce((total, user) => total + user.hires, 0);
  const totalSpend = users.reduce((total, user) => total + user.spendCents, 0);
  const activeUsers = users.filter((user) => user.hires > 0).length;
  const metricValue = (user) => metric === "hires" ? user.hires.toLocaleString() : money(user.spendCents);

  return <section className="insights hire-analytics" aria-label="Monthly hire analytics">
    <header className="insight-heading">
      <div><span className="eyebrow accent">MONTHLY TRANSPORT USE</span><h2>Hire Analytics</h2><p className="muted">Compare booked rides and recorded booking spend for each user.</p></div>
      <div className="insight-actions"><button className="secondary" disabled={loading} onClick={() => setRefresh((value) => value + 1)}>Refresh</button></div>
    </header>
    <div className="hire-analytics-controls">
      <label>Month<input type="month" value={month} onChange={(event) => setMonth(event.target.value || currentSriLankaMonth())} /></label>
      <label className="hire-user-search">Find a user<input type="search" placeholder="Name, username or department" value={search} onChange={(event) => setSearch(event.target.value)} /></label>
      <div className="hire-metric-toggle" role="group" aria-label="Chart metric">
        <button type="button" aria-pressed={metric === "hires"} onClick={() => setMetric("hires")}>Ride hires</button>
        <button type="button" aria-pressed={metric === "spend"} onClick={() => setMetric("spend")}>Recorded spend</button>
      </div>
    </div>
    <p className="muted insight-caption">Month is based on pickup date in Sri Lanka. Hires count booked RIDE requests, including active and completed bookings. Cancelled rides are excluded. Spend is the recorded booking amount, not settled expenditure.</p>
    {error ? <div className="error" role="alert">{error} Use Refresh to try again.</div> : loading ? <p role="status">Loading hire analytics…</p> : <>
      <div className="insight-metrics">
        {[["Booked ride hires", totalHires.toLocaleString()], ["Recorded booking spend", money(totalSpend)], ["Users with hires", activeUsers.toLocaleString()]].map(([title, value]) => <article className="metric" key={title}><span>{title}</span><strong>{value}</strong></article>)}
      </div>
      <section className="hire-chart-card" aria-labelledby="hire-chart-title">
        <header><div><span className="eyebrow accent">TOP USERS</span><h3 id="hire-chart-title">{metric === "hires" ? "Ride hires by user" : "Recorded spend by user"}</h3></div><span className="muted">Top {chartUsers.length} of {users.length}</span></header>
        {chartUsers.length ? <div className="hire-chart" role="img" aria-label={`${metric === "hires" ? "Ride hires" : "Recorded spend"} by user`}>
          {chartUsers.map((user) => {
            const value = metric === "hires" ? user.hires : user.spendCents;
            return <div className="hire-chart-row" key={user.userId} aria-label={`${user.fullName}: ${metricValue(user)}`}>
              <strong title={user.fullName}>{user.fullName}</strong>
              <div className="hire-chart-track"><div className="hire-chart-bar" style={{ width: `${(value / maxValue) * 100}%` }} /></div>
              <span>{metricValue(user)}</span>
            </div>;
          })}
        </div> : <p className="hire-chart-empty">No booked rides match this month and search.</p>}
      </section>
      <div className="hire-analytics-table insight-table" tabIndex={0} role="region" aria-label="Monthly ride hires and spend by user">
        <table><thead><tr><th>User</th><th>Department</th><th>Status</th><th>Ride hires</th><th>Recorded spend</th></tr></thead><tbody>
          {users.map((user) => <tr key={user.userId}><td><strong>{user.fullName}</strong><small>{user.username}</small></td><td>{user.department || "Unassigned"}</td><td><span className={`badge hire-status-${user.status.toLowerCase()}`}>{user.status === "ACTIVE" ? "Active" : "Inactive"}</span></td><td>{user.hires.toLocaleString()}</td><td>{money(user.spendCents)}</td></tr>)}
        </tbody></table>
        {!users.length && <div className="insight-empty"><h3>No matching users</h3><p className="muted">Try another name or department.</p></div>}
      </div>
    </>}
  </section>;
}
