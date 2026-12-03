import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { compareSnapshots, type ComparisonRecord } from "./compare";
import { canonicalFrameworkId, type AttackCatalogueResult, type AttackMappingResult } from "./contracts";
import { filterControls } from "./filters";
import { dispatchRule1Query, type QueryExecutor, type SqlValue } from "./queries";

type Row = Record<string, unknown>;
type Fixture = Row[] | ((bind: readonly SqlValue[]) => Row[]);

class FixtureExecutor implements QueryExecutor {
  readonly calls: { name: string; sql: string; bind: readonly SqlValue[] }[] = [];

  constructor(private readonly fixtures: Record<string, Fixture>) {}

  async all<T extends Row>(sql: string, bind: readonly SqlValue[] = []): Promise<T[]> {
    const name = /\/\* rule1:([\w-]+) \*\//.exec(sql)?.[1];
    if (!name) throw new Error("Query has no fixture marker");
    this.calls.push({ name, sql, bind });
    const fixture = this.fixtures[name];
    if (!fixture) return [];
    return (typeof fixture === "function" ? fixture(bind) : fixture) as T[];
  }
}

class SqliteExecutor implements QueryExecutor {
  readonly calls: { name: string; sql: string; bind: readonly SqlValue[] }[] = [];

  constructor(private readonly database: DatabaseSync) {}

  async all<T extends Row>(sql: string, bind: readonly SqlValue[] = []): Promise<T[]> {
    const name = /\/\* rule1:([\w-]+) \*\//.exec(sql)?.[1] ?? "unknown";
    this.calls.push({ name, sql, bind });
    return this.database.prepare(sql).all(...bind) as T[];
  }
}

