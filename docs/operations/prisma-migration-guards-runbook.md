# Prisma migration 防護 runbook

適用：F-026（B02-03、B04-08）、F-063（B04-09）、B04-04；§7 為 F-062（B04-07）、F-066（B04-12）、F-068（B04-15）。最後更新：2026-11-03。

## 1. 所有 public 表啟用 RLS（`20261020090000_enable_rls_all_tables`）

- 對 `public` 中 `relkind in ('r','p')` 且尚未啟用的表（含 `_prisma_migrations`）執行 `ENABLE ROW LEVEL SECURITY`。不建立 policy，不使用 `FORCE`。Prisma 以 table owner 連線，不受影響；Supabase Data API 角色（`anon`、`authenticated`）在沒有 policy 時一律拒絕，加上沒有 grant，形成兩道防線。
- 預設權限沿用 `20260724150000_harden_supabase_data_api`，本 migration 不重做。
- 目標 schema 是 `current_schema()`，也就是 Prisma 實際 migrate 的 schema（`DIRECT_URL` 的 `?schema=`）。Supabase 上是 `public`，CI 併發測試的 disposable 庫是 `wp17_ci`／`wp18_ci`。該 schema 內沒有 `Vendor` 表時（不用 `_prisma_migrations` 判斷，因為 Prisma 的 shadow 庫重放 migration 時沒有這張表），migration 會直接 `RAISE EXCEPTION`，不會動到其他 schema。兩個 db test 也以連線的 `current_schema()` 為準，所以 `test:db:concurrency` 在 `wp18_ci` 重跑時同樣成立。
- 可重跑：只處理 `relrowsecurity = false` 的表；全部已啟用時不做任何事。

### 1.1 前置條件：migration 角色必須擁有表的 owner 權限

`ENABLE ROW LEVEL SECURITY` 需要 table owner 的權限，`BYPASSRLS` 不夠。執行 `prisma migrate deploy` 的角色（`DIRECT_URL` 的使用者）必須是每張「尚未啟用 RLS」表的 owner，或是會繼承（INHERIT）該 owner 權限的成員。

- migration 會在改動任何表之前先檢查：只要有一張待處理的表不符合 `pg_has_role(current_user, owner, 'USAGE')`，就 `RAISE EXCEPTION`，一次列出所有不符的表名與 owner。這種情況下不會改動任何表。
  - 這裡用 `USAGE`，不用 `MEMBER`。`USAGE` 才代表「實際擁有 owner 的權限」：以 `WITH INHERIT FALSE` 授予的成員，`MEMBER` 為 true 但 `USAGE` 為 false，`ALTER TABLE` 仍然會失敗。凡是 `USAGE` 為 true 的角色，`MEMBER` 一定也為 true。
- staging 現況（2026-10-20 主對話唯讀查證）：public 表 97 張 owner 為 `postgres`、52 張 owner 為 `prisma`。`pg_has_role('postgres','prisma','MEMBER')` 為 true，反向為 false。prisma-owned 的表都已開 RLS，所以以 `postgres` 執行可以成功。
- 部署前，以 **migration 角色**（staging 與 production 各執行一次，唯讀）確認以下查詢回傳 0 列：

  ```sql
  select t.tablename, t.tableowner,
         pg_has_role(current_user, t.tableowner, 'MEMBER') as is_member,
         pg_has_role(current_user, t.tableowner, 'USAGE')  as has_owner_privileges
  from pg_tables t
  where t.schemaname = 'public'
    and not t.rowsecurity
    and not pg_has_role(current_user, t.tableowner, 'USAGE');
  ```

  如果有列：改用那些表的 owner 執行 migration，或先由 owner 把 owner 權限授予 migration 角色。不要在 migration 裡改 owner。
- 應用程式的連線角色也要是所有 public 表的 owner，或具備 `BYPASSRLS`。否則啟用 RLS 後，該角色讀不到資料（沒有 policy 時一律拒絕）。以應用程式角色執行以下查詢，預期 0 列；如果有列，再確認 `select rolbypassrls from pg_roles where rolname = current_user`：

  ```sql
  select tablename, tableowner from pg_tables
  where schemaname = 'public' and not pg_has_role(current_user, tableowner, 'USAGE');
  ```

- `_prisma_migrations` 也會開 RLS。目前 migration 角色是 owner，或具備 `BYPASSRLS`，所以沒有影響。日後如果改用既不是 owner、也沒有 `BYPASSRLS` 的 migration 角色，`migrate` 會讀不到 migration 紀錄，必須先處理。

### 1.2 鎖與部署時段

- `ENABLE ROW LEVEL SECURITY` 只改 catalog，不重寫表、不掃表，但每張表都要取得 ACCESS EXCLUSIVE 鎖，**而且這些鎖會一路持有到 migration commit**。migration 在等第 N 張表時，其他連線對前 N−1 張已鎖的表（依字母序，例如 `AffiliateCommission`、`CommerceOrder`）的讀寫都要排隊。如果 app 交易已持有後面某張表的鎖，又來要前面那張表，就可能 deadlock，被 `deadlock_timeout` 中止的可能是 app 交易。
- migration 設定交易層級的 `lock_timeout = 2s`。這限制了每張表的等待時間，也限制了其他請求的最長排隊時間；整體可能排隊的時間大約等於「待處理表數 × 每張表的取鎖時間」。staging 約有 70 張表要處理。
- **請在低流量時段部署**，部署前先用 `pg_stat_activity` 確認沒有長交易。
- 取不到鎖、owner 檢查失敗或任何錯誤時，整個 migration 回滾，不會改動任何表。但 `_prisma_migrations` 會留下 failed 紀錄，之後所有 deploy 都會被擋住，直到處理完畢：
  1. 排除原因（等長交易結束，或依 1.1 修正執行角色）。
  2. `npx prisma migrate resolve --rolled-back 20261020090000_enable_rls_all_tables`
  3. `npx prisma migrate deploy`
- 部署後確認：`select count(*) from pg_tables where schemaname = 'public' and not rowsecurity;` 應為 0。

### 1.3 CI 守門

- `src/lib/rls-catalog.db.test.ts` 在 `npm run test:coverage` 的 disposable PostgreSQL 執行。`scripts/run-combined-coverage.mjs` 會在 **migrate 之前**建立 `anon`、`authenticated`、`service_role`（NOLOGIN），並模擬 Supabase 的 `ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON TABLES/SEQUENCES/FUNCTIONS TO anon, authenticated, service_role`。因此 `20260724150000` 的收回、後續 migration 中「角色存在才執行」的語句，都會和在 Supabase 上一樣真正執行。測試會斷言以下四點：
  - 每張 public 表都已啟用 RLS。
  - `anon`、`authenticated`、PUBLIC 沒有任何表權限。
  - 沒有 policy 開放給這三者。
  - 新建的表不會透過預設權限交給這兩個角色。
