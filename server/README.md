# Othello Scout 棋譜管理

専用Worker `othello-scout-api` が公開ランキングを読み、対象者の最近の履歴から終了済み棋譜をD1 `othello-scout-raw` に蓄積する。管理画面は `/admin/`。収集の開始間隔と1回の工程数を設定する（本番の運用例は30分・600工程・内部20工程）。新規DBの初期設定は停止、1〜500位、1分戦・5分戦、5分間隔、20工程。手動の「1回実行」は停止中にも使える。時刻表示と「本日の取得」は日本時間。

## 取得元と確認方法

2026-12-01（日本時間）に公式ブラウザ版の公開通信と実応答を確認した。取得元は `src/quest.mjs` の登録表から選ぶ。追加する取得元は `pageSize`、`ranking(mode,page)`、`history(mode,player)`、`game(mode,id)` を実装する。登録済みは `quest` のみ。PlayOKへの通信はない。

| 段階 | 確認した通信 | 確認した内容 |
| --- | --- | --- |
| 順位表 | 公式ページのゲスト用 Socket.IO 0.9。公開ホスト `http://questgames.net:3002/socket.io/1/` の `xhr-polling`、イベント `25764636`、引数 `{gtype,page}` | 5分戦のページ0は `start=0`、1分戦のページ1は `start=20`。どちらも20人。`users[].id` を使い、表示順位は `start + 配列位置 + 1` |
| 履歴 | `GET https://questgames.net/games/{gtype}/{player}.json` | `gtype` は5分戦が `reversi`、1分戦が `reversi1`。`tokuchunjp` の実応答は順に30局・1局。`userId, gtype, games[].id` を確認 |
| 棋譜 | `GET https://questgames.net/game/{id}.json` | 上記の履歴から5分戦 `uq67qvt5gi8o` は60手、1分戦 `bll2a8yc1s9p` は47手。`id, gtype, finished, position.moves` を確認 |

