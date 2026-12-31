# Framework source archive

`data/source-ledger.json` records the 86 files used by ingestion: 45 Australian ISM PDF releases, 19 official Australian ISM OSCAL catalogs, three Cyber Essentials JSON releases and two supporting PDFs, nine NZISM CSV releases, two NIST CSF OSCAL catalogs, four NIST SP 800-53 OSCAL catalogs, one Enterprise ATT&CK STIX bundle, and one ASD Essentials for Enterprise IT OSCAL catalogue. The archive retains 64 official Australian ISM editions.

ASD Essentials 2026.10.15 retains 58 actions and 28 principles. Its eight domain profiles, namespace definitions and release copyright/licensing notice are archived separately under `ingestion/sources/essentials/` with a checksum manifest. They supply domain descriptions and priority phases without becoming extra framework versions. Ingestion verifies these supporting files before use. See [the integration record](asd-essentials-integration.md) for the official artifact verification and retained semantics.

ASD's official OSCAL releases cover the June 2022 through December 2026 ISM editions. Rule1 retains the latest published OSCAL artifact for each edition, including ASD patch releases that supersede an earlier artifact for the same ISM edition. The committed catalogs come directly from ASD's versioned OSCAL artifact URLs; their catalog metadata versions and SHA-256 checksums are recorded in the ledger. This also restores the June 2023 and March 2025 editions that were missing from the previous PDF archive. ASD's authoritative `2026.09.4` OSCAL catalog is the sole retained September 2026 source.

The standalone parser carries forward the original Rule1 OSCAL handling for versioned ISM namespaces, applicability defaults, UUID cross-reference cleanup, stable hierarchical groups, nested controls, source ordering, glossary history, and revision-only metadata changes. The September 2026 OSCAL catalog is compared directly with June 2026 so its publisher changes—including modified, new and withdrawn controls—are represented in the retained history. Through September 2026, canonical Essential Eight mappings remain checked control-for-control against ASD's three official maturity-level profiles, so duplicate profile files are not required as ingestion inputs.

## December 2026 official ISM

ASD OSCAL `2026.12.18` supersedes the provisional HTML and change-notes overlay under the same Rule1 key, `2026-12`. Existing Compare links resolve to the official edition dated 18 December 2026. The archived JSON matches the ASD ZIP's `ISM_catalog.json` byte-for-byte. Its SHA-256 is `62bdefd9a80384d1989271aeba4695c8252bd817954b3b3e1c23839df0e27498`. The former overlay remains in Git history with SHA-256 `68e129f445097a2ebc52db2aff2ce50d27f77dbd161c212213161451796d10a6`. [ASD catalog](https://www.cyber.gov.au/ism/oscal/v2026.12.18/artifacts/ISM_catalog.json)

| Compared with September 2026 | Provisional December | Official December |
| --- | ---: | ---: |
| Live controls / principles | 1,179 / 49 | 1,179 / 49 |
| New / modified / withdrawn controls | 66 / 28 / 30 | 66 / 40 / 30 |
| Retained section groups / groups with overviews | 580 / 0 | 577 / 549 |
| Edition glossary definitions | 0 | 260 |
| Essential Eight assertions | 0 | 0 |

The two December editions have identical live IDs, revisions and update dates. Five ingested statements differ. ISM-0917, ISM-1805 and ISM-2173 differ in list formatting, and ISM-1321 and ISM-1926 differ in punctuation. Ten controls have different section IDs and two have revised section titles. ISM-2169 has explicit applicability to NC, OS, P, S and TS in OSCAL, resolving the overlay's malformed `TS<` token. The official glossary retains all 253 September definitions and adds seven.

