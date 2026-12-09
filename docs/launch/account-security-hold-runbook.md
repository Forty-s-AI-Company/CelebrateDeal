# 帳號安全暫停與客服移除 MFA（登入 Email 還原）客服處理

## 什麼時候會發生

使用者提出登入 Email 變更後，舊信箱會收到「不是我操作，還原 Email」連結：

- 變更還沒完成時，這個連結會**取消**變更（登入 Email 本來就還是舊信箱）；
- 變更完成後 7 天內，這個連結會把登入 Email **還原**為舊信箱。

不論取消或還原，如果帳號的兩步驟驗證（MFA）是在「提出變更的那次登入或申請時間（取較早者），往前推 24 小時」之後才啟用或重新設定的，系統無法判斷這個 MFA 是本人還是接手者設定的：

- 刪掉它，可能把帳號交給持有舊信箱的人；
- 保留它，可能讓接手者繼續登入；取消時更會讓本人被接手者的驗證器擋在外面。

所以系統選擇暫停帳號，由客服確認（寧可鎖住，也不讓帳號被接手）。

暫停時已經完成的事：

- 還原：登入 Email 改回舊信箱，被還原掉的新信箱會收到一封沒有連結的通知；7 天內不能再自行變更登入 Email。
- 取消：登入 Email 維持舊信箱，未完成的變更作廢；不設 7 天鎖定、不寄通知。
- 兩者都會：結束所有 session、密碼停用（`unusable:account_email_revert`）、作廢未使用的密碼重設連結、LINE 登入解除綁定並作廢進行中的 LINE 登入流程、刪除全部備用碼。MFA factor 保留。

暫停期間（`User.status = "security_hold"`）不能登入、不能重設密碼、不能用 LINE 登入。按連結的人只會看到中性的「為保護帳號，這個帳號需要客服確認身分後才能繼續使用，請聯絡客服」，不會知道原因。

稽核紀錄：

- `account_security_hold_placed`：MFA 類型、啟用時間、cutoff 與來源（不含密鑰）；
- 還原另有 `account_email_change_reverted`，取消另有 `account_email_change_cancelled_by_owner`，兩者的 `securityHold` 都是 `true`。

## 工具一覽

三個工具都在「平台營運 → 帳號安全暫停」（`/admin/account-holds`）。只有平台管理員能用，且需完成 15 分鐘內的 MFA 驗證；頁面只顯示遮罩後的 Email。

| 情況 | 用什麼 |
|---|---|
| 帳號被暫停，本人持有目前的登入 Email，MFA 確定是本人設定的 | 恢復，不勾選移除 MFA |
| 帳號被暫停，本人持有目前的登入 Email，但 MFA 可能是接手者設定的，或本人無法使用那個驗證器 | 恢復，並勾選「同時移除兩步驟驗證」 |
| 帳號沒有被暫停（使用中），本人無法通過 MFA（手機遺失、驗證器不是本人設定的等），而且不是平台管理員 | 「移除兩步驟驗證」工具 |
| 平台管理員（`platformRole` 不是 `none`）無法通過 MFA | 不能用頁面工具。走下方「平台管理員的 MFA」程序 |
| 帳號被暫停，但本人其實是被還原掉的新信箱持有人（舊信箱已外洩） | 不要恢復。走下方「人工更正登入 Email」授權程序，完成後才恢復 |
| 帳號沒有被暫停（使用中）、沒有兩步驟驗證，登入信箱已經收不到信，而且不是平台管理員 | 「客服變更登入 Email」工具（見下方「登入信箱已失效、且沒有雙重驗證」） |

## 處理步驟：恢復暫停的帳號

1. 平台管理員登入，完成 MFA 驗證，打開 `/admin/account-holds`。
2. 依一般身分確認流程聯絡帳號擁有者，確認誰才是本人：
   - 舊信箱持有人：按連結的人（還原或取消）；
   - 新信箱持有人：只有還原時才有，收到「你的登入 Email 已被還原」通知的人。
   不要在電話或訊息中透露完整 Email、密碼或任何連結。
3. 判斷：
   - **本人持有舊信箱，而且 MFA 是本人設定的**：不勾選，直接按「確認身分後恢復帳號」。
   - **本人持有舊信箱，但 MFA 可能是接手者設定的**：勾選「同時移除兩步驟驗證」再恢復，本人之後重新設定 MFA。無法確認時一律勾選。
   - **本人其實是新信箱持有人**：不要恢復，改走「人工更正登入 Email」。