- 在沒有上述 fixture 的本機庫跑這個測試時，測試會自行建立 NOLOGIN 角色作為 fallback。這種情況下只能證明 RLS 與 PUBLIC 兩部分。
- 注意：role 是 cluster 層級的物件。在 loopback cluster 跑過一次後，`anon`、`authenticated`、`service_role` 會留在該 cluster 的所有資料庫。這些角色不能登入，也不擁有任何物件。

## 2. Migration 名稱單調性（`scripts/migration-order-check.mjs`）

- CI 的 `Migration name order` 步驟排在 `migrate deploy` 前面。
- `prisma/migrations/` 下的**每個目錄**都會檢查，不會因為名稱格式不符就略過。Prisma 會套用任何含 `migration.sql` 的目錄，所以以下這類名稱都會直接判定失敗並列出：camelCase（`20261001000000_AddFoo`）、含連字號、時間戳不是 14 位數。
- PR 新增的目錄必須符合 `<YYYYMMDDHHMMSS>_<lowercase_snake_case>`，而且要排在 base branch 最新的 migration 之後。PR 事件與一般 push 以 `origin/master` 為 base；push 到 master 時以 `HEAD^1`（squash merge 的 parent）為 base，事後也能偵測繞過保護的亂序合併。
- merge base 上已有的 migration 不能刪除、改名或修改內容。內容檢查用 `git diff <merge-base> -- prisma/migrations`，涵蓋已 commit 與尚未 commit 的修改。修改已套用的 migration 會讓已套用的環境與全新環境的 schema 悄悄分歧，`migrate deploy` 本身不會擋。
- 失敗時：
  - 名稱落後：rebase 到最新的 master，把**本 PR 新增、而且尚未套用到任何共用環境（staging 等）**的 migration 目錄改成更晚的時間戳，同步更新 `PRISMA_INVARIANTS.md` 裡的名稱，然後重跑。
  - 如果該 migration 已經套用到共用環境，**不可以改名**：改名後，共用環境會留下舊名的 applied 紀錄，新名又會再套用一次，非冪等的 DDL 會失敗。這種情況要保留原 migration，把需要的變更寫成新的 forward migration。
  - 修改既有 migration：還原修改，改成新增 forward migration。
- 本機：`node scripts/migration-order-check.mjs`（可用 `MIGRATION_ORDER_BASE_REF` 指定其他 base ref，例如 `HEAD^1`）。

## 3. Schema drift（`scripts/prisma-drift-check.mjs`）

- CI 的 `Prisma schema drift against migrations` 步驟會建立專用的 `celebratedeal_shadow_ci` 庫，然後執行：

  ```bash
  npx prisma migrate diff --from-migrations prisma/migrations \
    --to-schema-datamodel prisma/schema.prisma \
    --shadow-database-url <loopback>/celebratedeal_shadow_ci --script
  ```

  輸出的每一句都必須列在 `scripts/prisma-drift-allowlist.json`。不在清單上的句子，代表出現新的 drift，檢查失敗。清單上的句子如果消失了，檢查也會失敗：可能是 schema 已經修正，也可能是某個 migration 刪掉了該物件。屬於 trgm GIN 與 FK 類別的條目消失時，錯誤訊息會明示「這是租戶／業務不變式，不要刪條目，請修 migration」。
- 這份輸出就是 `prisma migrate dev` 下一次會產生的 SQL，其中包含 `DROP INDEX`（trgm GIN）、`DROP CONSTRAINT`（租戶複合 FK）。**禁止把 `migrate dev` 的輸出直接提交成 migration**；新 migration 一律手寫，或逐句人工檢查。
- 本機（shadow 只接受 loopback 上的 `celebratedeal_shadow_ci` 或 `celebratedeal_e2e`，Prisma 會清空它）：

  ```bash
  PRISMA_DRIFT_SHADOW_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5433/celebratedeal_e2e?schema=public \
    node scripts/prisma-drift-check.mjs                 # 比對 allowlist
  PRISMA_DRIFT_SHADOW_DATABASE_URL=... node scripts/prisma-drift-check.mjs --print-statements   # 列出目前所有 drift
  ```

- 2026-10-20 基準共 100 句：trgm GIN 3、schema 未宣告的一般索引 3、schema 未宣告的 FK 11、FK 形狀不符 3、欄位 default 1、FK 名稱不符 54、索引名稱不符 25（大多是 PostgreSQL 63 bytes 截斷）。逐步把一般索引與名稱補進 schema（`@@index(..., map: "原名")`、relation `map:`）之後，同步刪掉對應的 allowlist 條目。

### 3.1 drift check 的盲區

Prisma 6 的 `migrate diff` **不比對**以下物件，這些物件被刪除或改寫時，drift check 不會發現：

- partial index：5 個 partial unique（`ConsultationBooking_active_slot_key`、`LiveQuestion_one_spotlight_per_live_key`、`PostPurchaseCredit_vendorId_sourceOrderId_active_key`、`SettlementAdjustmentRequest_one_pending_per_settlement`、`TeamMembershipRelationship_one_active_upline`）。這 5 個連同 3 個 trgm GIN，改由 `src/lib/prisma-unmanaged-indexes.db.test.ts` 比對完整的 `pg_get_indexdef`。
- CHECK constraint，包含帳務與金額相關的 CHECK（B04-07）。
- trigger、function、RLS 狀態、policy、grant（RLS 與 grant 由 `rls-catalog.db.test.ts` 把關）。
- FK 只以名稱比對：同名重建但欄位不同（例如拿掉 `vendorId`）時，diff 仍輸出同一句 DROP，check 會通過。

## 4. 部署前檢查：重複訂單號（`20261021110100_payment_order_number_unique`，F-050）

這條 migration 先檢查 `PaymentTransaction` 是否有重複的 `(providerName, orderNumber)`，有就 `RAISE EXCEPTION` 中止，接著才建 `PaymentTransaction_providerName_orderNumber_key`。如果目標資料庫真的有重複（舊產生器是秒級時間戳加 `Math.random` 6 碼），`migrate deploy` 會停在 failed（P3009），後面的 `20261021110200`、`20261021110300`、`20261021110400` 也一起被擋住。所以部署前必須先用唯讀方式確認。

**步驟**

