# atproto · מפת קוד וקטלוג מאגר

<!-- code-atlas-live-sync-20261221 -->
## קטלוג חי לענף הנוכחי (`recovery/torah-atproto-integrated-20261212-4e3ffb32`)

- **מאגר:** `davidpovarsky/atproto` · **ענף:** `recovery/torah-atproto-integrated-20261212-4e3ffb32` · **בסיס מסונכרן:** `b54945e44bef` · **תאריך סנכרון:** `2026-12-21`
- **סה״כ נתיבים במעקב (אחרי ניקיון):** `4,851` · **תיקיות קוד:** `415`
- **קבצי הקטלוג החי:** [תיקיות מימוש](.github/code-atlas/current/MODULES.md) · [עץ מלא](.github/code-atlas/current/TREE.txt) · [מפתח נתיבים](.github/code-atlas/current/paths.tsv) · [הצהרות קוד](.github/code-atlas/current/symbols.tsv)
- **כללי נקיות וראיות:** [`EVIDENCE_ARCHIVE.md`](EVIDENCE_ARCHIVE.md) · [`.github/workflows/evidence-hygiene-guard.yml`](.github/workflows/evidence-hygiene-guard.yml)

### עץ ברמה העליונה (recovery/torah-atproto-integrated-20261212-4e3ffb32)

```text
  .agents/  (16)
  .changeset/  (20)
  .claude/  (3)
  .dockerignore
  .gitattributes
  .github/  (16)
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
  Dockerfile
  EVIDENCE_ARCHIVE.md
  LICENSE-APACHE.txt
  LICENSE-MIT.txt
  LICENSE.txt
  Makefile
  PROJECT_BOARD.md
  README.md
  SECURITY.md
  STYLE_GUIDE.md
  docker-bake.hcl
  eslint.config.js
  interop-test-files/  (24)
  lexicons/  (236)
  lexicons-overrides/  (22)
  package.json
  packages/  (4411)
  pnpm-lock.yaml
  pnpm-workspace.yaml
  prettier.config.js
  scripts/  (3)
  services/  (56)
  tsconfig/  (9)
  tsconfig.json
  tsconfig.tooling.json
  vitest.config.ts
  vitest.durations.json
```

### התפלגות נתיבים (recovery/torah-atproto-integrated-20261212-4e3ffb32)

| סוג משוער | כמות | דוגמאות |
|---|---:|---|
| משאבים ונכסים | 1115 | `.changeset/config.json` · `.claude/.gitignore` |
| שירותים וליבה | 1115 | `lexicons-overrides/chat/bsky/authFullChatClient.json` · `lexicons/com/atproto/server/getServiceAuth.json` |
| מימוש | 938 | `eslint.config.js` · `packages/aws/src/bunny.ts` |
| בדיקות | 819 | `packages/api/src/_xrpc-fetch.test.ts` · `packages/api/src/age-assurance.test.ts` |
| מודלים וחוזים | 294 | `lexicons/com/atproto/identity/defs.json` · `lexicons/com/atproto/identity/getRecommendedDidCredentials.json` |
| מסכים וממשק | 257 | `lexicons-overrides/app/bsky/embed/getEmbedExternalView.json` · `packages/api/lexicons/app/bsky/authViewAll.json` |
| תיעוד | 218 | `.agents/skills/lex-client/SKILL.md` · `.agents/skills/lex-data/SKILL.md` |
| בנייה וכלים | 95 | `.github/ISSUE_TEMPLATE/bug_report.md` · `.github/ISSUE_TEMPLATE/config.yml` |
<!-- /code-atlas-live-sync-20261221 -->

## לפני כתיבה ובדיקות

1. בדקו את הענף ואת השינויים המקומיים (`git status --short --branch` ו־`git rev-parse HEAD`).
2. קראו את `AGENTS.md` / `CLAUDE.md` ואת `EVIDENCE_ARCHIVE.md` לפני הוספת קבצים.
3. שמרו על הפרדת Upstream/Downstream; אל תשמרו ראיות, לוגים או `.xcresult` בתוך המאגר (שמרו תחת `/mnt/development/projects/agent-evidence/atproto/` או `.reports/`).
4. ודאו שכל קובץ קוד חדש רשום ב־`Package.swift` / `.xcodeproj` / מניפסט הבנייה המתאים.
