"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import MoleculeTable, { MoleculeRow } from "../../components/MoleculeTable";

const PoseViewer = dynamic(() => import("../../components/PoseViewer"), {
  loading: () => (
    <p className="py-10 text-center text-sm text-lab-muted">Loading viewer…</p>
  ),
});

const API = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8000";

type Project = { id: number; pdb_id: string | null };
type RetrievalHit = MoleculeRow & {
  chembl_id: string | null;
  citation: { database: string; entry_id: string | null; url: string };
};
type ProjectResponse = {
  project: Project & { seed_source: string | null };
  seed_resolved: string | null;
  results: RetrievalHit[];
  message: string | null;
};
type GeneratedCandidate = { smiles: string; properties: MoleculeRow["properties"] };
type GenerationResult = {
  candidates: GeneratedCandidate[];
  metrics: Record<string, number>;
  checkpoint: string;
  seed: number | null;
  conditioning: {
    mode: string;
    seed_smiles?: string;
    similarity?: number;
    reason?: string;
  };
};
type DockedRow = {
  id: number;
  smiles: string;
  affinity: number | null;
  qed: number | null;
  novelty: number | null;
  rank_score: number | null;
  properties: MoleculeRow["properties"];
};
type DockingResult = {
  ranked: DockedRow[];
  formula: string;
  formula_version: string;
  receptor: { pdb_id: string; center: number[] };
};
type DockingDetail = {
  id: number;
  smiles: string;
  affinity: number | null;
  formula_version: string;
  pose_pdbqt: string | null;
};

type Stage = "retrieve" | "generate" | "dock" | "report";

type ReportCandidate = {
  smiles: string;
  rank: number;
  rank_score: number | null;
  affinity: number | null;
  qed: number | null;
  novelty: number | null;
  rationale: string;
  rationale_source: string;
  verification_note: string;
};
type ReportPayload = {
  generated_at: string;
  model: string;
  formula: string;
  formula_version: string;
  disclaimer: string;
  summary?: string;
  terminal_reason?: string;
  conditioning_summary: { mode?: string; seed_smiles?: string; similarity?: number; reason?: string };
  candidates: ReportCandidate[];
};
type ShortlistItem = {
  id: number;
  docking_result_id: number | null;
  candidate_smiles: string;
  note: string | null;
};
type History = {
  runs: {
    id: number;
    route: string;
    status: string;
    current_stage: string;
    created_at: string | null;
    candidate_count: number;
    ranked_count: number;
  }[];
  shortlist_count: number;
  has_history: boolean;
};

function useJobPoll<T>(): [string | null, string | null, T | null, string | null, (id: string) => void, () => void, (r: T) => void] {
  const [jobId, setJobId] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [result, setResult] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);

  const start = useCallback((id: string) => {
    setJobId(id);
    setStatus("queued");
    setResult(null);
    setError(null);
    const poll = setInterval(async () => {
      try {
        const s = await fetch(`${API}/jobs/${id}`).then((x) => x.json());
        setStatus(s.status);
        if (s.status === "success") {
          clearInterval(poll);
          setResult(s.result as T);
        } else if (s.status === "failure") {
          clearInterval(poll);
          setError(s.error ?? "Job failed");
        }
      } catch {
        clearInterval(poll);
        setError("Lost contact with the job — try again");
      }
    }, 2000);
  }, []);

  const reset = useCallback(() => {
    setJobId(null);
    setStatus(null);
    setResult(null);
    setError(null);
  }, []);

  return [jobId, status, result, error, start, reset, setResult];
}