1. 用唯讀連線（或唯讀交易 `BEGIN READ ONLY; … ROLLBACK;`）在目標資料庫執行下面的查詢。查詢只回傳數量，不輸出訂單號或租戶。

   ```sql
   SELECT count(*) AS duplicate_groups, coalesce(sum(group_rows), 0) AS duplicate_rows
     FROM (
       SELECT count(*) AS group_rows
         FROM "PaymentTransaction"
        WHERE "orderNumber" IS NOT NULL
        GROUP BY "providerName", "orderNumber"
       HAVING count(*) > 1
     ) duplicates;
   ```

2. `duplicate_groups = 0`：把日期與結果記錄到下方表格，再部署。
3. `duplicate_groups > 0`：不要部署。由 owner 授權後逐組人工判斷（哪一筆是 PayUni 實際收款的交易、另一筆是否從未付款），處理完再查一次，結果為 0 才部署。不要修改這條 migration。
4. 若部署時仍失敗（P3009）：確認原因是重複資料後，處理資料，執行 `prisma migrate resolve --rolled-back 20261021110100_payment_order_number_unique`，再重新部署。
5. `CREATE UNIQUE INDEX` 不是 concurrent，建立期間會擋 `PaymentTransaction` 的寫入；目前表很小，仍建議在低流量時段部署。

**查詢紀錄**

| 環境 | 日期 | `duplicate_groups` | 執行者 | 備註 |
|---|---|---|---|---|
| staging | 2026-10-21 | 0 | 主對話（唯讀） | 可套用 F-050 migration |
| production | 待執行 | — | owner | 部署前由 owner 再查一次並補記 |

### 4.1 退款完成後的 post-refund hook 失敗（F-045）

admin、webhook、對帳與非 PayUni 手動退款都在交易內呼叫 `applyPostRefundInTransaction`。如果它因為 inventory reservation 的租戶或商品不一致，或商品回補筆數不是 1 而 throw，代表資料本身不一致，不是暫時性錯誤：PayUni 退款若已成功，本機會停在 pending，之後對帳也會遇到同一個錯誤。遇到這種情況要人工核對 reservation、商品與付款，不要重送退款。本 PR 部署前已完成對帳的歷史退款不會補跑 hook，beta 期間若有這類資料，需另外用唯讀查詢確認庫存。

## 5. 後續項目（不在 PR #452 處理）

1. **11 個租戶 FK 的定義守門**（MINOR-3，B02／B04）：`foreign_key_missing_in_schema` 11 條（`Live_vendorId_formId_fkey`、`Live_vendorId_messageTemplateId_fkey`、`Live_vendorId_videoId_fkey`、`LiveInteractionResponse_formSubmissionId_fkey`、`LiveInteractionResponse_vendorId_runId_fkey`、`PostPurchaseCredit_grant_fkey`、`PostPurchaseCredit_source_fkey`、`PostPurchaseCredit_source_product_fkey`、`PostPurchaseCredit_target_fkey`、`PostPurchaseCredit_target_product_fkey`、`SupportCaseEvent_buyer_case_order_fkey`），加上 `foreign_key_shape_mismatch` 3 條。`prisma migrate dev` 會產生 drop 這些 FK 的語句，而目前只以名稱守門。後續要做三件事：
   - 新增 db test，斷言這 14 條 FK 的 `pg_get_constraintdef` 完全等於預期，做法比照 partial index。
   - 把它們補進 `schema.prisma`，讓 Prisma 不再想刪除它們。
   - 為 allowlist 加上 CODEOWNERS，或規定必須經過 reviewer。
2. **帳務與金額 CHECK 的定義守門**（MINOR-6、B04-07）：§7 的 10 條帳務 CHECK 已由 `src/lib/ledger-integrity-constraints.db.test.ts` 斷言 `pg_get_constraintdef` 與 `convalidated`（2026-11-03）。其他表既有的 CHECK 仍待與第 1 項一起處理。
3. **CI workflow 頂層 `permissions: { contents: read }`**（NIT-3）：另開 PR 處理。

## 6. 部署前檢查：商家撥款帳號 legacy 欄位（`20261021140200`／`20261021140300`，F-073）

`20261021140200_payment_account_payout_verification` 不會因明文資料而失敗：部署當下仍是明文的 legacy 帳號會被改成遮罩值，並為每筆寫一列 `AuditLog`（`action = 'payment_account_legacy_plaintext_masked'`）。被遮罩、又沒有 envelope 的帳號之後不能撥款，必須請商家重新填寫。所以部署前仍要先查、先 backfill：

```sql
SELECT count(*) AS plaintext_rows
  FROM "PaymentAccount"
 WHERE "bankAccountNumber" IS NOT NULL
   AND "bankAccountNumber" NOT LIKE '****%';
```

- `plaintext_rows = 0`：記錄後部署。
- `plaintext_rows > 0`：先在同一環境跑 backfill（需 `BANK_ACCOUNT_KEYRING_JSON` 與 owner 授權），再查一次：
  1. `npx tsx scripts/backfill-bank-account-encryption.ts`：只輸出計畫（各類列數），不改資料。`incompleteAccounts`、`unrecoverableMaskedAccounts`、`unrecoverableMaskedPayouts` 任一大於 0 時要人工處理（請商家在 `/billing/payouts` 重新填寫帳號），backfill 會拒絕執行。
  2. `BANK_ACCOUNT_BACKFILL_CONFIRM=ENCRYPT_LEGACY_BANK_ACCOUNTS npx tsx scripts/backfill-bank-account-encryption.ts --execute [--batch-size 100]`：逐批加密並提交，中斷後重跑即可接續。
- 部署後查 `SELECT "vendorId", "targetId" FROM "AuditLog" WHERE action = 'payment_account_legacy_plaintext_masked'`：有列就通知那些商家重新填寫撥款帳號。
- 鎖：Prisma 把每個 migration 檔當成一個隱含交易，`ADD CONSTRAINT ... NOT VALID` 取得的 ACCESS EXCLUSIVE 會持有到該檔 commit；所以 `VALIDATE CONSTRAINT` 放在**另一個** migration（`20261021140300_payment_account_masked_check_validate`），在自己的交易內只取 SHARE UPDATE EXCLUSIVE，不擋讀寫。同一個檔案裡先 NOT VALID 再 VALIDATE 沒有效果。
- 先 `migrate deploy` 成功，才 promote 新版 app：新版程式會讀 `archivedAt`、`payoutEligibleAt`，舊 schema 上會出現 column does not exist。

| 環境 | 日期 | `plaintext_rows` | 執行者 | 備註 |
|---|---|---|---|---|
| staging | 待執行 | — | 主對話（唯讀） | |
| production | 待執行 | — | owner | 部署前由 owner 查詢並補記 |

