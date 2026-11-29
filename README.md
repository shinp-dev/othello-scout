# Othello Scout

個人用の軽量棋譜研究サイト。Edax・LLM・サーバーDB不要。

## GitHub Pages
Settings → Pages → Build and deployment → Deploy from a branch → main / (root) → Save。
公開後の予定URL: https://shinp-dev.github.io/othello-scout/

サイト自体は公開になる場合があります。棋譜キャッシュと研究メモはブラウザの localStorage にのみ保存され、リポジトリには送信されません。端末間同期はありません。

## 機能
- オセロクエストの5分・1分対局の履歴・終了済み棋譜を取得（HTTPS）
- 盤面上の着手採用率、分岐、実戦棋譜再生、パス
- 対象者の黒白・相手レート帯・期間フィルター、対称形の統合
- 勝率、レート、序盤・中盤・終盤の統計、アカウント別メモ
- 端末内キャッシュ（最大300局/ID・モード）、JSON・CSV出力

採用率は取得済み棋譜の観測頻度であり、将来の着手確率を保証しません。

## 取得方法
クエストIDを入力して「取得・分析」。公開APIを直接呼び出します。GitHub Pages は静的配信のため、API側がCORSを許可しない場合はブラウザからの直接取得ができません。現時点でライブ通信・CORSは未確認です。

直接取得できない場合は、標準ライブラリのみのPC用取得スクリプトを実行:
```sh
python collect.py YOUR_QUEST_ID --mode reversi --limit 30
```
生成された JSON をサイトで「JSONを読み込む」から開いてください。対象者ID・モードも設定してください。スクリプトは順次取得し、各リクエストの間隔を空け、429等で中断します。同じ出力ファイルを再利用して差分取得できます。

「サンプルで確認」は匿名化済み棋譜1局で通信なしに動作します。本人が公開した情報など、確認できる情報に限り、個人用プレイヤー名簿へ手入力できます。自動照合・共有は行いません。個人情報の無断共有は避けてください。

## Android アプリ（Othello Scout 0.2.0）
- パッケージ: `com.shinpstudio.othelloscout`、Android 8.0以上。
- Web版と同じHTMLをAPKへビルド時に同梱。サンプル・保存済み棋譜・研究メモはオフラインで利用できます。
- 取得・分析はAndroidのHTTPS通信を利用し、Web版のCORS制約を回避します。通信先は questgames.net の公開棋譜・履歴JSONに限定。API自体の拒否や停止、取得上限は回避しません。
- JSON読み込み・JSON/CSV書き出しはAndroidのファイル選択画面を利用。Web版とのキャッシュ・メモの自動同期はありません。
- インターネット以外の追加権限は不要。公開棋譜の取得は研究目的・終了済み棋譜のみ。

### APKのビルドとインストール
JDK 17、Gradle 8.9、Android SDK Platform 35を用意し、リポジトリのルートで:
```sh
gradle -p android :app:assembleDebug
adb install -r android/app/build/outputs/apk/debug/app-debug.apk
```
Android Studioで `android/` を開いてビルドすることもできます。
GitHub Actions の Android APK ワークフローから `othello-scout-debug` を取得できます。CIのデバッグ署名鍵は実行ごとに変わる場合があるため、継続利用には同じPCのデバッグ鍵でビルドするか、専用の署名鍵を設定してください。異なる署名のAPKは上書きできません。データ消失を避けるため、削除前に棋譜をJSON出力してください（メモは別途控える必要があります）。

公開APIへの実通信・実機操作は別途検証が必要です。

### 個人用プレイヤー名簿
- クエストIDごとに本名・表示名、X/Twitterのユーザー名（@IDまたはプロフィールURL）、共通メモを任意で登録・編集・削除できます。
- 棋譜取得前でも登録でき、ID・名前・X・共通メモから検索し、分析対象を選べます。
- 5分・1分で共通の名簿です。既存のモード別研究メモは変更しません。
- 名簿は端末内localStorageのみに保存し、自動特定・外部検索・同期・共有はしません。棋譜JSON/CSVやLLM用コピーにも含めません。アプリ削除やサイトデータ削除で消えるため注意してください。
