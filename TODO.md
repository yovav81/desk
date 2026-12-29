# DESK — TODO

## Phase 0: Data source investigation — DONE (2026-07-08)
- [x] TASE securities list — automated download blocked by WAF; manual/DataHub path documented
- [x] yfinance TASE stocks (ILA/agorot pitfall confirmed)
- [x] TASE bonds via yfinance — ruled out; TASE JSON endpoints — ruled out (WAF/ToS)
- [x] TASE DataHub products + 2025 price list reviewed (free: Securities Basic; paid: EOD quotes)
- [x] US quotes via yfinance
- [x] News: Globes RSS + Google News RSS verified; Calcalist/Bizportal blocked; yfinance news OK
- [x] FMP stock-news — docs-only, paid tier, skipped
- [x] Email ingestion research — recommend Gmail IMAP + app password
- Findings: research/FINDINGS.md

## Phase 1: Schema + collectors foundation — DONE (2026-07-08)
- [x] Postgres-ready DB schema (SQLAlchemy Core, portable SQL) — desk/db.py
- [x] Securities CSV mapping + lookup — desk/securities.py, data/securities.csv
- [x] News collector (Google News RSS, per watchlisted security, union across
      users, dedup on news.url) — desk/collect_news.py — verified against
      live RSS (210 rows inserted, re-run produced 0 new)
- [x] Email collector (Gmail IMAP, dedup on emails.message_id, best-effort
      sec_id tagging, never deletes/moves mail) — desk/collect_email.py —
      structurally verified (clean no-op without creds); not yet run against
      a real inbox (no credentials created this phase)
- [x] GitHub Actions workflow (every 15 min, fails fast without DESK_DB_URL)
- [x] README.md, requirements.txt, .env.example
- Manual steps still needed (not done — no signups performed):
  - [ ] Create hosted Postgres (Supabase/Neon free tier) → set DESK_DB_URL secret
  - [ ] Create GitHub repo (`gh` CLI not installed here) + push + add secrets
  - [ ] Create dedicated Gmail inbox + enable 2FA + app password + forwarding
        rule → set GMAIL_USER / GMAIL_APP_PASSWORD secrets
  - [ ] Seed data/securities.csv for real (manual TASE browser export)

## Phase 2a: two-tier price collector — DONE (2026-07-13)
- [x] Schema: `quotes` (one upserted row per security) + `manual_prices`
      (UNIQUE sec_id+price_date); `securities.yahoo_symbol` override column
      with idempotent ALTER migration in init_db — desk/db.py
- [x] desk/collect_prices.py — auto tier (yfinance batch fetch, ILA→ILS ÷100,
      daily period anchors for MTD/QTD/YTD/12M, no-junk validation:
      no_data/stale statuses) + manual tier (returns from manual_prices
      entries, day_change NULL) — verified live: TEVA ~98 ILS, BGRA (recent
      IPO) NULL YTD/12M, re-run produced no duplicate rows
- [x] Manual price CLI: `python -m desk.manual_price <sec_id> <YYYY-MM-DD> <close>`
      (ON CONFLICT updates close) — verified incl. same-date re-entry
- [x] Seed: Sano 813014 + Bio-Dvash 1082346 (manual), Bagira 1242882 +
      Dan Hotels 822015 (yfinance) on owner's watchlist
- [x] collect.yml: prices step added after news/email

## Phase 2b: MAYA filings collector — DONE (2026-07-13)
- [x] Pre-check (research/MAYA_FINDINGS.md) + Actions harvest probe PASSed —
      MAYA runs in the cloud like the other collectors (probe now deleted)
- [x] Schema: `securities.maya_company_id` (idempotent ALTER) + `filings`
      table (UNIQUE(source, maya_id) dedup guard, published_at index) — desk/db.py
- [x] desk/maya_client.py — shared harvest (headless Chromium, he-IL, automation
      masked), gate-cleared check, requests.Session builder, doc-url helper
- [x] desk/maya_ids.py — 2-hop companyId resolution (number→name→autocomplete
      key; NOT the drop-3-digits shortcut) cached on securities; CLI
      `python -m desk.maya_ids`. Verified live: 629/813/2093/2547/822, re-run
      resolves 0
- [x] desk/collect_maya.py — one harvest/run → per-company POST feed → filings
      INSERT ON CONFLICT DO NOTHING. Fail-soft: gate-not-cleared or bad JSON
      exits 0, never crashes. Verified live: 100 filings inserted with
      mayafiles doc_urls, re-run inserted 0 (dedup)
- [x] collect.yml: Chromium install + maya step after prices; requirements.txt
      gains playwright

## Phase 2c-1: security onboarding engine (backend) — DONE (2026-07-13)
- [x] desk/onboarding.py — suggest() / resolve() / add_to_db(). Reuses SEC
      ticker map (US), MAYA search + 2-hop companyId (desk/maya_ids), and the
      yfinance NaN guard from collect_prices (junk .TA → manual, never a
      guessed price). Fail-soft everywhere; no-guess policy.
- [x] desk/onboard_cli.py — `python -m desk.onboard_cli {suggest|resolve}`
      (resolve --add to persist).
- [x] Validated live (research/ONBOARDING_VALIDATION.md): US clean
      (AAPL/MSFT/TEVA ADR), TASE clean (822015/1242882/629014 → yfinance),
      Sano 813014 + Bio-Dvash 1082346 → manual (NaN trap), garbage → NotFound,
      add_to_db idempotent (re-run unchanged).
## Phase 2c-1b: company name → primary stock — DONE (2026-07-13)
- [x] Closes the 2c-1 OPEN ISSUE. Investigation found
      `api/v1/companies/<id>/details.mainSecurityId` = MAYA's authoritative
      primary/ordinary share (verified 7 companies incl. Bio-Dvash cross-check
      and a no-stock company → null). See research/COMPANY_PRIMARY_FINDINGS.md.
- [x] desk/onboarding.py: `resolve_company_to_primary_stock(company_id)` (None
      for bond-only/no-stock — never guesses a series); `_maya_suggest` now
      turns company name hits into resolvable primary-stock suggestions, and
      surfaces no-stock companies as NOT-RESOLVABLE-BY-NAME.
- [x] Verified: suggest "בנק לאומי" → 604611; no-stock → clean message;
      Sano 813014 / Bagira 1242882 / AAPL unchanged (no regression).

## Phase 2c-1c: macro news + category tagging — DONE (2026-07-13)
- [x] Schema: `news.category` ('stock' | 'macro', default 'stock', idempotent
      ALTER; existing rows backfill to 'stock') — desk/db.py