## 7. 部署前檢查：帳務 CHECK、退款事件與撥款項目唯一、聚合金額 BIGINT（F-062／F-066／F-068）

三個 migration 依序套用：

| Migration | 內容 | 鎖 |
|---|---|---|
| `20261103090000_ledger_aggregate_amounts_bigint` | `Settlement` 全部金額欄、`PayoutBatch.totalAmountCents`、`PayoutItem.payoutAmountCents`、`SettlementAdjustmentLedgerEntry.amountCents` 由 `INTEGER` 改 `BIGINT`。只放寬，不會因資料失敗。 | 四張表各重寫一次，ACCESS EXCLUSIVE 持有到本檔 commit；`lock_timeout = 5s` |
| `20261103090100_ledger_integrity_constraints` | 依序：重複資料 preflight（只輸出組數與列數）→ 建立兩個 partial unique index → 五句 `ALTER TABLE`（`PaymentTransaction.status` 預設改 `'pending'`，10 條 CHECK 以 `NOT VALID` 新增，只檢查之後的寫入、不掃既有列）。`ALTER` 的表順序為 PaymentTransaction、RefundRecord、PayoutBatch、Settlement、PayoutItem，後三張與 `createPayoutBatchAction` 的寫入順序一致。 | `CREATE UNIQUE INDEX` 不是 concurrent，取 SHARE，建立期間擋 `RefundRecord`／`PayoutItem` 寫入；每句 `ALTER TABLE ... ADD CONSTRAINT ... NOT VALID` 不掃表，但取 **ACCESS EXCLUSIVE**（讀寫都會排隊）。所有鎖都持有到本檔 commit；`lock_timeout = 5s` |
| `20261103090200_ledger_integrity_constraints_validate` | 只有 10 句 `VALIDATE CONSTRAINT`。 | 每張表 SHARE UPDATE EXCLUSIVE，不擋讀寫 |

`NOT VALID` 與 `VALIDATE` 必須分在兩個檔案（理由同 §6）。既有列違反任一 CHECK 時，validate migration 失敗並整檔回滾（CHECK 維持 NOT VALID、繼續檢查新寫入），之後所有 deploy 都會被擋住；partial unique 遇到重複時，`20261103090100` 以 `ledger_integrity_preflight_failed` 中止。所以部署前必須先跑下面的唯讀查詢。

**CHECK 與允許值**（與程式實際寫入的值一致；新增狀態時必須在同一個 PR 加 forward migration）

| Constraint | 規則 |
|---|---|
| `PaymentTransaction_status_check` | `pending`、`paid`、`failed`、`expired`、`partially_refunded`、`refunded` |
| `PaymentTransaction_amounts_check` | gross、gateway fee、platform fee、net、refunded 都 ≥ 0，且 refunded ≤ gross |
| `RefundRecord_status_check` | `pending`、`processed`、`failed` |
| `RefundRecord_amounts_check` | 退款金額 > 0，兩個手續費退回 ≥ 0 |
| `Settlement_status_check` | `draft`、`locked`、`ready_for_payout`、`paid` |
| `Settlement_amounts_check` | 6 個費用欄與 `finalPayoutAmountCents` ≥ 0（`grossRevenueCents`、`payoutableAmountCents`、`adjustmentAmountCents` 可為負，F-039） |
| `PayoutBatch_status_check` | `draft`、`exported`、`retrying`、`failed`、`completed`、`cancelled`（A21-04） |
| `PayoutBatch_amounts_check` | `totalAmountCents` ≥ 0、`totalCount` ≥ 0 |
| `PayoutItem_status_check` | `pending`、`paid`、`failed`、`retrying`、`cancelled`（A21-04） |
| `PayoutItem_amounts_check` | `payoutAmountCents` ≥ 0、`retryCount` ≥ 0 |
| `PayoutItem_cancelled_released_check`（`20261225100000`，A21-04） | `cancelled` 的項目 `settlementId` 必須為 NULL |

Partial unique index：`RefundRecord_paymentTransactionId_providerEventId_key`（`"providerEventId" IS NOT NULL` 時，同一筆付款的同一個 provider 事件只記一次）、`PayoutItem_vendorId_settlementId_key`（`"settlementId" IS NOT NULL` 時，一筆月結只有一個撥款項目）。

**步驟**

1. 用唯讀連線（或 `BEGIN READ ONLY; … ROLLBACK;`）在目標資料庫執行下面的查詢。查詢只回傳每條規則的違規列數（唯一索引為重複組數），不輸出 id、金額或租戶。BIGINT migration 之前或之後執行都可以。

   ```sql
   SELECT check_name, violations
     FROM (
       SELECT 'PaymentTransaction_status_check' AS check_name, count(*) AS violations
         FROM "PaymentTransaction"
        WHERE ("status" IN ('pending', 'paid', 'failed', 'expired', 'partially_refunded', 'refunded')) IS FALSE
       UNION ALL
       SELECT 'PaymentTransaction_amounts_check', count(*)
         FROM "PaymentTransaction"
        WHERE ("grossAmountCents" >= 0 AND "gatewayFeeCents" >= 0 AND "platformFeeCents" >= 0
               AND "netAmountCents" >= 0 AND "refundedAmountCents" >= 0
               AND "refundedAmountCents" <= "grossAmountCents") IS FALSE
       UNION ALL
       SELECT 'RefundRecord_status_check', count(*)
         FROM "RefundRecord"
        WHERE ("status" IN ('pending', 'processed', 'failed')) IS FALSE
       UNION ALL
       SELECT 'RefundRecord_amounts_check', count(*)
         FROM "RefundRecord"
        WHERE ("refundAmountCents" > 0 AND "gatewayFeeRefundCents" >= 0 AND "platformFeeRefundCents" >= 0) IS FALSE
       UNION ALL
       SELECT 'Settlement_status_check', count(*)
         FROM "Settlement"
        WHERE ("status" IN ('draft', 'locked', 'ready_for_payout', 'paid')) IS FALSE
       UNION ALL
       SELECT 'Settlement_amounts_check', count(*)
         FROM "Settlement"
        WHERE ("monthlyFeeCents" >= 0 AND "overflowFeeCents" >= 0 AND "paymentServiceFeeCents" >= 0
               AND "transactionServiceFeeCents" >= 0 AND "affiliateManagementFeeCents" >= 0
               AND "paymentGatewayFeeCents" >= 0 AND "finalPayoutAmountCents" >= 0) IS FALSE
       UNION ALL
       SELECT 'PayoutBatch_status_check', count(*)
         FROM "PayoutBatch"
        WHERE ("status" IN ('draft', 'exported', 'retrying', 'failed', 'completed', 'cancelled')) IS FALSE
       UNION ALL
       SELECT 'PayoutBatch_amounts_check', count(*)
         FROM "PayoutBatch"
        WHERE ("totalAmountCents" >= 0 AND "totalCount" >= 0) IS FALSE
       UNION ALL
       SELECT 'PayoutItem_status_check', count(*)
         FROM "PayoutItem"
        WHERE ("status" IN ('pending', 'paid', 'failed', 'retrying', 'cancelled')) IS FALSE
       UNION ALL
       SELECT 'PayoutItem_amounts_check', count(*)
         FROM "PayoutItem"
        WHERE ("payoutAmountCents" >= 0 AND "retryCount" >= 0) IS FALSE
       UNION ALL
       SELECT 'RefundRecord_paymentTransactionId_providerEventId_key (duplicate groups)', count(*)
         FROM (SELECT 1 FROM "RefundRecord" WHERE "providerEventId" IS NOT NULL
                GROUP BY "paymentTransactionId", "providerEventId" HAVING count(*) > 1) d
       UNION ALL
       SELECT 'PayoutItem_vendorId_settlementId_key (duplicate groups)', count(*)
         FROM (SELECT 1 FROM "PayoutItem" WHERE "settlementId" IS NOT NULL
                GROUP BY "vendorId", "settlementId" HAVING count(*) > 1) d
     ) checks
    ORDER BY check_name;
   ```

   `(條件) IS FALSE` 與 CHECK 的判定相同：CHECK 只拒絕結果為 false 的列，這些欄位都是 NOT NULL。

