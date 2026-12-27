from __future__ import annotations

import subprocess
import unittest
from pathlib import Path

from schemas.doc_validator import (
    ValidationError,
    validate_adr_file,
    validate_adr_frontmatter,
    validate_wave_plan_file,
    validate_wave_plan_frontmatter,
)


REPO_ROOT = Path(__file__).resolve().parent.parent


class DocValidatorTest(unittest.TestCase):
    def test_repository_links(self) -> None:
        subprocess.run(
            [
                "node",
                "--input-type=module",
                "-e",
                "import { checkDocumentationLinks } from './scripts/check-doc-links.mjs'; "
                "checkDocumentationLinks(process.cwd());",
            ],
            cwd=REPO_ROOT,
            check=True,
        )

    def test_valid_existing_adr_is_accepted(self) -> None:
        path = REPO_ROOT / "docs/adr/clockgrove-adr-world-personas-and-object-mobility-policy.md"
        parsed = validate_adr_file(path)
        self.assertEqual(parsed.metadata["Status"], "Accepted")

    def test_valid_existing_wave_plan_is_accepted(self) -> None:
        path = REPO_ROOT / "docs/waves/clockgrove-wave-6-context-memory-learning-implementation-plan.md"
        parsed = validate_wave_plan_file(path)
        self.assertTrue(parsed.title.startswith("# Clockgrove Wave 6:"))

    def test_missing_required_field_is_rejected(self) -> None:
        document = """# Clockgrove Wave 99: Example

**Status:** Coding-agent implementation specification
**Version:** 1.0
**Date:** August 18, 2026

---
"""
        with self.assertRaises(ValidationError) as context:
            validate_wave_plan_frontmatter(document)
        self.assertIn("metadata field 'Wave' is required", context.exception.errors)

    def test_invalid_status_is_rejected(self) -> None:
        document = """# ADR: Invalid Example

**Status:** Current
**Date:** August 18, 2026
**Accepted baseline:** implementation Waves 6–9

---
"""
        with self.assertRaises(ValidationError) as context:
            validate_adr_frontmatter(document)
        self.assertIn("status must be one of: Accepted, Draft, Proposed, Superseded", context.exception.errors)


if __name__ == "__main__":
    unittest.main()