4. 恢復後，請本人到登入頁用「忘記密碼」重設密碼（重設信寄到目前的登入 Email），再登入並重新產生備用碼。
5. 恢復會寫 `account_security_hold_released` 稽核（記錄操作的管理員、移除的 factor 與備用碼數），並再次結束該帳號所有 session。

## 處理步驟：移除使用中帳號的 MFA

只給**沒有被暫停**、**不是平台管理員**的帳號；暫停中的帳號請用上面的恢復功能。電話或訊息可能是社交工程，所以這個工具不會交出可以直接登入的帳號：MFA、備用碼與密碼一起停用，只有能收登入信箱的人能用「忘記密碼」重新進來，登入信箱也會收到通知。

1. 依一般身分確認流程確認本人，並確認對方確實無法使用目前的驗證器與備用碼。
2. 在「移除兩步驟驗證」區塊輸入對方的登入 Email 查詢。Email 只放在送出的表單中，網址只帶帳號 ID。每次查詢都會寫 `account_mfa_removal_lookup` 稽核（操作的管理員、找到的帳號 ID 或 `not_found`，不含 Email）。
3. 核對遮罩後的 Email、狀態與 MFA／備用碼數量。頁面標示「平台管理員」的帳號不會出現移除表單。
4. 填寫原因（10–500 字，會寫入稽核紀錄；寫工單編號與確認方式，不要寫完整 Email、密碼或驗證碼），再把頁面上的遮罩 Email（例如 `o***@example.com`）照抄到確認欄。
5. 按「確認身分後移除兩步驟驗證」。系統會在同一個交易中鎖定該帳號、重新確認狀態、平台角色與 Email，刪除 MFA 與所有備用碼、把密碼改為不可用（`unusable:support_mfa_removal`）、結束所有 session，並寫 `account_mfa_removed_by_support` 稽核（含原因與刪除數量）。登入 Email 不變。交易完成後寄一封沒有連結的通知到登入 Email：「你的兩步驟驗證已由客服移除，密碼也已停用，請使用『忘記密碼』重新設定；若不是你申請的，請立即聯絡客服」。寄送失敗會寫 `account_mfa_removed_notice_failed` 稽核，移除本身不受影響；看到這筆稽核時請另行聯絡本人。
6. 請本人**一律**到登入頁用「忘記密碼」（重設信寄到登入 Email）設定新密碼，登入後重新設定 MFA 與備用碼。原本的密碼已經不能用。

限制：

- 不能用在自己的帳號，也不能用在任何有平台角色的帳號（伺服器端會拒絕，回 `platform_role`）。
- 帳號沒有 MFA 也沒有備用碼時不會有任何變更，也不會停用密碼。
- 確認欄與鎖定時的 Email 不一致（例如期間 Email 被改過）時拒絕，請重新查詢。

## 平台管理員的 MFA

平台管理員能動用所有商家的資料與金流設定，任何一位管理員都不能單獨移除另一位管理員（或自己）的 MFA，所以頁面工具一律拒絕。改走 `docs/admin-mfa-recovery-sop.md` 第 5 節的人工復原，並加上和下方「人工更正登入 Email」相同的授權條件：

1. **書面授權**：專案擁有者以書面核准這一筆重置（工單編號、帳號 ID、遮罩 Email）。
2. **身分確認**：專案擁有者本人（不是另一位管理員）以外部管道確認申請者身分。
3. **雙人執行**：一人執行、一人核對，兩人都不是被重置的帳號；在同一個交易中刪除該帳號的 `UserMfaFactor` 與 `UserRecoveryCode`、撤銷所有 `UserSession`，並寫 `mfa_admin_reset` 稽核（`targetType = 'User'`、`targetId = <該帳號 id>`；執行者、核對者、工單與核准編號；範本見 `docs/admin-mfa-recovery-sop.md` §5 第 5 步）。
4. **密碼**：一併視為外洩。由專案擁有者以 `npm run admin:bootstrap`（`PLATFORM_ADMIN_RESET_PASSWORD=true`，見 `scripts/bootstrap-platform-admin.ts`）設定新的臨時密碼，再請該管理員登入後立刻更換並重新完成 `/mfa/setup`。
5. 唯一一位平台管理員遺失 MFA 時，沒有第二位管理員可以核對：由專案擁有者自己依第 1–4 步處理，並在工單記錄只有一人執行的原因。

