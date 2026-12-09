"""Scoring profiles shared by the CLI and job queue."""

from dataclasses import dataclass


@dataclass(frozen=True)
class ScoringProfile:
    radius: float
    reference_file: str
    reference_id: str


# Retained as an identifier for jobs made before the current profile.
LEGACY_PROFILE = "contact-local-v1"
TAP_WEB_PROFILE = "tap-web-heavy-v1"
DEFAULT_PROFILE = TAP_WEB_PROFILE

PROFILES = {
    TAP_WEB_PROFILE: ScoringProfile(4.0, "local_reference_tap_web_heavy_v1.json", "tap-web-heavy-v1-CST-2024-Run1"),
}
