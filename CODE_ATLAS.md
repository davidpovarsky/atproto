# AT Protocol · חבילות ושירותים

<!-- code-atlas-live-sync-20261221 -->
## קטלוג חי לענף הנוכחי (`main`)

- **מאגר:** `davidpovarsky/atproto` · **ענף:** `main` · **בסיס מסונכרן:** `3ff99b6a587d` · **תאריך סנכרון:** `2026-12-21`
- **סה״כ נתיבים במעקב (אחרי ניקיון):** `3,374` · **תיקיות קוד:** `362`
- **קבצי הקטלוג החי:** [תיקיות מימוש](.github/code-atlas/current/MODULES.md) · [עץ מלא](.github/code-atlas/current/TREE.txt) · [מפתח נתיבים](.github/code-atlas/current/paths.tsv) · [הצהרות קוד](.github/code-atlas/current/symbols.tsv)
- **כללי נקיות וראיות:** [`EVIDENCE_ARCHIVE.md`](EVIDENCE_ARCHIVE.md) · [`.github/workflows/evidence-hygiene-guard.yml`](.github/workflows/evidence-hygiene-guard.yml)

### עץ ברמה העליונה (main)

```text
  .agents/  (15)
  .changeset/  (30)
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
  CODE_ATLAS.md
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
  services/  (23)
  tsconfig/  (9)
  tsconfig.json
  vitest.config.ts
```

### התפלגות נתיבים (main)

| סוג משוער | כמות | דוגמאות |
|---|---:|---|
| שירותים וליבה | 760 | `lexicons/app/bsky/authManageLabelerService.json` · `lexicons/app/bsky/labeler/getServices.json` |
| מימוש | 753 | `eslint.config.js` · `jest.config.cjs` |
| משאבים ונכסים | 589 | `.changeset/config.json` · `.claude/.gitignore` |
| בדיקות | 503 | `packages/api/src/age-assurance.test.ts` · `packages/api/tests/atp-agent.test.ts` |
| מודלים וחוזים | 270 | `lexicons/com/atproto/identity/defs.json` · `lexicons/com/atproto/identity/getRecommendedDidCredentials.json` |
| מסכים וממשק | 215 | `lexicons/app/bsky/authViewAll.json` · `lexicons/app/bsky/embed/getEmbedExternalView.json` |
| תיעוד | 191 | `.agents/skills/lex-client/SKILL.md` · `.agents/skills/lex-data/SKILL.md` |
| בנייה וכלים | 93 | `.github/ISSUE_TEMPLATE/bug_report.md` · `.github/ISSUE_TEMPLATE/config.yml` |
<!-- /code-atlas-live-sync-20261221 -->

[תיקיות מימוש](.github/code-atlas/MODULES.md) · [עץ מלא](.github/code-atlas/TREE.txt) · [מפתח נתיבים](.github/code-atlas/paths.tsv) · [הצהרות נבחרות](.github/code-atlas/symbols.tsv)

**בחירת גרסה** · המדריך להלן מתייחס לענף ברירת המחדל `main`. לפני עריכה השוו את ענף העבודה ואת מזהה הגרסה. המפה מתעדת את מבנה הפרויקט ואינה מעניקה הרשאות כתיבה.