AI 代理（Claude、Codex 等）不得執行這個程序的任何資料庫寫入或 bootstrap 指令。

## 人工更正登入 Email（本人是新信箱持有人）

只在以下情況使用：帳號被暫停，客服已確認真正的擁有者是被還原掉的新信箱持有人（舊信箱已外洩，是攻擊者按了還原）。這是對 production 資料庫的人工寫入，屬於 `AGENTS.md` 的「正式資料庫」不可逆操作。

**AI 代理（Claude、Codex 等）不得執行此 SQL，也不得連線到 production 資料庫。** 以下範本只供被授權的人員使用。

### 授權程序

1. **書面授權**：專案擁有者（CelebrateDeal 負責人）以書面（Email 或工單留言）明確核准這一筆更正，內容需包含工單編號、帳號 ID 與遮罩後的新舊 Email。沒有書面核准不得進行。把核准的連結或編號記為 `<APPROVAL_REF>`。
2. **身分確認**：依一般身分確認流程確認新信箱持有人就是本人，並在工單記錄確認方式。
3. **雙人核對**：一位平台管理員執行（operator），另一位平台管理員在旁核對（reviewer）。兩人不得是同一人，也不得是被更正的帳號。執行前 reviewer 逐一朗讀並核對每個參數。
4. **先演練**：先把同樣的參數套在 staging 或可拋棄的本機資料庫的合成資料上跑一次，確認每一步的筆數正確。
5. **正規化參數**：兩個 Email 參數必須是 app 的 `normalizeLoginEmail`（`src/lib/account-email-change-token.ts`：去除前後空白、轉小寫、合法 Email、最長 320 字）的輸出，範本不會替你轉換，未正規化的值會被拒絕。在 repo 根目錄可以這樣取得（只做字串處理，不連資料庫）：

   ```sh
   npx tsx -e 'import("./src/lib/account-email-change-token.ts").then((m) => console.log(JSON.stringify((m.normalizeLoginEmail ?? m.default.normalizeLoginEmail)(process.argv.at(-1)))))' '<要正規化的 Email>'
   ```

   輸出 `null` 代表不是合法的登入 Email，不得繼續。
6. **執行**：在 production 以 `psql` 執行下方範本。所有檢查、鎖定、更新與稽核都在同一個 `DO` 區塊內；任何檢查不通過或任何必須是 1 筆的更新筆數不符（`GET DIAGNOSTICS` 檢查），都會 `RAISE` 並讓整筆交易失敗。範本最後的 `COMMIT` 是註解：operator 在 reviewer 核對輸出後才手動輸入，否則輸入 `ROLLBACK`。
7. **稽核**：範本在同一交易中寫入 `account_login_email_corrected_by_support` 稽核（operator、reviewer、工單與核准編號與各步筆數，不含 Email）。工單另外記錄執行時間、兩人姓名與 `NOTICE` 輸出的筆數。
8. **收尾**：在 `/admin/account-holds` 恢復帳號，並勾選「同時移除兩步驟驗證」（MFA 可能是攻擊者設定的）。請本人用「忘記密碼」把重設信寄到更正後的 Email、設定新密碼，再重新設定 MFA 與備用碼。
9. 若該帳號是商家的創辦人且 `Vendor.email` 也跟著被還原，另開工單、另取得書面授權處理，不要併在這次 SQL 裡。

### SQL 範本（不得由 AI 代理執行）

參數：

- `<USER_ID>`：被暫停的帳號 ID（從 `/admin/account-holds` 取得）；
- `<CURRENT_LOGIN_EMAIL>`：帳號目前的登入 Email（已外洩的舊信箱）；
- `<OWNER_EMAIL>`：已確認本人的新信箱；
- `<TICKET_ID>`、`<APPROVAL_REF>`：工單與書面核准編號；
- `<OPERATOR_ADMIN_ID>`、`<REVIEWER_ADMIN_ID>`：兩位平台管理員的帳號 ID。

