# SHHer — 急診醫學住院醫師 CBME 評核系統

## 專案概況
- 整個系統只有一個檔案 `index.html`（HTML + CSS + JS 全在裡面），由 GitHub Pages 從 `main` 分支發布。
- 例外：`automation/` 放 Google Apps Script 的班表同步程式（`schedule_sync.gs`、`appsscript.json`、設定步驟 `README.md`），由管理員手動貼到 Apps Script。
- 資料存在 Firebase Firestore，透過 REST API 存取（不用 SDK），設定在 `FB_CONFIG`。
- 使用者：主治醫師（多半用手機填評核）、系統管理員（密碼登入後可見進階功能）。
- 使用者在手機上審閱你的修改，也不一定會讀程式碼。

## 每次修改的硬性規則
1. 只在現有的 `index.html` 上修改，不可整個重寫或分段重建。
2. `openM()`、`closeM()`、`toggleMode()`、`applyMode()` 是核心函數，絕對不能遺失。
3. 推送前必須：
   - 抽出 `<script>` 內容，用 `node --check` 驗證語法；
   - 執行 `node smoke_test.js index.html`，必須全部通過。
   新功能或修 bug 時，在 `smoke_test.js` 補上對應的測試情境。
4. 使用者一次提出多項需求時，一批最多 3–4 項；一批完成並經使用者確認後再做下一批。
5. 每次改版：側邊欄 `sb-tag` 與 `<title>` 的版本號加 0.01（目前 v5.33）；commit 訊息格式為「vX.XX 改了什麼」。
6. 推送後用繁體中文、白話說明：改了什麼、可能影響誰、使用者該怎麼驗證。
7. 不要把個資、病歷號、金鑰或密碼寫進 commit 訊息、PR 說明或新檔案（這個 repo 是公開的）。

## 資料與同步的設計（不要改回舊做法）
- **學員以姓名辨識。** 單字母代碼（A/B/F…）只在解析班表時使用，而且只比對在職（非畢業）學員。比對不到或同時符合多人時，略過該欄並回報原因，絕不按欄位位置猜。
- 內部 `id` 串起評核、班表與 CCC 紀錄，不可更改。改名只改 `n`。
- 同名視為同一人：新增時擋下重複姓名；已存在的同名重複用 `mergeDupResidents()` 合併。
- **雲端是名單的唯一依據。** `DEF_RES` / `DEF_ATT` 只用來初始化空資料庫、補回遺失的姓名。不可再用它們重建名單，否則刪掉的人會復活、畢業生的代碼會被填回。
- **差異同步。** `autoSync()` 只上傳和 `SYNC_BASE`（上次同步時的雲端快照）不同的部分：逐筆 residents / attendings、班表逐日（`config/schedule` 的 `data.<日期>`）、設定逐欄（`config/cfg`）。不可恢復「整批上傳 RES / ATT / SCHED / CFG」，那會讓舊裝置覆蓋別人的新資料。
- 修改本機資料後呼叫 `save()` 即可，它會自動排程差異上傳。
- 評核用 `saveCloud()` / `deleteAssessCloud()`；失敗會進 `PENDING_ASSESS` 佇列自動重試，不可改回靜默失敗。
- **評核增量下載。** `syncDown()` 透過 `pullAssessments()` 只查 `upd` / `id` 大於上次同步點的評核（`:runQuery`），刪除靠 `config/assessDel` 的刪除紀錄；首次、每 7 天、或按「完整重新下載」才讀全部。每次上傳要經 `pushAssess()`（寫 `upd`），刪除要經 `pushAssessDelete()`（先寫刪除紀錄）。不可改回每次開頁下載全部評核。
- `syncDown()` 用三方合併（`merge3Records` / `merge3Map`）：本機尚未上傳的修改保留，其餘以雲端為準。
- **班表自動同步。** Apps Script 每天讀「本月＋下個月」的來源（`CFG.schedSrc`），只 PATCH 試算表上出現的日期（`config/schedule` 的 `data.<日期>`），紀錄寫在 `config/schedLog`。主治醫師一律以「該月試算表的代碼→姓名」再以**姓名**對應系統，對不上就略過並記錄，絕不以系統代碼猜。解析核心在 `index.html` 與 `schedule_sync.gs` 各有一份（`==SCHED-CORE-BEGIN/END==` 之間），兩份必須一字不差（smoke_test 會檢查）。不讀試算表的電話欄。
- **評核日期要對上班表。** 「已填」以「日期＋主治＋學員」完全符合班表判斷。所有「填這一班」的按鈕一律走 `openAssessFor()`（同步設定表單並鎖住日期），不可再用 setTimeout 或讓 `onAttChange()` 蓋掉帶入的日期。自動日期用 `autoAssessDate()`（優先這位學員未評的班），日期對不上任何班時要提醒（`renderDateCheck()`、`v0()`、感謝頁）。
- **每月班表自動找檔。** Apps Script 依檔名（預設「雙和{ROC}-{MM}急診值班表」，指令碼屬性 `SCHED_TITLE` 可改）在雲端硬碟找該月試算表，只認完全相同的標題，多份同名就停下記錄、不猜；找到的網址存在 `CFG.schedAuto.<YYYY-MM>`（值變了才寫）。手動貼的 `CFG.schedSrc` 優先。下個月找不到時安靜略過。
- **每月班表連結**在「班表」頁（`#sched-src-card`，依畫面上的月份），存在 `CFG.schedSrc`；系統管理員頁只留提醒與連結。
- **主治醫師離職**用 `att.left=true`（`leftAt` 日期），不要刪除：評核全部保留，統計與學員報告照常顯示；選擇身份、填答選單、未填答名單、提醒都要排除（`attActive()`）。歷史紀錄篩選仍列出並標「已離職」。
- **手動貼上班表**不再貼醫師姓名表：用 Apps Script 同步時存下的 `CFG.schedNames.<YYYY-MM>`（代碼→姓名）以姓名對應；該月沒有表才暫用系統代碼並顯示紅字警告。
- **CCC 等級**：EPA 與 Milestone 都是 1–5 分、0.5 一階（CCC 試算表的格式），EPA 以字串存（'3.5'）；舊資料的 2a/2b/3a/3b/3c 仍可讀（2a/2b→2、3a/3b/3c→3），但不再輸入（`epaToNum()`）。CCC 分數只用「CCC 貼上」匯入成 `cccHistory`；不再有手動 EPA 等級與「獨立診/留觀/九診」手動設定（v5.33 移除）。
- Firestore 免費額度每日 2 萬次寫入；任何可能大量寫入的改動都要先說明預估寫入量。

## 測試
- `smoke_test.js` 內含一個記憶體中的 Firestore REST 模擬器，會重播多裝置同步、班表比對、合併等情境。
- 用法：`node smoke_test.js index.html`，最後一行需為「✅ N passed, 0 failed」。
