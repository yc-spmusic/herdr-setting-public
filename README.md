# herdr Studio 設定（夥伴版）

這是 [herdr](https://herdr.dev) 桌面版的 Studio 版面與 mods：專案側欄、啟動器、Agent SDK 聊天（Claude Agent SDK）、用量列。

這個 repo 由維護者的私人設定自動產生，請不要直接在這裡改；有問題開 Issue。

## 安裝

1. 先安裝並開過一次 herdr-app（設定資料夾：Windows `%USERPROFILE%\.config\herdr-app`，macOS/Linux `~/.config/herdr-app`）。
2. 把本 repo `config/` 底下的內容複製進那個資料夾（覆蓋同名檔）。
   - `studio/projects.json` 是空的範本：**已經有自己的專案清單就不要覆蓋它**。
3. 聊天功能需要 Node.js 18+：在 `studio/chat` 裡跑 `npm install`。
4. 在 herdr 的設定把版面切成 **Studio**。

## 金鑰

`studio/profiles.json` 不含任何環境變數。需要 API key 的設定檔，在 herdr 裡用「新增 API key Agent」建立，金鑰只寫成 `${env:名稱}`，真正的值放在你自己電腦的環境變數。

## 更新

重新拉這個 repo，再做一次第 2、3 步。
