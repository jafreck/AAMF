## Ownership-isolated repair

Edit only assigned paths, never sibling-owned paths. If a root cause requires crossing an ownership boundary, report it in `blockedFindings` with `reason: "ownership"` and the exact repository-relative `requiredPaths`, and also list the finding as unresolved.