2. 12 列全部為 0：把日期與結果記在下方表格，再部署。
3. **staging 執行 `prisma migrate deploy` 之前**一定要先跑步驟 1 的唯讀查詢（production 亦同）。舊版 `prisma/seed.ts` 寫過 `Settlement.status = 'reviewing'`、`PayoutBatch.status = 'reviewing'`、`PayoutItem.status = 'pending_review'`，曾以舊 seed 建立資料的環境會在 `*_status_check` 出現違規，必須先依下列方式處理。任一列大於 0：不要部署。依規則名稱找出違規列（例如 `SELECT id, status FROM "Settlement" WHERE ("status" IN (...)) IS FALSE`，只在受控環境內看，不貼到外部），由 owner 授權後逐筆人工判斷：
   - 狀態不在清單內：確認該列在業務上對應哪個合法狀態（例如舊 seed 的 `reviewing`、`pending_review`），以單筆 `UPDATE` 修正並寫 `AuditLog`。不要放寬 migration 的清單。
   - 金額為負或 refunded > gross：對照 PayUni 後台與 `RefundRecord` 找出正確金額再修正。
   - 退款事件重複：同一付款同一 provider 事件有兩筆 `RefundRecord`，代表重複入帳。對照 provider 確認實際退款次數，保留一筆，另一筆連同 `refundedAmountCents` 與佣金沖回一起人工更正。
   - 撥款項目重複：同一月結有兩筆 `PayoutItem`，可能已重複匯款。先確認銀行實際出款，再處理多出的項目。

   修正後重跑查詢，全部為 0 才部署。不要修改這三個 migration。
4. 部署時仍失敗：
   - `20261103090100` 出現 `ledger_integrity_preflight_failed`（P3018／P3009）：依步驟 3 處理重複資料，執行 `npx prisma migrate resolve --rolled-back 20261103090100_ledger_integrity_constraints`，再 `npx prisma migrate deploy`。
   - `20261103090200` 出現 `check constraint ... is violated by some row`：此時 CHECK 已以 NOT VALID 存在，新寫入已受保護。依步驟 3 修正資料，執行 `npx prisma migrate resolve --rolled-back 20261103090200_ledger_integrity_constraints_validate`，再部署。
   - `lock_timeout`：等長交易結束（`pg_stat_activity`），`migrate resolve --rolled-back <該 migration>` 後重試。
   - `schema.prisma` 的 datasource 有 `directUrl = env("DIRECT_URL")`：在本機或 runner 執行 `prisma migrate resolve`／`migrate deploy` 時，`DATABASE_URL` 與 `DIRECT_URL` 都要注入（指向同一個目標庫），否則 Prisma 在讀設定時就以 P1012 `Environment variable not found: DIRECT_URL` 中止。
5. 部署順序與相容性（PR #540 審查實測）：兩個方向都相容，沒有硬性的同時段要求，仍建議依慣例先 `prisma migrate deploy` 再 promote。
   - 舊版程式（schema 宣告 `Int`）讀新 schema 的 `int8` 欄，Prisma client 回傳 number，月結、撥款頁與建立撥款批次照常運作。
   - 新版程式（`BigInt`）在尚未 migrate 的 `int4` schema 上也正常讀寫（`src/lib/ledger-cents.ts` 轉成精確 number）。
   - 唯一的行為差異：舊版程式在新 schema 上，同一筆付款的第二次 PayUni 部分退款若 provider 只回 `TradeNo`，退款完成時會撞 `RefundRecord_paymentTransactionId_providerEventId_key`（P2002），結果是 `completion_pending_reconciliation`：PayUni 已退款、本機保留 pending，由退款對帳補記，不會重複入帳（fail closed）。新版程式在這種情況改用本機 `request:<id>` 識別直接完成。
   - 新的 CHECK 對舊版程式同樣生效；舊版程式寫入的狀態都在允許清單內。
6. 部署後確認以下查詢回傳 10 列且 `convalidated` 全部為 `true`：

   ```sql
   SELECT conname, convalidated FROM pg_constraint
    WHERE conname IN ('PaymentTransaction_status_check', 'PaymentTransaction_amounts_check',
                      'RefundRecord_status_check', 'RefundRecord_amounts_check',
                      'Settlement_status_check', 'Settlement_amounts_check',
                      'PayoutBatch_status_check', 'PayoutBatch_amounts_check',
                      'PayoutItem_status_check', 'PayoutItem_amounts_check');
   ```

**Staging 的診斷與修復：`Staging ledger remediation` workflow**

staging 沒有直接 SQL 存取權，步驟 1、3、4 在 staging 一律透過 `.github/workflows/staging-ledger-remediation.yml`（`scripts/staging-ledger-remediation.ts`）執行。只能在受保護 `master` 以 `workflow_dispatch` 手動觸發，environment 為 `Preview – celebrate-deal-staging`，只用 `STAGING_DATABASE_URL`（與 `Staging migrate` 相同的 URL 檢查：只接受固定 staging project、pooler 6543 轉 session 5432、強制 TLS），並與 staging migration 共用 concurrency group。輸出寫在 job summary 與 log，不輸出金額、主機或連線字串；只輸出固定代碼、row id、vendorId、狀態值（限 `[A-Za-z0-9_-]`，其他字元以長度代替）、筆數、時間戳與 allowlist 內的 Prisma 摘要行。

