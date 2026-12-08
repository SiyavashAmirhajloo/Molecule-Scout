import json
from unittest.mock import MagicMock

from fastapi.testclient import TestClient

from app.generation.evaluate import evaluate
from app.generation.graphdit import generation_key
from app.workers.celery_app import celery

celery.conf.update(
    task_always_eager=True,
    task_store_eager_result=True,
    result_backend="cache+memory://",
)


class FakeBackend:
    name = "fake"

    def __init__(self, smiles: list[str]) -> None:
        self._smiles = smiles
        self.seen: dict = {}

    def generate(self, n, mw_range=None, logp_range=None, seed=None):
        self.seen = {"n": n, "mw_range": mw_range, "logp_range": logp_range, "seed": seed}
        return self._smiles[:n]


def test_metrics_hand_computed():
    m = evaluate(["CCO", "CCO", "CCN", "not-a-mol", "c1ccccc1"], {"CCO"}, 5)
    assert (m.n_valid, m.validity, m.uniqueness, m.novelty) == (4, 0.8, 0.75, 0.6667)
    assert 0.0 < m.diversity <= 1.0


def test_metrics_empty():
    m = evaluate([], set(), 0)
    assert (m.validity, m.uniqueness, m.novelty, m.diversity) == (0.0, 0.0, 0.0, 0.0)


def test_backend_contract():
    backend = FakeBackend(["CCO", "CCN"])
    assert backend.generate(2, (100, 300), (-1, 3), seed=7) == ["CCO", "CCN"]
    assert backend.seen == {"n": 2, "mw_range": (100, 300), "logp_range": (-1, 3), "seed": 7}


def test_generate_bad_range_422(client: TestClient):
    r = client.post("/jobs/generate", json={"n": 5, "mw_min": 500, "mw_max": 100})
    assert r.status_code == 422


def test_generation_key_covers_parameters_and_checkpoint():
    params = {"n": 20, "seed": 42, "seed_smiles": "CCO", "noise_steps": 30}
    key = generation_key(**params)
    assert key == generation_key(**params)
    assert key != generation_key(**{**params, "noise_steps": 31})
    assert key != generation_key(**{**params, "seed_smiles": "CCN"})
    assert key != generation_key(**params, checkpoint="different-checkpoint")


def test_generation_reuses_identical_batch_and_restores_project(
    client: TestClient, monkeypatch
):
    from app.generation.graphdit import generation_key
    from app.generation.store import save_generation
    from app.workers import tasks

    generated = {
        "candidates": [{"smiles": "CCO", "properties": {}}],
        "metrics": {"validity": 1.0},
        "checkpoint": "graphdit-qm9/test",
        "seed": 42,
        "conditioning": {"mode": "retrieval-conditioned", "seed_smiles": "CCO"},
    }

    def fake_delay(n, mw, logp, seed, seed_smiles, noise_steps, conditioning, pid):
        key = generation_key(n=n, seed=seed, seed_smiles=seed_smiles, noise_steps=noise_steps)
        save_generation(pid, key, generated)
        return MagicMock(id="new-job", result=generated)

    task = MagicMock()
    task.delay.side_effect = fake_delay
    monkeypatch.setattr(tasks, "generate_molecules", task)
    project = client.post("/projects", json={"seed_smiles": "CCO"}).json()["project"]
    request = {"n": 2, "noise_steps": 30, "seed": 42}

    first = client.post(f"/projects/{project['id']}/generate", json=request).json()
    second = client.post(f"/projects/{project['id']}/generate", json=request).json()
    restored = client.get(f"/projects/{project['id']}/generation").json()

    assert task.delay.call_count == 1
    assert first["status"] == "queued"
    assert second["status"] == "success"
    assert second["cached"] is True
    assert restored["result"]["candidates"] == generated["candidates"]
    assert client.post(
        f"/projects/{project['id']}/generate", json={**request, "noise_steps": 31}
    ).json()["status"] == "queued"
    assert task.delay.call_count == 2
    fresh = client.post(
        f"/projects/{project['id']}/generate", json={**request, "force": True}
    ).json()
    assert fresh["status"] == "queued"
    assert task.delay.call_count == 3


def test_worker_persists_generation_result(client: TestClient, monkeypatch):
    from app.db import SessionLocal
    from app.generation import graphdit
    from app.models.pipeline import PipelineRun
    from app.workers.tasks import generate_molecules

    # Stub the diffusion backend: the checkpoint is gitignored, so CI has no
    # model file. This test is about the worker's persistence, not the model.
    class StubBackend:
        def generate(self, n, mw_range=None, logp_range=None, seed=None,
                     seed_smiles=None, noise_steps=100):
            return ["CCO"] * n

    monkeypatch.setattr(graphdit, "get_backend", lambda: StubBackend())
    monkeypatch.setattr(graphdit, "checkpoint_id", lambda path="": "test-checkpoint")

    project = client.post("/projects", json={"seed_smiles": "CCO"}).json()["project"]
    generate_molecules.run(1, None, None, 42, "CCO", 10, None, project["id"])

    import asyncio

    from sqlalchemy import select

    async def get_result():
        async with SessionLocal() as session:
            row = (
                await session.execute(
                    select(PipelineRun).where(PipelineRun.project_id == project["id"])
                )
            ).scalar_one()
            return json.loads(row.state_json)["generation"]

    result = asyncio.run(get_result())
    assert result["seed"] == 42
    assert result["candidates"]
