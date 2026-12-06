# Historical verification evidence

`deployment/` contains point-in-time observations from manual infrastructure acceptance. These records are non-normative and do not replace the owning design contracts or current CI and deployment acceptance.

The closed PostgreSQL migration campaign was removed from the active tree. Its exact records remain available at the archived commit [`c6003fc`](https://github.com/yohn-jp/codexia/tree/c6003fc338fdfb788dcde74b99797d91526be845/evidence/migration); no runtime or current verification depends on that historical ledger.

Other historical performance measurements, test-audit ledgers, and UI redesign captures remain available in [Git history](https://github.com/yohn-jp/codexia/tree/91b6cb64a85da6c8f4b864a5843ac7fb776e08fa/evidence). Current verification produces independent GitHub Actions artifacts rather than checking in individual runs.
