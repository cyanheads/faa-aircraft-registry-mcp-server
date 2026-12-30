# faa-aircraft-registry-mcp-server - Directory Structure

Generated on: 2026-12-30 07:13:10

```text
faa-aircraft-registry-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.2.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   └── template.md
├── docs/
│   └── design.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── release-github.ts
│   └── tree.ts
├── skills/
│   └── faa-aircraft-registry-guide/
│       └── SKILL.md
├── src/
│   ├── cli/
│   │   ├── _mirror-context.ts
│   │   ├── _run-mirror-writer.ts
│   │   ├── faa-mirror-init.ts
│   │   ├── faa-mirror-refresh.ts
│   │   └── faa-mirror-verify.ts
│   ├── config/
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   ├── resources/
│   │   │   └── definitions/
│   │   │       ├── index.ts
│   │   │       └── registration.resource.ts
│   │   ├── tools/
│   │   │   └── definitions/
│   │   │       ├── _response-metadata.ts
│   │   │       ├── _schemas.ts
│   │   │       ├── _search-page.ts
│   │   │       ├── get-aircraft-type.tool.ts
│   │   │       ├── get-registration-status.tool.ts
│   │   │       ├── index.ts
│   │   │       ├── lookup-registration.tool.ts
│   │   │       ├── search-aircraft-types.tool.ts
│   │   │       ├── search-cancellations.tool.ts
│   │   │       ├── search-engine-types.tool.ts
│   │   │       └── search-registrations.tool.ts
│   │   └── _mirror-errors.ts
│   ├── services/
│   │   ├── ntsb/
│   │   │   ├── aviation-cases.ts
│   │   │   └── ntsb-service.ts
│   │   └── registry/
│   │       ├── builder-classification.ts
│   │       ├── csv.ts
│   │       ├── decode.ts
│   │       ├── engine-search.ts
│   │       ├── ingest.ts
│   │       ├── mode-s.ts
│   │       ├── normalize.ts
│   │       ├── operator-worksheet.ts
│   │       ├── part135-listings.ts
│   │       ├── part135-workbook.ts
│   │       ├── registry-mirror.ts
│   │       ├── registry-search.ts
│   │       ├── registry-service.ts
│   │       ├── registry-snapshot.ts
│   │       ├── schema.ts
│   │       ├── types.ts
│   │       └── zip.ts
│   ├── index.ts
│   └── lifecycle.ts
├── tests/
│   ├── config/
│   │   └── server-config.test.ts
│   ├── fixtures/
│   │   ├── build-fixture-db.ts
│   │   ├── make-zip.ts
│   │   ├── signal-mirror-writer.ts
│   │   └── stdio-client.ts
│   ├── helpers/
│   │   └── sqlite-plan.ts
│   ├── integration/
│   │   ├── builder-classification.int.test.ts
│   │   ├── ntsb.int.test.ts
│   │   ├── part135.int.test.ts
│   │   ├── startup.int.test.ts
│   │   └── tool-contracts.int.test.ts
│   ├── package/
│   │   └── artifacts.test.ts
│   ├── prompts/
│   ├── resources/
│   ├── scripts/
│   │   ├── mirror-cli.test.ts
│   │   └── mirror-context.test.ts
│   ├── services/
│   │   ├── csv.test.ts
│   │   ├── decode.test.ts
│   │   ├── engine-search.test.ts
│   │   ├── group-by.test.ts
│   │   ├── ingest.test.ts
│   │   ├── mode-s.test.ts
│   │   ├── normalize.test.ts
│   │   ├── ntsb.test.ts
│   │   ├── registry-query.test.ts
│   │   ├── registry-service.test.ts
│   │   ├── schema.test.ts
│   │   └── zip.test.ts
│   ├── tools/
│   │   └── tools.test.ts
│   └── lifecycle.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CITATION.cff
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