The 12 extra Compare modifications comprise ten section relocations and the two punctuation changes. All 28 provisional modifications, 66 additions and 30 withdrawals remain visible in the official comparison. ASD's December catalog has no Essential Eight applicability properties and the matching ZIP contains five classification profiles and no Essential Eight maturity profiles. Compare omits Essential Eight deltas for December and Explorer retains historical mappings with their original editions. September retains its 256 Essential Eight assertions and all 599 reviewed ATT&CK mappings. December has zero reviewed ATT&CK mappings and 1,179 current description pairs. These draw on the September cache, the December generation checkpoint, and local editorial review of changed and new obligations. The release checks verify the current input digests and the original protected prose.

The September ATT&CK mapping inputs use the [pinned factual text archive](../mappings/ism-attack-factual-inputs-ISM-OSCAL-2026.09.4.json) and the archived September OSCAL source. Ingestion verifies the factual archive checksum and the recorded per-control generation input hashes. Regenerating the rolling annotation cache for an official December edition leaves those inputs available.

The NZISM archive retains nine editions from 3.2 through 4.0. The December 2020 edition (3.4.1) is excluded from the archive scope. The 3.2–3.9 CSVs remain pinned to their original `jlaundry/nzism` commit. The December 2026 edition is the official [GCSB CSV](https://nzism.gcsb.govt.nz/ism-document/csv), retrieved on 31 December 2026 UTC, with SHA-256 `a875123ea9ba7f4f46a9a7104f5747f59e2e9afaa6b8d0a31d4384305b2babc2`. All 1,617 live CID and paragraph-reference pairs match the official XML. The edition retains 1,388 CIDs from 3.9, adds 229 relative to 3.9, and records 34 withdrawals. The importer excludes the spurious empty CSV CID 10 at glossary paragraph 24.1.1., which has no CID in the XML. The catalogue uses 1 December 2026 as the month-level release date. The NIST SP 800-53 catalogs use immutable commits from the official `usnistgov/oscal-content` repository. Run `pnpm validate:sources` to reject missing, additional, or checksum-changed source files and mismatches with the NIST version manifests.

Enterprise ATT&CK 19.2 is pinned to MITRE CTI's signed immutable `ATT&CK-v19.2` tag. Rule1 ingests only active Enterprise techniques, sub-techniques, mitigations, and official `mitigates` relationships from the committed bundle. ATT&CK content is © The MITRE Corporation and used under Apache License 2.0; the project already retains that licence text at `LICENSES/Apache-2.0.txt`.

Rule1 authors only ISM-control-to-ATT&CK-mitigation relationships. Every active control in the September 2026 ISM is explicitly assessed against all 44 pinned mitigations using its exact statement, full section hierarchy and overview material, and retained factual interpretation. A mapped assessment records that the control `enables` a mitigation, classifies the relationship as `protect`, `detect`, or `recover`, and retains confidence, a control-specific rationale, exact source snapshots, and reproducible OpenRouter model, prompt, input-hash, and generation provenance. An unmapped assessment records a specific reason and no candidate. All 599 generated relationships were explicitly approved as one corpus by maintainer Iain Dickson on 7 September 2026 and are retained with `reviewed` lifecycle status; Rule1 does not author a control-to-technique relationship.

Techniques are reached only through MITRE's official mitigation-to-technique relationships in the pinned bundle. This preserves MITRE's relationship description as the downstream claim instead of inventing a control-specific technique outcome.

The same pinned ATT&CK bundle supplies reported procedure examples from active intrusion sets, campaigns, malware, and tools. Rule1 retains every active `uses` relationship that targets an active Enterprise technique, including its STIX provenance and source references. These examples are contextual reports of technique use, not evidence that a mapped control covers an actor or software family. Browser queries run only after a reviewed ISM mapping reaches a technique and return at most five deterministically ordered examples per technique, together with the full stored count; all examples remain available in SQLite for later review.

Known gaps kept outside this feature:

- ASD's official OSCAL repository does not cover ISM editions before June 2022. Standalone ingestion therefore retains 45 PDFs through March 2022, then uses official OSCAL catalogs from June 2022 onward.
- Australian ISM Excel history is not committed.
- The old archive did not contain the Cyber Essentials 3.2 source PDF. Its committed 3.2 JSON ingestion source is retained and checksum-verified.
