import { useState } from "react";
import { Monitoring } from "./BarMonitor";
import type { BarFinding, RegulationPage, RegulationRecord, StaffUser } from "../../../licensing-worker/src/portal/api-types";
import { GST_STATES } from "../../../licensing-worker/src/portal/shared";
import { api, post } from "../api";
import { dateTime } from "../format";
import { useLeaveGuard } from "../router";
import { Field, LoadError, PageHead, Pill, useData, useRun } from "../ui";

const states = Object.entries(GST_STATES).sort((a, b) => a[1].localeCompare(b[1]));
const dates = (values: string[]) => values.join(", ") || "None";

export function Regulations({ me }: { me: StaffUser }) {
  const [state, setState] = useState(states[0]![0]);
  const [finding, setFinding] = useState<BarFinding>();
  const [editing, setEditing] = useState(false);
  const { data, error, reload, loading } = useData(() => api<RegulationPage>("/regulations?state=" + state), state);
  const page = data?.stateCode === state ? data : null;
  const live = page?.records.find(r => r.id === page.currentId);
  const pending = page?.records.find(r => r.status === "pending");
  const feed = location.origin + "/v1/bar-regulations";
  const leave = () => !editing || window.confirm("Discard the unsent bulletin?");
  useLeaveGuard(leave);
  function choose(code: string) {
    if (leave()) { setEditing(false); setState(code); }
  }
  return <div className="regulations">
    <PageHead title="Bar regulations" sub="Publish state and UT calendars to outlets. A second administrator reviews each version." />
    <div className="toolbar">
      <select aria-label="State or union territory" value={state} onChange={e => choose(e.target.value)}>
        {states.map(([code, name]) => <option key={code} value={code}>{name} · {code}</option>)}
      </select>
      <button className="secondary" disabled={loading || editing} onClick={() => void reload()}>Refresh</button>
      <div className="spacer" />
      <button className="primary" disabled={!page || loading || editing || !!pending} onClick={() => { setFinding(undefined); setEditing(true); }}>New bulletin</button>
    </div>
    {!!data?.pendingStates.length && <div className="toolbar"><span className="muted">Awaiting review</span>
      {data.pendingStates.map(code => <button className="secondary" key={code} onClick={() => choose(code)}>{GST_STATES[code]}</button>)}</div>}
    {!!data?.monitorStates.length && <div className="toolbar"><span className="muted">Source changes or errors</span>
      {data.monitorStates.map(code => <button className="secondary" key={code} onClick={() => choose(code)}>{GST_STATES[code]}</button>)}</div>}
    {error && <LoadError message={error} retry={reload} />}
    {loading && <p role="status">Loading calendars…</p>}
    {page && <div className="stack">
      {!page.signingFingerprint && <p className="notice warning">Publishing is disabled. Configure a dedicated regulatory signing key on the server.</p>}
      <Monitoring key={state} page={page} reloadPage={reload} disabled={!!pending || editing} onDraft={f => { setFinding(f); setEditing(true); }} />
      <div className="grid-main">
        <div className="stack">
          {editing && <Editor finding={finding} page={page} current={live} cancel={() => { if (leave()) setEditing(false); }}
            saved={() => { setEditing(false); void reload(); }} />}
          {pending && <Review key={pending.id} record={pending} page={page} me={me} current={live} reload={reload} />}
          <section className="panel">
            <div className="panel-head"><h2>{GST_STATES[state]} calendar</h2>
              {live ? <Pill tone="positive">Live · v{live.bulletin.version}</Pill> : <Pill tone="warning">No active version</Pill>}</div>
            {live ? <Details record={live} /> : <p className="muted">Outlets cannot download a current calendar for this jurisdiction.</p>}
          </section>
        </div>
        <aside className="panel stack">
          <h2>Outlet distribution</h2>
          <div><strong>Feed directory</strong><p>{feed}</p></div>
          {live && <a href={feed + "/" + state + ".json"} target="_blank" rel="noreferrer">View signed calendar ↗</a>}
          {page.signingFingerprint && <div><strong>Signing key fingerprint</strong><p><code>{page.signingFingerprint}</code></p></div>}
          {live && live.fingerprint !== page.signingFingerprint && <p className="notice warning">The active version uses a different signing key. Check outlet keys before publishing.</p>}
          <p className="muted">Configured outlets check every six hours. Outlets apply statewide closures and matching district or licence rules. Confirm district names and licence classes against outlet reports.</p>
        </aside>
      </div>
      <section className="panel"><div className="panel-head"><h2>Recent versions</h2><span className="muted">India time</span></div>
        {!page.records.length && <p className="muted">No submissions yet.</p>}
        {page.records.map(record => <details key={record.id}>
          <summary>v{record.bulletin.version} · {record.bulletin.reference} · {record.id === page.currentId ? "Live" :
            record.status === "published" && record.bulletin.validFrom > page.today ?
              (live && live.bulletin.version > record.bulletin.version ? "Superseded" : "Scheduled") : record.status}</summary>
          <Details record={record} />
        </details>)}
      </section>
    </div>}
  </div>;
}