export default function ProjectPage() {
  const params = useParams();
  const projectId = params.id as string;
  const [project, setProject] = useState<ProjectResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stage, setStage] = useState<Stage>("retrieve");
  const [genCount, setGenCount] = useState("20");
  const [selectedPose, setSelectedPose] = useState<DockingDetail | null>(null);
  const [poseError, setPoseError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [report, setReport] = useState<ReportPayload | null>(null);
  const [shortlist, setShortlist] = useState<ShortlistItem[]>([]);
  const [history, setHistory] = useState<History | null>(null);

  const loadReportAndShortlist = useCallback(() => {
    fetch(`${API}/projects/${projectId}/report`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => setReport(d?.payload ?? null))
      .catch(() => {});
    fetch(`${API}/projects/${projectId}/shortlist`)
      .then((r) => (r.ok ? r.json() : []))
      .then((d: ShortlistItem[]) => setShortlist(d))
      .catch(() => {});
    fetch(`${API}/projects/${projectId}/history`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d: History | null) => setHistory(d))
      .catch(() => {});
  }, [projectId]);

  useEffect(() => {
    loadReportAndShortlist();
  }, [loadReportAndShortlist]);

  async function toggleStar(dockingId: number) {
    const existing = shortlist.find((s) => s.docking_result_id === dockingId);
    try {
      if (existing) {
        const r = await fetch(
          `${API}/projects/${projectId}/shortlist/${existing.id}`,
          { method: "DELETE" },
        );
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
      } else {
        const r = await fetch(`${API}/projects/${projectId}/shortlist`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ docking_result_id: dockingId }),
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
      }
      loadReportAndShortlist();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Shortlist update failed");
    }
  }

  const [genJobId, genStatus, genResult, genError, startGen, resetGen, setGenResult] =
    useJobPoll<GenerationResult>();
  const [dockJobId, dockStatus, dockResult, dockError, startDock, resetDock] =
    useJobPoll<DockingResult>();
  const [genNoiseSteps, setGenNoiseSteps] = useState("30");
  const [dockExhaustiveness, setDockExhaustiveness] = useState("4");
  const [generatingReport, setGeneratingReport] = useState(false);
  const [restoredDocking, setRestoredDocking] = useState<DockedRow[] | null>(null);

  useEffect(() => {
    fetch(`${API}/projects/${projectId}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((data: ProjectResponse) => {
        setProject(data);
        setNeedsRefresh(data.results.length === 0);
      })
      .catch(() => setError("Project not found or the API is unreachable."));
  }, [projectId]);

  // Restore docking results after a reload: the Dock tab reads persisted rows.
  useEffect(() => {
    fetch(`${API}/projects/${projectId}/docking`)
      .then((r) => (r.ok ? r.json() : []))
      .then((rows: DockedRow[]) => {
        if (rows.length > 0) setRestoredDocking(rows);
      })
      .catch(() => {});
  }, [projectId]);

  // Restore the last generated batch after a reload, so returning to a
  // project does not mean re-running diffusion.
  useEffect(() => {
    fetch(`${API}/projects/${projectId}/generation`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { result: GenerationResult } | null) => {
        if (d?.result) setGenResult(d.result);
      })
      .catch(() => {});
  }, [projectId]);

  // Refresh the project after a slow background step lands.
  const refreshProject = useCallback(() => {
    fetch(`${API}/projects/${projectId}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((data: ProjectResponse) => setProject(data))
      .catch(() => {});
  }, [projectId]);

  // When the dock job finishes, merge the ranks into the table view.
  // After a reload, fall back to persisted docking rows (no genResult needed).
  const dockRanked = useMemo(() => {
    if (dockResult && genResult) {
      return dockResult.ranked.map((r) => ({
        canonical_smiles: r.smiles,
        name: null as string | null,
        properties: r.properties,
        docking_id: r.id,
        affinity: r.affinity,
        novelty: r.novelty,
        rank_score: r.rank_score,
      }));
    }
    if (restoredDocking && !dockResult) {
      return restoredDocking.map((r) => ({
        canonical_smiles: r.smiles,
        name: null as string | null,
        properties: {},
        docking_id: r.id,
        affinity: r.affinity,
        novelty: r.novelty,
        rank_score: r.rank_score,
      }));
    }
    return null;
  }, [dockResult, genResult, restoredDocking]);

  async function runGeneration(force = false) {
    resetGen();
    resetDock();
    setSelectedPose(null);
    setActionError(null);
    const n = Number(genCount) || 20;
    const noise = Number(genNoiseSteps) || 30;
    try {
      const r = await fetch(`${API}/projects/${projectId}/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ n, noise_steps: noise, force }),
      });
      if (!r.ok) {
        const d = await r.json().catch(() => null);
        throw new Error(d?.detail ?? `HTTP ${r.status}`);
      }
      const { id, status, result } = await r.json();
      if (status === "success" && result) {
        // Identical request already computed — reuse it instead of waiting.
        setGenResult(result);
        setStage("generate");
        return;
      }
      startGen(id);
      setStage("generate");
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Generation failed to start");
    }
  }

  async function runDocking() {
    if (!genResult) return;
    resetDock();
    setSelectedPose(null);
    setActionError(null);
    const smiles = Array.from(
      new Set(genResult.candidates.map((c) => c.smiles).filter(Boolean)),
    ).slice(0, 20);
    const exh = Number(dockExhaustiveness) || 4;
    try {
      const r = await fetch(`${API}/projects/${projectId}/dock`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ candidate_smiles: smiles, exhaustiveness: exh }),
      });
      if (!r.ok) {
        const d = await r.json().catch(() => null);
        throw new Error(d?.detail ?? `HTTP ${r.status}`);
      }
      const { id } = await r.json();
      startDock(id);
      setStage("dock");
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Docking failed to start");
    }
  }

  async function buildReport() {
    setGeneratingReport(true);
    setActionError(null);
    try {
      const r = await fetch(`${API}/projects/${projectId}/report`, { method: "POST" });
      const d = await r.json().catch(() => null);
      if (!r.ok) throw new Error(d?.detail ?? `HTTP ${r.status}`);
      setReport(d.payload);
      setStage("report");
      loadReportAndShortlist();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Report build failed");
    } finally {
      setGeneratingReport(false);
    }
  }

  async function openPose(dockingId: number) {
    setPoseError(null);
    try {
      const r = await fetch(`${API}/projects/${projectId}/docking/${dockingId}`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const detail = (await r.json()) as DockingDetail;
      if (!detail.pose_pdbqt) setPoseError("No pose stored for this result.");
      setSelectedPose(detail);
    } catch {
      setPoseError("Could not load the pose.");
    }
  }

  if (error) {
    return (
      <div className="bench">
        <p className="panel text-sm text-lab-danger">{error}</p>
        <Link href="/" className="mt-4 inline-block text-sm text-lab-emerald">
          ← New project
        </Link>
      </div>
    );
  }
  if (!project) {
    return (
      <div className="bench">
        <p className="py-16 text-center text-sm text-lab-muted">Loading project…</p>
      </div>
    );
  }

  const stages: { key: Stage; label: string; done: boolean }[] = [
    { key: "retrieve", label: "Retrieve", done: project.results.length > 0 },
    {
      key: "generate",
      label: "Generate",
      done: genResult !== null && genResult.candidates.length > 0,
    },
    { key: "dock", label: "Dock", done: dockRanked !== null },
    { key: "report", label: "Report", done: report !== null },
  ];

  return (
    <div className="bench">
      {/* Bench header */}
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h1 className="text-xl font-semibold tracking-tight">
          Project #{project.project.id}
          {project.project.pdb_id && (
            <span className="ml-2 font-mono text-sm font-normal text-lab-amber">
              {project.project.pdb_id}
            </span>
          )}
        </h1>
        <Link href="/" className="text-sm text-lab-muted transition hover:text-lab-text">
          ← New project
        </Link>
      </div>
      {project.seed_resolved && (
        <p className="mt-1 font-mono text-xs text-lab-muted">
          seed {project.seed_resolved}
        </p>
      )}

      {/* Pipeline connector */}
      <ol className="mt-5 flex flex-wrap items-center gap-1.5" aria-label="Pipeline progress">
        {stages.map((s, i) => (
          <li key={s.key} className="flex items-center">
            <button
              onClick={() => setStage(s.key)}
              disabled={s.key === "dock" && !genResult && !restoredDocking}
              className={`flex cursor-pointer items-center gap-2 whitespace-nowrap rounded-md px-3 py-2 text-sm font-medium transition ${
                stage === s.key
                  ? "bg-lab-surface text-lab-text"
                  : "text-lab-muted hover:text-lab-text disabled:cursor-not-allowed disabled:opacity-40"
              }`}
              aria-current={stage === s.key ? "step" : undefined}
            >
              <span
                className={`flex h-6 w-6 items-center justify-center rounded-full text-xs ${
                  s.done
                    ? "bg-lab-emerald text-lab-bg"
                    : stage === s.key
                      ? "bg-lab-amber text-lab-bg"
                      : "border border-lab-line bg-lab-surface text-lab-muted"
                }`}
              >
                {s.done ? "✓" : i + 1}
              </span>
              {s.label}
            </button>
            {i < stages.length - 1 && (
              <span className="mx-1 h-px w-6 bg-lab-line" aria-hidden="true" />
            )}
          </li>
        ))}
      </ol>

      {/* Retrieval stage */}
      {stage === "retrieve" && (
        <section className="panel mt-5" aria-live="polite">
          <div className="mb-3 flex items-baseline justify-between gap-3">
            <h2 className="panel-title">Known analogs · ChEMBL corpus</h2>
            {needsRefresh && project.results.length > 0 && (
              <button onClick={refreshProject} className="btn-secondary text-xs">
                Refresh
              </button>
            )}
          </div>
          {project.message && (
            <p className="mb-3 rounded-md bg-lab-surface px-3 py-2 text-sm text-lab-muted">
              {project.message}
            </p>
          )}
          {project.results.length > 0 ? (
            <MoleculeTable rows={project.results} />
          ) : (
            <p className="py-8 text-center text-sm text-lab-muted">
              No compounds retrieved yet — a fresh project will fill this in.
            </p>
          )}
          <button
            onClick={() => runGeneration()}
            disabled={project.results.length === 0 || (genStatus !== null && genStatus !== "success" && genStatus !== "failure")}
            className="btn-primary mt-4"
          >
            {(genStatus === "queued" || genStatus === "started") && !genResult
              ? "Generating…"
              : "Generate candidates"}
          </button>
          {actionError && (
            <p className="mt-3 text-sm text-lab-danger">{actionError}</p>
          )}
        </section>
      )}

      {/* Generation stage */}
      {stage === "generate" && (
        <section className="panel mt-5" aria-live="polite">
          <div className="mb-3 flex flex-wrap items-end gap-3">
            <h2 className="panel-title">Generated candidates</h2>
            <label className="flex items-center gap-2 text-xs text-lab-muted">
              Count
              <input
                value={genCount}
                onChange={(e) => setGenCount(e.target.value)}
                className="w-16 rounded border border-lab-line bg-lab-surface px-2 py-1 font-mono text-lab-text"
              />
            </label>
            <label
              className="flex items-center gap-2 text-xs text-lab-muted"
              title="Diffusion denoising steps. 30 = demo default, 100 = full quality."
            >
              Noise steps
              <input
                value={genNoiseSteps}
                onChange={(e) => setGenNoiseSteps(e.target.value)}
                className="w-16 rounded border border-lab-line bg-lab-surface px-2 py-1 font-mono text-lab-text"
              />
            </label>
            <button
              onClick={() => runGeneration(true).catch(() => {})}
              disabled={genStatus !== null && genStatus !== "success" && genStatus !== "failure"}
              className="btn-secondary text-xs disabled:opacity-40"
              title="Always run diffusion from scratch, even if this exact request was already computed"
            >
              Regenerate
            </button>
          </div>

          {genStatus && genJobId && genStatus !== "success" && (
            <p className="rounded-md bg-lab-surface px-3 py-2 font-mono text-xs text-lab-muted">
              {genJobId.slice(0, 8)}… · {genStatus} — diffusion sampling takes
              a minute or two on CPU
            </p>
          )}
          {genError && <p className="text-sm text-lab-danger">{genError}</p>}

          {genResult && (
            <>
              <p className="font-mono text-xs text-lab-muted">
                validity {genResult.metrics.validity} · uniqueness{" "}
                {genResult.metrics.uniqueness} · novelty{" "}
                {genResult.metrics.novelty} · diversity{" "}
                {genResult.metrics.diversity} · {genResult.checkpoint}
              </p>
              <p className="mt-1 text-xs text-lab-muted">
                {genResult.conditioning.mode === "retrieval-conditioned" ? (
                  <>
                    Conditioned on{" "}
                    <code className="font-mono text-lab-text">
                      {genResult.conditioning.seed_smiles}
                    </code>{" "}
                    (similarity {genResult.conditioning.similarity})
                  </>
                ) : (
                  <>Fallback: {genResult.conditioning.reason ?? "unconditioned"}</>
                )}
              </p>
              <div className="mt-3">
                <MoleculeTable
                  rows={genResult.candidates.map((c) => ({
                    canonical_smiles: c.smiles,
                    name: null,
                    properties: c.properties,
                  }))}
                />
              </div>
              {project.project.pdb_id && (
                <div className="flex flex-wrap items-center gap-3">
                  <label
                    className="flex items-center gap-2 text-xs text-lab-muted"
                    title="Vina search effort. 4 = demo default, 8 = full quality."
                  >
                    Exhaustiveness
                    <input
                      value={dockExhaustiveness}
                      onChange={(e) => setDockExhaustiveness(e.target.value)}
                      className="w-16 rounded border border-lab-line bg-lab-surface px-2 py-1 font-mono text-lab-text"
                    />
                  </label>
                  <button
                    onClick={runDocking}
                    disabled={dockStatus !== null && dockStatus !== "success" && dockStatus !== "failure"}
                    className="btn-primary mt-4 disabled:opacity-40"
                  >
                    {(dockStatus === "queued" || dockStatus === "started") && !dockResult
                      ? "Docking…"
                      : `Dock against ${project.project.pdb_id}`}
                  </button>
                </div>
              )}
              {actionError && (
                <p className="mt-3 text-sm text-lab-danger">{actionError}</p>
              )}
            </>
          )}
        </section>
      )}

      {/* Docking stage */}
      {stage === "dock" && (
        <div className="mt-5 grid gap-5 lg:grid-cols-[1fr_26rem]">
          <section className="panel min-w-0" aria-live="polite">
            <h2 className="panel-title mb-3">Docked &amp; ranked</h2>
            {dockStatus && dockJobId && dockStatus !== "success" && (
              <p className="rounded-md bg-lab-surface px-3 py-2 font-mono text-xs text-lab-muted">
                {dockJobId.slice(0, 8)}… · {dockStatus} — Vina takes several
                minutes for a batch
              </p>
            )}
            {dockError && <p className="text-sm text-lab-danger">{dockError}</p>}
            {dockRanked ? (
              <MoleculeTable
                rows={dockRanked}
                onSelect={openPose}
                onStar={toggleStar}
                starred={
                  new Set(
                    shortlist
                      .map((s) => s.docking_result_id)
                      .filter((x): x is number => x !== null),
                  )
                }
              />
            ) : (
              <p className="py-8 text-center text-sm text-lab-muted">
                {genResult
                  ? "Run docking from the Generate tab."
                  : "Generate candidates first, then dock them."}</p>
            )}
          </section>

          {/* Finding drawer: the selected result, beside the table. */}
          <aside className="panel h-fit lg:sticky lg:top-20" aria-live="polite">
            <h2 className="panel-title">Finding</h2>
            {poseError && (
              <p className="mt-3 text-sm text-lab-danger">{poseError}</p>
            )}
            {selectedPose ? (
              <div className="mt-3">
                <p className="break-all font-mono text-xs text-lab-muted">
                  {selectedPose.smiles}
                </p>
                {selectedPose.affinity !== null && (
                  <p className="mt-1 font-mono text-sm text-lab-amber">
                    {selectedPose.affinity.toFixed(2)} kcal/mol · score{" "}
                    {selectedPose.formula_version}
                  </p>
                )}
                {selectedPose.pose_pdbqt ? (
                  <div className="mt-3">
                    {/* Code-split: 3Dmol ships only when someone opens a result. */}
                    <PoseViewer posePdbqt={selectedPose.pose_pdbqt} />
                  </div>
                ) : (
                  <p className="mt-3 text-sm text-lab-muted">
                    No pose stored for this result.
                  </p>
                )}
              </div>
            ) : (
              <p className="mt-3 text-sm text-lab-muted">
                Click a ranked row to inspect its pose and scores here —
                beside the table, where it belongs.
              </p>
            )}
          </aside>
        </div>
      )}

      {/* Report stage (V8) */}
      {stage === "report" && (
        <section className="panel mt-5" aria-live="polite">
          <div className="mb-3 flex flex-wrap items-baseline justify-between gap-3">
            <h2 className="panel-title">Report</h2>
            <div className="flex flex-wrap gap-2">
              <button
                onClick={buildReport}
                disabled={generatingReport || (!dockRanked && !report)}
                className="btn-primary text-xs disabled:opacity-40"
              >
                {generatingReport ? "Building…" : report ? "Rebuild report" : "Generate report"}
              </button>
              {report ? (
                <a
                  href={`${API}/projects/${projectId}/report/export.sdf`}
                  className="btn-secondary text-xs"
                >
                  Export SDF
                </a>
              ) : (
                <span className="btn-secondary text-xs opacity-40">Export SDF</span>
              )}
              {report ? (
                <a
                  href={`${API}/projects/${projectId}/report/export.pdf`}
                  className="btn-secondary text-xs"
                >
                  Export PDF
                </a>
              ) : (
                <span className="btn-secondary text-xs opacity-40">Export PDF</span>
              )}
            </div>
          </div>

          {!report ? (
            <p className="py-8 text-center text-sm text-lab-muted">
              No report yet — a completed pipeline run (Dock) writes one.
            </p>
          ) : (
            <>
              <p className="rounded-md border border-lab-line/60 bg-lab-surface px-3 py-2 text-xs text-lab-muted">
                {report.disclaimer}
              </p>
              <p className="mt-2 font-mono text-xs text-lab-muted">
                model {report.model} · {report.formula_version} ·{" "}
                {report.candidates.length} candidate
                {report.candidates.length === 1 ? "" : "s"} · generated{" "}
                {new Date(report.generated_at).toLocaleString()}
              </p>
              {report.terminal_reason && (
                <p className="mt-3 rounded-md bg-lab-surface px-3 py-2 text-sm text-lab-muted">
                  {report.summary ?? "No candidates survived property filtering."}
                </p>
              )}
              <ul className="mt-4 space-y-3">
                {report.candidates.map((c) => (
                  <li key={c.smiles} className="rounded-lg border border-lab-line bg-lab-panel p-4">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <span className="font-mono text-sm text-lab-amber">
                        #{c.rank} · score {c.rank_score?.toFixed(3) ?? "—"}
                      </span>
                      <span className="chip">
                        {c.rationale_source === "template-fallback"
                          ? "template fallback (no LLM key)"
                          : c.rationale_source}
                      </span>
                    </div>
                    <p className="mt-1 break-all font-mono text-xs text-lab-muted">
                      {c.smiles}
                    </p>
                    <p className="mt-2 text-sm leading-relaxed">{c.rationale}</p>
                    <p className="mt-2 text-xs text-lab-muted">
                      affinity {c.affinity?.toFixed(2) ?? "—"} · QED{" "}
                      {c.qed?.toFixed(3) ?? "—"} · novelty{" "}
                      {c.novelty?.toFixed(2) ?? "—"}
                    </p>
                  </li>
                ))}
              </ul>
            </>
          )}

          {/* Shortlist */}
          <div className="mt-6 border-t border-lab-line pt-4">
            <h3 className="text-sm font-semibold">
              Shortlist{" "}
              <span className="font-mono text-xs text-lab-muted">
                {shortlist.length}
              </span>
            </h3>
            {shortlist.length === 0 ? (
              <p className="mt-2 text-sm text-lab-muted">
                Star ranked rows on the Dock tab to build a shortlist.
              </p>
            ) : (
              <ul className="mt-2 space-y-1">
                {shortlist.map((s) => (
                  <li
                    key={s.id}
                    className="flex items-center justify-between gap-3 rounded border border-lab-line/60 bg-lab-surface px-3 py-2"
                  >
                    <span className="truncate font-mono text-xs">
                      {s.candidate_smiles}
                    </span>
                    {s.docking_result_id !== null && (
                      <button
                        type="button"
                        onClick={() => toggleStar(s.docking_result_id as number)}
                        className="text-xs text-lab-muted hover:text-lab-danger"
                      >
                        remove
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* History (Memory Agent read model) */}
          {history && history.has_history && (
            <div className="mt-6 border-t border-lab-line pt-4">
              <h3 className="text-sm font-semibold">Project history</h3>
              <ul className="mt-2 space-y-1 font-mono text-xs text-lab-muted">
                {history.runs.map((r) => (
                  <li key={r.id}>
                    run {r.id} · {r.route} · {r.status} · {r.candidate_count}{" "}
                    candidates / {r.ranked_count} ranked
                    {r.created_at
                      ? ` · ${new Date(r.created_at).toLocaleString()}`
                      : ""}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