describe("Rule1 domain helpers", () => {
  it("keeps indexed identifier lookups for existing frameworks", async () => {
    const database = new DatabaseSync(":memory:");
    database.exec(readFileSync(new URL("../../../../../ingestion/schema.sql", import.meta.url), "utf8"));
    try {
      for (const framework of ["ism", "cyber-essentials", "nist-csf", "nist-800-53", "nzism"]) {
        const executor = new SqliteExecutor(database);
        await dispatchRule1Query(executor, "control", { framework, id: "example" });
        const query = executor.calls.find((call) => call.name === "control");
        if (!query) throw new Error("Control lookup was not executed");
        const plan = database.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.bind);
        expect(plan.some((row) => String(row.detail).includes("framework=? AND control_id=?"))).toBe(true);
      }
    } finally {
      database.close();
    }
  });

  it("retains publisher action identifier case in detail, history and graph queries", async () => {
    const id = "IT.GOV-01.1";
    const executor = new FixtureExecutor({
      control: [{ control_id: id, display_id: id, catalog_version: "2026.10.15", metadata: "{}" }],
      "control-history-summary": [],
      "control-history": [],
      "graph-center": [{ control_id: id, display_id: id, section_id: "GOV-01", catalog_version: "2026.10.15" }],
      "graph-peers": [{ control_id: id, display_id: id }],
    });
    const params = { framework: "asd-essentials-enterprise-it", id };
    await expect(dispatchRule1Query(executor, "control", params)).resolves.toMatchObject({ id });
    await dispatchRule1Query(executor, "controlHistory", params);
    await expect(dispatchRule1Query(executor, "graph", params)).resolves.toMatchObject({
      nodes: [{ data: { id } }],
      edges: [],
    });
    for (const name of ["control", "control-history", "graph-center"]) {
      expect(executor.calls.find((call) => call.name === name)?.bind).toEqual([params.framework, id]);
    }
  });

  it("preserves ASD publisher group ordering while retaining the existing sort for other frameworks", async () => {
    const executor = new FixtureExecutor({
      groups: [
        { id: "z", title: "Z first in source", parent_id: null },
        { id: "a", title: "A second in source", parent_id: null },
      ],
      "group-counts": [],
    });
    const groups = (await dispatchRule1Query(executor, "groups", { framework: "asd-essentials-enterprise-it" })) as {
      id: string;
    }[];
    expect(groups.map((group) => group.id)).toEqual(["z", "a"]);
    const existing = (await dispatchRule1Query(executor, "groups", { framework: "ism" })) as { id: string }[];
    expect(existing.map((group) => group.id)).toEqual(["a", "z"]);
  });

  it("accepts the CE URL alias but rejects unknown frameworks", () => {
    expect(canonicalFrameworkId("ce")).toBe("cyber-essentials");
    expect(canonicalFrameworkId("nist-csf")).toBe("nist-csf");
    expect(() => canonicalFrameworkId("other")).toThrow(RangeError);
  });

  it("filters lifecycle, E8, applicability, text, and exact numeric IDs", () => {
    const controls = [
      {
        id: "ism-9",
        display_id: "ISM-9",
        statement: "Patch systems",
        change_type: "modified",
        e8_levels: ["ML1"],
        applicability: ["P"],
      },
      { id: "ism-10", display_id: "ISM-10", statement: "Retired", change_type: "withdrawn", e8_levels: [] },
      {
        id: "ism-11",
        display_id: "ISM-11",
        statement: "Backups",
        change_type: "new",
        e8_levels: ["ML3"],
        applicability: ["S"],
      },
    ];
    expect(filterControls(controls, "ism").map((row) => row.id)).toEqual(["ism-9", "ism-11"]);
    expect(filterControls(controls, "ism", { filter: "withdrawn" }).map((row) => row.id)).toEqual(["ism-10"]);
    expect(filterControls(controls, "ism", { filter: "ml1", applicability: "P" }).map((row) => row.id)).toEqual([
      "ism-9",
    ]);
    expect(filterControls(controls, "ism", { search: "9" }).map((row) => row.id)).toEqual(["ism-9"]);
    expect(filterControls(controls, "ism", { search: "backup" }).map((row) => row.id)).toEqual(["ism-11"]);
  });

  it("compares arbitrary snapshots without repeating withdrawal tombstones", () => {
    const oldRows: ComparisonRecord[] = [
      { control_id: "ism-1", display_id: "ISM-1", statement: "old", change_type: "modified" },
      { control_id: "ism-2", display_id: "ISM-2", statement: "gone", change_type: "withdrawn" },
      { control_id: "ism-3", display_id: "ISM-3", statement: "active", change_type: "unchanged" },
    ];
    const newRows: ComparisonRecord[] = [
      { control_id: "ism-1", display_id: "ISM-1", statement: "new", change_type: "unchanged" },
      { control_id: "ism-2", display_id: "ISM-2", statement: "gone", change_type: "withdrawn" },
      { control_id: "ism-3", display_id: "ISM-3", statement: "active", change_type: "withdrawn" },
      { control_id: "ism-4", display_id: "ISM-4", statement: "added", change_type: "new" },
    ];
    const result = compareSnapshots("ism", "v1", "v3", oldRows, newRows);
    expect(result.changes.map((row) => [row.id, row.change_type])).toEqual([
      ["ism-1", "modified"],
      ["ism-3", "withdrawn"],
      ["ism-4", "new"],
    ]);
    expect(result.changes.find((row) => row.id === "ism-3")).toMatchObject({
      old_e8_levels: [],
      new_e8_levels: null,
    });
    expect(result.changes.find((row) => row.id === "ism-4")).toMatchObject({
      old_e8_levels: null,
      new_e8_levels: [],
    });
  });

  it("compares visible control content rather than revision and sort bookkeeping", () => {
    const before: ComparisonRecord = {
      control_id: "ism-1",
      display_id: "ISM-1",
      statement: "Same statement",
      change_type: "unchanged",
      revision: "1",
      updated: "Mar-26",
      metadata: { authority: "ASD", sort_id: "catalog[1].control[1]" },
    };
    const bookkeepingOnly: ComparisonRecord = {
      ...before,
      revision: "2",
      updated: "Jun-26",
      metadata: { authority: "ASD", sort_id: "catalog[1].control[2]" },
    };
    expect(compareSnapshots("ism", "v1", "v2", [before], [bookkeepingOnly]).changes).toEqual([]);
  });

  it("retains Essential Eight-only, mixed, and removed mapping changes", () => {
    const before: ComparisonRecord[] = [
      {
        control_id: "ism-1",
        display_id: "ISM-1",
        statement: "Same statement",
        change_type: "unchanged",
        e8_levels: ["ML1"],
      },
      {
        control_id: "ism-2",
        display_id: "ISM-2",
        statement: "Before",
        change_type: "unchanged",
        e8_levels: ["ML2"],
      },
      {
        control_id: "ism-3",
        display_id: "ISM-3",
        statement: "No mapping",
        change_type: "unchanged",
        e8_levels: [],
      },
      {
        control_id: "ism-4",
        display_id: "ISM-4",
        statement: "Same mapping order does not matter",
        change_type: "unchanged",
        e8_levels: ["ML1", "ML3"],
      },
    ];
    const after: ComparisonRecord[] = [
      { ...before[0], e8_levels: ["ML3"] },
      { ...before[1], statement: "After", e8_levels: [] },
      { ...before[2], e8_levels: [] },
      { ...before[3], e8_levels: ["ML3", "ML1"] },
    ];

    expect(compareSnapshots("ism", "v1", "v2", before, after).changes).toMatchObject([
      {
        id: "ism-1",
        change_type: "modified",
        old_statement: "Same statement",
        new_statement: "Same statement",
        old_e8_levels: ["ML1"],
        new_e8_levels: ["ML3"],
      },
      {
        id: "ism-2",
        change_type: "modified",
        old_statement: "Before",
        new_statement: "After",
        old_e8_levels: ["ML2"],
        new_e8_levels: [],
      },
    ]);
  });
});

