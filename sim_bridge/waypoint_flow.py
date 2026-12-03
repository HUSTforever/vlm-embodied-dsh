"""Goal-conditioned rectified flow for 50-frame OpenArm joint chunks."""

from dataclasses import dataclass

import numpy as np

HORIZON = 50
ACTION_DIM = 16
PROGRESS = np.arange(1, HORIZON + 1, dtype=np.float64) / HORIZON


@dataclass(frozen=True)
class WaypointFlow:
    weights: np.ndarray

    @classmethod
    def fit(cls, seed: int = 42) -> "WaypointFlow":
        """Fit an affine conditional flow to synthetic joint-space demonstrations.

        The model shares temporal coefficients across the 16 action channels.
        For z_t=(1-t)z+t*a the velocity target is a-z. Parameterizing the
        field as (W*c-z_t)/(1-t) reduces flow matching to weighted least
        squares, with c=[current,goal]. It needs only NumPy to train.
        """
        rng = np.random.default_rng(seed)
        current, goal = rng.uniform(-2.5, 2.5, size=(2, 192, ACTION_DIM))
        current[:, 14:] = rng.random((192, 2))
        goal[:, 14:] = rng.random((192, 2))
        demonstrations = current[:, :, None] + (goal - current)[:, :, None] * PROGRESS
        noise = rng.standard_normal(demonstrations.shape)
        t = rng.uniform(0, .9, size=(len(current), 1, 1))
        latent = (1 - t) * noise + t * demonstrations
        velocity = demonstrations - noise
        target = (latent / (1 - t) + velocity).reshape(-1, HORIZON)
        features = np.stack((current / (1 - t[..., 0]), goal / (1 - t[..., 0])), axis=-1)
        weights, *_ = np.linalg.lstsq(features.reshape(-1, 2), target, rcond=None)
        return cls(weights)

    def sample(self, current, goal, *, prior=None, moving_arm=None, seed=0) -> np.ndarray:
        current, goal = np.asarray(current, dtype=float), np.asarray(goal, dtype=float)
        if current.shape != (ACTION_DIM,) or goal.shape != (ACTION_DIM,) or not np.isfinite([current, goal]).all():
            raise ValueError("flow requires finite 16D current and target setpoints")
        conditional_mean = self.weights.T @ np.stack((current, goal))
        if prior is not None:
            prior = np.asarray(prior, dtype=float)
            if prior.shape != (HORIZON, ACTION_DIM) or not np.isfinite(prior).all():
                raise ValueError("π0.5 prior requires a finite 50×16 chunk")
            if moving_arm not in ("left", "right"):
                raise ValueError("π0.5 prior is only applied to a commanded arm")
            active = slice(0, 7) if moving_arm == "left" else slice(7, 14)
            progress = PROGRESS[:, None]
            # π0.5 provides temporal shape. Remove its absolute goal and bound
            # its influence, leaving the requested TCP and idle arm invariant.
            anchored = prior[0] + (prior[-1] - prior[0]) * progress
            bounded = np.clip(prior - anchored, -.012, .012) * (4 * progress * (1 - progress))
            conditional_mean[:, active] += bounded[:, active]
        latent = np.random.default_rng(seed).standard_normal((HORIZON, ACTION_DIM))
        steps = 8
        for step in range(steps):
            latent += (conditional_mean - latent) / (steps - step)
        latent[:, 14:] = np.clip(latent[:, 14:], 0, 1)
        return latent