```sql
-- 人工更正登入 Email。需書面授權與雙人核對；不得由 AI 代理執行。
-- 兩個 Email 參數必須已用 normalizeLoginEmail 正規化（見授權程序第 5 步）。
\set ON_ERROR_STOP on
\set user_id '<USER_ID>'
\set current_email '<CURRENT_LOGIN_EMAIL>'
\set owner_email '<OWNER_EMAIL>'
\set ticket '<TICKET_ID>'
\set approval_ref '<APPROVAL_REF>'
\set operator_id '<OPERATOR_ADMIN_ID>'
\set reviewer_id '<REVIEWER_ADMIN_ID>'

BEGIN;

CREATE TEMP TABLE email_fix_params ON COMMIT DROP AS
SELECT
  :'user_id'::text AS user_id,
  :'current_email'::text AS current_email,
  :'owner_email'::text AS owner_email,
  :'ticket'::text AS ticket,
  :'approval_ref'::text AS approval_ref,
  :'operator_id'::text AS operator_id,
  :'reviewer_id'::text AS reviewer_id;

DO $$
DECLARE
  p email_fix_params%ROWTYPE;
  u RECORD;
  rc bigint;
  revert_links bigint;
  pending bigint;
  sessions bigint;
  reset_tokens bigint;
BEGIN
  SELECT * INTO STRICT p FROM email_fix_params;

  -- 參數與授權。
  IF p.operator_id = p.reviewer_id THEN RAISE EXCEPTION 'operator and reviewer must be different people'; END IF;
  IF p.user_id IN (p.operator_id, p.reviewer_id) THEN RAISE EXCEPTION 'operator or reviewer is the target account'; END IF;
  IF (SELECT count(*) FROM "User" WHERE id IN (p.operator_id, p.reviewer_id) AND "platformRole" = 'platform_admin' AND status = 'active') <> 2 THEN
    RAISE EXCEPTION 'operator and reviewer must both be active platform admins';
  END IF;
  IF btrim(p.ticket) = '' OR btrim(p.approval_ref) = '' OR p.ticket LIKE '<%' OR p.approval_ref LIKE '<%' THEN
    RAISE EXCEPTION 'ticket and written approval reference are required';
  END IF;
  IF p.current_email <> lower(btrim(p.current_email)) OR p.owner_email <> lower(btrim(p.owner_email)) THEN
    RAISE EXCEPTION 'email parameters must be normalized with normalizeLoginEmail first';
  END IF;
  IF char_length(p.owner_email) > 320 OR p.owner_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' THEN
    RAISE EXCEPTION 'owner email is not a valid address';
  END IF;
  IF p.owner_email = p.current_email THEN RAISE EXCEPTION 'owner email equals the current email'; END IF;

  -- 與 app 相同的鎖定順序：先鎖 User 列，再依排序取兩個 Email 的 advisory lock
  -- （lockLoginEmails：hashtextextended('celebratedeal:login-email:v1:' || email, 0)）。
  PERFORM 1 FROM "User" WHERE id = p.user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'account not found'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('celebratedeal:login-email:v1:' || e, 0))
  FROM unnest(ARRAY[p.current_email, p.owner_email]) AS e ORDER BY e;

  -- 鎖定後重新檢查。
  SELECT id, email, status INTO STRICT u FROM "User" WHERE id = p.user_id;
  IF u.status <> 'security_hold' THEN RAISE EXCEPTION 'account is not on security hold'; END IF;
  IF u.email <> p.current_email THEN RAISE EXCEPTION 'current login email does not match'; END IF;
  IF EXISTS (SELECT 1 FROM "User" WHERE email = p.owner_email) THEN
    RAISE EXCEPTION 'owner email belongs to another account';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "UserEmailChangeRequest"
    WHERE "previousEmail" = p.owner_email AND "userId" <> p.user_id
      AND "consumedAt" IS NOT NULL AND "revertedAt" IS NULL AND "revertRevokedAt" IS NULL AND "revertExpiresAt" > now()
  ) THEN
    RAISE EXCEPTION 'owner email is reserved by another account''s revert window';
  END IF;

  -- 更正登入 Email。emailVerifiedAt 清空，本人完成密碼重設時重新驗證。必須剛好 1 筆。
  UPDATE "User"
  SET email = p.owner_email, "emailVerifiedAt" = NULL, "updatedAt" = now()
  WHERE id = p.user_id AND email = p.current_email AND status = 'security_hold';
  GET DIAGNOSTICS rc = ROW_COUNT;
  IF rc <> 1 THEN RAISE EXCEPTION 'expected to update 1 account, updated %', rc; END IF;

  -- 舊信箱不能再用任何還原或取消連結；未完成的變更作廢（筆數可為 0）。
  UPDATE "UserEmailChangeRequest" SET "revertRevokedAt" = now()
  WHERE "userId" = p.user_id AND "revertedAt" IS NULL AND "revertRevokedAt" IS NULL;
  GET DIAGNOSTICS revert_links = ROW_COUNT;
  UPDATE "UserEmailChangeRequest" SET "revokedAt" = now()
  WHERE "userId" = p.user_id AND "consumedAt" IS NULL AND "revokedAt" IS NULL;
  GET DIAGNOSTICS pending = ROW_COUNT;

  -- 結束所有 session 與未使用的密碼重設連結（暫停時應為 0，仍執行以防萬一）。
  UPDATE "UserSession" SET "revokedAt" = now(), "updatedAt" = now() WHERE "userId" = p.user_id AND "revokedAt" IS NULL;
  GET DIAGNOSTICS sessions = ROW_COUNT;
  UPDATE "PasswordResetToken" SET "usedAt" = now(), "updatedAt" = now() WHERE "userId" = p.user_id AND "usedAt" IS NULL;
  GET DIAGNOSTICS reset_tokens = ROW_COUNT;

  -- 稽核，不寫入任何 Email。必須剛好 1 筆。
  INSERT INTO "AuditLog" (id, "actorId", "actorLabel", action, "targetType", "targetId", after, "createdAt")
  VALUES (
    'manual-' || gen_random_uuid()::text,
    p.operator_id,
    'platform_admin_manual_sql',
    'account_login_email_corrected_by_support',
    'User',
    p.user_id,
    jsonb_build_object(
      'ticket', p.ticket, 'approvalRef', p.approval_ref, 'reviewerId', p.reviewer_id, 'emailVerifiedCleared', true,
      'revertLinksRevoked', revert_links, 'pendingCancelled', pending, 'sessionsRevoked', sessions, 'resetLinksRevoked', reset_tokens
    ),
    now()
  );
  GET DIAGNOSTICS rc = ROW_COUNT;
  IF rc <> 1 THEN RAISE EXCEPTION 'expected to write 1 audit entry, wrote %', rc; END IF;

  RAISE NOTICE 'corrected 1 account; revert links %, pending %, sessions %, reset links %', revert_links, pending, sessions, reset_tokens;
END $$;

-- reviewer 核對：應回傳 1 列，status 仍為 security_hold、emailVerifiedAt 為空。
SELECT u.id, u.status, u."emailVerifiedAt" FROM "User" u JOIN email_fix_params p ON u.id = p.user_id AND u.email = p.owner_email;

-- reviewer 同意後才輸入 COMMIT；否則輸入 ROLLBACK。
-- COMMIT;
```