describe("Rule1 query dispatcher", () => {
  it("decodes framework, stats, versions, controls, and typed empty terms", async () => {
    const executor = new FixtureExecutor({
      frameworks: [
        {
          id: "cyber-essentials",
          name: "Cyber Essentials",
          short_name: "CE",
          publisher: "NCSC",
          url: "https://example.test",
          country: "GB",
        },
      ],
      stats: [{ version: "CE-3.3", controls: 33, principles: 0, terms: 0 }],
      versions: [
        { version: "CE-3.2", date: "2025-01-01" },
        { version: "CE-3.3", date: "2026-01-01" },
      ],
      controls: [
        {
          control_id: "ce-d1",
          display_id: "D1",
          statement: "Do it",
          applicability: "[]",
          e8_levels: "[]",
          metadata: '{"area":"devices"}',
          change_type: "new",
        },
      ],
      terms: [],
    });
    await expect(dispatchRule1Query(executor, "frameworks", undefined)).resolves.toHaveLength(1);
    await expect(dispatchRule1Query(executor, "stats", { framework: "ce" })).resolves.toMatchObject({
      framework: "cyber-essentials",
      controls: 33,
    });
    await expect(dispatchRule1Query(executor, "versions", { framework: "ce" })).resolves.toHaveLength(2);
    await expect(dispatchRule1Query(executor, "controls", { framework: "ce" })).resolves.toMatchObject({
      framework: "cyber-essentials",
      total: 1,
      controls: [{ id: "ce-d1", metadata: { area: "devices" } }],
    });
    await expect(dispatchRule1Query(executor, "terms", { framework: "ce" })).resolves.toEqual({ terms: [], total: 0 });
    expect(executor.calls.find((call) => call.name === "versions")?.sql).toContain("ORDER BY ordinal");
  });

  it("builds version-scoped groups, detail, history, E8 data, and graph", async () => {
    const executor = new FixtureExecutor({
      groups: [
        { id: "root", title: "Root", parent_id: null },
        { id: "child", title: "Child", parent_id: "root" },
      ],
      "group-counts": [{ section_id: "child", control_count: 2 }],
      control: [
        {
          control_id: "ism-1",
          display_id: "ISM-1",
          catalog_version: "v2",
          statement: "Current",
          section_id: "child",
          section_title: "Child",
          section_overview: "Overview",
          applicability: '["P"]',
          e8_levels: '["ML1"]',
          metadata: "{}",
        },
      ],
      "control-history-summary": [
        {
          catalog_version: "v2",
          commit_date: "2026-01-01",
          change_type: "modified",
          applicability: '["P"]',
          e8_levels: '["ML1"]',
          metadata: "{}",
        },
      ],
      "control-history": [
        {
          catalog_version: "v2",
          commit_date: "2026-01-01",
          statement: "Current",
          change_type: "modified",
          applicability: '["P"]',
          e8_levels: '["ML1"]',
          metadata: "{}",
        },
      ],
      "e8-mappings": [{ level: "ML1", strategy: "Patch applications" }],
      annotation: [
        {
          ai_view: "A factual description.",
          ai_view_snarky: "A Professional description.",
          links: '[{"url":"https://example.com","title":"Reference"}]',
          impls: '[{"text":"Implement it","url":"https://example.com/how"}]',
          updated_at: "2026-09-03T00:00:00Z",
        },
      ],
      "graph-center": [
        {
          control_id: "ism-1",
          display_id: "ISM-1",
          statement: "Current",
          section_id: "child",
          section_title: "Child",
          catalog_version: "v2",
        },
      ],
      "graph-peers": [
        { control_id: "ism-1", display_id: "ISM-1", statement: "Current" },
        { control_id: "ism-2", display_id: "ISM-2", statement: "Peer" },
      ],
    });
    await expect(dispatchRule1Query(executor, "groups", { framework: "ism" })).resolves.toMatchObject([
      { id: "root", control_count: 2, children: [{ id: "child", control_count: 2 }] },
    ]);
    await expect(dispatchRule1Query(executor, "control", { framework: "ism", id: "ISM-1" })).resolves.toMatchObject({
      id: "ism-1",
      section_overview: "Overview",
      annotation: {
        ai_view: "A factual description.",
        ai_view_snarky: "A Professional description.",
        links: [{ url: "https://example.com", title: "Reference" }],
        impls: [{ text: "Implement it", url: "https://example.com/how" }],
        updated_at: "2026-09-03T00:00:00Z",
      },
      latest: { e8_strategies: [{ level: "ML1", strategy: "Patch applications" }] },
    });
    await expect(
      dispatchRule1Query(executor, "controlHistory", { framework: "ism", id: "ism-1" }),
    ).resolves.toMatchObject([{ statement: "Current" }]);
    await expect(dispatchRule1Query(executor, "graph", { framework: "ism", id: "ism-1" })).resolves.toMatchObject({
      group: { id: "child" },
      nodes: [{ data: { role: "center" } }, { data: { id: "ism-2", role: "neighbor" } }],
      edges: [{ data: { source: "ism-1", target: "ism-2" } }],
    });
    const detailSql = executor.calls.find((call) => call.name === "control")?.sql ?? "";
    expect(detailSql).toContain("g.catalog_version = h.catalog_version");
    expect(executor.calls.find((call) => call.name === "e8-mappings")?.bind).toEqual(["ism", "v2", "ism-1"]);
    expect(executor.calls.find((call) => call.name === "annotation")?.bind).toEqual(["ism", "ism-1"]);
  });

  it("does not query Essential Eight mappings for non-ISM control details", async () => {
    const executor = new FixtureExecutor({
      control: [
        {
          control_id: "nzism-1",
          display_id: "NZISM-1",
          catalog_version: "v2",
          statement: "Current",
          applicability: "[]",
          e8_levels: "[]",
          metadata: "{}",
        },
      ],
      "control-history-summary": [],
      "e8-mappings": [{ level: "ML1", strategy: "Must not be requested" }],
    });

    await expect(dispatchRule1Query(executor, "control", { framework: "nzism", id: "NZISM-1" })).resolves.toMatchObject(
      {
        framework: "nzism",
        annotation: null,
        latest: { e8_strategies: [] },
      },
    );
    expect(executor.calls.some((call) => call.name === "e8-mappings")).toBe(false);
  });

  it("exposes only reviewed ATT&CK mappings and gates non-ISM requests before SQL", async () => {
    const executor = new FixtureExecutor({
      "attack-mapping-versions": [
        {
          ism_catalog_version: "ISM-OSCAL-2026.09.4",
          attack_version: "19.2",
        },
      ],
      "attack-mappings": [
        {
          ism_catalog_version: "ISM-OSCAL-2026.09.4",
          attack_version: "19.2",
          candidate_id: "candidate-mfa",
          mitigation_id: "M1032",
          mitigation_name: "Multi-factor Authentication",
          mitigation_description: "Use MFA.",
          mitigation_url: "https://attack.mitre.org/mitigations/M1032/",
          relationship: "enables",
          security_function: "protect",
          confidence: "high",
          rationale: "The control requires MFA.",
          evidence: '[{"kind":"control-basis"}]',
          technique_id: "T1110",
          technique_name: "Brute Force",
          technique_description: "Attempt credentials.",
          technique_url: "https://attack.mitre.org/techniques/T1110/",
          tactics: '["credential-access"]',
          platforms: '["Windows"]',
          parent_technique_id: null,
          relationship_stix_id: "relationship--mfa-brute-force",
          relationship_description: "Use multi-factor authentication to reduce the risk of credential guessing.",
        },
        {
          ism_catalog_version: "ISM-OSCAL-2026.09.4",
          attack_version: "19.2",
          candidate_id: "candidate-backup",
          mitigation_id: "M1053",
          mitigation_name: "Data Backup",
          mitigation_description: "Retain recoverable data.",
          mitigation_url: "https://attack.mitre.org/mitigations/M1053/",
          relationship: "enables",
          security_function: "recover",
          confidence: "high",
          rationale: "The control requires recoverable backups.",
          evidence: '[{"kind":"control-basis"}]',
          technique_id: "T1110",
          technique_name: "Brute Force",
          technique_description: "Attempt credentials.",
          technique_url: "https://attack.mitre.org/techniques/T1110/",
          tactics: '["credential-access"]',
          platforms: '["Windows"]',
          parent_technique_id: null,
          relationship_stix_id: "relationship--backup-brute-force",
          relationship_description: "MITRE records this official mitigation relationship.",
        },
      ],
      "attack-procedures": [
        {
          attack_version: "19.2",
          technique_id: "T1110",
          relationship_stix_id: "relationship--uses-group",
          procedure_description: "The group attempted password guessing.",
          procedure_references:
            '[{"source_name":"Example report","url":"https://example.test/report","description":"Report citation."}]',
          entity_stix_id: "intrusion-set--one",
          entity_type: "intrusion-set",
          entity_external_id: "G0001",
          entity_name: "Example Group",
          entity_description: "A reported intrusion set.",
          entity_url: "https://attack.mitre.org/groups/G0001/",
          total_count: 8,
          example_rank: 1,
        },
        {
          attack_version: "19.2",
          technique_id: "T1110",
          relationship_stix_id: "relationship--uses-malware",
          procedure_description: "The malware attempted password guessing.",
          procedure_references: "[]",
          entity_stix_id: "malware--one",
          entity_type: "malware",
          entity_external_id: "S0001",
          entity_name: "Example Malware",
          entity_description: "Reported malware.",
          entity_url: "https://attack.mitre.org/software/S0001/",
          total_count: 8,
          example_rank: 2,
        },
      ],
    });

    await expect(
      dispatchRule1Query(executor, "attackMappings", { framework: "ism", id: "ISM-1173" }),
    ).resolves.toMatchObject({
      ismCatalogVersion: "ISM-OSCAL-2026.09.4",
      attackVersion: "19.2",
      mappings: [
        {
          techniqueId: "T1110",
          mitigationId: "M1032",
          relationship: "enables",
          securityFunction: "protect",
          relationshipDescription: "Use multi-factor authentication to reduce the risk of credential guessing.",
          tactics: ["credential-access"],
          evidence: [{ kind: "control-basis" }],
        },
        {
          techniqueId: "T1110",
          mitigationId: "M1053",
          securityFunction: "recover",
          evidence: [{ kind: "control-basis" }],
        },
      ],
      procedures: [
        {
          techniqueId: "T1110",
          total: 8,
          returned: 2,
          examples: [
            {
              entityType: "intrusion-set",
              entityName: "Example Group",
              description: "The group attempted password guessing.",
              references: [
                {
                  sourceName: "Example report",
                  url: "https://example.test/report",
                  description: "Report citation.",
                },
              ],
            },
            {
              entityType: "malware",
              entityName: "Example Malware",
              references: [],
            },
          ],
        },
      ],
    });
    const attackCall = executor.calls.find((call) => call.name === "attack-mappings");
    expect(attackCall?.bind).toEqual(["ism-1173"]);
    expect(attackCall?.sql).toContain("m.status = 'reviewed'");
    expect(attackCall?.sql).toContain("JOIN attack_mitigation_techniques r");
    expect(attackCall?.sql).toContain("r.description AS relationship_description");
    expect(attackCall?.sql).toContain("ORDER BY m.mitigation_id, r.technique_id, m.candidate_id");
    expect(attackCall?.sql).toContain("m.rationale");
    expect(attackCall?.sql).not.toContain("control_attack_mappings");
    expect(attackCall?.sql).not.toContain("control_attack_bridges");
    expect(attackCall?.sql).not.toContain("status = 'candidate'");
    const procedureCall = executor.calls.find((call) => call.name === "attack-procedures");
    expect(procedureCall?.bind).toEqual(["ism-1173", 5]);
    expect(procedureCall?.sql).toContain("m.status = 'reviewed'");
    expect(procedureCall?.sql).toContain("JOIN attack_mitigation_techniques r");
    expect(procedureCall?.sql).toContain("ROW_NUMBER() OVER");
    expect(procedureCall?.sql).toContain("example_rank <= ?");
    expect(procedureCall?.sql).toContain("ORDER BY technique_id, example_rank");

    const emptyExecutor = new FixtureExecutor({
      "attack-mapping-versions": [
        {
          ism_catalog_version: "ISM-OSCAL-2026.09.4",
          attack_version: "19.2",
        },
      ],
      "attack-mappings": [],
    });
    await expect(
      dispatchRule1Query(emptyExecutor, "attackMappings", { framework: "ism", id: "ism-0001" }),
    ).resolves.toEqual({
      ismCatalogVersion: "ISM-OSCAL-2026.09.4",
      attackVersion: "19.2",
      mappings: [],
      procedures: [],
    });
    expect(emptyExecutor.calls.some((call) => call.name === "attack-procedures")).toBe(false);

    const noExampleExecutor = new FixtureExecutor({
      "attack-mapping-versions": [
        {
          ism_catalog_version: "ISM-OSCAL-2026.09.4",
          attack_version: "19.2",
        },
      ],
      "attack-mappings": [
        {
          ism_catalog_version: "ISM-OSCAL-2026.09.4",
          attack_version: "19.2",
          technique_id: "T9998",
        },
      ],
      "attack-procedures": [],
    });
    const noExampleResult = await dispatchRule1Query(noExampleExecutor, "attackMappings", {
      framework: "ism",
      id: "ism-0002",
    });
    expect(noExampleResult).toMatchObject({
      procedures: [{ techniqueId: "T9998", total: 0, returned: 0, examples: [] }],
    });
    expect(noExampleExecutor.calls.filter((call) => call.name === "attack-procedures")).toHaveLength(1);

    const callsBeforeGate = executor.calls.length;
    await expect(
      dispatchRule1Query(executor, "attackMappings", { framework: "nzism", id: "nzism-1" }),
    ).resolves.toEqual({ ismCatalogVersion: null, attackVersion: null, mappings: [], procedures: [] });
    expect(executor.calls).toHaveLength(callsBeforeGate);
  });

  it("executes one bounded deterministic procedure query against SQLite", async () => {
    const database = new DatabaseSync(":memory:");
    database.exec(`
      CREATE TABLE catalog_versions (framework TEXT, version TEXT, ordinal INTEGER);
      CREATE TABLE attack_releases (version TEXT, domain TEXT, ordinal INTEGER);
      CREATE TABLE attack_techniques (
        attack_version TEXT, technique_id TEXT, name TEXT, description TEXT, url TEXT,
        tactics TEXT, platforms TEXT, parent_technique_id TEXT
      );
      CREATE TABLE attack_mitigations (
        attack_version TEXT, mitigation_id TEXT, name TEXT, description TEXT, url TEXT
      );
      CREATE TABLE attack_mitigation_techniques (
        attack_version TEXT, mitigation_id TEXT, technique_id TEXT,
        relationship_stix_id TEXT, description TEXT
      );
      CREATE TABLE control_attack_mitigation_mappings (
        candidate_id TEXT, framework TEXT, ism_catalog_version TEXT, control_id TEXT,
        attack_version TEXT, mitigation_id TEXT, relationship TEXT, security_function TEXT,
        confidence TEXT, status TEXT, rationale TEXT, evidence TEXT
      );
      CREATE TABLE attack_procedure_entities (
        attack_version TEXT, entity_stix_id TEXT, entity_type TEXT, external_id TEXT,
        url TEXT, name TEXT, description TEXT
      );
      CREATE TABLE attack_procedures (
        attack_version TEXT, relationship_stix_id TEXT, entity_stix_id TEXT,
        technique_id TEXT, description TEXT, external_references TEXT
      );
      INSERT INTO catalog_versions VALUES ('ism','ISM-OSCAL-2026.09.4',0);
      INSERT INTO attack_releases VALUES ('19.2','enterprise-attack',0);
      INSERT INTO attack_techniques VALUES (
        '19.2','T1110','Brute Force','Attempt credentials.','https://attack.mitre.org/techniques/T1110/',
        '["credential-access"]','["Windows"]',NULL
      );
      INSERT INTO attack_mitigations VALUES (
        '19.2','M1032','Multi-factor Authentication','Use MFA.','https://attack.mitre.org/mitigations/M1032/'
      );
      INSERT INTO attack_mitigation_techniques VALUES (
        '19.2','M1032','T1110','relationship--mfa-brute-force','MITRE relationship description.'
      );
      INSERT INTO control_attack_mitigation_mappings VALUES (
        'candidate-reviewed','ism','ISM-OSCAL-2026.09.4','ism-1173','19.2','M1032',
        'enables','protect','high','reviewed','Specific rationale','[{"kind":"control-basis"}]'
      );
      INSERT INTO control_attack_mitigation_mappings VALUES (
        'candidate-other-control','ism','ISM-OSCAL-2026.09.4','ism-9999','19.2','M1032',
        'enables','protect','high','reviewed','Other control rationale','[{"kind":"control-basis"}]'
      );
      INSERT INTO control_attack_mitigation_mappings VALUES (
        'candidate-hidden','ism','ISM-OSCAL-2026.09.4','ism-1173','19.2','M1032',
        'enables','protect','high','candidate','Unreviewed rationale','[{"kind":"control-basis"}]'
      );
    `);
    const entities = [
      ["intrusion-set", "Zulu Group"],
      ["campaign", "Alpha Campaign"],
      ["malware", "Alpha Malware"],
      ["malware", "Beta Malware"],
      ["tool", "Alpha Tool"],
      ["tool", "Zulu Tool"],
    ];
    const insertEntity = database.prepare("INSERT INTO attack_procedure_entities VALUES ('19.2',?,?,?,?,?,?)");
    const insertProcedure = database.prepare("INSERT INTO attack_procedures VALUES ('19.2',?,?,?,?,?)");
    entities.forEach(([entityType, name], index) => {
      const number = index + 1;
      const entityStixId = `${entityType}--${number}`;
      insertEntity.run(
        entityStixId,
        entityType,
        `E${number}`,
        `https://attack.mitre.org/entity/${number}/`,
        name,
        `${name} description.`,
      );
      insertProcedure.run(
        `relationship--${number}`,
        entityStixId,
        "T1110",
        `${name} used Brute Force.`,
        index === 0 ? '[{"source_name":"Report","url":"https://example.test/report"}]' : "[]",
      );
    });

    const executor = new SqliteExecutor(database);
    const result = (await dispatchRule1Query(executor, "attackMappings", {
      framework: "ism",
      id: "ism-1173",
    })) as AttackMappingResult;
    expect(result.mappings).toHaveLength(1);
    expect(result.mappings[0]).toMatchObject({
      candidateId: "candidate-reviewed",
      mitigationId: "M1032",
      relationship: "enables",
      securityFunction: "protect",
      techniqueId: "T1110",
      relationshipStixId: "relationship--mfa-brute-force",
      relationshipDescription: "MITRE relationship description.",
    });
    expect(result.procedures).toMatchObject([
      {
        techniqueId: "T1110",
        total: 6,
        returned: 5,
        examples: [
          { entityType: "intrusion-set", entityName: "Zulu Group" },
          { entityType: "campaign", entityName: "Alpha Campaign" },
          { entityType: "malware", entityName: "Alpha Malware" },
          { entityType: "malware", entityName: "Beta Malware" },
          { entityType: "tool", entityName: "Alpha Tool" },
        ],
      },
    ]);
    expect(executor.calls.filter((call) => call.name === "attack-procedures")).toHaveLength(1);
    database.close();
  });

  it("returns an honest empty ATT&CK result when the production corpus has only candidates", async () => {
    const database = new DatabaseSync(":memory:");
    database.exec(`
      CREATE TABLE catalog_versions (framework TEXT, version TEXT, ordinal INTEGER);
      CREATE TABLE attack_releases (version TEXT, domain TEXT, ordinal INTEGER);
      CREATE TABLE attack_mitigations (
        attack_version TEXT, mitigation_id TEXT, name TEXT, description TEXT, url TEXT
      );
      CREATE TABLE attack_mitigation_techniques (
        attack_version TEXT, mitigation_id TEXT, technique_id TEXT,
        relationship_stix_id TEXT, description TEXT
      );
      CREATE TABLE attack_techniques (
        attack_version TEXT, technique_id TEXT, name TEXT, description TEXT, url TEXT,
        tactics TEXT, platforms TEXT, parent_technique_id TEXT
      );
      CREATE TABLE control_attack_mitigation_mappings (
        candidate_id TEXT, framework TEXT, ism_catalog_version TEXT, control_id TEXT,
        attack_version TEXT, mitigation_id TEXT, relationship TEXT, security_function TEXT,
        confidence TEXT, status TEXT, rationale TEXT, evidence TEXT
      );
      INSERT INTO catalog_versions VALUES ('ism','ISM-OSCAL-2026.09.4',0);
      INSERT INTO attack_releases VALUES ('19.2','enterprise-attack',0);
      INSERT INTO control_attack_mitigation_mappings VALUES (
        'candidate-only','ism','ISM-OSCAL-2026.09.4','ism-1173','19.2','M1032',
        'enables','protect','high','candidate','Awaiting review','[{"kind":"control-basis"}]'
      );
    `);
    const executor = new SqliteExecutor(database);
    await expect(dispatchRule1Query(executor, "attackMappings", { framework: "ism", id: "ism-1173" })).resolves.toEqual(
      {
        ismCatalogVersion: "ISM-OSCAL-2026.09.4",
        attackVersion: "19.2",
        mappings: [],
        procedures: [],
      },
    );

    expect(executor.calls.some((call) => call.name === "attack-procedures")).toBe(false);
    database.close();
  });

  it("returns the complete current ATT&CK catalogue with official mitigations and reviewed current ISM controls", async () => {
    const database = new DatabaseSync(":memory:");
    database.exec(`
      CREATE TABLE catalog_versions (framework TEXT, version TEXT, ordinal INTEGER, provisional_label TEXT);
      CREATE TABLE control_attack_assessments (framework TEXT, ism_catalog_version TEXT, attack_version TEXT);
      CREATE TABLE attack_releases (version TEXT, domain TEXT, ordinal INTEGER);
      CREATE TABLE attack_techniques (
        attack_version TEXT, technique_id TEXT, name TEXT, description TEXT, url TEXT,
        tactics TEXT, platforms TEXT, parent_technique_id TEXT
      );
      CREATE TABLE attack_mitigations (
        attack_version TEXT, mitigation_id TEXT, name TEXT, description TEXT, url TEXT
      );
      CREATE TABLE attack_mitigation_techniques (
        attack_version TEXT, mitigation_id TEXT, technique_id TEXT,
        relationship_stix_id TEXT, description TEXT
      );
      CREATE TABLE control_attack_mitigation_mappings (
        candidate_id TEXT, framework TEXT, ism_catalog_version TEXT, control_id TEXT,
        attack_version TEXT, mitigation_id TEXT, relationship TEXT, security_function TEXT,
        confidence TEXT, status TEXT, rationale TEXT, evidence TEXT
      );
      CREATE TABLE control_history (
        framework TEXT, control_id TEXT, catalog_version TEXT, control_class TEXT,
        change_type TEXT, display_id TEXT, title TEXT, statement TEXT
      );
      INSERT INTO catalog_versions VALUES ('ism','ISM-old',0,NULL), ('ism','ISM-current',1,NULL), ('ism','2026-12',2,'December 2026 (provisional)');
      INSERT INTO control_attack_assessments VALUES ('ism','ISM-current','19.2');
      INSERT INTO attack_releases VALUES ('18.0','enterprise-attack',0), ('19.2','enterprise-attack',1);
      INSERT INTO attack_techniques VALUES
        ('18.0','T0000','Old Technique','Old.','https://attack.test/T0000','[]','[]',NULL),
        ('19.2','T1000','Unmapped Technique','No official mitigation.','https://attack.test/T1000',
          '["discovery","collection"]','["Linux","Windows"]',NULL),
        ('19.2','T2000','Parent Technique','Parent.','https://attack.test/T2000',
          '["stealth","defense-impairment"]','["Windows"]',NULL),
        ('19.2','T2000.001','Sub-technique','Child.','https://attack.test/T2000/001',
          '["stealth"]','["Windows"]','T2000');
      INSERT INTO attack_mitigations VALUES
        ('19.2','M1000','Official Mitigation','Mitigation detail.','https://attack.test/M1000'),
        ('19.2','M2000','Uncovered Mitigation','Still official.','https://attack.test/M2000');
      INSERT INTO attack_mitigation_techniques VALUES
        ('19.2','M1000','T2000.001','relationship--one','Official relationship detail.'),
        ('19.2','M2000','T2000.001','relationship--two','No reviewed ISM control.');
      INSERT INTO control_history VALUES
        ('ism','ism-1','ISM-current','ISM-control','unchanged','ISM-1','Reviewed control','Do the thing.'),
        ('ism','ism-2','ISM-current','ISM-control','unchanged','ISM-2','Candidate control','Candidate.'),
        ('ism','ism-3','ISM-old','ISM-control','unchanged','ISM-3','Old control','Old.'),
        ('ism','ism-4','ISM-current','ISM-control','withdrawn','ISM-4','Withdrawn control','Gone.');
      INSERT INTO control_attack_mitigation_mappings VALUES
        ('reviewed-current-copy','ism','ISM-current','ism-1','19.2','M1000','enables','detect','high','reviewed',
          'Reviewed rationale','[]'),
        ('reviewed-current','ism','ISM-current','ism-1','19.2','M1000','enables','detect','high','reviewed',
          'Reviewed rationale','[]'),
        ('candidate-current','ism','ISM-current','ism-2','19.2','M1000','enables','protect','medium','candidate',
          'Candidate rationale','[]'),
        ('rejected-current','ism','ISM-current','ism-2','19.2','M1000','enables','protect','medium','rejected',
          'Rejected rationale','[]'),
        ('reviewed-old','ism','ISM-old','ism-3','19.2','M1000','enables','recover','high','reviewed',
          'Old rationale','[]'),
        ('reviewed-withdrawn','ism','ISM-current','ism-4','19.2','M1000','enables','protect','high','reviewed',
          'Withdrawn rationale','[]');
    `);

    const executor = new SqliteExecutor(database);
    const result = (await dispatchRule1Query(executor, "attackCatalogue", {})) as AttackCatalogueResult;
    expect(result).toMatchObject({ attackVersion: "19.2", ismCatalogVersion: "ISM-current" });
    expect(result.techniques.map((technique) => technique.techniqueId)).toEqual(["T2000", "T2000.001", "T1000"]);
    expect(result.techniques.find((technique) => technique.techniqueId === "T1000")).toMatchObject({
      tactics: ["discovery", "collection"],
      platforms: ["Linux", "Windows"],
      mitigations: [],
    });
    expect(result.techniques.find((technique) => technique.techniqueId === "T2000.001")).toMatchObject({
      parentTechniqueId: "T2000",
      mitigations: [
        {
          mitigationId: "M1000",
          relationshipStixId: "relationship--one",
          relationshipDescription: "Official relationship detail.",
          controls: [
            {
              candidateId: "reviewed-current",
              controlId: "ism-1",
              displayId: "ISM-1",
              securityFunction: "detect",
              rationale: "Reviewed rationale",
            },
          ],
        },
        {
          mitigationId: "M2000",
          relationshipStixId: "relationship--two",
          relationshipDescription: "No reviewed ISM control.",
          controls: [],
        },
      ],
    });
    expect(JSON.stringify(result)).not.toContain("Candidate rationale");
    expect(JSON.stringify(result)).not.toContain("Rejected rationale");
    expect(JSON.stringify(result)).not.toContain("Old rationale");
    expect(JSON.stringify(result)).not.toContain("Withdrawn rationale");
    expect(executor.calls.map((call) => call.name)).toEqual(["attack-catalogue-versions", "attack-catalogue"]);
    database.close();
  });

  it("compares provisional ISM controls without interpreting missing E8 mappings as changes", async () => {
    const executor = new FixtureExecutor({
      versions: [
        { version: "september", date: "2026-09-04" },
        { version: "2026-12", date: "2026-12-01", provisional_label: "December 2026 (provisional)" },
      ],
      "compare-snapshot": (bind) => [
        { control_id: "ism-1", statement: "Retained.", e8_levels: bind[1] === "september" ? '["ML1"]' : null },
        { control_id: "ism-2", statement: bind[1] === "september" ? "Before." : "After." },
      ],
    });
    await expect(dispatchRule1Query(executor, "versions", { framework: "ism" })).resolves.toContainEqual({
      version: "2026-12",
      date: "2026-12-01",
      provisionalLabel: "December 2026 (provisional)",
    });
    await expect(
      dispatchRule1Query(executor, "compare", { framework: "ism", from: "september", to: "2026-12" }),
    ).resolves.toMatchObject({ total: 1, changes: [{ id: "ism-2", old_e8_levels: null, new_e8_levels: null }] });
  });

  it("validates compare versions and returns term history", async () => {
    const executor = new FixtureExecutor({
      versions: [
        { version: "v1", date: "2025-01-01" },
        { version: "v2", date: "2026-01-01" },
      ],
      "compare-snapshot": (bind) =>
        bind[1] === "v1"
          ? [{ control_id: "nzism-1", display_id: "NZISM-1", statement: "Before", change_type: "unchanged" }]
          : [{ control_id: "nzism-1", display_id: "NZISM-1", statement: "After", change_type: "unchanged" }],
      term: [
        {
          id: "patching",
          term: "Patching",
          meaning: "Applying updates",
          catalog_version: "v2",
          commit_date: "2026-01-01",
          change_type: "modified",
        },
      ],
    });
    await expect(
      dispatchRule1Query(executor, "compare", { framework: "nzism", from: "v1", to: "v2" }),
    ).resolves.toMatchObject({ total: 1, changes: [{ change_type: "modified" }] });
    expect(executor.calls.find((call) => call.name === "compare-snapshot")?.sql).toContain("e8_levels");
    await expect(
      dispatchRule1Query(executor, "compare", { framework: "nzism", from: "bad", to: "v2" }),
    ).rejects.toThrow(RangeError);
    await expect(dispatchRule1Query(executor, "term", { framework: "nzism", id: "PATCHING" })).resolves.toMatchObject({
      id: "patching",
      history: [{ catalog_version: "v2" }],
    });
  });

  it("covers reference lists and missing-data results without inventing records", async () => {
    const executor = new FixtureExecutor({
      guidelines: [{ guideline: "Access control", control_count: 3 }],
      principles: [
        {
          control_id: "ism-p1",
          display_id: "P1",
          statement: "A principle",
          applicability: "[]",
          e8_levels: "[]",
          metadata: "{}",
        },
      ],
      sections: [
        {
          id: "access",
          title: "Access",
          overview: "Overview",
          guideline: "Access control",
          control_count: 3,
        },
      ],
    });
    await expect(dispatchRule1Query(executor, "guidelines", { framework: "ism" })).resolves.toEqual([
      { guideline: "Access control", control_count: 3 },
    ]);
    await expect(dispatchRule1Query(executor, "guidelines", { framework: "nzism" })).resolves.toEqual([]);
    await expect(dispatchRule1Query(executor, "principles", { framework: "ism" })).resolves.toMatchObject({
      total: 1,
      principles: [{ id: "ism-p1" }],
    });
    await expect(dispatchRule1Query(executor, "sections", { framework: "ism" })).resolves.toEqual([
      {
        id: "access",
        title: "Access",
        overview: "Overview",
        guideline: "Access control",
        control_count: 3,
      },
    ]);
    await expect(dispatchRule1Query(executor, "control", { framework: "ism", id: "missing" })).resolves.toBeNull();
    await expect(dispatchRule1Query(executor, "term", { framework: "ism", id: "missing" })).resolves.toBeNull();
    await expect(dispatchRule1Query(executor, "graph", { framework: "ism", id: "missing" })).resolves.toEqual({
      nodes: [],
      edges: [],
      group: null,
    });
    await expect(
      dispatchRule1Query(executor, "e8Mappings", {
        framework: "ism",
        id: "ism-1",
        catalogVersion: "v2",
      }),
    ).resolves.toEqual([]);
    expect(executor.calls.find((call) => call.name === "sections")?.sql).toContain(
      "g.catalog_version = h.catalog_version",
    );
    expect(executor.calls.find((call) => call.name === "e8-mappings")?.sql).toContain("TRIM(strategy) != ''");
  });
});
