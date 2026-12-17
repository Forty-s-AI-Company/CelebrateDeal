# Gmail 退信調查（2026-12-17）

## 現象

寄件人 `CelebrateDeal <no-reply@mail.celebratedeal.carry-digital-nomad.in.net>`（Resend，Tokyo，Amazon SES 共用 IP，例如 23.251.234.60）。

| 時間 | 收件 | 信件 | 結果 |
|---|---|---|---|
| 12-11 | 主信箱 | 封測協議副本（舊版長信） | Bounced |
| 12-16 | 主信箱 | 密碼重設 | Delivered |
| 12-17 21:19 | `+beta1217` 別名 | 註冊驗證信（短） | Bounced |
| 12-17 21:19 | `+beta1217` 別名 | 封測協議副本（新版摘要＋連結） | Bounced |

Gmail 回 `550-5.7.1 … likely unsolicited mail`；Resend 歸類為「Blocked due to content」。過去 15 天整個帳號只寄了 6 封信。

## 已確認正常

- Resend 網域狀態 Verified（7 月建立）。
- DKIM：`resend._domainkey.mail.…` 有公鑰。
- SPF：`send.mail.…` 為 `v=spf1 include:amazonses.com ~all`，MX 指向 SES feedback。
- DMARC：`_dmarc.mail.…` 為 `v=DMARC1; p=none;`。
- 沒有開點擊／開信追蹤，連結網域與寄件網域一致。
- Resend 信件 Insights 只標出一項：不要用 `no-reply` 寄件人。

## 判斷

- 很短的驗證信也被擋，縮短內容沒有幫助，問題不在信件長度。
- 驗證設定齊全，所以不是技術設定錯誤。
- 最可能是 Gmail 對寄件網域「沒有信譽」：`carry-digital-nomad.in.net` 是 `.in.net` 下的便宜網域，寄信量極少，Gmail 沒有足夠的正面紀錄，就把含連結、像通知信的郵件當成可疑而拒收。密碼重設信有送達，代表是時擋時放，不是完全封鎖。
- 未查證：公開黑名單（Spamhaus、URIBL）拒絕公用 DNS 查詢，無法用這台電腦確認是否被列入；Gmail 的網域信譽只能在 Google Postmaster Tools 看。

## 建議（依優先順序）

1. **正式站改用正式網域寄信**（`production-env-checklist.md` D 節：正式寄件網域未確認）。用一般的 `.com`／`.com.tw` 網域，寄件用子網域（例如 `mail.<正式網域>`），照 Resend 給的 SPF／DKIM／DMARC 設好。這是根本解法，也是上線前本來就要做的事。
2. **到 Google Postmaster Tools 登記寄件網域**（owner 用 Google 帳號登入、加一筆 DNS TXT 驗證），之後可以看到 Gmail 給的網域信譽與垃圾信比例。
3. **寄件人改成可回覆的地址**（例如 `CelebrateDeal <hello@mail.<網域>>`，或設 `Reply-To` 指向客服信箱），並讓這個地址真的能收信。
4. **正式上線初期先少量寄送、逐步增加**，讓 Gmail 累積正面紀錄；先寄給會開信、會回覆的真人。
5. **產品端保底**：註冊與驗證頁提示「沒收到請看垃圾郵件匣」，並提供「重寄驗證信」。

## 對 staging 的影響

staging 會繼續用這個網域；寄到 Gmail 的測試信可能被擋，屬已知現象，不代表程式壞了。要驗證送達時可寄到 `delivered@resend.dev` 或非 Gmail 信箱。
