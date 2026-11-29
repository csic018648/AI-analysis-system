# TruthLens 真偽鑑定

把可疑的**影片、圖片或新聞訊息**丟進去，TruthLens 會用**你自己的 AI 模型**（Claude、Gemini、ChatGPT，或任何 OpenAI 相容服務）幫你判斷它是不是 AI 生成或造假，並列出：

- **結論**：AI 生成／很可能 AI／無法確定／很可能真實／真實，以及 AI 機率 %
- **判斷為假的證據**：在第幾格、幾秒、畫面哪個位置（直接在影格上框出來），哪裡不對勁、為什麼
- **支持為真的證據**：哪些細節符合真實拍攝
- **本地技術鑑識**：檔案中繼資料（C2PA 內容憑證、AI 工具標記、相機型號、GPS、編碼軟體）、感光雜訊、影格閃爍、ELA 錯誤等級分析圖
- **下一步查證建議**：以圖搜圖、內容憑證檢查等
- 新聞／訊息模式：逐條查證每個說法、可疑話術、可信來源（可讓模型聯網查證）

可在**手機、平板、電腦**的瀏覽器使用，也能「安裝」成 App（PWA），在手機上從相簿或其他 App 直接「分享」影片到 TruthLens。

## 為什麼這樣設計

| 設計 | 原因 |
|---|---|
| 純瀏覽器網頁 App（PWA），不需要後端 | 任何裝置都能用、免安裝；部署到 GitHub Pages 免費 |
| 自帶金鑰（BYOK） | 金鑰只存在你自己的裝置，檔案直接從你的裝置送到 AI 供應商，不經過第三方伺服器 |
| 多模型交叉驗證 | 不同模型擅長的地方不同，同時跑多個可降低誤判；意見分歧時會自動降低信心 |
| Gemini 直接看完整影片（含聲音） | 能分析口型、聲音、動作連貫性，是影片鑑定最強的方式；其他模型則看均勻擷取的影格 |
| 本地鑑識一定會跑 | 中繼資料裡的 AI 標記（如 C2PA / IPTC「trainedAlgorithmicMedia」、Sora、Midjourney、Stable Diffusion 參數）是最硬的證據；沒有設定任何金鑰也能用 |
| 結構化輸出（JSON Schema） | 讓每個模型的回答都是固定格式，報告才能精確標出影格與位置 |

## 快速開始

### 方法 A：放到 GitHub Pages（推薦，手機也能安裝成 App）

1. 把這個分支合併到 `main`。
2. 到 GitHub 專案 **Settings → Pages → Build and deployment → Source** 選 **GitHub Actions**。
3. 推送後 `.github/workflows/pages.yml` 會自動部署，網址類似 `https://<你的帳號>.github.io/AI-analysis-system/`。
4. 用手機打開這個網址 →（iPhone Safari）分享 →「加入主畫面」；（Android Chrome）選單 →「安裝應用程式」。

### 方法 B：在自己電腦上跑

```bash
node server.js          # 需要 Node.js 18+，不用安裝任何套件
```

畫面會顯示 `http://localhost:8080/`（電腦）和 `http://192.168.x.x:8080/`（同一個 Wi-Fi 的手機）。
（用區網 http 開啟時無法安裝成 App 與使用「分享到」，其他功能都正常。）

### 設定模型

右上角 ⚙️ → 填入你的 API 金鑰 → 按「測試連線」（會自動列出你帳號可用的模型並選擇最強的）：

| 供應商 | 取得金鑰 | 預設模型 |
|---|---|---|
| Claude（Anthropic） | https://console.anthropic.com/settings/keys | `claude-opus-5-5` |
| Gemini（Google） | https://aistudio.google.com/apikey | `gemini-2.5-pro`（按測試連線會自動換成你帳號可用的最新 Pro 版） |
| ChatGPT（OpenAI） | https://platform.openai.com/api-keys | `gpt-5` |
| OpenAI 相容 | OpenRouter、xAI、本機 Ollama / LM Studio 等 | 自行輸入（需支援圖片輸入） |