注意事項：

- **id／vendorId 會出現在公開 log**：repo 是公開的，Actions log 與 job summary 任何人都看得到。違規列的 `id`、`vendorId`（cuid，不含個資）會原樣公開；如需更嚴格，改在 PR 中只輸出筆數。
- **dispatch 權限等於 repo write，`confirm` 不是秘密**：任何有 repo write 權限的人都能觸發此 workflow（environment 若設定 required reviewers，仍需核准）。`confirm` 字串寫在 repo 內，只用來防止誤選 mode，不是授權機制；授權來自 repo 權限、受保護 `master` 與 `FIXES` 的 PR 審查。

| `mode` | 其他輸入 | 作用 |
|---|---|---|
| `inspect`（預設） | — | `SET TRANSACTION READ ONLY` 的 repeatable-read 快照（輸出 `readOnly`，即 `current_setting('transaction_read_only')`，應為 `on`）。10 條 CHECK 各輸出違規筆數、是否已 validate，以及前 200 筆違規列的 `id`、`vendorId`（`PayoutBatch` 沒有，為空）、`status` 與違反的金額規則（例如 `gatewayFeeCents < 0`、`refundedAmountCents > grossAmountCents`，只有欄名與規則、沒有數值）；另列出三個帳務 migration 在 `_prisma_migrations` 的狀態（`applied`／`rolled_back`／`failed` 與 started／finished／rolled_back 時間）。 |
| `resolve-rolled-back` | `confirm` = `resolve-20261103090200` | 只在 `20261103090200_ledger_integrity_constraints_validate` 目前為 failed 時，執行 `prisma migrate resolve --rolled-back` 該 migration（名稱寫死，不接受輸入），再印 `prisma migrate status`。仍有違規時會提示下一次 deploy 仍會失敗。 |
| `apply-fix` | `fix_id`、`confirm` = `apply-<fix_id>` | 執行 `FIXES` 中登記的修復：同一交易內依序執行每句 SQL（`lock_timeout` 5s、`statement_timeout` 60s）。每句的影響筆數都**完全等於**該句的 `expectedRows` 才寫一筆 `AuditLog`（`staging_ledger_remediation.apply_fix`，`after` 含每句筆數、run id、`GITHUB_ACTOR`、`GITHUB_SHA`）並 commit（`outcome=committed`）；全部為 0 代表已套用過，回滾不寫入（`already_applied`）；其他情況整筆回滾並以 exit 1 結束（`rolled_back_row_mismatch`）。`dryRun` 的 fix 一律回滾。commit 後先輸出結果，再重跑 inspect：重跑失敗回 `LEDGER_REMEDIATION_POST_INSPECT_FAILED`（exit 1，修復已 commit）；仍有違規時輸出 `WARNING violations remain after fix: N` 並以 exit 1 結束。 |

`confirm` 不符、`fix_id` 未登記、fix 定義不合規或 mode 不明時，在連線前就拒絕。

修復流程：

1. 執行 `mode=inspect`，把違規筆數與列 id 交給主對話。
2. 主對話依步驟 3 判斷每列的正確值，另開 PR 在 `scripts/staging-ledger-remediation.ts` 的 `FIXES` 登記修復：`id`（kebab-case）、說明、`statements`（每句 `{ sql, expectedRows }`，`expectedRows` 只能是 0 或 1）。SQL 只允許 `UPDATE "<PaymentTransaction|RefundRecord|PayoutBatch|Settlement|PayoutItem>" SET "欄" = 值, … WHERE 條件 AND 條件 …`：值只能是簡單字串（`[A-Za-z0-9_ -]`）、整數或另一個欄位；`WHERE` 只能用 `AND` 串接簡單比較，必須含 `"id" = '…'`，`PayoutBatch` 以外的四張表還必須含 `"vendorId" = '…'`；禁止 `DELETE`／`INSERT`、`FROM`、`USING`、`SELECT`、`RETURNING`、`OR`、`NOT`、括號（子查詢與任何函式呼叫）、`;`、註解、`$`、交易控制、DDL 與 `_prisma_migrations`。建議同時以目前的錯誤值作為條件（例如 `AND "status" = 'reviewing'`），重跑時每句為 0 筆即判定已套用。**同一列的所有違規必須在同一句修正**：CHECK 已以 NOT VALID 存在，會檢查每次 UPDATE，只修一部分欄位會得到 SQLSTATE 23514，整個 fix 回滾。PR 需經獨立審查後合併。本 PR 只登記機制驗證用的 `mechanism-dry-run-noop`（`dryRun`，五句以不存在的 id 為條件的 UPDATE，影響 0 筆）。
3. 合併後執行 `mode=apply-fix`，確認 `outcome` 為 `committed` 且 `violations_after 0`。
4. 執行 `mode=resolve-rolled-back`（`confirm=resolve-20261103090200`）。
5. 執行 `Staging migrate`：先 `status`，再 `deploy`；之後以 `mode=inspect` 確認 10 條 CHECK 的 validated 都是 `true`，並在下表補記。

與自動部署的互動（A8-01 起，`staging-auto-deploy.yml` 每次合併都會先跑 `staging-migrate.mjs deploy`）：

- 步驟 2 的 `FIXES` PR 合併時，自動部署的 `migrate` 會因 migration 仍是 failed 而回 `STAGING_RESOLVE_REQUIRED`、不部署，這是預期的；staging 部署會停到步驟 5 完成。
- 步驟 4 之後任何一次合併都會立刻重套這支 migration，等同提前執行步驟 5。所以**步驟 3 確認 `violations_after 0` 之前不要做步驟 4，整個修復期間（步驟 1～5）不要合併其他 PR**。
- 這幾個 workflow 與自動部署共用 concurrency group：排隊中的 remediation run 可能被自動部署的 `migrate` 取消（run 顯示 cancelled），重新觸發即可。
- 其他 migration 套用失敗（不是 `20261103090200`）時，改用 `staging-migrate.yml` 的 `mode=resolve-rolled-back`（`-f migration=<name> -f confirm=resolve-<name>`），步驟見 `docs/launch/staging-auto-deploy.md`「migration 套用失敗後」。含 `CONCURRENTLY` 的 migration 例外：一律先請 owner 以 SQL 刪掉 INVALID 索引並由 owner 標記，主對話不得自行 resolve（腳本會拒絕）。

**查詢紀錄**