**davidpovarsky/atproto** · [עץ הגרסה](https://github.com/davidpovarsky/atproto/tree/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/) · 3,371 נתיבים

`main` · `24ad459e852bb9ef9232b58a20ddf4c4c0d7721e`

מקור ההשוואה — [bluesky-social/atproto](https://github.com/bluesky-social/atproto/tree/fec4a5d4f60410f4b753ae7cd4692db1239c1056) · fec4a5d4f60410f4b753ae7cd4692db1239c1056

## משימה לדוגמה · מעקב משדה API עד צרכן

| תפקיד | מקום בעץ | דוגמה או הצהרה | השוואת הדוגמה |
|---|---|---|---|
| הסכמות | [`packages/lex/lex-schema`](https://github.com/davidpovarsky/atproto/tree/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/lex/lex-schema) | [`packages/lex/lex-schema/vitest.config.ts`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/lex/lex-schema/vitest.config.ts)  | תוכן מקור בנתיב אחר |
| לקוח | [`packages/lex/lex-client`](https://github.com/davidpovarsky/atproto/tree/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/lex/lex-client) | [`packages/lex/lex-client/vitest.config.ts`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/lex/lex-client/vitest.config.ts)  | תוכן מקור בנתיב אחר |
| טיפוסים | [`packages/api/src/types.ts`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/api/src/types.ts) | ↩ [UnknownServiceType](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/api/src/types.ts#L4) | נתיב משותף שהשתנה |
| ממשק יישומים | [`packages/api/src/agent.ts`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/api/src/agent.ts) | ↩ [FetchHandler](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/api/src/agent.ts#L5) | נתיב משותף שהשתנה |

התחילו בבדיקת חוזה בחבילה הנוגעת לשינוי. שמרו מקור סכמות וקבצים מופקים בנפרד. התאמת UI נמצאת ב־social-app.

## איפה משלבים שינוי

| תפקיד | מקום בעץ | דוגמה או הצהרה | השוואת הדוגמה |
|---|---|---|---|
| שירות יישום | [`packages/bsky`](https://github.com/davidpovarsky/atproto/tree/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/bsky) | [`packages/bsky/vitest.config.ts`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/bsky/vitest.config.ts)  | נתיב משותף שהשתנה |
| שרת נתונים | [`packages/pds`](https://github.com/davidpovarsky/atproto/tree/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/pds) | [`packages/pds/jest.setup.ts`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/pds/jest.setup.ts)  | ללא התאמה במקור |
| טקסט עשיר | [`packages/api/src/rich-text`](https://github.com/davidpovarsky/atproto/tree/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/api/src/rich-text) | [`packages/api/src/rich-text/util.ts`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/api/src/rich-text/util.ts)  | זהה למקור |
| סביבת פיתוח | [`packages/dev-env`](https://github.com/davidpovarsky/atproto/tree/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/dev-env) | [`packages/dev-env/bin.js`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/dev-env/bin.js)  | זהה למקור |

הטבלה מתארת סדר בדיקה מומלץ. הדוגמאות בתיקיות הן נקודות עיון. התאימו את השינוי למחלקה או לממשק הקיימים לאחר בדיקת הקריאות והבעלות.

## לפני כתיבה ובדיקות

1. בדקו את הענף ואת השינויים המקומיים. קראו את הוראות המאגר והוראות התיקיות החלות על הקובץ. [`AGENTS.md`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/AGENTS.md)
2. השוו את שורות היעד למקור ולהיסטוריה. שמרו את קוד המקור ואת החוזים הקיימים. הרחבה מקומית שייכת לשכבת הפורק. נתיב חדש או שונה אינו הוכחת בעלות.
3. ודאו שהקובץ נכלל ביעד, בחבילה או ברישום הנכון. [`package.json`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/package.json) · [`packages/api/package.json`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/api/package.json) · [`packages/aws/package.json`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/aws/package.json) · [`packages/did/package.json`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/did/package.json) · [`packages/pds/package.json`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/pds/package.json) · [`packages/tap/package.json`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/tap/package.json) · [`services/pds/package.json`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/services/pds/package.json)
4. התחילו בבדיקה הקרובה לפעולה, שחזרו את המקרה המקורי והוסיפו מקרה גבול. [`packages/aws/src/s3.test.ts`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/aws/src/s3.test.ts) · [`packages/pds/tests/db.test.ts`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/pds/tests/db.test.ts) · [`packages/ozone/tests/db.test.ts`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/ozone/tests/db.test.ts) · [`packages/pds/tests/auth.test.ts`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/pds/tests/auth.test.ts) · [`packages/pds/tests/crud.test.ts`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/pds/tests/crud.test.ts)
5. ודאו שההפרש כולל רק את השינוי שלכם. תעדו גרסה, קבצים ובדיקות בפועל.

```sh
git status --short --branch
git rev-parse HEAD
git log -5 --oneline -- "packages/lex/lex-schema"
git diff --check
```

## עץ ברמה העליונה

```text
  .agents/  (15)
  .changeset/  (30)
  .claude/  (3)
  .github/  (21)
  .vscode/  (2)
  .zed/  (2)
  AGENTS.md
  interop-test-files/  (24)
  lexicons/  (404)
  package.json
  packages/  (2809)
  scripts/  (1)
  services/  (23)
  tsconfig/  (9)
```

## אינדקס לפי שמות ונתיבים

| סוג משוער | כמות | דוגמאות |
|---|---:|---|
| בנייה וכלים | 178 | [`.mcp.json`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/.mcp.json) · [`package.json`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/package.json) |
| מימוש נוסף | 843 | [`packages/dev-env/bin.js`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/dev-env/bin.js) · [`packages/pds/jest.setup.ts`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/pds/jest.setup.ts) |
| שירותים וגישור | 392 | [`packages/api/src/agent.ts`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/api/src/agent.ts) · [`packages/bsky/src/bsync.ts`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/bsky/src/bsync.ts) |
| בדיקות | 542 | [`packages/pds/test.env`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/pds/test.env) · [`packages/ozone/test.env`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/ozone/test.env) |
| מודלים וחוזים | 167 | [`packages/api/src/types.ts`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/api/src/types.ts) · [`packages/lex/lex-schema/src/schema.ts`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/lex/lex-schema/src/schema.ts) |
| מסכים ותצוגה | 41 | [`packages/pds/src/app-view.ts`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/pds/src/app-view.ts) · [`packages/pds/src/bsky-app-view.ts`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/pds/src/bsky-app-view.ts) |
| מצב ובקרים | 34 | [`packages/pds/src/disk-blobstore.ts`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/pds/src/disk-blobstore.ts) · [`packages/repo/src/sync/provider.ts`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/repo/src/sync/provider.ts) |
| אחסון ונתונים | 183 | [`packages/pds/src/db/db.ts`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/pds/src/db/db.ts) · [`packages/pds/src/db/cast.ts`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/pds/src/db/cast.ts) |
| ניווט ופעולות | 57 | [`packages/pds/src/auth-routes.ts`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/pds/src/auth-routes.ts) · [`packages/pds/src/basic-routes.ts`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/pds/src/basic-routes.ts) |
| רכיבי ממשק | 105 | [`packages/pds/src/mailer/templates.ts`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/pds/src/mailer/templates.ts) · [`packages/oauth/oauth-provider-ui/src/style.css`](https://github.com/davidpovarsky/atproto/blob/24ad459e852bb9ef9232b58a20ddf4c4c0d7721e/packages/oauth/oauth-provider-ui/src/style.css) |

העץ משקף את גרסת המקור שלפני הוספת המדריך. הסיווג האוטומטי הוא כלי איתור. סימוני ההצהרות נלקחו מסריקה טקסטואלית של קובצי מפתח לפי מזהה Git. היקף הבדיקות במדריך הוא המלצה בלבד.