- [x] desk/collect_macro.py — Globes RSS macro feeds (iID=2 home/economy,
      iID=585 capital markets; MACRO_FEEDS config) → news category='macro',
      sec_id NULL, url dedup, fail-soft. Verified live: 25 rows inserted,
      re-run 0 new.
- [x] Email macro rule (read-time, no schema change): sec_id NULL = macro,
      NOT NULL = stock. Documented in README.
- [x] Three-way panel filter (My stocks / Macro & reviews / All) proven
      expressible as queries; documented in README.
- [x] collect.yml: macro step after news.

## Phase 2c-2: React UI ("GOLD")
- [x] Step 1 — skeleton + Supabase auth (login only) — DONE (2026-07-13).
      Vite+React (JS) in web/; Supabase signInWithPassword; dark RTL Hebrew
      login matching design_reference; post-login placeholder (email +
      logout). No data yet. `cd web && npm run dev`. web/.env (gitignored)
      holds VITE_SUPABASE_URL + VITE_SUPABASE_ANON_KEY (public anon key).
- [x] Step 2 — live watchlist table (READ-only) — DONE (2026-07-14).
      web/src/useWatchlist.js reads securities+quotes via the Supabase JS
      client; web/src/Watchlist.jsx renders the desktop RTL table (נייר /
      מחיר / יומי / חודש / רבעון / שנה / 12ח׳), green/red returns, ידני tag +
      "—" daily for manual rows, ₪/$ currency, count + loading/empty/error
      states. Verified visually against representative data.
- [x] **TODO(auth-mapping)** — closed by 6b-1 (2026-07-15): users.auth_uid
      bridges auth.uid() ↔ users.id; per-user RLS live and verified.
- [x] **RLS note** — read policies applied to every UI-read table (2026-07-16).
- [x] Step 3 — unified news/email/filings panel — DONE (2026-07-14).
      Left panel: web/src/useNews.js fetches news+emails+filings once;
      web/src/News.jsx merges FOUR source types (web news, email, MAYA, SEC)
      into one time-sorted feed with source-type badges (outlet/מייל/מאיה/SEC)
      and three tabs — המניות שלי / מאקרו וסקירות / הכל (default הכל). Two-panel
      layout (watchlist right, news left). Verified rendering + filtering +
      tab switching against representative data.
- [x] **RLS for news/emails/filings** — read policies applied; feed populates
      live (2026-07-16).
- [x] Step 4a — GLOBAL onboarding resolver — DONE (2026-07-14). Yahoo-search
      resolve-assisted global equities (EQUITY-filtered, never auto-pick,
      collision-safe); Hebrew/number → MAYA, Latin → SEC+Yahoo merged. GBp
      (London pence) ÷100 handled in collect_prices alongside ILA agorot
      (normalize_currency). Verified live (research/ONBOARDING_GLOBAL_VALIDATION.md):
      SAP.DE/7203.T/NESN.SW/ASML.AS resolve with correct currency, HSBA.L
      GBp→GBP, collisions surface multiple, US/TASE/Hebrew unchanged.
- [x] Step 4b-1 — searchable tase_securities table — DONE (2026-07-14).
      Browserless MAYA (plain GET, no Playwright, no Origin) enumerates
      companies via autocomplete prefixes + watchlist coverage, resolves each
      company's primary stock via companies/<id>/details, upserts into
      `tase_securities` (security_number PK, Hebrew name, company_id, type,
      is_primary_stock). desk/collect_tase_list.py + daily
      .github/workflows/tase_list.yml. Verified: sample search
      name ILIKE '%טבע%' → Teva; re-run idempotent. See
      research/TASE_LIST_FINDINGS.md.
- [x] Step 4b-1b — widen coverage via companyId sweep — DONE (2026-07-14).
      Replaced prefix-autocomplete (capped 50/prefix) with a full companyId
      sweep (range ~100..2650) — COMPLETE primary-stock coverage: 557 TASE
      companies (up from 439). Resumable (skip company_ids fresh <20h),
      retry on transient errors, progress logging every 100. Store the full
      registered name (`longName`, e.g. "בנק לאומי לישראל בע\"מ") so "בנק"
      search now returns the major banks (was only 1). Daily workflow retained
      (sweep ~10 min).