順位表の旧WebサービスはHTTPを使用する。送るのは公開モードとページ番号および一時的なゲスト接続情報だけ。管理者認証情報を送る経路はない。履歴と棋譜は固定したHTTPSの取得先に限定し、リダイレクトを追跡しない。提供側がブラウザ版の終了を予告しているため、応答形式が変わった場合はログと再試行時刻を確認する。[公式ブラウザ版](https://questgames.net/reversi?lang=ja)・[公式クライアント](https://s3-ap-northeast-1.amazonaws.com/javascripts.wars.fm/reversi.js)・[利用規約](https://d26termck8rp2x.cloudfront.net/static/questterms/term_ja.html)

## 小分け収集とDB

Cronは毎分起動し、D1の開始状態・次の収集開始時刻・取得制限を確認する。1工程は順位表1ページ、1人分の履歴、棋譜1局のいずれか。1回の収集は1〜600工程。開始時にD1へ進捗を登録し、Cloudflare Queuesの `othello-scout-collection` が1〜20工程の内部処理を順番に呼び出す。各処理の完了時に次の通知を送るため、600工程でも次の分まで待たずに継続できる。通知が失われた場合はCronが2分後以降に復旧する。1回の収集が終わった後は設定した次の開始時刻まで待つ。収集が間隔より長引いても同じ取得元について重複起動しない。両モードが有効なら各工程で交互に進める。順位表は最大6リクエストとして予算を確保し、履歴・棋譜は1リクエスト。内部1処理の外部通信予算は最大40、工程間隔は750ms、新しい工程を始める時間上限は47秒。取得できるのは取得時点で履歴に残っている対局で、広い順位範囲を巡回する間に履歴から落ちる対局もある。

| テーブル | 用途 |
| --- | --- |
| `collector_settings` | 取得元、開始・終了順位、対象モード、開始間隔、収集工程数、内部処理上限、開始状態 |
| `collector_state` | 実行権、次回予定、再試行、最終実行、累積・日次件数、UTC日次実行枠、自動調整した工程上限、今回の収集進捗と通知予約 |
| `collector_cursors` | 取得元・モードごとに、次に読む順位、取得済みページの残りの選手、履歴の残りの棋譜ID |
| `raw_games` | 連番、取得元、元の棋譜ID、モード、起点の選手ID・順位、取得時刻、元のUTF-8 JSON文字列 |
| `collector_logs` | 最新300処理の日時・実行方法・段階・結果。画面に最新30件を表示 |
| `uploads`, `upload_parts` | PCで整理したファイルの登録状況、各分割の内容とハッシュ、確定日時 |

棋譜IDに一意制約はない。重複した履歴IDや同じ対局者同士から取れた棋譜もそのままINSERTする。重複排除、対称形の統合、分析ツリー生成はPC側の担当。取得したJSONは空白や未知のフィールドも保持する。各実行の終了時にD1の1トランザクションで生棋譜・カーソル・件数・ログを確定する。通信エラーで途中終了した場合も、既に成功した分を確定して失敗工程から再開する。失敗した書き込みは再取得できる。停止・設定変更・実行権の交代後に届いた古い通信結果は採用しない。順位範囲変更時は範囲内の選手・保留棋譜を保持し、範囲外だけを取り除く。

内部処理の開始は10秒以上空け、手動を含め最大1,440回/UTC日。30分・600工程では最大28,800工程/日で、全工程で棋譜を保存してログの削除も発生する場合、通常の収集側D1書き込みは約93,648行/日（管理・アップロード等も合算）。Queueは通常1440メッセージ×3操作＝4,320操作/日で、無料枠は10,000操作/日（再通知・再試行は追加）。Worker FreeのCPU制限などで実行が強制中断し、実行権がタイムアウトした場合、次回の内部工程上限を半分に下げる。小さい上限で20回連続成功すると1工程ずつ復帰する。管理画面には現在の実効上限と収集全体の進捗を表示する。403・429は最低24時間、より長い `Retry-After` があればその期限まで全取得を休止する。ネットワーク障害・仕様不一致は1〜60分の段階的な再試行。消失した個別履歴・棋譜（404/410）と未終了棋譜は記録して次へ進む。容量が増えたら管理画面で停止し、最終番号を控えて出力する。エクスポートでD1上の棋譜は削除されない。D1 Freeの1 DBは500 MB、無料の日次書き込み枠はアカウント合算で10万行で、超過時はクエリが失敗する。運用時はD1の容量・行数とWorkerのCPU使用量を確認する。[D1の上限](https://developers.cloudflare.com/d1/platform/limits/)・[D1の料金](https://developers.cloudflare.com/d1/platform/pricing/)・[Workersの上限](https://developers.cloudflare.com/workers/platform/limits/)・[Queuesの料金](https://developers.cloudflare.com/queues/platform/pricing/)

## ローカル実行・デプロイ

Node.js 24を使用する。リポジトリの `server/` で実行する。

```sh
npm ci
npm run admin:key
npm test
npm run db:local
npm run check
npm run dev
```

`admin:key` はランダムなパスワードを1回だけ端末に表示する。パスワードマネージャーに保存する。`.dev.vars` は照合値 `ADMIN_VERIFIER` のみを含み、既存ファイルがあると生成を中止する。ブラウザで `http://localhost:8787/admin/` を開き、ユーザー名 `admin` で認証する。テストは一時的なローカルD1と固定応答を使用する。

本番はCloudflareの **Othello Scout** アカウントを選ぶ。リポジトリの設定には同アカウントに作成したD1のIDを登録済み。別環境へ新設する場合は `npx wrangler d1 create othello-scout-raw` が返したIDをその環境の設定に指定する。

```sh
npx wrangler login
npx wrangler whoami
# 複数アカウントがある場合は CLOUDFLARE_ACCOUNT_ID を専用アカウントに設定
npm run db:remote
npx wrangler queues create othello-scout-collection
npx wrangler deploy --secrets-file .dev.vars
```

最初のデプロイ時に新しい `workers.dev` サブドメインを求められたら専用アカウントで設定する。既設環境を更新するときは `npm run deploy`。パスワードを更新する時だけ新しい照合値をWorkerのSecretへ登録する。`ADMIN_VERIFIER` はパスワードを鍵、UTF-8の `othello-scout/admin/v1` をメッセージとしたHMAC-SHA256の小文字16進値。鍵を紛失したら新しいパスワードで照合値を更新する。更新後は旧パスワードが使えなくなる。[Wrangler D1](https://developers.cloudflare.com/workers/wrangler/commands/d1/)・[デプロイ](https://developers.cloudflare.com/workers/wrangler/commands/workers/)

デプロイ後は `/health` の200、未認証の `/admin/` と `/api/status` の401、認証後の設定・件数を確認する。「1回実行」で順位表→履歴→棋譜の順に進み、最初の棋譜がダウンロードできる。「自動収集を開始」で定期実行を有効にする。

## 管理API

Googleログインの設定後は、管理画面を開くと「Googleでログイン」が表示される。管理APIではGoogleログインで発行したセッションまたは `Authorization: Bearer <整理ツールのパスワード>` を受け付ける。更新系は全て `X-Scout-Request: admin` が必要。ブラウザのOriginは同一オリジンに限定する。認証不要の `GET /health` は死活確認だけを返す。

### Googleログインの設定

1. Google Auth Platform の「クライアント」で、ウェブアプリケーション用のOAuthクライアントを作成する。承認済みのリダイレクトURIに `https://othello-scout-api.othello-scout-collector.workers.dev/admin/auth/google/callback` を登録する。アプリがテスト状態の場合は、管理者のGoogleアカウントをテストユーザーにも登録する。
2. WorkerのSecret `GOOGLE_ADMIN_AUTH` に `clientId`、`clientSecret`、許可するGoogleアカウントの `email`、管理画面の `origin`（HTTPS、末尾スラッシュなし）、32バイトの乱数を16進数にした `sessionKey` を含むJSONを保存する。設定値をリポジトリやログに出力しない。既存の `ADMIN_VERIFIER` はWindows整理ツール用に設定する。
3. 管理画面でGoogleログインとログアウトを確認し、Windows整理ツールおよび公開配布APIの動作を確認する。

GoogleのIDトークンの署名、発行者、対象クライアント、期限、nonce、および許可メールアドレスを確認してから、4時間有効のセッションを発行する。Googleログインへ移行する前は既存のHTTP Basicを利用できる。`GOOGLE_ADMIN_AUTH` を設定すると管理画面と管理APIのHTTP Basic認証が無効になる。[Google OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect)

| メソッド・パス | 用途 |
| --- | --- |
| `GET /api/status` | 設定、件数、次回予定、モード別カーソル、ログ、直近20件のアップロード |
| `PUT /api/settings` | JSON例 `{"rankFrom":1,"rankTo":200,"modes":[1,5],"interval":30,"roundSize":600,"batchSize":20}`。順位1〜10,000、開始間隔1〜1,440分、1回1〜600工程、内部1〜20工程 |
| `POST /api/collector/start`, `/stop`, `/run` | 開始・停止、または1回の手動収集を通知する。手動実行は `outcome=queued` または `waiting` を返し、進捗は `GET /api/status` で取得する |
| `GET /api/raw/export?after=0&limit=20` | 連番順のNDJSON（1〜50局）。`X-Export-Head` で上限を固定し、次ページは `head` と `X-Next-After` を渡す。`X-Has-More` がfalseで完了 |
| `POST /api/uploads` | `{"id":"<最終チェーン>","name":"games.ndjson","size":123}`。同じIDなら受信位置 `received` を返す |
| `PUT /api/uploads/{id}/part?offset=N` | UTF-8 NDJSON本文と `X-Part-SHA256`。先頭から連続するバイト位置で送る。同じ内容の再送は冪等 |
| `POST /api/uploads/{id}/publish` | 宣言サイズ・最終チェーン・行数を照合して確定 |
| `GET /api/uploads/{id}/part?offset=N` | 確定済みの分割を取得。`X-Next-Offset`、`X-Has-More`、`X-Part-SHA256` を返す |

生棋譜のNDJSONは各行の `raw_json` をもう一度JSONとして読むと取得元の棋譜になる。新着を別途出力するときは保存済みの最終 `after` から `head` を付けずに再開する。範囲不正は400/409。

整理済みデータはUTF-8のNDJSON（BOMなし、LF/CRLF、最終改行任意）。1局の最小例は `{"source":"quest","id":"example","mode":5,"moves":[37,43,-1]}`。着手はa1=0〜h8=63、パス=-1。追加の項目はそのまま保持する。アップロード単位は32 MiB、分割は64 KiB・256行まで。大きいデータセットはPCで複数ファイルに分けて登録する。UIは改行で分割し、各分割のSHA-256を検証する。初期値は64文字の0。各分割で `SHA256(前の16進値 + ":" + 分割の16進値)` を取り、最終値をIDとする。順序や内容が異なる場合は確定できない。ファイル名をパスに使わず、受信したデータをSQLやスクリプトとして実行しない。過去の確定版を保持し、未完了版はダウンロード対象外。登録済みデータへのアクセスは管理者限定。

## 整理済み差分配布（v2）

[差分配布API・D1・運用手順](DISTRIBUTION.md) を参照。旧アップロード形式は使用しません。

## 収集NGリスト

実際に確認済みの Quest HTTP 200 `{"error":"Game not found"}`、または個別履歴・棋譜のHTTP 404/410（Retry-Afterなし）を受けると、対象ユーザーを永続的なNGリストに登録します。1分戦・5分戦で共通（IDの大小文字を区別しない）で、残りのそのユーザーの棋譜を飛ばし、ランキング再取得時にも除外します。保存済み生棋譜には手を加えません。429・403・通信障害・未知の応答形式は従来どおり再試行待ちとし、NGには登録しません。

管理画面の「収集NGリスト」で登録日時・方法・理由を確認できます。クエストIDを入力して手動追加でき、一覧の行またはID指定で解除できます。手動追加時に同じIDが登録済みの場合は、その記録を維持します。