`COMMIT` 刻意註解掉：operator 在 reviewer 確認後手動輸入；`psql` 結束時未提交的交易會自動回滾。交易完成後，帳號仍是暫停狀態，接著依授權程序第 7 步恢復。

## 登入信箱已失效、且沒有雙重驗證（A9-b ② 之後）

**為什麼會卡住**：A9-b ②（SEC-01）之後，沒有雙重驗證（MFA）的帳號，不論是「登記雙重驗證」還是「變更登入 Email」，都要先輸入寄到**目前登入 Email** 的一次性驗證碼；「忘記密碼」也是寄到同一個信箱。所以登入信箱已經收不到信（公司網域到期、離職人員的信箱被關、信箱遺失）的帳號，本人無法自行登記 MFA，也無法自行改 Email。若 `MFA_ENROLLMENT_ENFORCED=true`，這樣的 owner／accountant 會一直停在設定頁。

**用「客服變更登入 Email」工具處理（A9-02）。** 工具在 `/admin/account-holds` 頁面最下方。上一節「人工更正登入 Email」的 SQL 範本只適用**暫停中的帳號**（它檢查 `security_hold` 與還原紀錄），**不得**拿來處理這種情況；這種情況也不再需要人工 SQL。

把帳號交給新信箱，等於把帳號交給新信箱的持有人；如果來電的人不是本人，這就是帳號被盜。所以這個工具採**兩人核准**：一位平台管理員送出申請，**另一位**平台管理員獨立核對後核准才生效。

