import hashlib
import json
import os

CHECKPOINT_ENV = "GENERATOR_CHECKPOINT"
DEFAULT_CHECKPOINT = "models/graphdit-qm9.pt"


def checkpoint_path() -> str:
    return os.environ.get(CHECKPOINT_ENV, DEFAULT_CHECKPOINT)


def checkpoint_id(path: str = "") -> str:
    path = path or checkpoint_path()
    try:
        with open(path, "rb") as f:
            return hashlib.sha256(f.read()).hexdigest()[:12]
    except OSError:
        return "missing"


def generation_key(
    n: int,
    seed: int | None = None,
    seed_smiles: str | None = None,
    noise_steps: int = 100,
    mw_range: tuple[float, float] | None = None,
    logp_range: tuple[float, float] | None = None,
    checkpoint: str = "",
) -> str:
    """Identity of a generation request. Two requests with the same key are
    the same computation, so the second can reuse the first's candidates.

    The key covers the conditioning seed, the sample count, the noise steps,
    the RNG seed, the property ranges, and the checkpoint — every input that
    changes the sampled molecules. It deliberately does NOT include the PDB
    ID: docking target does not change what the diffusion model generates.
    """
    payload = {
        "n": n,
        "seed": seed,
        "seed_smiles": seed_smiles,
        "noise_steps": noise_steps,
        "mw_range": list(mw_range) if mw_range else None,
        "logp_range": list(logp_range) if logp_range else None,
        "checkpoint": checkpoint or checkpoint_id(),
    }
    blob = json.dumps(payload, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(blob.encode()).hexdigest()[:32]


class GraphDiTBackend:
    name = "graphdit-qm9"

    def __init__(self) -> None:
        from torch_molecule.generator.graph_dit.modeling_graph_dit import (
            GraphDITMolecularGenerator,
        )

        self._model = GraphDITMolecularGenerator(device="cpu")
        self._model.load_from_local(checkpoint_path())

    def generate(
        self,
        n: int,
        mw_range: tuple[float, float] | None = None,
        logp_range: tuple[float, float] | None = None,
        seed: int | None = None,
        seed_smiles: str | None = None,
        noise_steps: int = 100,
    ) -> list[str]:
        import random

        import numpy as np
        import torch

        if seed is not None:
            random.seed(seed)
            np.random.seed(seed)
            torch.manual_seed(seed)
        if seed_smiles:
            from app.generation.conditioned import generate_seeded

            raw = generate_seeded(self._model, seed_smiles, n, noise_steps, seed)
        else:
            raw = self._model.generate(batch_size=n)
        smiles = [s for s in raw if s]
        if mw_range or logp_range:
            from rdkit import Chem
            from rdkit.Chem import Descriptors

            kept = []
            for s in smiles:
                mol = Chem.MolFromSmiles(s)
                if mol is None:
                    continue
                mw, logp = Descriptors.MolWt(mol), Descriptors.MolLogP(mol)
                if mw_range and not mw_range[0] <= mw <= mw_range[1]:
                    continue
                if logp_range and not logp_range[0] <= logp <= logp_range[1]:
                    continue
                kept.append(s)
            return kept
        return smiles


_backend_cache: "GraphDiTBackend | None" = None


def get_backend() -> "GraphDiTBackend":
    """Process-wide Graph-DiT backend. Loading the 118 MB checkpoint takes
    seconds; doing it once per worker process instead of once per task removes
    that cost from every generation after the first."""
    global _backend_cache
    if _backend_cache is None:
        _backend_cache = GraphDiTBackend()
    return _backend_cache
