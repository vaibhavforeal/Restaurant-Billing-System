import { useState } from "react";
import type { BarFinding, BarMonitor, RegulationPage } from "../../../licensing-worker/src/portal/api-types";
import { api, post } from "../api";
import { dateTime } from "../format";
import { Field, LoadError, Pill, useData, useRun } from "../ui";

export function Monitoring({ page, onDraft, disabled, reloadPage }: { reloadPage: () => Promise<void>; page: RegulationPage; onDraft: (finding: BarFinding) => void; disabled: boolean }) {
  const { data, reload, error } = useData(() => api<BarMonitor>("/regulations/monitor?state=" + page.stateCode), page.stateCode);
  const task = useRun();
  const [section, setSection] = useState<"sources" | "outlets" | "">("");
  const [assist, setAssist] = useState(false);
  const [imported, setImported] = useState("");
  function importSources(scope: string) {
    const message = "Add monitoring candidates for " + (scope === "all" ? "all states and UTs" : "this jurisdiction") +
      "? Existing sources will be preserved." + (assist ? " Changed excise text will be sent to OpenRouter." : "");
    if (!window.confirm(message)) return;
    void task.run(async () => {
      const result = await post<{ inserted: number; existing: number }>("/regulations/catalog", { scope, assist, confirmed: true });
      setImported("Added " + result.inserted + " sources. Kept " + result.existing + " existing sources. Initial checks are queued.");
      await reload();
    });
  }
  const current = page.records.find(r => r.id === page.currentId)?.bulletin;
  const change = (path: string, action?: string) => void task.run(async () => {
    await post("/regulations/" + path, action ? { action } : undefined);
    await Promise.all([reload(), reloadPage()]);
  });
  if (error) return <LoadError message={error} retry={reload} />;
  if (!data) return <p>Checking monitors…</p>;
  const labels: Record<string,string> = {
    current: "Calendar current", review: "Review due", inactive: "Inactive", invalid: "Invalid calendar", expired: "Policy expired",
    unconfigured: "Setup needed", refresh_failed: "Refresh failed", district_missing: "District needed",
  };
  return <section className="panel">
    <div className="toolbar">
      <button className={section === "sources" ? "primary" : "secondary"} onClick={() => setSection(section === "sources" ? "" : "sources")}>
        Government sources · {data.sources.length}</button>
      <button className={section === "outlets" ? "primary" : "secondary"} onClick={() => setSection(section === "outlets" ? "" : "outlets")}>
        Outlet tracking · {data.outlets.length}</button>
      <span className="spacer" />
      <Pill tone={data.findings.length ? "warning" : "neutral"}>{data.findings.length}{data.findings.length === 50 && "+"} unreviewed</Pill>
      <button className="secondary" onClick={() => void Promise.all([reload(), reloadPage()])}>Update status</button>
    </div>
    {task.status}
    {section === "sources" && <div className="stack">
      <h2>Official source catalogue</h2>
      <p>Includes excise departments, gazettes and selected district pages. Coverage varies by jurisdiction. Verify applicability before using a finding. Failed first checks pause automatically.</p>
      <label className="check"><input type="checkbox" checked={assist} disabled={!data.aiEnabled} onChange={e => setAssist(e.target.checked)} />
        Use OpenRouter for new excise sources only{!data.aiEnabled && " (provider key required)"}</label>
      <div className="actions">
        <button className="secondary" disabled={task.busy} onClick={() => importSources(page.stateCode)}>Import this jurisdiction</button>
        <button className="secondary" disabled={task.busy} onClick={() => importSources("all")}>Import all 36 jurisdictions</button>
      </div>
      {imported && <p role="status">{imported}</p>}
      <h2>Monitor an official page</h2>
      <form className="stack" onSubmit={e => {
        e.preventDefault();
        const form = e.currentTarget, fields = new FormData(form);
        void task.run(async () => {
          await post("/regulations/sources", { stateCode: page.stateCode, label: fields.get("label"), url: fields.get("url"), ai: fields.has("ai") });
          form.reset(); await reload();
        });
      }}>
        <div className="form-grid">
          <Field label="Source name"><input name="label" required maxLength={100} /></Field>
          <Field label="Public government page" hint="Direct HTTPS link on gov.in or nic.in"><input name="url" type="url" required maxLength={1000} /></Field>
        </div>
        <label className="check"><input type="checkbox" name="ai" disabled={!data.aiEnabled} />
          Send changed public text to OpenRouter for draft extraction{!data.aiEnabled && " (provider unavailable)"}</label>
        <div className="actions"><button className="primary" disabled={task.busy}>Add source</button><span className="muted">Checks every six hours. PDFs require manual review.</span></div>
      </form>
      {data.sources.map(s => <div key={s.id}>
        <div className="toolbar">
          <a target="_blank" rel="noreferrer" href={s.url}>{s.label} ↗</a>
          <Pill>{s.enabled ? s.ai ? "AI assisted" : "Watching" : "Paused"}</Pill>
          <span className="muted">{s.checkedAt ? dateTime(s.checkedAt) : "First check pending"}</span>
          <span className="spacer" />
          <button className="secondary" disabled={task.busy || (!s.ai && !data.aiEnabled)}
            onClick={() => {
              if (!s.ai && !window.confirm("Send changed public text from " + s.label + " to OpenRouter for draft extraction?")) return;
              change("sources/" + s.id, s.ai ? "disable-ai" : "enable-ai");
            }}>{s.ai ? "Disable AI" : "Enable AI"}</button>
          {!!s.enabled && <button className="secondary" disabled={task.busy} onClick={() => change("sources/" + s.id, "check")}>Check now</button>}
          <button className="secondary" disabled={task.busy} onClick={() => change("sources/" + s.id, s.enabled ? "pause" : "resume")}>{s.enabled ? "Pause" : "Resume"}</button>
        </div>
        {s.error && <p role="alert" className={s.indexUrl ? "notice warning" : "notice negative"}>{s.error} {s.indexUrl && <a href={s.indexUrl} target="_blank" rel="noreferrer">Inspect India Code results ↗</a>}</p>}
      </div>)}
      <h2>Changes awaiting review</h2>
      {!data.findings.length && <p className="muted">No new changes for this jurisdiction.</p>}
      {data.findings.map(f => <details key={f.id}>
        <summary>{f.label} · {dateTime(f.detectedAt)} · {f.indexOnly ? "India Code index only" : f.proposal ? "AI suggestion" : "Source update"}</summary>
        <div className="bulletin-detail">
          <a target="_blank" rel="noreferrer" href={f.url}>{f.indexOnly ? "Inspect India Code results" : "Verify original source"} ↗</a>
          {f.aiError && <p className="notice warning">{f.aiError}</p>}
          {f.proposal && <>
            <strong>{f.proposal.reference} · Unverified suggestion</strong><p>{f.proposal.notice}</p>
            <p>{[f.proposal.district, f.proposal.licenceType, f.proposal.validFrom, f.proposal.validThrough, ...f.proposal.dryDates].filter(Boolean).join(" · ")}</p>
            <blockquote>{f.proposal.evidence}</blockquote>
          </>}
          <p className="muted">{f.excerpt}</p>
          <div className="actions">
            {!f.indexOnly && <button className="secondary" disabled={disabled || task.busy} onClick={() => { setSection(""); onDraft(f); }}>Prepare bulletin</button>}
            <button className="secondary" disabled={task.busy} onClick={() => change("findings/" + f.id + "/resolve")}>Mark reviewed</button>
          </div>
        </div>
      </details>)}
    </div>}
    {section === "outlets" && <>
      <p className="muted">Installation reports show calendar and local review status. Unreported installations may have no Bar add-on. Reports older than 12 hours are stale.</p>
      <div className="table-wrap"><table className="data stack-phone"><thead><tr>
        <th>Outlet</th><th>District / licence</th><th>Downloaded / reviewed</th><th>Policy through</th><th>Last report</th><th>Status</th>
      </tr></thead><tbody>
        {data.outlets.map(r => {
          const status = !r.receivedAt ? "No report" : r.receivedAt < Date.now() - 43200000 ? "Stale"
            : !current ? "No live version" : r.version !== current.version ? "Update due"
            : r.policyUntil && r.policyUntil < page.today ? "Policy expired" : labels[r.status ?? ""] ?? "Unknown";
          return <tr key={r.id}><td data-label="Outlet">{r.name}</td><td data-label="District / licence">{r.district ?? "—"} / {r.licenceType ?? "—"}</td>
            <td data-label="Downloaded / reviewed">{r.version ?? "—"} / {r.reviewedVersion ?? "—"}</td>
            <td data-label="Policy through">{r.policyUntil ?? "—"}</td><td data-label="Last report">{dateTime(r.receivedAt)}</td>
            <td data-label="Status"><Pill tone={status === "Calendar current" ? "positive" : "warning"}>{status}</Pill></td></tr>;
        })}
      </tbody></table></div>
      {!data.outlets.length && <p>No installations recorded for this jurisdiction.</p>}
    </>}
  </section>;
}