**申請與核准的必須是兩位不同的自然人。** 系統只能比對帳號，分不出同一個人的兩個帳號，所以這條靠程序遵守：

- 只有一位平台管理員時，**不得使用這個工具**，也**不得為了使用它另開一個管理員帳號**（包括用 `npm run admin:bootstrap` 把自己的另一個帳號升成平台管理員）。這時改走人工程序：由負責人書面核准，並在工單記錄「只有一位平台管理員」的原因；AI 代理不得執行其中任何資料庫寫入。
- 稽核紀錄會分別記下申請人與核准人；事後抽查若發現兩者是同一人，視為違規。

工具的限制（伺服器端在交易內鎖定帳號後再檢查一次，核准時全部重新檢查；頁面上的說明只是提示）：

- 只有平台管理員能用，送出申請、核准、取消都需完成 15 分鐘內的 MFA 驗證；伺服器也會重新確認操作者仍是使用中的平台管理員並設有 MFA，商家擁有者或任何其他帳號都會被擋。
- **申請的人不能核准自己的申請**；核准時提出申請的管理員也必須仍是有效的平台管理員，否則要取消重來。
- **申請送出後至少要等 30 分鐘才能核准**（A10-01）：申請通知會寄到目前的登入 Email，這段時間讓還收得到信的本人有機會提出異議。太早按核准會被拒絕，畫面會說還要等幾分鐘；「等待核准」清單會顯示每筆申請的「最早可核准時間」，時間到之前不顯示核准表單。資料庫也有同樣的限制（核准時間必須在申請 30 分鐘後、到期之前；A10-01 上線前建立的申請不受這條限制）。
- **清單會顯示申請通知的狀態**：「寄件服務已接受（不代表本人已收到）」、「寄送失敗」或「沒有寄送紀錄」。不是「寄件服務已接受」時，本人可能根本不知道有這筆申請，30 分鐘的異議時間等於沒有作用；核准表單上方會出現警告。這時核准前**必須**先用工單上已核對過的管道聯繫本人、確認確實是本人申請，並記在工單；無法確認就取消。（這個工具本來就是給收不到信的帳號用，所以寄送失敗或退信不會擋核准，只是要多這一步。）「寄件服務已接受」只代表寄件服務收下了這封信，之後退信不會反映在清單上；已知信箱失效（例如工單就是因為收不到信）的帳號，即使顯示已接受，也要先用已核對過的管道聯繫本人。
- 申請 **24 小時**後過期，過期或取消後要重新申請；同一個帳號同時只能有一筆等待核准的申請。任何平台管理員（包括申請人）都可以取消。
- 只處理**使用中**、**沒有平台角色**、**沒有設定兩步驟驗證**的帳號，而且不能是自己的帳號。已設定兩步驟驗證的帳號請本人通過驗證後自行變更；暫停中的帳號走前面的恢復或人工更正程序；平台管理員走「平台管理員的 MFA」的雙人程序。
- **有爭議的帳號一律拒絕**（申請與核准時都檢查），頁面會用白話說明是哪一種，等時間過了再處理：
  - 近 7 天內被移除過兩步驟驗證：避免有人先騙客服移除 MFA、再騙客服換信箱。A10-01 起資料庫在**每一次**刪除 `UserMfaFactor` 時都會自動記下時間（`User.mfaRemovedAt`，由 trigger 寫入），所以「移除 MFA」工具、恢復暫停帳號時移除 MFA，以及 operator 依 `docs/admin-mfa-recovery-sop.md` §5／換根金鑰程序在資料庫手動刪除，都會被認出來，就算忘了寫稽核也一樣。在這之前的移除則靠稽核判斷（`account_mfa_removed_by_support`、`factorsRemoved > 0` 的 `account_security_hold_released`、`mfa_admin_reset`）；上線時曾經設定過 MFA、但現在沒有 MFA 的帳號，一律從上線時起算 7 天冷卻（分不出是什麼時候被移除的，採最保守做法）。手動刪除時仍然**必須**寫 `mfa_admin_reset` 稽核，留下是誰、依哪張工單處理；
  - 帳號還有可以使用的「不是我操作，還原 Email」連結，或本人正在自行變更 Email（取消連結還有效）：舊信箱的主人可能還在，不能替他把還原機會拿走；
  - 帳號剛用還原連結把 Email 改回，還在 7 天變更鎖定期內。