| 環境 | 日期 | 結果 | 執行者 | 備註 |
|---|---|---|---|---|
| loopback disposable（`celebratedeal_ci`） | 2026-11-03 | 12 列皆 0；交易內人為插入違規列後對應列為 1，`VALIDATE` 與重複 preflight 都如預期失敗，交易回滾 | engineer-hard（合成資料） | 只證明查詢與 migration 行為，不代表 staging／production |
| staging | 2026-11-03 | `Staging migrate deploy`（run 41580688491）：`090000`、`090100` 已套用，`090200` 以 P3018／SQLSTATE 23514 失敗並標為 failed | 主對話 | 以上方 remediation workflow 診斷與修復，修復後補記 inspect 結果 |
| staging | 2026-11-03 | `Staging ledger remediation` inspect（run 41608382196）：3 筆違規（`Settlement` `reviewing`、`PayoutBatch` `reviewing`、`PayoutItem` `pending_review`，皆為 2026-07 seed 舊狀態）；已登記 fix `legacy-seed-status-20261103`（改為 #540 seed 的 `ready_for_payout`／`draft`／`pending`），尚未執行 | 主對話 | apply-fix 執行並確認違規為 0 後再補記 |
| production | 待執行 | — | owner | 部署前由 owner 查詢並補記 |

## 8. 部署前檢查：Live Studio 草稿的直播綁 vendor（`20261119150000`／`20261119150100`，A3-02）

兩個 migration 依序套用：

| Migration | 內容 | 鎖 |
|---|---|---|
| `20261119150000_live_studio_draft_live_vendor_fk` | DO block 先檢查 `server_version_num >= 150000`，不符合就 `RAISE EXCEPTION 'A3-02 needs PostgreSQL 15+ …; this server is <版本>'`；符合才 `EXECUTE` 加上 `LiveStudioDraft_vendorId_liveId_fkey`（`(vendorId, liveId) → Live(vendorId, id)`，`ON DELETE SET NULL ("liveId")`，`NOT VALID`，不掃表）。 | `LiveStudioDraft` 與 `Live` 各 SHARE ROW EXCLUSIVE，持有到本檔 commit（毫秒級；直播的寫入等待、讀取不受影響）；`lock_timeout = 5s` |
| `20261119150100_live_studio_draft_live_vendor_fk_validate` | 依序：跨商家草稿計數（大於 0 就 `RAISE EXCEPTION 'A3-02: N LiveStudioDraft row(s) name a live of another vendor …'`，只有筆數）→ `VALIDATE CONSTRAINT` → `DROP CONSTRAINT "LiveStudioDraft_liveId_fkey"`（舊的單欄外鍵）。 | VALIDATE：`LiveStudioDraft` SHARE UPDATE EXCLUSIVE、`Live` ROW SHARE，讀寫照常。DROP：`LiveStudioDraft` **與 `Live`** 都是 ACCESS EXCLUSIVE（PG16 實測），從 DROP 持有到緊接著的 commit，這一瞬間直播頁的讀取也會排隊；`lock_timeout = 5s` |

**步驟**

1. 用唯讀連線（或 `BEGIN READ ONLY; … ROLLBACK;`）在目標資料庫執行下面兩個查詢。只回傳版本與筆數，不輸出 id 或租戶。

   ```sql
   SHOW server_version_num;
   ```

   ```sql
   SELECT count(*) AS foreign_drafts
     FROM "LiveStudioDraft" AS d
    WHERE d."liveId" IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM "Live" AS l WHERE l."id" = d."liveId" AND l."vendorId" = d."vendorId"
      );
   ```

2. `server_version_num` 小於 `150000`（PostgreSQL 14 以下）：不要部署。`ON DELETE SET NULL (欄位)` 是 15 起的語法，第一個 migration 會以上述訊息中止（P3018／P3009）。先升級資料庫，或另開 PR 改用「保留單欄 SET NULL 外鍵＋另加 NO ACTION 複合外鍵」的寫法（`20260808020000_live_resource_tenant_binding` 的做法）。不要修改已合併的 migration。
3. `foreign_drafts = 0`：把日期與結果記在下方表格，再部署。寫入路徑（`POST /api/live-studio/drafts`、`upsertLiveAction`）都以 vendorId 查直播，預期是 0。
4. `foreign_drafts > 0`：不要部署第二個 migration。由 owner 授權後逐筆判斷（在受控環境內 `SELECT d."id", d."vendorId", d."liveId" …`，不貼到外部）：草稿只是暫存，通常以單筆 `UPDATE "LiveStudioDraft" SET "liveId" = NULL WHERE "id" = '…' AND "vendorId" = '…'` 解除綁定，或刪除該草稿。處理完再查一次，0 才部署。
5. 部署時仍失敗：
   - `20261119150000` 出現 `A3-02 needs PostgreSQL 15+`（P3018／P3009）：整個檔案已 rollback、沒有任何變更。依步驟 2 處理後執行 `npx prisma migrate resolve --rolled-back 20261119150000_live_studio_draft_live_vendor_fk`，再部署。
   - `20261119150100` 出現 `A3-02: N LiveStudioDraft row(s) name a live of another vendor`（P3018／P3009）：整個檔案 rollback；新外鍵維持 NOT VALID，新寫入已受保護，舊外鍵仍在。依步驟 4 處理資料，執行 `npx prisma migrate resolve --rolled-back 20261119150100_live_studio_draft_live_vendor_fk_validate`，再 `npx prisma migrate deploy`。
   - `lock_timeout`（`canceling statement due to lock timeout`，SQLSTATE 55P03）：有長交易持有 `Live` 或 `LiveStudioDraft` 的鎖。檔案已 rollback、沒有變更。用 `pg_stat_activity` 找出並等它結束（不要強制終止別人的連線），執行 `npx prisma migrate resolve --rolled-back <失敗的 migration 名稱>` 後重試。第二個檔案最後的 DROP 會短暫擋住直播頁的讀取，**建議在離峰（沒有進行中直播）時部署**。
   - 執行 `prisma migrate resolve`／`migrate deploy` 時，`DATABASE_URL` 與 `DIRECT_URL` 都要注入並指向同一個目標庫（理由同 §7 步驟 4）。
6. 部署後確認只剩一條、已驗證的外鍵：

   ```sql
   SELECT conname, convalidated, pg_get_constraintdef(oid)
     FROM pg_constraint
    WHERE conrelid = '"LiveStudioDraft"'::regclass AND confrelid = '"Live"'::regclass AND contype = 'f';
   ```

   預期一列：`LiveStudioDraft_vendorId_liveId_fkey`、`true`、`FOREIGN KEY ("vendorId", "liveId") REFERENCES "Live"("vendorId", id) ON UPDATE CASCADE ON DELETE SET NULL ("liveId")`。

