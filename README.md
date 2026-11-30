# Othello Scout 0.3.0 — 研究UI サンプル版

アカウント分析、レート帯分析、盤面研究を独立した画面に再構成しました。通常対局の合法な合成棋譜240局（1分・5分各120局）をオフラインで使用します。実在の対局者や実戦統計ではありません。従来のQuest API取得・JSON入出力はこの版の画面から外しています。外部DB同期は未接続です。

- アカウント分析：ID検索・勝率・対局時レート推移・黒白別統計・履歴。個人メモはダイアログ内。
- レート帯分析：対象レート範囲と相手レート下限、1分・5分比較。現在は条件に合う対局の両者の着手を集計します。
- 盤面研究：採用率（上段）・AI評価（下段）、手番、実戦勝率、分岐移動、棋譜再生。未評価は「—」。採用率は実測出現頻度であり、勝率とは別です。
- Android：SQLiteを原本とし、条件別の16手順深までの分岐キャッシュを固定長バイナリ・AtomicFileで保存。より深い分岐は必要時に抽出。ブラウザ版はIndexedDB。現段階ではサンプル規模のJS集計で、ネイティブ集計・増分更新・mmapは未実装。
- 旧個人メモは読み取り時に引き継ぎ（旧データは削除しません）。ネットへの送信なし。

## Androidビルド

JDK 17、Gradle 8.9、Android SDK 35。リポジトリのルートで実行。

```powershell
gradle -p android :app:assembleDebug
adb install -r android/app/build/outputs/apk/debug/app-debug.apk
```

### Edax・BOOK同梱版（Android）

既存の非公開 reversi-review-overlay リポジトリの完全なローカルチェックアウトを使用します。NDK 27.3.13750724、CMake 3.22.1も必要です。

```powershell
gradle -p android :app:assembleDebug "-PedaxSource=D:/reversi-review-overlay"
adb install -r android/app/build/outputs/apk/debug/app-debug.apk
```

ビルド時に既存のネイティブCブリッジを再利用し、分割ZIPから eval.dat・depth40.book・tiger.book を展開してSHA-256を確認後、APKに同梱します。端末起動時の外部ダウンロードはありません。評価はBOOK優先、未収録手は探索、空き8以下では完全読みを試行します。評価は非同期・キャンセル可能で、局面別のメモリキャッシュを保持します。探索値に推定が含まれる場合は明示します。通常ビルドやWeb版にはEdaxがなく、架空の評価値は表示しません。

Edax版のビルド・実機評価は未検証です。エンジン及び既存JNIブリッジ由来のコードについては [reversi-review-overlay のライセンス](https://github.com/shinp-dev/reversi-review-overlay/blob/main/LICENSE)・[NOTICE](https://github.com/shinp-dev/reversi-review-overlay/blob/main/NOTICE.md) に従い、配布時には対応するソースとライセンスを提供してください。

## 検証

```sh
node tests/scout-core.test.cjs
```

合成棋譜の合法性・終局・勝敗、キャッシュの集計結果を直接集計と比較します。Androidの実機およびCloudflare接続は別途検証が必要です。