- 新的登入 Email 要輸入兩次且必須一致；不能與目前相同，也不能是其他帳號正在使用、或其他帳號還原期內保留的 Email（回「已被其他帳號使用或保留」，不說明是哪一種）。
- 申請後帳號的登入 Email 若已改變（本人自行變更或還原），核准會被拒絕，要取消重來。
- 頁面只顯示遮罩後的 Email，不顯示、也不回傳任何驗證碼、token 或雜湊。「等待核准」清單裡的處理原因與工單備註，如果有人寫了 Email，也會以遮罩顯示（稽核紀錄保留原文，所以還是**不要**寫完整 Email）。

處理程序（每一步都記在工單）：

1. **確認情況**：只要舊信箱還能收信，就請本人自己用「變更登入 Email」完成，不用這個工具。本人要說明為什麼舊信箱收不到信。
2. **人工驗證身分**：由平台管理員進行，不能只憑電話或聊天訊息。至少比對兩項平台已有、而外人難以取得的資料（例如：商家合約或封測協議上的負責人資料、近期收款或帳單紀錄的細節、以商家官方管道回覆的確認），並在工單記錄比對了哪些項目（不記完整個資）。新信箱必須由本人透過已核對的管道提供，不接受只在電話中唸出來的地址。
3. **取得負責人書面核准**：與其他高風險帳號操作相同，送出申請前要先取得負責人的書面核准，把核准編號記在工單。兩人核准是額外的一道關卡，不取代負責人的書面核准。
4. **查詢帳號**：在「客服變更登入 Email」區塊輸入帳號**目前的**登入 Email 查詢。Email 只放在送出的表單中，網址只帶帳號 ID。每次查詢都會寫 `account_login_email_support_lookup` 稽核（操作的管理員、找到的帳號 ID 或 `not_found`，不含 Email）。核對遮罩後的 Email、狀態與「兩步驟驗證：未設定」；不符合條件或有爭議的帳號不會出現申請表單。
5. **送出申請（第一位管理員）**：填新的登入 Email（兩次）、處理原因（10–500 字）、工單編號＋負責人書面核准編號＋身分核對方式（10–500 字，例如「工單 CS-1024；負責人核准 OA-77；核對封測協議簽署人與最近一筆帳單」），兩個欄位都會寫入稽核紀錄，不要寫完整 Email、密碼、驗證碼或完整個資。再把頁面上的遮罩 Email（例如 `o***@example.com`）照抄到確認欄，按「確認身分後送出變更申請」。系統寫 `account_login_email_support_change_requested` 稽核（申請 ID、原因、備註、到期時間，不含 Email），並寄一封**沒有連結**的通知到**目前的**登入 Email：有人申請把登入 Email 換成 n***@…、需另一位管理員核准才生效、最快 30 分鐘後生效、若不是本人申請請立即聯絡客服。這時帳號還沒有任何變更。接著至少等 30 分鐘。
6. **核准（第二位管理員）**：等到清單上的「最早可核准時間」（申請後 30 分鐘）之後，先確認客服管道沒有收到本人的異議（有異議就取消這筆申請），並看清單上的申請通知狀態（不是「寄件服務已接受」，或已知信箱失效時，依上面的說明先聯繫本人）。另一位平台管理員在「等待核准」清單找到這筆申請，**自己**再看一次工單、身分核對紀錄與負責人書面核准（不能只看第一位的備註），確認無誤後把遮罩後的**新** Email 照抄到確認欄，按「核准並變更登入 Email」。有疑慮就按「取消這筆申請」（寫 `account_login_email_support_change_cancelled` 稽核）。核准時系統在同一個交易中：鎖定帳號與申請，重新確認上述所有條件；登入 Email 改成新信箱並標為未驗證；密碼改為不可用（`unusable:support_email_change`）；結束所有 session；作廢未使用的密碼重設連結、未完成的登入 Email 變更與所有尚未使用的「不是我操作，還原 Email」連結（舊信箱不能再把帳號改回去）；**解除所有 LINE 登入綁定並作廢進行中的 LINE 登入／綁定流程**（LINE 登入不需要密碼，綁定的人不一定是本人）；帳號是商家創辦人、且商家 Email 與舊登入 Email 相同時，商家 Email 也一起改成新信箱（與本人自行變更相同）；寫 `account_login_email_changed_by_support` 稽核（核准的管理員、申請人、申請 ID、原因、工單／核對備註、各步筆數、商家欄位，不含 Email）。
7. **商家 Email 沒有同步時**：如果新 Email 已經是另一個商家的商家 Email，登入 Email 照樣變更，但商家 Email 會留在舊信箱，完成畫面會提示「商家 Email 仍是舊信箱」，稽核的 `founderVendorNotSynced` 為 `true`。請另開工單，和負責人確認後處理商家 Email。
8. **通知**：交易完成後系統自動寄兩封**沒有連結**的通知：舊信箱「你的登入 Email 已依客服程序更換為 n***@…，若不是你申請的，請立即聯絡客服」（新信箱只顯示遮罩，並說明 LINE 登入已解除綁定）；新信箱「登入 Email 已更換為這個信箱，原本的密碼已停用，請到登入頁使用『忘記密碼』設定新密碼」。任何一封寄送失敗（包括第 5 步的申請通知）會寫 `account_login_email_support_notice_failed` 稽核（`notice` 為 `requested`、`previous` 或 `new`，`auditId` 指向對應的申請或變更稽核，不含 Email），變更本身不受影響；看到這筆稽核時請另行聯絡本人。舊信箱本來就收不到信，退信是預期的，仍要在工單記錄。
9. **收尾**：請本人到登入頁用「忘記密碼」（重設信寄到新信箱，完成後新信箱即視為已驗證）設定密碼、登入，再登記 MFA（驗證碼會寄到新信箱）並保存備用碼；需要 LINE 登入的話重新綁定。工單記錄完成時間、申請與核准的管理員。