部署順序：程式不依賴這兩個 migration，先後皆可；回滾程式不需要回滾 migration。

**查詢紀錄**

| 環境 | 日期 | `server_version_num` | `foreign_drafts` | 執行者 | 備註 |
|---|---|---|---|---|---|
| loopback disposable（PG16，合成資料） | 2026-11-19 | 160014 | 合成 1 筆時第二個檔案如預期失敗；刪除後通過 | engineer-hard | 只證明查詢與 migration 行為，不代表 staging／production |
| staging | 待執行 | 17.6（2026-10-19 查證的版本） | — | 主對話（唯讀） | 部署前補記 |
| production | 2026-12-12 | 170012（PG 17） | 未查（這次只查版本；`LiveStudioDraft` 由 `20260808094500` 建立，07 月版的正式庫預期還沒有這張表）。套用 `20261119150100` 前仍照步驟 1 查一次 | owner | 版本符合 15 以上；同次查詢：卡住的 migration 0 筆、擴充只有 `pgcrypto`（schema `extensions`），`pg_trgm` 尚未建立，會由 `20260810051000` 建立（`docs/runbooks/release-rehearsal.md` §6） |

## 9. 部署前檢查：商品庫存不可為負（`20261209102000`／`20261209102100`，A8-04）

| Migration | 內容 | 鎖 |
|---|---|---|
| `20261209102000_product_inventory_nonnegative` | 依序：`ADD CONSTRAINT "Product_inventory_nonnegative_check" CHECK ("inventory" >= 0) NOT VALID`（這一步本身不檢查既有資料）→ 每個負庫存商品寫一筆 AuditLog（`product_inventory_negative_reset`；`before` 有原本的庫存數值，以及這個商品當下仍被保留佔住的件數：`committedReservationUnits` 已付款交付、`heldReservationUnits` 仍在保留中；`after` 只有庫存數值；沒有買家資料）→ `UPDATE "Product" SET "inventory" = 0, "updatedAt" = CURRENT_TIMESTAMP WHERE "inventory" < 0`。 | `Product` ACCESS EXCLUSIVE，從 ALTER 持有到本檔 commit。這段時間會全表掃描 `Product` **兩次**（寫 AuditLog 的 SELECT 一次、UPDATE 一次；`inventory` 沒有索引），另外只讀負庫存商品所屬商家的 `InventoryReservation`。`Product` 表很小，影響可忽略，但商品頁與結帳的讀寫會在這段時間排隊，請在離峰時部署；`lock_timeout = 5s` |
| `20261209102100_product_inventory_nonnegative_validate` | 只有 `VALIDATE CONSTRAINT`。上一檔已把負值改成 0，且之後的寫入都已被檢查，所以不會因資料失敗。 | SHARE UPDATE EXCLUSIVE，讀寫照常 |

為什麼把負值改成 0 而不是保留：庫存數不是帳本，付款、訂單、退款與佣金各有自己的金額，不受影響；0 代表「售完」，是最保守的解讀（商家重新填庫存前不再賣）。保留負值反而會讓之後退款或逾期釋放的「加回庫存」（例如 -3 + 1 = -2）違反限制，整筆退款或釋放回滾，所以必須修正。

**步驟**

1. 用唯讀連線在目標資料庫查負庫存筆數（只回傳筆數與總量，不輸出 id 或租戶）：

   ```sql
   SELECT count(*) AS negative_products, coalesce(sum("inventory"), 0) AS total_negative_units
     FROM "Product"
    WHERE "inventory" < 0;
   ```

2. 把結果記在下方表格後部署。大於 0 時不需要事先處理：migration 會改成 0 並留 AuditLog；部署後可在受控環境內用 `SELECT "vendorId", "targetId", "before" FROM "AuditLog" WHERE "action" = 'product_inventory_negative_reset'`（不貼到外部）找出相關商家，請他們重新確認庫存。
   - **退款會把件數加回來**：`before.committedReservationUnits`／`heldReservationUnits` 大於 0 的商品，之後那些訂單退款（或保留到期釋放）時，系統會照原本的保留件數把庫存加回去；但這些件數早已算在被歸零的負值裡，加回來的是不存在的庫存。請商家**等這些訂單的退款處理完之後再調一次庫存**（只在部署當下重新確認一次擋不住之後的加回）。staging 若查到大於 0，在 PR 上記錄筆數。
   - 部署前想先知道有多少件會這樣加回，可用唯讀查詢（只回傳總量；舊保留沒有 `items` 時以 `productId`／`quantity` 計）：

     ```sql
     SELECT r."status", coalesce(sum(CASE
              WHEN jsonb_typeof(r."items") = 'array' THEN (
                SELECT sum((item ->> 'quantity')::numeric) FROM jsonb_array_elements(r."items") item
                 WHERE item ->> 'productId' = p."id" AND jsonb_typeof(item -> 'quantity') = 'number')
              WHEN r."productId" = p."id" THEN r."quantity" END), 0) AS units
       FROM "Product" p
       JOIN "InventoryReservation" r ON r."vendorId" = p."vendorId"
      WHERE p."inventory" < 0 AND r."status" IN ('committed', 'reserved')
      GROUP BY r."status";
     ```
3. 部署時出現 `lock_timeout`（SQLSTATE 55P03）：有長交易持有 `Product` 的鎖，檔案已 rollback、沒有變更。等它結束後執行 `npx prisma migrate resolve --rolled-back <失敗的 migration 名稱>` 再部署（`DATABASE_URL` 與 `DIRECT_URL` 都指向目標庫）。
4. 部署後確認：`SELECT conname, convalidated FROM pg_constraint WHERE conrelid = '"Product"'::regclass AND conname = 'Product_inventory_nonnegative_check';` 預期一列、`convalidated = true`。

部署順序：程式不依賴這兩個 migration，先後皆可（新程式在限制不存在時行為相同）；回滾程式不需要回滾 migration。

**查詢紀錄**

| 環境 | 日期 | `negative_products` | 執行者 | 備註 |
|---|---|---|---|---|
| loopback disposable（PG17，合成資料） | 2026-12-08 | 合成 2 筆（-3、-1）於一律 rollback 的交易內改為 0、各一筆 AuditLog（-3 那筆記下已交付 3 件、保留中 4 件，含 `items` 快照與舊保留；已釋放與其他商品不計），VALIDATE 通過 | engineer-hard | `src/lib/product-inventory-guard.db.test.ts`；只證明 migration 行為 |
| staging | 待執行 | — | 主對話（唯讀） | 部署前補記 |
| production | 待執行 | — | owner | 部署前補記 |