- [x] Step 4b-2 — Edge Function for Yahoo (global) + SEC (US) live search
      (CORS proxy; browser can't call them directly) — DONE (2026-07-15).
      supabase/functions/search/index.ts (Deno/TS): thin proxy, NOT a port of
      the Python engine. Yahoo search EQUITY-filtered (browser UA) + SEC
      company_tickers.json fetched once and cached in module scope (24h TTL,
      in-flight dedupe — never per keystroke); upstream headers built from
      scratch (caller's Origin never forwarded); CORS allowlist =
      localhost/127.0.0.1 any port + *.vercel.app; JWT verification left ON
      (anon key required — not an open proxy). Israel deliberately excluded
      (tase_securities is queried directly by the UI); Hebrew queries return a
      note. Never auto-picks — always a candidate list.
      Verified locally under Deno against LIVE upstreams: SAP → SAP (US) +
      SAP.DE + SAP.TO (collisions preserved), AAPL/apple/nestle → NESN.SW,
      Hebrew → local-table note, empty q → 400, preflight + disallowed origin
      (ACAO null) correct, and fail-soft proven with a broken SEC URL (HTTP 200,
      Yahoo results + note).
      **Ranking is deliberately NOT a copy of onboarding.py's:** SEC matches are
      scored (exact ticker > query-starts-a-word-in-name > ticker prefix > loose
      substring) and the merge INTERLEAVES US/GLOBAL. Straight concatenation +
      substring matching let junk (CHESAPEAKE contains "sap") fill all 8 slots
      and drop SAP.DE entirely.
      - [x] Deployed + verified from the cloud (2026-07-15): q=SAP/AAPL return
            candidates, notes[] empty — the datacenter-IP question for
            Yahoo/SEC is answered (works).
      - [x] `*.vercel.app` covers the deployed app; narrowing to the exact URL
            is an open item (low).
- [x] Step 4b-3 — search + picker + add/remove in the UI — DONE (2026-07-15).
      web/src/useSearch.js routes by query: Hebrew or bare digits →
      `tase_securities` directly (ilike name / prefix-match security_number);
      Latin → the `search` Edge Function via supabase.functions.invoke (sends
      the anon key/JWT). Debounced 300ms with an out-of-order guard. NEVER
      auto-picks. web/src/SearchBox.jsx = input + dropdown picker (market badge
      ת"א/US/GLOBAL, loading/"לא נמצאו תוצאות"/error states, Edge notes[]
      surfaced). useWatchlist gains add()/remove(): optimistic UI, shallow
      insert into `securities` (ON CONFLICT DO NOTHING — never downgrades an
      enriched row) + `watchlist` upsert; remove deletes the watchlist row ONLY
      (security/news/filings are shared and survive). No quotes row renders as
      a gold "ממתין לנתונים" badge. Verified: build + oxlint clean, routeQuery
      unit-tested against the real module (13 cases).
      - [x] RLS SQL run; live search/add/remove verified in production
            (2026-07-16, bilingual search verified on the deployed site).
      - [x] **TASE adds now self-enrich** — closed by Phase 6 (2026-07-17):
            desk/collect_enrich.py resolves number→ticker via constructed ISIN
            in collect.yml before prices. (The old note's "run maya_ids +
            onboarding in cron" framing was stale — neither resolves a ticker;
            see research/TASE_ENRICHMENT_FINDINGS.md.)
- [x] Step 5a — persist daily price history (backend) — DONE (2026-07-15).
      Schema: `price_history` (sec_id FK + price_date composite PK, close;
      ix_price_history_sec_date on (sec_id, price_date desc)) — new table, so
      create_all(checkfirst=True) adds it with no ALTER. desk/db.py gains
      `upsert_many()` (executemany ON CONFLICT DO UPDATE — the bulk sibling of
      upsert(); ~250 rows/security/day would be ~250 round trips otherwise).
      collect_prices persists the last ~1 year (CHART_DAYS=365) of closes from
      the SAME ~400d frame it already pulls — **no extra yfinance calls** — on
      the daily anchor refresh only (the 12d intra-day runs would rewrite the
      same closes for nothing). Closes are NORMALIZED via the existing `scale`
      from normalize_currency(), so the stored value equals quotes.last_price
      exactly (one ÷100, never repeated). Manual tier mirrors manual_prices
      points as-is (scale 1.0, sparse, nothing interpolated). Retention
      RETENTION_DAYS=400 (~13mo), pruned each run; per-tier row counts logged.
      Verified live on throwaway SQLite: TEVA 223 closes @ 53.74–113.50 **ILS**
      (not agorot), HSBA.L 253 @ 9.18–14.90 **GBP** (not pence), AAPL 252 USD,
      Sano exactly its 2 entered points; latest history close == quotes.last_price
      for all three; prune removed a seeded 500-day-old row; re-run with anchors
      forced stale re-wrote 728 rows with **0 duplicates** and corrected TEVA
      95.15→95.03 (upsert, not insert).
      - [x] Run against the live DB; history populated (2026-07-15/16).
      - [x] `price_history` read policy applied (2026-07-16).
- [x] Step 5b — security detail page + chart — DONE (2026-07-15).
      Full-screen page (not a drawer) replacing the dashboard via plain state in
      App (`openSecId`; one page — no router). Clicking a watchlist row opens
      it; the × calls stopPropagation so remove never also navigates; "חזרה"
      returns. web/src/Detail.jsx = numbers (price+currency, daily, MTD/QTD/YTD/
      12M, same green/red/"—" rules) + chart + that security's feed.
      web/src/Chart.jsx = hand-rolled SVG line chart — **no charting dependency**
      (nothing to npm install); time runs left→right so the newest point is on
      the right (SVG coords aren't mirrored by RTL); gold accent line, since a
      chart is decorative and grn/red stay reserved for returns.
      web/src/usePriceHistory.js fetches the full stored series ONCE; the
      חודש/רבעון/שנה selector slices it client-side (never refetches).
      Honest empty states instead of misleading lines: manual tier →
      "מחיר ידני, נכון ל-<date>" + no chart/selector; <5 points → "אין מספיק
      היסטוריה"; a period slice with <2 points → "אין מספיק היסטוריה בתקופה זו".
      Feed reuses the extracted web/src/FeedItem.jsx (shared with News.jsx, so
      badges can't drift) via `useSecurityFeed(secId)` — filtered **server-side**
      by sec_id on all three tables, security tag omitted (redundant inside one
      security).
      Verified: build + oxlint clean; 25 assertions on period slicing, chart
      geometry (oldest→left/newest→right, min→bottom/max→top, flat series
      doesn't divide by zero, TEVA's real ILS range fits the viewBox), the
      point-count thresholds against 5a's real counts (AAPL 252 / TEVA 223 /
      Bagira 23 chart; 1-point and manual don't), and feed scoping.
      - [x] price_history + news/emails/filings read policies applied; chart
            and detail feed populate live (2026-07-16).
      - [x] Visually verified on the deployed site (2026-07-16).
- [x] Step 6b-1 — per-user auth + tight watchlist RLS — DONE (2026-07-15).
      Closes the TODO(auth-mapping) open since step 2 **and** the hole where any
      logged-in user could read/modify any watchlist.
      **Design: (a) `users.auth_uid`** (uuid, nullable, unique) bridging
      auth.uid() -> users.id — chosen over (b) "watchlist.user_id = auth uuid"
      because (a) is purely additive/idempotent, preserves the seeded rows and
      the FK, and keeps `desk/seed.py` + `init_db`'s DESK_DEFAULT_USER seeding
      working (both map by username -> integer id, which (b) would break along
      with a destructive Integer->UUID type change on a live FK'd table).
      Nullable = users rows without a login stay valid (seed/collectors);
      unique = one auth account can never map to two rows (NULLs stay distinct).
      desk/db.py: column + idempotent ALTER (UUID on PG, CHAR(32) on SQLite) +
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_users_auth_uid`.
      web/: `useWatchlist(authUser)` resolves the session user's users.id (and
      self-provisions a row on first login, keyed on auth_uid so tabs/re-logins
      never duplicate); the hardcoded 'owner' is gone. Effect deps are the
      primitive uid/email, not the session object (which Supabase replaces on
      every token refresh).
      **Collectors unaffected** — verified they join watchlist on sec_id and
      never reference user_id, so the union across all users is unchanged; they
      also connect as the table owner, which bypasses RLS.
      Verified on a throwaway SQLite built with the OLD schema + data: migration
      adds auth_uid and preserves the owner + 3 watchlist rows, init_db is
      idempotent (3x, no loss), multiple unlinked users allowed, duplicate
      auth_uid rejected, collector union spans all users and de-dupes overlaps,
      fresh create_all includes the column. Frontend build + oxlint clean.
      - [x] `sql/6b-1_per_user_auth_rls.sql` run; 'owner' linked (2026-07-15).
      - [x] `securities` INSERT stays open to authenticated **by design** —
            adding a security is a shared/global act; the watchlist row is the
            personal part, now locked.
      - [x] Browser-tested in production: owner's rows intact; **test2 sees an
            EMPTY watchlist** — per-user RLS verified (2026-07-16).
- [x] Step 6b-2 — Vercel deploy — DONE (2026-07-16). **LIVE at
      desk-henna.vercel.app.** No vercel.json (Root Directory `web` in the
      dashboard, Vite preset defaults); checklist web/DEPLOY.md. 6b-1 RLS ran
      first, env vars set before first build, Supabase Auth URLs configured,
      Vercel auto-deploys on push. Verified live: per-user RLS (test2 empty),
      bilingual search, add/remove, detail page.
      - [ ] Tighten ALLOWED_ORIGIN_RE from `*.vercel.app` to the exact app URL
            (low; see Open items).
- [x] Step 6c — UI polish: draggable divider, sticky name column, mobile
      layout — DONE (2026-07-17) as Phase 7 below.

## Phase 3: SEC filings collector — DONE (2026-07-15)
- [x] Investigation (research/SEC_COLLECTOR_FINDINGS.md): submissions endpoint,
      1000-filing recent block, UA rule measured (no descriptive UA → 403),
      accession number overflows INTEGER → own dedup column.
- [x] Schema sql/002: filings.accession_no VARCHAR(32) + UNIQUE(source,
      accession_no) (unique INDEX for idempotency), maya_id now nullable,
      securities.cik INTEGER. Rollback script included. db.py caught up.
- [x] desk/sec_ids.py — ticker→CIK backfill CLI (dry-run default, --commit;
      `cik_to_path()` = THE one zero-padding site). All 5 US securities have
      CIKs (AAPL/BAC/C/MSFT/SAP).
- [x] desk/collect_sec.py — submissions JSON per CIK, form allowlist
      (10-K/10-Q/8-K/DEF 14A/20-F/6-K + /A; unfiltered feed is ~59% Form 4
      noise; SAP is a foreign issuer → files 20-F/6-K), Hebrew titles
      ("דוח שנתי (10-K)" etc.), 90-day window, doc URLs to sec.gov Archives.
      Verified in production: 16 filings inserted, re-run 0 (dedup), Hebrew
      titles render in the live UI.
- [x] Wired into CI with SEC_USER_AGENT secret (now in filings.yml).

## Phase 4: timestamps + scheduling — DONE (2026-07-17)
- [x] **SEC timezone bug** — acceptanceDateTime is US Eastern mislabelled 'Z'
      (measured: same instant as the ATOM feed's -04:00). Fixed in code
      (zoneinfo America/New_York), backfilled via sql/003. VERIFIED: BAC 8-K =
      14:45Z = 10:45 NY market open. SEC half of sql/003 is CORRECT and stays.
- [x] **MAYA timezone saga — documented honestly:** publishDate is naive Israel
      local; the old code stored it 3h late. The CODE fix (Asia/Jerusalem) was
      correct, but the sql/003 MAYA backfill was WRONG (double-shifted / hit
      rows it shouldn't). RESOLUTION: deleted all maya rows and re-collected
      from source; now verified correct against the MAYA website. The
      applied_migrations guard remains for the SEC half. Full post-mortem:
      research/FRESHNESS_FINDINGS.md (three models of one field, kept on
      purpose).
- [x] **Scheduling saga:** GitHub `schedule` measured 74–180 min apart despite
      */15 and */5 crons; phase-shifted crons + a dedicated lightweight
      filings.yml (D2) did NOT fix it (documented best-effort/droppable; paying
      doesn't help). Repo made PUBLIC (full-history secret scan:
      research/PUBLIC_REPO_SECRET_SCAN.md, GO, zero credentials ever committed)
      → Actions minutes free.
- [x] **SOLUTION (Path A): Supabase pg_cron + pg_net + Vault** POST
      workflow_dispatch to GitHub. Jobs: desk-dispatch-filings ('*/5') and
      desk-dispatch-collect ('2,17,32,47'). Fine-grained PAT (Actions:write,
      desk repo only, 90-day expiry ~2026-10-14) in Vault as
      'gh_dispatch_token'. MEASURED: dispatch→run-start <1 min (3/3 incl.
      off-hours); end-to-end filing→dashboard ~7 min. The yml `schedule:`
      blocks remain as free lazy fallback (dedup absorbs overlaps).

## Phase 5: frontend freshness + labels — DONE (2026-07-16)
- [x] Feed tags show securities.name (fallback symbol||sec_id) — was the bare
      security number (App.jsx secLabels).
- [x] Auto-refresh: refetch on visibilitychange + 3-min interval, paused while
      the tab is hidden; one timer drives useWatchlist + useNews via
      refreshTick. No more manual F5.
- [x] "הפריט האחרון" header from max(published_at) across the feed — honest
      content freshness ("when the browser fetched" rejected as misleading).
      Deployed via Vercel auto-deploy. Findings:
      research/FRONTEND_FRESHNESS_FINDINGS.md.

## Phase 6: TASE ticker enrichment — DONE (2026-07-17)
- [x] Investigation (research/TASE_ENRICHMENT_FINDINGS.md): the blocker for
      UI-added TASE securities is yahoo_symbol; NO automated number→ticker
      path existed (seeded rows worked only because a human typed tickers into
      data/securities.csv; the old "maya_ids+onboarding in cron" TODO was stale).
- [x] Method discovered + validated: constructed ISIN ("IL"+zfill(9)+Luhn) →
      Yahoo search → **TLV exchange gate** → name logged. Bare number and
      <number>.TA fail 0/6; ISIN 6/6. Scale test n=50 random (seed 20260716):
      **92% match, ZERO wrong-company**; failures structural (foreign
      incorporation — Kenon; Yahoo gaps) and fail SAFE. Camtek proved the TLV
      gate (ISIN returned only its NASDAQ line).
- [x] **Overturned a Phase 0 "fact":** Sano = SANO1.TA and Bio Dvash = BHNY.TA
      exist on Yahoo with real prices — Phase 0 had probed GUESSED tickers
      (SANO.TA/BDVSH.TA). They keep manual prices until a deliberate migration
      (has_manual_prices() blocks the tier flip, loudly).
- [x] desk/collect_enrich.py (dry-run default, --commit in CI; MAX_PER_RUN=25;
      NaN guard before any manual→yfinance flip) wired into collect.yml BEFORE
      prices. Verified live: 8/8 resolved, 6 upgraded, 2 held manual;
      LUMI ₪71.42 / NXSN ₪231.20 / MAXO / DANH auto-priced with full history.

## Phase 7: layout + mobile — DONE (2026-07-17)
- [x] Draggable panel divider (desktop only) — SplitDivider in App.jsx:
      pointer-capture drag, RTL-safe ABSOLUTE math (width = rect.right −
      clientX — never movementX deltas), clamp 25–75%, keyboard accessible
      (role=separator, ArrowRight enlarges the watchlist). Position is
      session-state only, resets on reload — by design, no persistence.
- [x] Sticky security column — ONE shared x-scroll container wrapping
      header+rows (killed the header-bleed bug: headers floated over the news
      panel below ~622px); name cell sticky insetInlineStart:0 (= right in
      RTL), ✕ sticky at the opposite edge; edge shadows only while scrolled.
      Side fix: header labels now align exactly over their columns (a ~10px
      scrollbar-inset drift had existed since step 2).
- [x] Mobile — BUILT FROM SCRATCH (the "cards already built" claim in earlier
      docs was the design_reference MOCKUP, not code — third overturned
      documented claim this week): useIsMobile (matchMedia 760px), tab switcher
      רשימת מעקב/חדשות with display-toggle (panels stay mounted — no refetch on
      tab flip), SecurityCard per mockup intent (dashes for manual, ellipsis
      names, 40px ✕), SplitDivider rendered in the desktop tree only,
      viewport-fit=cover in index.html for notch safe-areas. Breakpoint
      crossing: state survives; one refetch per rotation (accepted).
      Verified live on desktop + phone.

## Phase 8: emails end-to-end + news hygiene — DONE (2026-07-17)
- [x] **Attribution ladder** (fixed the all-C bug: symbol 'C'
      substring-matched the 'c' in every ".com" sender — deterministic since C
      was onboarded). Ladder: secnum > whole-word symbol (len≥2 —
      single-letter symbols structurally excluded) > distinctive Hebrew/English
      name tokens (gershayim-normalized, noise list) > NULL = macro.
      Multi-match → NULL + warning. NULL-only re-attribution sweep each run;
      never rewrites a non-NULL sec_id. One-shot cleanup ran on the 8
      mis-tagged rows. Verified: "המניות שלי" filters emails correctly.
- [x] **Staleness gate** — STALE_DAYS=7 at ingest in collect_news (the Jan-05
      SAP archive case). First run measured: read=643 inserted=173
      **skipped_stale=470 — 73% of Google News RSS is archive noise**. Gate
      imported into collect_macro (assumption-measuring: skipped_stale=0
      proves Globes clean). Log vocabulary fixed in both:
      read=/inserted=(literal, via rowcount)/duplicate=/skipped_stale= — the
      misleading new= burned us twice (maya, news); killed in these files.
- [x] **Email bodies** — emails.body_text was ALREADY stored (full plain
      text); only the UI was missing.
- [x] **Attachments** — sql/004 (email_attachments + anon-read policy +
      storage.objects authenticated-read policy); PRIVATE bucket
      'email-attachments' (manual creation, 20MB limit); collector extracts +
      uploads via Storage REST (requests — no supabase-py dep); 14-day
      retention sweep (free-tier math: ~60MB/day fills 1GB in ~17 days); 20MB
      cap (oversize → metadata-only row). **ASCII-safe object keys**
      {email_id}/{sha1(name)[:16]}{.ext} — Hebrew keys got HTTP 400 in the
      first live run (supabase/storage#133); the original Hebrew filename
      lives in the metadata row. New secrets (names only):
      SUPABASE_SERVICE_ROLE_KEY (GitHub Actions ONLY — bypasses RLS, never in
      Vault/code) + SUPABASE_URL; wired into collect.yml env.
- [x] **Backfill CLI** desk/email_backfill.py (dry-run default, cap 50) — ran
      live: scanned=50 with_attachments=18 saved=22. Israeli analyst notes
      legitimately have no attachments (the review text IS the body).
- [x] **Viewing UI** — expand-in-place accordion in FeedItem.jsx (multi-open,
      per-row state, survives the 3-min refresh), lazy fetch on first expand
      (body + attachment metadata, flat queries — list query untouched), plain
      text pre-wrap dir=auto with inner scroll, attachment chips →
      createSignedUrl(path, 60) with the open-synchronously-then-navigate
      Safari popup-blocker dodge; oversize rows greyed with "קובץ גדול מדי —
      לא נשמר". Verified on desktop + phone.

## Phases 9–10: signup approval + admin — DONE (pre-2026-07-19, see git history)
- [x] Signup screen + three-way approval gate (login/pending/dashboard);
      Admin page (pending list, approve/email toggles, self-lockout guard);
      sql/005 (+rollback). research/SIGNUP_APPROVAL_FINDINGS.md.

## Phase 11: returns corruption — root cause + unit-jump guard — DONE (2026-07-19)
- [x] Root cause: Yahoo returned a MIXED-UNIT series (agorot for one segment,
      ILS for the rest — a single ~×100 step at 2026-05-18), inflating period
      returns computed across the jump (NXSN y12 17390.7%, ytd 11057.7%).
- [x] Guard `normalize_unit_jumps()` in collect_prices.py: consecutive-close
      ratio ≥50 or ≤0.02 → rescale the pre-jump segment; MULTIPLE jumps →
      returns skipped (quote fields still written) — never guessed.
- [x] Data repair: 8 corrupt price_history tail rows deleted (2 NXSN +
      6 DANH). Verified in prod: NXSN y12 74.9%, ytd 11.58%.
      Findings: research/RETURNS_CORRUPTION_FINDINGS.md.

## Phase 12: news sources by market + pipeline hardening — DONE (2026-07-19)
- [x] 12A — ynet_economy RSS replaces dead globes_markets (silent since
      2026-07-14) in collect_macro; per-feed summary line + "read=0 — FEED
      SILENT" warning (a dead feed must scream).
- [x] 12B — US → Finnhub company-news (secret FINNHUB_API_KEY; missing key →
      one warning + Google News fallback); TASE stays Google News.
- [x] 12C (+FIX, FIX2) — GLOBAL → GDELT: batched 6 names/call (timespan=3d,
      maxrecords=75), relevance guard (ALL name tokens len≥3 in title, else
      skipped_offtopic), 20s per-call timeout, 429 circuit breaker (3
      consecutive → skip remaining GLOBAL this run), hourly gate (active only
      when UTC minute<15 = the :02 dispatch run; GDELT_FORCE=1 override) —
      CI runner IPs are intermittently throttled, not permanently blocked.
      gdelt_macro world feed in collect_macro behind the same gate.
- [x] 12D — near-duplicate title suppression at write time: norm_tokens /
      is_similar (Jaccard≥0.75 AND ≥4 shared tokens), 72h window, per-sec_id
      groups + macro group, counter skipped_similar — 1,083 caught in the
      first full-scale run. (Closes old Open item 4, "news dedup upgrade".)
- [x] 12A-H/H2 — per-step timeout-minutes (news 15 after the scale test,
      macro/email 5, enrich/prices 10); enrich+prices run past a prior step
      failure (`if: success() || failure()` — not on cancel); ping stays
      success-only; IMAP4_SSL(timeout=60); PYTHONUNBUFFERED=1 at job level;
      EMAIL per-phase forensic log lines (connect/login/select/search/
      fetch i/n/storage upload). Documented gaps: DNS resolution precedes the
      socket timeout; the 60s timeout is per-read. The email hang is
      intermittent — forensics armed, the next hang pinpoints itself.
- Scale note: watchlists now at 162 securities; full collect green in ~10m
  (news 6m19s).

## Phase 13: watchlist UX — sort, search, manual order — DONE (2026-07-19)
- [x] 13 (+FIX) — column sorting, 7 columns incl. daily (numeric first-click
      desc, name asc via localeCompare('he'), NULLs last both directions,
      ▲/▼ indicator, keyboard accessible); live in-list search on name/symbol
      (✕ + Escape clear); mobile: same search + a compact sort select.
- [x] 13B — persistent per-user manual order: watchlist.position (sql/006 +
      sql/006b UPDATE grant+policy, both applied in prod) = the default order
      ("הסדר שלי"); header sorts overlay it in-memory; search composes with
      either; adds append at max+1; ONE debounced (~1.5s) batched upsert of
      changed positions; error → toast + revert to server state.
- [x] 13C — reorder mode v2: drag handle (pointer capture, direct-DOM
      transforms, auto-scroll near list edges, drop commits once) +
      send-to-top ⤒; ArrowUp/Down stepping on the focused handle preserved as
      the keyboard path. Verified desktop + mobile.

## Phase 15: security audit + hardening — DONE (2026-07-30)
- [x] Audit: CRITICAL 0, HIGH 2, MEDIUM 5, LOW 6 — all HIGH+MEDIUM technical
      items now CLOSED. research/SECURITY_AUDIT_FINDINGS.md.
- [x] 15B (sql/007) — blanket GRANTs revoked: `anon` has ZERO table
      privileges; `authenticated` keeps SELECT everywhere (RLS filters) + only
      the writes the app needs (watchlist ins/upd/del, securities ins, users
      ins, profiles upd). ALTER DEFAULT PRIVILEGES fixed so new tables aren't
      born open. Applied in prod.
- [x] 15A — requirements.txt fully pinned: 30 exact `==` pins (7 direct + 23
      transitive) from a real pip freeze; `requests` added as an explicit
      direct dep. Hash pinning deferred (see Open items).
- [x] 15C — `safeUrl()` in FeedItem.jsx: feed links + attachment navigation
      must match `^https?://` or render as plain text (blocks javascript:/data:
      from a poisoned feed). Defense-in-depth — all current sources emit http(s).
- [x] 15D — `permissions: contents: read` on collect/filings/tase_list, and
      every action SHA-pinned (checkout 11d5960 v4.4.0, setup-python a26af69
      v5.6.0, cache 0057852 v4.3.0) — mutable tags in jobs holding
      SUPABASE_SERVICE_ROLE_KEY.
- [x] 15E (sql/008) — EXECUTE revoked from anon+authenticated on all five
      SECURITY DEFINER functions (each confirmed prosecdef=true → RLS
      unaffected).

## Phase 16: email attribution + asset_type + macro routing — DONE (2026-07-30)
- [x] 16B — `linkifyText` makes http(s) URLs inside plain-text email bodies
      clickable via safeUrl. Still no HTML rendering.
- [x] 16C — securities.asset_type populated from yfinance quoteType
      (collect_enrich second pass, `fast_info.quote_type`): etf 50, stock 173,
      fund 1. Idempotent via `asset_type_checked_at` (sql/009) — stamped on
      every completed check, selection is `checked_at IS NULL`, so the set
      drains instead of re-fetching every equity forever.
- [x] 16D/16F — Bloomberg `bbg` tier: BBG_SUFFIX maps venue codes to our
      symbols (US/UN/UW/UQ/UR/UA/UP → bare, FP .PA, TT .TW, SW .SW, JT/JP .T,
      KP .KS, GY .DE, LN .L, IM .MI, SM .MC, NA .AS, BB .BR, SS .ST, HK .HK,
      AU .AX, CN .TO, SJ .JO). Mapped+tracked → attribute; mapped+untracked →
      SKIP (skipped_untracked_stock); UNMAPPED → keep NULL + WARNING +
      bbg_unmapped_code (never guess a bare ticker — AAPL CN is a foreign twin).
- [x] 16E — macro tab = items with no sec_id PLUS items attributed to an
      ETF/fund; stock-attributed items excluded. asset_type from a
      session-level securities fetch in App.jsx (the watchlist alone has no
      ETFs); unresolvable sec_id counts as NOT macro.
- [x] 16G — Bloomberg `bbgname` tier: "<COMPANY NAME>: <action>" normalized
      (uppercase, punctuation stripped, corporate suffixes dropped); ≥8
      significant chars → prefix match either direction (Bloomberg truncates to
      ~28 chars), <8 → exact equality (APPLE/VISA attributable, APPLEBEES can't
      claim APPLE). All-caps + multi-word required, else "Morning Brief:" and
      "AAPL: earnings" would be swallowed. No match → skip.
- [x] Data cleanup: ~4,560 Bloomberg per-stock emails deleted in two passes
      (BEst/Equity/Halt patterns, then "<COMPANY>: Files/Target Px" excluding
      DASSAULT/JAPAN EXCHANGE/CAMTEK/TAIWAN SEMI). 553 NULL rows left for the
      sweep.

## Phase 17: frontend — refresh, PWA, favicon — DONE (2026-07-30)
- [x] 17A — manual refresh button + "עודכן: לפני X" on the news feed (reuses
      the existing load(); auto-refresh timer untouched).
- [x] 17B — PWA, installable on phone home screens + desktop:
      manifest.webmanifest, GOLD/news icon (icon.svg master + 192/512/
      512-maskable/apple-touch PNGs rasterized with the already-installed
      Playwright — no new dependency), shell-only service worker (cache-first
      for hashed assets, NETWORK-ONLY for everything else — Supabase
      auth/REST/storage never cached; navigations network-first so a deploy
      can't serve a stale shell), production-only registration.
- [x] 17C — GOLD favicon replaces the Vite mark.

## Phase 18: macro feeds + counter correctness — DONE (2026-07-30)
- [x] 18 (+FIX) — two Google News SEARCH feeds in collect_macro:
      google_world_macro (en-US: central banks / rates / inflation / global
      economy) and google_il_macro (he-IL, site:calcalist.co.il OR
      site:themarker.com + finance-specific terms; broad terms leaked Calcalist
      sports — measured, then tightened: probe 10/10 on-topic, 5/5 outlet
      split). BUSINESS topic channel deliberately not used (single-company
      dominated). gdelt_macro stays a bonus behind its hourly gate.
- [x] 18-FIX2/FIX3 — **counter correctness, a house-rule violation.**
      `inserted=` was derived from items that PASSED THE GATES, not rows
      written; ON CONFLICT DO NOTHING swallowed them and `duplicate=` was
      always 0. MEASURED 2026-07-30: two macro runs logged inserted=31 while
      the DB gained zero rows — and a code comment had ASSERTED rowcount was
      reliable. Both collect_macro.py and collect_news.py now derive inserted
      from `.returning(id)` + `first() is not None`, with
      `duplicate = attempted - inserted`. Prod confirms: inserted 50 → 4,
      duplicate 0 → 50. Historical per-security inserted= numbers are inflated.

## Phase 19: attribution precision + sweep starvation — DONE (2026-07-30)
- [x] 19 — WORD_LIKE_SYMBOLS blocklist (26 tickers that are common English
      words: IT NOW COST MA TW FIX FAST GE BA V C ICE …) never match from body
      prose (measured: a Google Alert about הפניקס was attributed to ICE).
      ALL symbol-tier matches now also require the symbol in the SUBJECT or the
      first 500 body chars. Logs SYMBOL_BLOCKED. Closes old Open item 10.
- [x] 19-FIX — null-sweep starvation: it selected `sec_id IS NULL ORDER BY id
      DESC LIMIT 200`, so failed rows re-entered the same top-200 window every
      run and older mail was never reached (1,273 NULL rows, top 200 only).
      Fixed with `emails.sweep_checked_at` (sql/010 + rollback): predicate is
      now `sec_id IS NULL AND sweep_checked_at IS NULL` and EVERY examined row
      is marked. Log gains `sweep_remaining=N`. Re-sweep after a new tier:
      `update emails set sweep_checked_at = null where sec_id is null`
      (SWEEP_RESET_HINT — never auto-run).

## Phase 20: docs sync — DONE (2026-07-30)
- [x] 20 — CLAUDE.md + TODO.md brought up to Phase 19 (security, attribution,
      macro, PWA). Docs-only; no code touched.

## Phase 21: Bloomberg-shaped mail is never macro — DONE (2026-08-05)
- [x] 21 — **classification no longer depends on attribution.** A Bloomberg
      per-stock subject is about ONE security BY DEFINITION; whether we
      resolved which one says nothing about whether the mail is macro. It
      isn't. New column `emails.is_single_stock` (boolean not null default
      false; sql/011 + rollback), set TRUE by `is_single_stock_subject()` for
      EITHER Bloomberg shape (ticker+country-code, or `<COMPANY NAME>:
      <action>`) in BOTH the insert path and the null-sweep. News.jsx macro
      predicate is now `sec_id != null ? isBasket(sec_id) : type==='web' ?
      category==='macro' : type==='email' && !is_single_stock` — the flag is
      read ONLY on the `sec_id == null` branch, so ETF/fund-attributed items
      are unaffected. Fixes 417 unattributed per-stock alerts (9 unmapped
      codes) cluttering macro.
- [x] 21 — `BBG_SUFFIX` + 9 codes measured in prod: DC `.CO` (Copenhagen),
      KS `.SR` (Saudi), UF `''` and PL `''` (US venues), IT `.MI` (Milan MTA —
      IM maps there too), GA `.AT` (Athens), LI `.L` (LSE Intl), SP `.SA`
      (São Paulo), MV `.MC` (Madrid).
- [x] 21 — data: 826 existing NULL emails flagged by a one-off UPDATE;
      verification query returned **0 unflagged Bloomberg rows**.
- [x] 21 — **the select was the bug.** `is_single_stock` was initially MISSING
      from the `emails` `.select()` in useNews.js, so it arrived `undefined`
      client-side and every flagged item went straight back into macro. New
      lesson recorded: a column is not live until the client select has it.
- [x] 21-FIX — two pattern defects found only in prod:
      (1) the company-subject regex anchored on `[A-Z]`, so digit-leading names
      (`3I GROUP PLC: Files …`, `3M CO: Files 4`) never matched the shape and
      kept showing in macro — anchor is `[A-Z0-9]` now;
      (2) forward prefixes were read as company names —
      `FW: KBW Europe Financials Fix Wednesday August 5th` was flagged
      is_single_stock=TRUE and VANISHED from macro, though it is a forwarded
      market-indices review Yovav wants. FW/FWD/RE/AW/TR/SV/VS/ENC are now
      stripped BEFORE the pattern test (so `FW: SONY GROUP CORP: Files 4` still
      classifies) and the captured name is re-checked against that list as a
      second defence. Older copies of that KBW mail had ALSO been mis-attributed
      to FIX (Comfort Systems) via the symbol tier — Phase 19's
      WORD_LIKE_SYMBOLS blocks it (`SYMBOL_BLOCKED sym=FIX` seen in the log).
- [x] 21-FIX — data repair: forwarded reviews released (is_single_stock=false,
      sec_id + matched_by cleared, guarded so `FW: <COMPANY>: …` was NOT
      released); digit-leading company subjects flagged.

## Phases 23–27 — DONE (2026-08-09 … 2026-10-18)
- [x] SMTP (no phase number, config only) — custom Gmail SMTP for Supabase Auth (config only)
- [x] 23 — password reset flow (`c5b5915`)
- [x] 25 + 25-FIX — PWA install banner, manual-instructions state (`c8952b6`, `bc7adcb`)
- [x] 26 — blank users row from empty DESK_DEFAULT_USER (`b41c6e4`)
- [x] 27 + 27-FIX — email backlog: recent-first, old Bloomberg skipped, Hebrew charset fallback (`64b58b9`)
      Still to confirm in prod logs: `EMAIL old-bloomberg-skipped`, no 5-min timeout.
- [x] 2026-10-18 — dispatch token incident: Vault `gh_dispatch_token` updated, 204 verified.

## Phase 28: Bank of Israel releases in macro — DONE (2026-10-20)
- [x] `desk/collect_gov.py` + filings.yml step (headless Chromium; Radware)
- [x] Verified in prod: read=13 inserted/duplicate/skipped_stale accounted for
- [ ] CBS (הלמ"ס) releases — blocked from runners (F5); open decision, see CLAUDE.md

## Before public launch (security, not blocking the invite-only group)
- [ ] **15F — password reset flow** (Supabase Site/Redirect URLs must be set,
      or link emails point at the localhost:3000 default).
- [ ] **15G — Edge Function `is_approved` check** — the search proxy verifies
      JWT but not approval.
- [ ] **Signup hardening** — min password length 8+, CAPTCHA, verify the prod
      rate limits.
- [ ] Requirements hash pinning (deferred from 15A).

## Open items (priority order)
1. [x] **Healthchecks.io dead-man monitor** — collect.yml pings
       HC_PING_COLLECT as its success-only LAST step (silence = alarm).
       (Verify the filings lane has its own ping if not yet wired — not
       confirmed from this session.)
2. [ ] **Sano/Bio Dvash deliberate migration to yfinance** — after eyeballing
       SANO1.TA/BHNY.TA series vs the hand-entered points (collect_enrich
       stored the symbols, left the tier manual on purpose).
3. [ ] **Strip `[cid:...]` inline-image residue** lines from body_text at
       collect time (cosmetic, cheap).
4. [x] DESK news dedup upgrade: URL-unique → title-similarity — DONE by
       Phase 12D (2026-07-19).
5. [ ] **collector_runs table** — true pipeline freshness ("collectors last
       ran"), deferred from Phase 5; today's header shows newest-item time only.
6. [ ] Node.js 20 deprecation warnings in workflow actions (cosmetic, low).
7. [ ] CORS narrowing: ALLOWED_ORIGIN_RE `*.vercel.app` → the exact app URL
       (low; public-data proxy, JWT on).
8. [x] **PAT rotation** — DONE 2026-10-18 (late: Vault was stale for ~2 weeks,
       see CLAUDE.md Phases 23–27). `desk-dispatch` now has no expiry; any
       future regenerate must update Vault `gh_dispatch_token` immediately.
9. [ ] **fetched_at semantics investigation** — overwritten-per-run vs
       ON-CONFLICT-preserved is UNKNOWN (evidence destroyed by the maya
       re-collect); nothing may be built on it until resolved (lesson 3d).
10. [x] **Email-attribution blocklist for word-symbols** — DONE by Phase 19
        (2026-07-30): WORD_LIKE_SYMBOLS + the subject/first-500-chars position
        rule.
11. [ ] **News retention policy** — decide 60–90d and prune; at 162
        securities the news table grows unboundedly.
12. [ ] **GDELT decision gate** — if source='gdelt' still ~0 rows after 2-3
        days of the hourly gate -> plan C for GLOBAL news: Google News
        fallback on circuit-open, or Marketaux (100 req/day tier). Check via:
        `select count(*) from news where source='gdelt';`
13. [ ] **16H — `name_en` column for Latin-less TASE names** (born 2026-07-30):
        16 TASE securities (Camtek, Nova, Phoenix …) have Hebrew-only names, so
        Bloomberg's English "<COMPANY>: Files" mail can NEVER match them via the
        bbgname tier. Populate from yfinance longName the same way asset_type
        was (marker column, capped per run). Count with:
        `select count(*) from securities where market='TASE' and name !~ '[A-Za-z]';`
14. [ ] **Dior-class relevance noise in per-ticker Google News** (born
        2026-07-30) — a fashion article attributed to CDI.PA. The per-security
        feed has no relevance guard equivalent to GDELT's token check.
15. [ ] **Macro step runtime** (born 2026-07-30) — ~1m22s with four feeds (was
        ~9s with two) against `timeout-minutes: 5`. Revisit before adding a
        fifth feed.
16. [ ] **Healthchecks: alert on every DOWN** and consider a daily guard that
        fails if `net._http_response` has non-204 rows in the last hour.
17. [x] **Dependabot vulnerabilities** — fixed 2026-11-12 (`5f97b87`).
18. [ ] **Version `sql/005_*`** migration files (still untracked).
19. [ ] **Phase 29 follow-ups** (born 2026-12-26):
    - [x] `EQ_DATA_TOKEN` saved and EQ synced 2026-12-29 (21/21 placed, 11 new
      securities); the owner's watchlist replaced in the same run
      (`added=14 removed=17 backed_up=83`).
    - **Push: a lost device is silent.** The only subscription got a 410 on
      2026-12-27 08:17 UTC and 74 items went to nobody for two days. Wanted: a
      visible signal when a list has items and no admin device (a warning
      annotation is not enough — nobody reads it), and a
      `pushsubscriptionchange` handler in `sw.js`.
    - [x] **Feed statement timeouts** (2026-12-29) — every feed query was a
      full scan; fixed by `sql/015_feed_indexes.sql`, measured before/after
      with `feed_probe.yml` (14 queries: 518 ms; four of them were 9,689 ms).
      Still open from that incident:
      - other users' feeds were NOT measured (the probe runs the admin's
        scopes). A dense personal watchlist still sorts all its rows; if one is
        slow, add `(date desc nulls last)` indexes so the planner can stop at
        500, and extend the probe with the largest non-admin watchlist.
      - one failed scope blanks the whole feed (`useNews` shows the first
        error) — render what arrived and say what did not.
      - `emails` has no retention: 95k rows / 113 MB and growing (mostly
        Bloomberg alerts), on a 500 MB plan.
      - the database is slow: a fully cached 73 MB scan took 1.5–5 s.
    - **Filings lane is saturated.** MAYA step 326–400 s after EQ joined
      (229–308 s earlier the same afternoon; 83–123 s before the lists), so a
      run takes 7–8 min against a 5-min dispatch and runs queue behind each
      other (`cancel-in-progress: false`). Option: poll list-only issuers every
      other run.
    - Refine `NAME_TOKEN_BLOCKLIST` from real mail:
      `python -m desk.attribution_dryrun` on a machine with `.env` (LOCAL ONLY).
    - Measure after go-live: news step (baseline 190–312 s of 900), MAYA step
      (baseline 83–123 s), and a week of items per list per day/hour.
    - News search name for issuers: registered names may return little on
      Google News — check per-security counts after a week.
    - Step C (META chat): a dashboard row that reads `list_members` and turns
      red on `unresolved`; register MAYA as a known overlap CORP ↔ DESK.
- Carried over:
  - [ ] Decide bond price source (DataHub paid EOD vs manual tier) — manual
        tier now exists as a stopgap for unpriced securities
  - [ ] TASE DataHub signup — no longer needed for equity tickers (ISIN
        enrichment covers them); still the authoritative fallback and the only
        candidate source for bonds

## Decided against (recorded so it isn't re-proposed)
- **HTML email rendering (tables/images)** — 2026-07-17. Cost: raw HTML
  storage, a sanitizer dependency/XSS surface, cid-image hosting, and no
  reliable logo-vs-chart filter. Benefit: formatting only — the numbers
  survive plain-text flattening, and the critical tables ship in the attached
  PDFs anyway. Safe boring v1 beats rich risky v2.
