# Molecule Scout

AI research assistant for early-stage drug discovery. Give it a protein target and/or
a seed molecule: it retrieves known compounds from ChEMBL, proposes novel candidates
with a retrieval-conditioned diffusion model, filters them for drug-likeness, docks
them against the target with AutoDock Vina, and returns a ranked, explained shortlist.
Built as a real product — FastAPI + Celery + pgvector + Next.js — not a notebook.

> **Generated molecules are not validated drug candidates.** Output is a triage aid
> requiring human/wet-lab verification. The project is a faithful replication of the
> pattern computational chemistry teams use, not a claim to discover real drugs.

## The loop

```
target/seed → retrieve (ChEMBL) → generate (Graph-DiT, retrieval-conditioned)
            → filter (QED/SA/Lipinski/PAINS) → dock (Vina) → ranked shortlist + report
```

**What makes it different:** retrieval-augmented generation applied literally to
molecules — the top retrieved compound's graph conditions the diffusion denoising
process, the same shape as RAG for text but in chemical space. Every retrieval hit
carries a citation. Every score carries its formula. Every limitation is disclosed.

## Quick start

```bash
docker compose up --build
docker compose exec api python scripts/ingest_chembl.py   # one-shot: 3,417 approved drugs
```

Open **http://localhost:3000**:

1. **Start a project** — PDB ID (`1M17` = EGFR) plus one seed field that accepts
   either a SMILES or a compound name (`ERLOTINIB` resolves against the corpus).
2. **Retrieve** — ChEMBL analogs with similarity scores, property columns, and
   working citations back to the source database.
3. **Generate** — diffusion conditioned on the top retrieved molecule. Shows
   validity / uniqueness / novelty / diversity and a conditioning badge (or the
   honest fallback reason when retrieval is weak).
4. **Dock** — Vina against 1M17, ranked by a disclosed composite score.
   Click any row to open the 3D pose viewer.
5. **Report** — per-candidate plain-English rationale (LLM or labelled template
   fallback), shortlist starring, SDF + PDF export, project history.

API docs at **http://localhost:8000/docs**.

### Try it over curl

```bash
curl -X POST localhost:8000/projects -H 'Content-Type: application/json' \
  -d '{"pdb_id":"1M17","seed_name":"ERLOTINIB"}'
# → project id + retrieval hits with ChEMBL citations

curl -X POST localhost:8000/projects/<id>/dock -H 'Content-Type: application/json' \
  -d '{"candidate_smiles":["COc1cc2ncnc(Nc3ccc(F)c(Cl)c3)c2cc1OCCCN1CCOCC1",
       "COCCOC1=C(C=C2C(=C1)C(=NC=N2)NC3=CC=CC(=C3)C#C)OCCOC",
       "CC(=O)Oc1ccccc1C(=O)O"]}'
# → poll GET /jobs/<job>; expected affinities (real numbers from a live run):
#   gefitinib ≈ -8.0  erlotinib ≈ -7.3  aspirin ≈ -5.7
# Both real EGFR inhibitors beat aspirin. Novelty = 0 for these drugs
# (they are in the ChEMBL corpus), so scores differ from generated fragments.
```

## Status

| Version | What it delivers | Status |
|---|---|---|
| V0 | Docker stack, Postgres+pgvector, Redis+Celery, layered FastAPI, Next.js shell, CI | ✓ |
| V1 | 3,417 approved ChEMBL drugs, RDKit validation, ECFP4 fingerprints, similarity search | ✓ |
| V2 | Project intake, Retrieval Agent with citations, retrieval view | ✓ |
| V3 | QED / SA / Lipinski / PAINS per compound, sortable-filterable table | ✓ |
| V4 | Graph-DiT diffusion on QM9, Celery job, validity/uniqueness/novelty/diversity | ✓ |
| V5 | Retrieval-conditioned generation, explicit fallback, ablation comparison | ✓ |
| V6 | AutoDock Vina 1.2.7, Meeko prep, composite rank score, 3D pose viewer, DUD-E smoke | ✓ |
| V7 | LangGraph StateGraph, 4 routes, re-entry, event-driven resume, property gate | ✓ (Langfuse: see limitations) |
| V8 | Report Agent (LLM/template), shortlist, SDF/PDF export, project history | ✓ |
| — | Generation result cache + per-worker model reuse | ✓ |
| V9 | Vision Agent: literature structure extraction | next |
| V10 | Auth, Safety Agent, rate limiting, observability | planned |