> 注意：ChatGPT Plus / Claude Pro / Gemini Advanced 這類**聊天訂閱方案不含 API 額度**，需要在上面的開發者平台另外開通 API（依用量計費）。

## 使用方式

1. **影片／圖片**：拖放、點選、貼上（Ctrl+V），或在手機上從其他 App「分享」給 TruthLens。可以在「補充背景」寫下它聲稱的內容（例如「說是昨天台北的地震」），模型會一併檢查合不合理。
2. 勾選要用哪些模型（可多選）→ 按 **開始鑑定**。
3. 看報告：點證據旁的影格可放大，同時預覽影片會跳到那個時間點。
4. 可下載 Markdown / JSON、列印存 PDF、分享；所有報告會留在「歷史紀錄」（只存在這台裝置）。

**文字／新聞模式**：貼上訊息內容或網址，也可附截圖；勾選「允許模型聯網查證」可讓 Claude（網路搜尋）或 Gemini（Google 搜尋）實際查資料並附上來源。

## 設定選項

- 影片擷取影格數（6–24）、影格解析度（768–1568 px）：越多越準確，但花費越高。
- Gemini 完整影片分析：14 MB 以下直接附在請求中；更大的影片會透過 Gemini File API 上傳（上傳失敗會自動改用影格）。
- 記住金鑰：取消勾選則只在本次瀏覽器分頁有效。

## 準確度與限制（請務必了解）

- 沒有任何工具能 100% 判斷真假。最新的 AI 影片已經非常逼真，模型可能漏判；低畫質、重度壓縮的真實影片也可能被誤判。
- 中繼資料**有**AI 標記是強證據；**沒有**中繼資料不代表是 AI（LINE、FB、IG、TikTok 都會清除）。
- 本地像素統計（雜訊、閃爍、ELA）是弱訊號，只作輔助。
- 重要事情請搭配：以圖搜圖找最早出處、官方或可信媒體報導、事實查核機構（台灣事實查核中心、MyGoPen、Cofacts）。

## 專案結構

```
index.html, css/style.css     介面（手機優先、深色主題、可列印）
js/app.js                     主流程：上傳 → 本地鑑識 → 多模型並行 → 整合報告
js/providers.js               Claude / Gemini / OpenAI / 相容 API 呼叫、模型清單、錯誤處理
js/prompt.js                  鑑識提示詞、JSON Schema、結果正規化
js/metadata.js                MP4/MOV/JPEG/PNG/WebP 中繼資料解析（C2PA、EXIF、AI 工具標記）
js/media.js                   影格擷取（含 iOS Safari 相容處理）
js/forensics.js               雜訊估計、影格閃爍、ELA 與雜訊殘差圖
js/report.js                  報告呈現與匯出
js/store.js                   設定（localStorage）與歷史紀錄（IndexedDB）
js/i18n.js                    繁中 / 简中 / English
sw.js, manifest.webmanifest   離線快取、可安裝 App、手機「分享到 TruthLens」
server.js                     零依賴本機伺服器
tests/                        單元測試 + Playwright 端對端測試（模擬 AI API 回應）
```

## 測試

```bash
npm test      # 第一次會用 ffmpeg + Python(Pillow, numpy) 產生測試影片/圖片
```

測試涵蓋：中繼資料解析（AI 標記影片、手機影片、Stable Diffusion PNG、相機 JPEG）、三個模型並行且其中一個失敗、手機版（iPhone 13 模擬）、僅本地鑑識、WebM、新聞查證＋聯網、設定與測試連線、語言切換、離線。AI API 在測試中是模擬的；若要實際呼叫 Claude：`TRUTHLENS_LIVE=1 ANTHROPIC_API_KEY=... npm test`。

## 隱私

- API 金鑰存在瀏覽器 localStorage（或選擇只存本次分頁），不會上傳到任何地方，除了它所屬的 AI 供應商。
- 影片／圖片在你的裝置上處理，只有擷取的影格（Gemini 模式為完整影片）會送到你選擇的 AI 供應商，並受該供應商的資料政策規範。
- 「匯出設定」的檔案包含金鑰，請勿分享。