function Details({ record: r }: { record: RegulationRecord }) {
  const b = r.bulletin;
  return <div className="bulletin-detail">
    <p><strong>{b.validFrom} – {b.validThrough}</strong> · {b.reviewRequired ? "Outlet review required" : "Calendar update"}</p>
    <p><a href={r.sourceUrl} target="_blank" rel="noreferrer">{b.reference} ↗</a></p>
    <p style={{ whiteSpace: "pre-wrap" }}>{b.notice}</p>
    <p><strong>Dry dates</strong> · {dates(b.dryDates)}</p>
    {b.targets?.map((t, i) => <div key={i} className="notice">
      <strong>{t.district ?? "All districts"} · {t.licenceType ?? "All licence classes"}</strong>
      <p>{t.notice}</p><p>Dry dates · {dates(t.dryDates)} · {t.reviewRequired ? "Review required" : "Calendar only"}</p>
    </div>)}
    <p className="muted">Submitted by {r.author} · {dateTime(r.createdAt)}</p>
    {r.reviewer && <p className="muted">{r.status === "published" ? "Approved" : "Rejected"} by {r.reviewer} · {dateTime(r.decidedAt)}</p>}
    {r.reason && <p>{r.reason}</p>}
  </div>;
}

interface Props { page: RegulationPage; current: RegulationRecord | undefined }

function Editor({ page, current, cancel, saved, finding }: Props & { finding: BarFinding | undefined; cancel: () => void; saved: () => void }) {
  const task = useRun();
  const proposal = finding?.proposal;
  const local = proposal && (proposal.district || proposal.licenceType);
  const [rules, setRules] = useState(() => [
    ...(current?.bulletin.targets ?? []).map(t => ({ ...t, key: crypto.randomUUID(), dryDates: t.dryDates.filter(d => d >= page.today) })),
    ...(local && proposal ? [{ key: crypto.randomUUID(), district: proposal.district ?? "", licenceType: proposal.licenceType ?? "",
      notice: proposal.notice, dryDates: proposal.dryDates, reviewRequired: true }] : []),
  ]);
  const next = (page.records[0]?.bulletin.version ?? 0) + 1;
  return <form className="panel stack" onSubmit={e => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    void task.run(async () => {
      await post("/regulations", { sourceUrl: form.get("source"), bulletin: {
        ...(rules.length ? { targets: rules.map(({ key }) => ({
          district: String(form.get("district-" + key)).trim() || undefined,
          licenceType: String(form.get("licence-" + key)).trim() || undefined,
          notice: form.get("notice-" + key), reviewRequired: form.has("review-" + key),
          dryDates: String(form.get("dates-" + key)).split(/[\s,]+/).filter(Boolean),
        })) } : {}),
        stateCode: page.stateCode, version: Number(form.get("version")), validFrom: form.get("from"), validThrough: form.get("through"),
        reference: form.get("reference"), notice: form.get("notice"), reviewRequired: form.has("review"),
        dryDates: String(form.get("dates")).split(/[\s,]+/).filter(Boolean),
      } });
      saved();
    });
  }}>
    <h2>New bulletin · {GST_STATES[page.stateCode]}</h2>
    {finding && <div className="notice warning">Verify the <a href={finding.url} target="_blank" rel="noreferrer">original notice ↗</a> before submission.
      {proposal && <><p>{proposal.evidence}</p><p>Suggested dates · {dates(proposal.dryDates)}. Confirm statewide dates manually.</p></>}</div>}
    <p>This replaces the entire published calendar when effective. Include every applicable closure. Use a version higher than any previously distributed offline file.</p>
    <div className="form-grid">
      <Field label="Version"><input required type="number" min={next} name="version" defaultValue={next} /></Field>
      <Field label="Order or gazette reference"><input required name="reference" defaultValue={proposal?.reference} maxLength={250} /></Field>
      <Field label="Official source URL" wide><input required name="source" defaultValue={finding?.url} type="url" placeholder="https://" maxLength={1000} /></Field>
      <Field label="Valid from"><input required type="date" name="from" defaultValue={proposal?.validFrom ?? page.today} /></Field>
      <Field label="Valid through"><input required type="date" name="through" defaultValue={proposal?.validThrough ?? ""} min={page.today} /></Field>
      <Field label="Statewide dry dates" wide hint="Use YYYY-MM-DD, separated by commas. Blank means no statewide closures.">
        <textarea name="dates" rows={2} defaultValue={current?.bulletin.dryDates.filter(d => d >= page.today).join(", ")} />
      </Field>
      <Field label="Notice to outlets" wide hint="Published content is public. Keep customer details and private notes out.">
        <textarea required name="notice" defaultValue={local ? current?.bulletin.notice : proposal?.notice} maxLength={1000} rows={4} />
      </Field>
    </div>
    <h2>District and licence restrictions</h2>
    <p className="muted">Use the exact district or licence class recorded by the outlet. When both are filled, both must match. Local closures add to statewide dates.</p>
    {rules.map((t, index) => <div key={t.key} className="panel stack">
      <div className="actions"><strong>Restriction {index + 1}</strong>
        <button type="button" className="secondary" onClick={() => setRules(rules.filter(r => r.key !== t.key))}>Remove</button></div>
      <div className="form-grid">
        <Field label="District"><input name={"district-" + t.key} defaultValue={t.district} maxLength={120} placeholder="All districts" /></Field>
        <Field label="Licence class"><input name={"licence-" + t.key} defaultValue={t.licenceType} maxLength={120} placeholder="All classes" /></Field>
        <Field label="Local dry dates" wide><textarea name={"dates-" + t.key} defaultValue={t.dryDates.join(", ")} /></Field>
        <Field label="Local notice" wide><textarea required name={"notice-" + t.key} defaultValue={t.notice} maxLength={600} /></Field>
      </div>
      <label className="check"><input type="checkbox" name={"review-" + t.key} defaultChecked={t.reviewRequired} />Require review at matching outlets</label>
    </div>)}
    <div><button className="secondary" type="button" disabled={rules.length >= 60} onClick={() => setRules([...rules,
      { key: crypto.randomUUID(), district: "", licenceType: "", notice: "", dryDates: [], reviewRequired: true }])}>Add restriction</button></div>
    <label className="check"><input type="checkbox" name="review" defaultChecked={current?.bulletin.reviewRequired ?? !local} />
      Require review at every outlet in the state or UT</label>
    {task.status}
    <div className="actions"><button disabled={task.busy} className="primary">Submit for review</button>
      <button type="button" disabled={task.busy} className="secondary" onClick={cancel}>Cancel</button></div>
  </form>;
}

