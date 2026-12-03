"""Stochastic fault selection and placement-offset sampling for pick-and-place."""

from __future__ import annotations

from dataclasses import dataclass
import math
import random
from typing import Literal

FaultKind = Literal["grip_slip", "place_offset"]

_FAULT_KINDS: tuple[FaultKind, FaultKind] = ("grip_slip", "place_offset")


def _require_real(value: object, name: str) -> float:
    """Return *value* as a float, rejecting booleans and non-numeric values."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise TypeError(f"{name} must be a real number, got {value!r}")
    return float(value)


@dataclass(frozen=True)
class FaultConfig:
    """Configuration for fault injection.

    Args:
        enabled: Whether faults may be selected.
        probability: Probability of a fault on each transfer, in ``[0, 1]``.
        kind: A fixed fault kind, or ``None`` to choose either kind uniformly.
        min_offset_m: Minimum placement-offset length in meters.
        max_offset_m: Maximum placement-offset length in meters.
    """

    enabled: bool = False
    probability: float = 0.25
    kind: FaultKind | None = None
    min_offset_m: float = 0.035
    max_offset_m: float = 0.05

    def __post_init__(self) -> None:
        if self.kind is not None and self.kind not in _FAULT_KINDS:
            raise ValueError(
                f"kind must be one of {_FAULT_KINDS} or None, got {self.kind!r}"
            )

        probability = _require_real(self.probability, "probability")
        if not math.isfinite(probability) or not 0.0 <= probability <= 1.0:
            raise ValueError(
                f"probability must be finite and in [0, 1], got {self.probability!r}"
            )

        min_offset = _require_real(self.min_offset_m, "min_offset_m")
        max_offset = _require_real(self.max_offset_m, "max_offset_m")
        if not math.isfinite(min_offset) or not math.isfinite(max_offset):
            raise ValueError("offset bounds must be finite")
        if not 0.0 < min_offset <= max_offset:
            raise ValueError(
                "offset bounds must satisfy 0 < min_offset_m <= max_offset_m"
            )


class FaultInjector:
    """Select transfer faults and sample placement offsets.

    Args:
        config: Fault configuration; a default disabled configuration is used
            when omitted.
        seed: Optional seed for reproducible fault selection and offsets.
    """

    def __init__(
        self, config: FaultConfig | None = None, *, seed: int | None = None
    ) -> None:
        self.config = config if config is not None else FaultConfig()
        self.last_fault: FaultKind | None = None
        self._rng = random.Random(seed)

    def reseed(self, seed: int | None) -> None:
        """Reset the random generator and clear the last selected fault."""
        self._rng = random.Random(seed)
        self.last_fault = None

    def choose(self, eligible: tuple[FaultKind, ...] = _FAULT_KINDS) -> FaultKind | None:
        """Choose the fault for one transfer, or ``None`` if none occurs.

        A configured ``kind`` is returned on a hit; otherwise the two fault
        kinds are equally likely. The result is stored in :attr:`last_fault`.
        """
        if not self.config.enabled or (self.config.kind is not None and self.config.kind not in eligible):
            self.last_fault = None
            return None

        if self._rng.random() >= self.config.probability:
            self.last_fault = None
            return None

        kind = self.config.kind
        if kind is None:
            kind = eligible[0] if len(eligible) == 1 else self._rng.choice(eligible)

        self.last_fault = kind
        return kind

    def placement_offset(self) -> tuple[float, float]:
        """Sample an offset ``(x, y)`` in meters toward the robot base.

        The offset length is uniform in the configured bounds, and its angle
        is uniform in ``[-pi/3, pi/3]``. This method leaves
        :attr:`last_fault` unchanged.
        """
        length = self._rng.uniform(
            self.config.min_offset_m, self.config.max_offset_m
        )
        angle = self._rng.uniform(-math.pi / 3.0, math.pi / 3.0)
        return (-length * math.cos(angle), length * math.sin(angle))
