"""Persist generation results in a PipelineRun row (route='generate_only').

Reuses the existing PipelineRun model so no migration is needed and the
orchestrator's regenerate/redock seeding picks these runs up for free.
"""
import asyncio
import concurrent.futures
import json

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.pipeline import PipelineRun


def _run(coro):
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return asyncio.run(coro)
    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
        return pool.submit(asyncio.run, coro).result()


async def load_generation(
    session: AsyncSession, project_id: int, gen_key: str
) -> dict | None:
    rows = (
        await session.execute(
            select(PipelineRun)
            .where(PipelineRun.project_id == project_id)
            .order_by(PipelineRun.id.desc())
        )
    ).scalars().all()
    for row in rows:
        state = json.loads(row.state_json)
        if state.get("generation_key") == gen_key and state.get("generation"):
            return state["generation"]
    return None


async def load_latest_generation(
    session: AsyncSession, project_id: int
) -> dict | None:
    rows = (
        await session.execute(
            select(PipelineRun)
            .where(PipelineRun.project_id == project_id)
            .order_by(PipelineRun.id.desc())
        )
    ).scalars().all()
    for r in rows:
        state = json.loads(r.state_json)
        if state.get("generation"):
            return state["generation"]
        if state.get("generate_results"):
            return {
                "candidates": state["generate_results"],
                "metrics": state.get("generate_metrics", {}),
                "checkpoint": state.get("generation_checkpoint", ""),
                "seed": state.get("generation_seed"),
                "conditioning": state.get("conditioning", {}),
            }
    return None


def save_generation(project_id: int, gen_key: str, result: dict) -> None:
    from app.db import SessionLocal

    async def _work():
        async with SessionLocal() as session:
            state = {
                "generation_key": gen_key,
                "generation": result,
                "generate_results": result.get("candidates", []),
                "generate_done": True,
                "generate_metrics": result.get("metrics", {}),
                "conditioning": result.get("conditioning", {}),
                "generation_checkpoint": result.get("checkpoint", ""),
                "generation_seed": result.get("seed"),
                "status": "success",
                "current_stage": "generate",
                "orchestrate": False,
            }
            run = PipelineRun(
                project_id=project_id,
                route="generate_only",
                status="success",
                current_stage="generate",
                state_json=json.dumps(state),
            )
            session.add(run)
            await session.commit()

    _run(_work())