**Tests:** 84 passing (`pytest`, eager Celery, no services needed).
**CI:** backend (`ruff` + `pytest`) and frontend (`tsc` + `next build`) on push/PR.

## How it works

### Knowledge base (V1)

3,417 approved drugs from the ChEMBL REST API (`max_phase=4`). Approved drugs are a
defensible, citable, target-agnostic retrieval baseline — the "similar to known drug X"
story in reports is grounded in something real. RDKit validates every molecule;
Morgan/ECFP4 (radius 2, 2048 bits) fingerprints stored in pgvector. Exact Tanimoto
similarity over ~3.4k rows.

### Generation (V4/V5)

**Graph-DiT** (`torch-molecule`, NeurIPS 2024) trained on QM9, CPU-only sampling.
Chosen over 3D EDM because CPU sampling is feasible and 2D fits the conditioning path.
The checkpoint is unconditional, so V5 uses **seed-graph init**: the top retrieved
molecule's graph is forward-noised to step `noise_steps`, then denoised through the
real loop. Lighter-touch than full guidance-vector injection, ablatable via the
`noise_steps` knob. Fallback to unconditioned generation is explicit and surfaced
(`RETRIEVAL_CONDITION_MIN_TANIMOTO = 0.3`).

Baseline numbers (n=20, seed 42): validity 0.75, uniqueness 1.0, novelty 1.0,
diversity 0.935. Caveat: QM9 caps at 9 heavy atoms, so candidates are small fragments —
expected, not a defect. The conditioning knob works (lower k → closer to seed) but
absolute similarities stay low because QM9 fragments can't get structurally close to
drug-sized seeds. The mechanism is proven; its visible effect is bounded by the backbone.

### Generation cache

Identical generation requests (same conditioning seed, count, noise steps, RNG seed,
property ranges, and checkpoint hash) return the persisted batch instantly. The cache
key deliberately excludes the PDB ID — the docking target does not change what the
diffusion model generates. **Regenerate** bypasses the cache. Graph-DiT loads once
per worker process instead of reloading 118 MB on every task. Reloading a project
restores its latest generated batch without re-running diffusion.

### Docking & ranking (V6)

AutoDock Vina 1.2.7 official binary (pinned SHA-256, provisioned by
`backend/scripts/fetch_vina.py`). Meeko for PDBQT prep — maintained MGLTools
successor, handles the altloc residues 1M17 needs. Co-crystal pocket only: the box
centers on the largest credible HETATM ligand; no ligand → 422 with
*"docking refused rather than guessing"*. Composite score disclosed everywhere:

```
rank_score = 0.5 * norm_affinity + 0.3 * QED + 0.2 * novelty   (v6-1)
```

**DUD-E EGFR smoke test** (15 actives + 30 decoys): ROC AUC 0.622, CI [0.445, 0.787].
Actives are enriched at the top (EF@1 hits 1/1) but the point estimate sits below the
0.7 gate. This is a smoke test, not a benchmark — the gate was fixed in advance and
not adjusted to pass. A fail means check the bounding box, then receptor prep, then
protonation.

### Orchestration (V7)

Real LangGraph `StateGraph`: `coordinator → retrieve → generate → safety_screen →
property_filter → dock → report → done`. Four routes (`new_project`, `regenerate`,
`redock`, `full_rerun`). Slow steps submit Celery tasks and resume via event-driven
`.link`/`.link_error` callbacks with an atomic CAS double-resume guard. The property
gate (PAINS-free, Lipinski ≤1, QED ≥0.25, SA ≤6.0) runs before docking — the first
expensive step. Zero-survivor runs terminate as an explicit success with a named
reason, never a dock-stage error.

The Coordinator is a **deterministic route table**, not an LLM agent. That is the right
engineering choice for pipeline topology: zero latency, zero cost, 100% predictable
re-entry, no prompt injection surface. Disclosed rather than called "autonomous reasoning."

### Report (V8)

One LLM call per candidate (capped at 20), grounded only in structured facts already
in the run. Provider-agnostic OpenAI-compatible client (Gemini / Groq / OpenRouter /
Ollama). With no API key configured, a deterministic template provider built from the
real numbers is used and labelled `template-fallback (no LLM key)` on every card.
The responsible-use sentence *"requires human/wet-lab verification"* is enforced in
code — if the model omits it, it is appended before storage. Exports: SDF (structures +
scores + rationale as properties) and PDF (formula, candidate table, 2D depictions,
rationales, disclaimer).

