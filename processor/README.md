# Othello Scout Processor（Windows版）

管理サイトの生棋譜NDJSONを、同サイトの整理済み棋譜アップロード用NDJSONに変換するローカルのWindowsツール。Windows x64向けの単体EXEを [GitHub Releases](https://github.com/shinp-dev/othello-scout/releases) から取得する。別途.NETのインストールは不要。ツールはインターネットへの通信を行わない。

## 操作

1. [管理画面](https://othello-scout-api.othello-scout-collector.workers.dev/admin/) の「生棋譜のエクスポート」で、必要な分割ファイルを保存する。
2. `OthelloScoutProcessor.exe` を起動する。`ファイルを追加` で複数ファイルを選択するか、`フォルダーを追加` でその直下のNDJSON/JSONLファイルをまとめて追加する。ファイル・フォルダーのドラッグ＆ドロップにも対応する。
3. 保存先を選択するかフォルダーのパスを入力し、`変換を開始` を押す。完了後、新規の出力フォルダーにある `scout-processed-*.ndjson` をすべて管理サイトにアップロードする（1ファイルずつ）。
4. 必要に応じて `report.json` の件数、`issues.log` の除外理由を確認する。

追加入力を処理する場合は、過去の生棋譜をすべて再入力するか、前回の整理済み `scout-processed-*.ndjson` **全分割** と今回の生棋譜を同時に選択する。最新出力一式を新しい集計用スナップショットとして用いる。管理サイトはアップロード済みの各ファイルを保持するため、同一の集計で旧スナップショットと新スナップショットを重ねて数えないこと。以前に矛盾したIDを確認し直す場合はその生棋譜も再入力する。

## 棋譜の整理ルール

- 同じ `source + source_game_id` は同一対局とみなす。取得した人が黒側か白側か、収集日、順位、ファイル、連番によって別対局にはならない。
- 着手列が完全に一致していても対局IDが異なるものは別対局として残す。対戦者の組み合わせやレート、日付、進行の一致で重複を判定しない。
- 同じ対局IDで、持ち時間・日時・黒白・合法な正規化着手・既知レート・終局情報が矛盾するものは、そのIDを出力から除き、理由を記録する。片方にだけある任意のレートや終局情報は補完する。
- 標準オセロの初期配置（白d4/e5、黒e4/d5）、黒先手、a1=0から行方向に0〜63、パス=-1。初手C4、D3、E6、F5を区別せずF5に統一するため、恒等変換・180度回転・主対角線反転・副対角線反転の4つから1つを選び、対局の全着手に同じ変換を適用する。
- パスの明記有無にかかわらず、合法手を盤面から再現してパスを補完する。違法な着手、不正なパス、壊れたJSONは除外して記録する。未終了、記録着手なし、XOTフラグや指定初期局面など標準以外の棋譜は対象外として記録する。
- 時間切れ・投了等で空きマスがある終了済み棋譜は、実際に記録された合法な着手まで集計できる。盤面終局の勝敗は石数差、それ以外は双方のレートが逆方向に変動した場合だけ推定する。推定できない場合はnull。
- 対応取得元は現時点でオセロクエスト（`quest`）のみ。着手を正規化しても黒白・各プレイヤーの対局開始時レートを維持する。

## ファイル仕様

入力は管理サイトの生棋譜エクスポート仕様（`source,source_game_id,mode,raw_json`）またはこのツールの `schema=1` の整理済みNDJSON。各行が1局。出力はUTF-8、BOMなし、LF改行、1ファイル最大32 MiB、1行最大64 KiBで管理サイトの現在のアップロード仕様に対応する。

出力例（短い記録済みの部分棋譜）。

```json
{"schema":1,"source":"quest","id":"example","mode":5,"date":"2026-12-01T08:00:00.0000000Z","black":"player_a","white":"player_b","br":2100.25,"wr":2000,"br_after":2101.75,"wr_after":1998.5,"result":1,"result_source":"rating_delta_inferred","final_status":"LOSE:TIMEUP","moves":[37,43,18]}
```

| 項目 | 内容 |
| --- | --- |
| `source,id,mode` | 取得元、元の対局ID、1分戦/5分戦（整数） |
| `date` | UTCの対局開始日時 |
| `black,white` | 黒白のプレイヤーID（Questの大小文字表記を小文字に統一） |
| `br,wr,br_after,wr_after` | 黒白の開始時・対局後レート。不明値はnull、小数を保持 |
| `result,result_source` | 黒勝ち1、白勝ち-1、引分0、未確定null。board / rating_delta_inferred / unknown |
| `final_status` | 元棋譜に記録された終局状態。取得できない場合null |
| `moves` | F5統一後の着手列。パスは-1 |

出力順は取得元・対局IDの順で安定している。保存途中のデータは一時フォルダーに置き、変換全体が完了してから出力フォルダーに確定する。処理中断やI/Oエラー時は確定済みの過去ファイルや入力を上書きしない。`report.json` は有効行数、同一IDの重複行数、矛盾した対局数、不正行数、対象外行数、出力局数、処理時間を記録する。`issues.log` は除外理由と入力ファイル・行番号の一覧（JSON Lines）。元棋譜の着手時間等は生データ側に残る。

## 開発

.NET 10 SDK。ルートディレクトリで実行する。

```powershell
dotnet run --project processor/tests/Scout.Processor.Tests/Scout.Processor.Tests.csproj -c Release
dotnet run --project processor/tests/Scout.Processor.Tests/Scout.Processor.Tests.csproj -c Release -- --benchmark
dotnet publish processor/src/Scout.Processor.Windows/Scout.Processor.Windows.csproj -c Release -r win-x64 --self-contained true -o processor/dist -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true -p:DebugType=None -p:DebugSymbols=false
```

バッチ処理でも `OthelloScoutProcessor.exe --convert <既存出力先フォルダー> <入力ファイル> [追加入力ファイル...]` を利用できる。終了コードは0=棋譜出力あり、1=変換失敗、2=引数不足、3=変換完了だが棋譜出力なし。GUI版のためコンソール表示に依存せず、結果フォルダーの `report.json` を参照する。

WindowsのGitHub Actionsが回帰テストと単体EXEの生成を行う。`processor-vX.Y.Z` タグで実行される場合は同じビルド結果をGitHub Releaseへ公開する。

## v2 サーバー差分同期

最新版は [差分同期ガイド](DIFFERENTIAL.md) を参照してください。以下の旧ローカル変換は比較・検証用です。
