# Othello Scout

個人用の軽量棋譜研究サイト。Web版は統計・棋譜再生、Android版はEdaxの局面解析にも対応。

## 棋譜の収集・管理サーバー

専用のCloudflare WorkersとD1で、オセロクエストの生棋譜を収集します。管理画面で収集条件を設定し、棋譜を分割してPCに取り出せます。設置・操作・API仕様は [server/README.md](server/README.md) を参照してください。

Windows用の [棋譜整理ツール](processor/README.md) は、管理画面から保存した生棋譜を複数まとめて検証し、同一対局IDの重複を除き、初手F5へ盤面を統一したアップロード用NDJSONを作成します。単体EXEは [GitHub Releases](https://github.com/shinp-dev/othello-scout/releases) から取得できます。

## 報告書

- [2026年12月2日：整理済み棋譜の差分管理移行報告書](docs/reports/2026-12-02-incremental-distribution.md)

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

## Android アプリ（Othello Scout 0.3.2）
- パッケージ: `com.shinpstudio.othelloscout`、Android 8.0以上。
- 全ユーザー一覧の「整理済み棋譜を取得・更新」から公開配布APIの未取得差分のみを取得し、端末SQLiteへ保存します。取得済み棋譜・研究メモはオフラインで利用できます。
- Androidは配布棋譜専用です。Questへの直接取得、個人取得データとの切り替え、旧JSON読み込みは廃止しました。従来のWeb版の取得・読み込み機能は変更しません。
- 既存の配布SQLite・プロフィール・メモ・Edax設定は上書き更新で保持します。旧個人取得キャッシュは研究対象から外しますが、自動削除しません。
- JSON/CSV書き出しはAndroidのファイル選択画面を利用。Web版とのキャッシュ・メモの自動同期はありません。

### APKのビルドとインストール
JDK 17、Gradle 8.9、Android SDK Platform 35を用意し、リポジトリのルートで:
```sh
gradle -p android :app:assembleDebug
adb install -r android/app/build/outputs/apk/debug/app-debug.apk
```
Android Studioで `android/` を開いてビルドすることもできます。
GitHub Actions の Android APK ワークフローは、別の非公開リポジトリのAPKを取得できないため `othello-scout-ui-only-debug`（Edaxなし）のみを生成します。CIのデバッグ署名鍵は実行ごとに変わる場合があるため、継続利用には同じPCのデバッグ鍵でビルドするか、専用の署名鍵を設定してください。異なる署名のAPKは上書きできません。データ消失を避けるため、削除前に棋譜をJSON出力してください（メモは別途控える必要があります）。

公開APIへの実通信・実機操作は別途検証が必要です。

### 個人用プレイヤー名簿
- クエストIDごとに本名・表示名、X/Twitterのユーザー名（@IDまたはプロフィールURL）、共通メモを任意で登録・編集・削除できます。
- 棋譜取得前でも登録でき、ID・名前・X・共通メモから検索し、分析対象を選べます。
- 5分・1分で共通の名簿です。既存のモード別研究メモは変更しません。
- 名簿は端末内localStorageのみに保存し、自動特定・外部検索・同期・共有はしません。棋譜JSON/CSVやLLM用コピーにも含めません。アプリ削除やサイトデータ削除で消えるため注意してください。

### Edax 局面解析
Android版は Reversi Review Overlay のビルド済みAPKから Edax JNI・eval.dat・2種類の定石ブックをビルド時に取り込みます（実行時の追加ダウンロード不要）。既定の参照先はこのリポジトリと同じ親フォルダの `reversi-review-overlay/app/build/outputs/apk/debug/app-debug.apk`。別の場所なら `-PscoutEdaxApk=絶対パス` を指定してください。EdaxなしのUIビルドは明示的に `-PscoutWithoutEdax` を指定します。EdaxはGPLv3で、対応ソース・改変内容は https://github.com/shinp-dev/reversi-review-overlay の third_party/edax と analysis/edax にあります。配布時には対応ソースと評価データ・ブックのライセンスを確認してください。

局面ごとに「この局面を解析」を押すと合法手のEdax評価を表示します。設定は両研究画面で共通。盤面の2ビットボード・手番・実効解析設定・APK SHA-256をキーに最大512局面を端末に保存し、同じキーの解析中リクエストも重複実行しません。レート帯・アカウント・棋譜の違いはキーに含めません。