## Limitations

Named so a stuck result points at a documented constant, not a mystery:

- **Langfuse emission is code-complete but unverified against a live host.** CI runs
  without Langfuse keys and relies on the structured trace list in
  `pipeline_runs.state_json`. The integration has not been verified end-to-end.
- `rank_score` is **batch-relative** — min-max normalized within one docking run.
  Comparable inside a batch, never across projects or runs.
- A batch of one always gets norm_affinity = 1.0 (a free 0.5 of rank score).
- Altloc residues resolve to **conformer A** — a modeling choice, not neutral.
- Novelty = 1 − max Tanimoto vs the ChEMBL corpus: known drugs dock with novelty 0.0,
  generated fragments near 1.0.
- QM9 caps at 9 heavy atoms — generated candidates are small fragments, not drug-sized.
- The `safety_screen` node is an explicit pass-through slot for V10, not a real screen.
- Concurrent runs on one project return 409 — one active run per project.
- Report limits: `LLM_TIMEOUT_S = 25`, `LLM_MAX_WORKERS = 4`, `LLM_MAX_ATTEMPTS = 2`,
  `MAX_REPORT_CANDIDATES = 20`.

## Verify without Docker

```bash
python -m venv .venv && .venv/Scripts/python -m pip install -r backend/requirements.txt
PYTHONPATH=backend .venv/Scripts/python -m pytest backend/tests -v
```

Backend tests use eager Celery — no services needed. Provision the Vina binary locally:

```bash
.venv/Scripts/python backend/scripts/fetch_vina.py
```

## Project structure

```
docker-compose.yml           # api + worker + db (pgvector) + redis + frontend
backend/
  app/
    main.py                  # FastAPI factory + /health
    config.py                # Pydantic settings
    db.py                    # async SQLAlchemy
    agents/retrieval.py      # seed resolution + Tanimoto retrieval + citations
    agents/properties.py     # QED / SA / Lipinski / PAINS (pure RDKit)
    api/projects.py          # create / generate / dock / pose / generation-restore
    api/jobs.py              # job polling
    api/orchestration.py     # LangGraph run endpoints
    api/report.py            # report, exports, shortlist, history
    docking.py               # receptor fetch+prep, Vina runner, rank_batch
    generation/
      graphdit.py            # Graph-DiT backend + generation_key + get_backend
      conditioned.py         # seed-graph init conditioning
      evaluate.py            # validity/uniqueness/novelty/diversity
      store.py               # generation result persistence
    orchestration/
      graph.py               # LangGraph StateGraph + resume
      gates.py               # named property gate constants
      state.py               # route map, trace helpers
      tracing.py             # structured trace + optional Langfuse mirror
    report/agent.py          # per-candidate rationale
    report/sdf.py, pdf.py    # exports
    report/memory.py         # project history read model
    llm.py                   # provider-agnostic client + template fallback
    workers/tasks.py         # generate_molecules / dock_molecules / resume_pipeline
    models/                  # known_molecules, projects, docking_results, pipeline_runs, reports, shortlist_items
  alembic/versions/          # 001–005 migrations
  scripts/
    ingest_chembl.py         # one-shot ChEMBL seed
    fetch_vina.py            # pinned-SHA256 Vina provisioning
    dock_sanity.py           # DUD-E EGFR smoke test
    verify_e2e_live.py       # live-stack E2E verification
  tests/                     # 84 tests (eager Celery)
frontend/
  app/page.tsx               # landing bench + recent projects
  app/projects/[id]/page.tsx # project bench: Retrieve → Generate → Dock → Report
  app/components/MoleculeTable.tsx
  app/components/PoseViewer.tsx
.github/workflows/ci.yml     # backend + frontend jobs
docs/                        # tech-stack, architecture, requirements, roadmap
```

## Tech stack

Python 3.13, FastAPI, SQLAlchemy (async) + asyncpg, Celery + Redis, PostgreSQL +
pgvector, Next.js 14 + TypeScript + Tailwind. Cheminformatics: RDKit, Meeko,
AutoDock Vina 1.2.7. Generation: Graph-DiT via `torch-molecule` (CPU sampling).
Orchestration: LangGraph. Reporting: OpenAI-compatible LLM client + template fallback.

## License

See [LICENSE](LICENSE).