錯誤訊息都會註明「未做任何變更」；需要重來時取消舊申請、重新查詢帳號即可。

**開啟強制登記（`MFA_ENROLLMENT_ENFORCED=true`）前**：先通知所有商家負責人與財務，確認他們的登入 Email 收得到信，並請他們先自行登記雙重驗證；收不到信的帳號在開啟前用上面的工具處理，避免開啟當天被擋在後台外。

### 部署後作廢舊流程的變更請求（A9-02）

A9-b ②（#772）之前，沒有雙重驗證的帳號只要密碼就能提出登入 Email 變更。既有的請求沒有記錄「用什麼方式證明是本人」，分不出是 #772 之前還是之後建立的，所以採最保守的做法：

- **migration 執行當下，所有尚未確認、尚未過期的登入 Email 變更請求都會被作廢**（也包括 #772 之後用驗證碼合法建立的請求），只設 `revokedAt`，不刪除；每筆寫一筆 `account_email_change_legacy_request_voided` 稽核（`actorLabel = migration:20261210101000`，只有請求 ID）。
- **migration 之後、新版程式上線前**由舊版程式建立的請求，在新版程式上線後按確認連結時一樣會被拒絕並作廢（同名稽核，`source = confirmation`）。
- 受影響的使用者只要**重新提出變更**即可；按到被作廢的確認連結只會看到一般的「連結無效或已過期」。
- 被作廢請求的「不是我操作，還原 Email」連結仍然有效（與被新請求取代的舊請求相同），舊信箱仍可取消並逐出提出的人。
- 部署後可在 `/admin/audit-logs` 以 action `account_email_change_legacy_request_voided` 查詢作廢了哪些帳號的請求。
- Production 照慣例**先跑 migration、再部署新版程式**；兩者之間的空檔由上面第二點處理。

## 注意

- 只有 `status = "security_hold"` 的帳號能用恢復功能；移除 MFA 工具與客服變更登入 Email 工具只處理 `status = "active"` 的帳號；其他停用狀態都不處理。
- 頁面只顯示遮罩後的 Email；需要完整資料時依個資處理規範另行查詢。
- PR #518 的 squash commit 訊息（`aac2b568`）第一段提到的「作廢舊信箱還原連結」（設定頁的「確認是我本人，作廢舊信箱的還原連結」、`account_email_revert_links_voided` 稽核、`email_revert_void_mfa_required` 錯誤）在合併前已移除，正式環境沒有這個功能；同一則訊息後段的 B1 有說明移除原因。客服不要引導使用者找這個選項，稽核紀錄中也不會出現這個 action。
