## Ownership-isolated repair

Edit only assigned write paths. If a necessary edit is outside those paths, report the finding in `blockedFindings` with `reason: "ownership"` and the exact repository-relative `requiredPaths`. Preserve unrelated work.
