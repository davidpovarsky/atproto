# atproto · מפת קוד וקטלוג מאגר

<!-- code-atlas-live-sync-20261221 -->
## קטלוג חי לענף הנוכחי (`codex/torah-social-runtime-repair`)

- **מאגר:** `davidpovarsky/atproto` · **ענף:** `codex/torah-social-runtime-repair` · **בסיס מסונכרן:** `0dcd53fff372` · **תאריך סנכרון:** `2026-12-21`
- **סה״כ נתיבים במעקב (אחרי ניקיון):** `3,390` · **תיקיות קוד:** `364`
- **קבצי הקטלוג החי:** [תיקיות מימוש](.github/code-atlas/current/MODULES.md) · [עץ מלא](.github/code-atlas/current/TREE.txt) · [מפתח נתיבים](.github/code-atlas/current/paths.tsv) · [הצהרות קוד](.github/code-atlas/current/symbols.tsv)
- **כללי נקיות וראיות:** [`EVIDENCE_ARCHIVE.md`](EVIDENCE_ARCHIVE.md) · [`.github/workflows/evidence-hygiene-guard.yml`](.github/workflows/evidence-hygiene-guard.yml)

### עץ ברמה העליונה (codex/torah-social-runtime-repair)

```text
  .agents/  (15)
  .changeset/  (34)
  .claude/  (3)
  .dockerignore
  .gitattributes
  .github/  (22)
  .gitignore
  .mcp.json
  .npmrc
  .nvmrc
  .prettierignore
  .vscode/  (2)
  .zed/  (2)
  AGENTS.md
  CLAUDE.md
  CONTRIBUTING.md
  CONTRIBUTORS.md
  EVIDENCE_ARCHIVE.md
  LICENSE-APACHE.txt
  LICENSE-MIT.txt
  LICENSE.txt
  Makefile
  PROJECT_BOARD.md
  README.md
  SECURITY.md
  STYLE_GUIDE.md
  eslint.config.js
  interop-test-files/  (24)
  jest.config.cjs
  jest.varint-shim.cjs
  lexicons/  (404)
  package.json
  packages/  (2809)
  pnpm-lock.yaml
  pnpm-workspace.yaml
  prettier.config.js
  scripts/  (1)
  services/  (36)
  tsconfig/  (9)
  tsconfig.json
  vitest.config.ts
```

### התפלגות נתיבים (codex/torah-social-runtime-repair)

| סוג משוער | כמות | דוגמאות |
|---|---:|---|
| שירותים וליבה | 760 | `lexicons/app/bsky/authManageLabelerService.json` · `lexicons/app/bsky/labeler/getServices.json` |
| מימוש | 753 | `eslint.config.js` · `jest.config.cjs` |
| משאבים ונכסים | 589 | `.changeset/config.json` · `.claude/.gitignore` |
| בדיקות | 506 | `packages/api/src/age-assurance.test.ts` · `packages/api/tests/atp-agent.test.ts` |
| מודלים וחוזים | 270 | `lexicons/com/atproto/identity/defs.json` · `lexicons/com/atproto/identity/getRecommendedDidCredentials.json` |
| מסכים וממשק | 223 | `lexicons/app/bsky/authViewAll.json` · `lexicons/app/bsky/embed/getEmbedExternalView.json` |
| תיעוד | 195 | `.agents/skills/lex-client/SKILL.md` · `.agents/skills/lex-data/SKILL.md` |
| בנייה וכלים | 94 | `.github/ISSUE_TEMPLATE/bug_report.md` · `.github/ISSUE_TEMPLATE/config.yml` |
<!-- /code-atlas-live-sync-20261221 -->

## לפני כתיבה ובדיקות

1. בדקו את הענף ואת השינויים המקומיים (`git status --short --branch` ו־`git rev-parse HEAD`).
2. קראו את `AGENTS.md` / `CLAUDE.md` ואת `EVIDENCE_ARCHIVE.md` לפני הוספת קבצים.
3. שמרו על הפרדת Upstream/Downstream; אל תשמרו ראיות, לוגים או `.xcresult` בתוך המאגר (שמרו תחת `/mnt/development/projects/agent-evidence/atproto/` או `.reports/`).
4. ודאו שכל קובץ קוד חדש רשום ב־`Package.swift` / `.xcodeproj` / מניפסט הבנייה המתאים.