function Review({ page, record, me, current, reload }: Props & { record: RegulationRecord; me: StaffUser; reload: () => Promise<void> }) {
  const task = useRun();
  const [reason, setReason] = useState("");
  const [verified, setVerified] = useState(false);
  const own = record.authorId === me.id;
  const b = record.bulletin;
  const removed = current?.bulletin.dryDates.filter(d => d >= b.validFrom && !b.dryDates.includes(d)) ?? [];
  function decide(publish: boolean) {
    if (publish && !window.confirm("Sign and publish version " + b.version + " for " + GST_STATES[b.stateCode] + "?")) return;
    void task.run(async () => {
      await post("/regulations/" + record.id + "/review", publish ? { action: "publish", verified } : { action: "reject", reason });
      await reload();
    });
  }
  return <section className="panel stack">
    <h2>Awaiting review · v{b.version}</h2><Details record={record} />
    {!!current?.bulletin.targets?.length && JSON.stringify(current.bulletin.targets) !== JSON.stringify(b.targets) &&
      <p className="notice warning">District or licence restrictions changed. Compare against the live calendar before approval.</p>}
    {!!removed.length && <p className="notice warning">Previously listed closures omitted · {dates(removed)}</p>}
    {page.records.some(r => r.status === "published" && r.bulletin.validFrom > b.validFrom) &&
      <p className="notice warning">This higher version will supersede a future calendar. Check its dates before publishing.</p>}
    {own ? <p className="muted">Another administrator must approve your submission.</p> : <>
      <label className="check"><input type="checkbox" checked={verified} onChange={e => setVerified(e.target.checked)} />
        I verified the official source, jurisdiction, dates and outlet instructions.</label>
      <div><button className="primary" disabled={!verified || task.busy || !page.signingFingerprint || b.validThrough < page.today}
        onClick={() => decide(true)}>Approve and publish</button></div>
    </>}
    <Field label="Reason for rejection or withdrawal"><input maxLength={500} value={reason} onChange={e => setReason(e.target.value)} /></Field>
    <div><button className="secondary" disabled={task.busy || !reason.trim()} onClick={() => decide(false)}>{own ? "Withdraw submission" : "Reject version"}</button></div>
    {task.status}
  </section>;
}
