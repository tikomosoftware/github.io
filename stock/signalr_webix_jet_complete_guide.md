# ASP.NET Core SignalR × Webix Jet (TypeScript) 画面同期システム 統合設計・実装ガイド

本ドキュメントは、これまでの検討内容（ライブラリ選定・社内申請の要点、アーキテクチャ比較、サーバー側・クライアント側の全実装コード、部署グルーピング、管理者による部署切り替え、更新本人の通知除外、操作中・編集中画面の上書き防止、ローカル検証手順）を **1本に統合した完全版** です。

---

## 1. ライブラリ選定と社内申請のポイント

### 1-1. 必要なライブラリ
* **クライアント側（Webix Jet + TypeScript）**: **`@microsoft/signalr`** のみ
  * Microsoft 公式（MIT ライセンス）であり、依存関係も極めて少ないため企業システムのセキュリティ審査でも通りやすい構成です。
  * **型定義ファイル（`.d.ts`）が本体に同梱されている**ため、`@types/...` の追加申請は不要です。
  * 社内ネットワークで外部 CDN が制限されている場合は、npm 経由でビルド成果物（バンドル JS）に組み込むことで外部通信先を増やさずに運用できます。
* **サーバー側（ASP.NET Core）**: **追加ライブラリ不要**
  * ASP.NET Core（.NET 6 / 8 等）の標準フレームワーク（`Microsoft.AspNetCore.App`）に最初から組み込まれているため、NuGet での新規パッケージ追加申請は原則不要です。
  * ※ ロードバランサー配下で複数台サーバー構成（スケールアウト）にする場合のみ、Redis バックプレーン等の追加パッケージが必要になります。

### 1-2. 方式比較（なぜ SignalR を選ぶのか）
| 実現方式 | 仕組み | 追加ライブラリ | 評価・特徴 |
| :--- | :--- | :--- | :--- |
| **1. SignalR（採用）** | 更新時にサーバーから対象グループへプッシュ通知 | クライアントのみ（`@microsoft/signalr`） | **最適**。自動再接続や部署別グルーピング、本人除外が標準機能で簡潔に書ける。インフラ制限で WebSocket が通らない場合も自動で HTTP（ロングポーリング等）へフォールバック可能。 |
| **2. SSE (Server-Sent Events)** | サーバーからの片方向ストリーム通知 | 不要（ブラウザ標準 `EventSource`） | 再接続や認証ヘッダ制御の自前実装コストが高く、グループ管理も自前になる。 |
| **3. 定期ポーリング** | 数秒おきにクライアントから API へ問い合わせ | 不要（通常の Ajax） | リアルタイム性が低く、同時接続数が増えるとサーバー・DB 負荷が高まる。 |
| **4. 生の WebSocket 自前実装** | SignalR プロトコル（`0x1E` 区切りや Ping/Pong）を手書き | 不要 | 保守コストと不具合リスクが高いため非推奨。 |

---

## 2. システム全体アーキテクチャ

1. **サーバー側トリガー（API コントローラー連携）**
   * クライアントから直接 Hub へ通知を送るのではなく、**既存の Web API（Controller）で DB 保存が完全に成功した直後**に通知を発火させます。これにより「DB 保存失敗時の誤通知防止」と「権限チェックの一元化」を実現します。
2. **軽量通知＋REST API 再取得の分離**
   * SignalR で送るのは「どのデータ種別（`entityType`）のどの ID（`targetId`）が変わったか」という合図のみとし、最新データの取得は既存の REST API で行います。
3. **部署グルーピングと管理者の部署切り替え**
   * 接続時にユーザーを `dept_{部署コード}` グループへ登録し、サーバーからは `Clients.GroupExcept` で **「同じ部署の他メンバーのみ」** へ通知します。
   * 管理者が画面上で表示部署を切り替えた際は、`LeaveDepartment` → `JoinDepartment` を呼び出して受信グループを動的に切り替えます。
4. **更新本人の通知除外（`ConnectionId` 自動添付）**
   * Webix の `onBeforeAjax` イベントで、すべての API リクエストのヘッダーに `X-SignalR-ConnectionId` を自動付与し、サーバー側で保存実行者本人の画面への通知・二重リロードを防ぎます。
5. **Webix Jet サービス＋イベントバス連携**
   * アプリ全体で SignalR 接続を **1本だけ** 維持し、受信イベントを `app.callEvent("data:updated", ...)` で配信します。各画面（`JetView`）は `this.on(this.app, ...)` で購読するため、画面遷移時のリスナー解除漏れ（メモリリーク）が起きません。

---

## 3. サーバー側実装（ASP.NET Core）

### 3-1. Hub クラス (`Hubs/SyncHub.cs`)
部署グループへの参加（`JoinDepartment`）と離脱（`LeaveDepartment`）を定義します。切断時は SignalR が自動でグループから削除するため、切断処理の記述は不要です。

```csharp
using Microsoft.AspNetCore.SignalR;

namespace YourApp.Hubs
{
    public class SyncHub : Hub
    {
        // クライアント接続時・部署切替時に部署グループへ登録
        public async Task JoinDepartment(string departmentCode)
        {
            if (!string.IsNullOrEmpty(departmentCode))
            {
                await Groups.AddToGroupAsync(Context.ConnectionId, $"dept_{departmentCode}");
            }
        }

        // 管理者が部署を切り替える際の旧グループ離脱
        public async Task LeaveDepartment(string departmentCode)
        {
            if (!string.IsNullOrEmpty(departmentCode))
            {
                await Groups.RemoveFromGroupAsync(Context.ConnectionId, $"dept_{departmentCode}");
            }
        }
    }
}
```

### 3-2. エンドポイント登録 (`Program.cs`)
`AddSignalR()` と `MapHub<SyncHub>()` を追加します。

```csharp
using YourApp.Hubs;

var builder = WebApplication.CreateBuilder(args);

builder.Services.AddControllers();
// 1. SignalR サービスを登録
builder.Services.AddSignalR();

var app = builder.Build();

app.MapControllers();
// 2. クライアントが接続する URL パスを割り当て
app.MapHub<SyncHub>("/syncHub");

app.Run();
```

### 3-3. API コントローラーからの通知発火 (`Controllers/ItemsController.cs`)
`IHubContext<SyncHub>` を DI で受け取り、DB 更新成功後に **「対象部署グループ」かつ「送信元本人以外」** へ通知を送ります。

※ 管理者が他部署のデータを代理更新するケースを考慮し、通知先グループは「ログインユーザーの初期部署」ではなく **リクエスト（DTO）に含まれる対象データの部署コード** を基準にします。

```csharp
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.SignalR;
using YourApp.Hubs;

namespace YourApp.Controllers
{
    [ApiController]
    [Route("api/[controller]")]
    public class ItemsController : ControllerBase
    {
        private readonly IHubContext<SyncHub> _hubContext;

        public ItemsController(IHubContext<SyncHub> hubContext)
        {
            _hubContext = hubContext;
        }

        [HttpPost]
        public async Task<IActionResult> UpdateItem([FromBody] ItemDto dto)
        {
            // 1. ここで通常の DB 更新処理を実行
            // await _repository.SaveAsync(dto);

            // 2. リクエストヘッダーから送信元本人の ConnectionId を取得
            var senderConnectionId = Request.Headers["X-SignalR-ConnectionId"].FirstOrDefault();

            // 3. 対象データの部署コードからグループ名を生成
            var groupName = $"dept_{dto.DepartmentCode}";

            var payload = new
            {
                entityType = "items",
                targetId = dto.Id
            };

            // 4. 「同じ部署グループ」のうち「保存した本人以外」へ通知を送信
            if (!string.IsNullOrEmpty(senderConnectionId))
            {
                await _hubContext.Clients
                    .GroupExcept(groupName, senderConnectionId)
                    .SendAsync("RefreshData", payload);
            }
            else
            {
                await _hubContext.Clients
                    .Group(groupName)
                    .SendAsync("RefreshData", payload);
            }

            return Ok();
        }
    }

    public class ItemDto
    {
        public string Id { get; set; } = string.Empty;
        public string DepartmentCode { get; set; } = string.Empty;
        public string Title { get; set; } = string.Empty;
    }
}
```

---

## 4. クライアント側実装（Webix Jet + TypeScript）

### 4-1. 通知ペイロードの型定義 (`models/syncPayload.ts`)

```typescript
export interface DataUpdatedPayload {
    entityType: string; // 例: "items", "users" など画面・テーブル識別子
    targetId: string;   // 更新されたレコードの ID
}
```

### 4-2. SignalR サービス (`services/signalrService.ts`)
以下の機能を 1 つのサービスに集約します。
* SignalR 接続の確立と、自動再接続時（`onreconnected`）の部署グループ再参加
* `webix.attachEvent("onBeforeAjax", ...)` による全リクエストへの `X-SignalR-ConnectionId` 自動付与
* 管理者用の部署切り替えメソッド（`changeDepartment`）とログアウト時の切断メソッド（`stop`）の提供

```typescript
import { IJetApp } from "webix-jet";
import * as signalR from "@microsoft/signalr";
import { DataUpdatedPayload } from "../models/syncPayload";

export interface SignalRService {
    getConnectionId: () => string | null;
    changeDepartment: (newDepartmentCode: string) => Promise<void>;
    stop: () => Promise<void>;
}

export function initSignalRService(app: IJetApp, initialDepartmentCode: string): void {
    // すでにサービスが初期化済みの場合は部署切り替えのみ行う（二重接続防止）
    const existingService = app.getService("signalr") as SignalRService | undefined;
    if (existingService) {
        existingService.changeDepartment(initialDepartmentCode);
        return;
    }

    let currentDepartmentCode = initialDepartmentCode;

    const connection = new signalR.HubConnectionBuilder()
        .withUrl("/syncHub")
        .withAutomaticReconnect() // ネットワーク瞬断時の自動再接続
        .build();

    // 現在の部署グループへ参加する共通処理
    const joinCurrentGroup = async () => {
        if (currentDepartmentCode && connection.state === signalR.HubConnectionState.Connected) {
            await connection.invoke("JoinDepartment", currentDepartmentCode);
        }
    };

    // サーバーからの通知を受けたら Webix Jet のイベントバスへ流す
    connection.on("RefreshData", (payload: DataUpdatedPayload) => {
        app.callEvent("data:updated", [payload]);
    });

    // 自動再接続時は新しい ConnectionId になるため、最新の部署グループへ入り直す
    connection.onreconnected(() => {
        joinCurrentGroup().catch((err) => console.error("再接続時のグループ参加エラー:", err));
    });

    // 初回接続開始後にグループへ参加
    connection.start()
        .then(() => joinCurrentGroup())
        .catch((err) => console.error("SignalR 接続エラー:", err));

    // Webix のすべての Ajax 通信に自分の ConnectionId を自動添付（本人除外用）
    webix.attachEvent("onBeforeAjax", (mode, url, data, request, headers) => {
        if (connection.connectionId) {
            headers["X-SignalR-ConnectionId"] = connection.connectionId;
        }
    });

    // 他画面から呼び出せるサービスメソッドを公開
    const service: SignalRService = {
        getConnectionId: () => connection.connectionId,

        changeDepartment: async (newDepartmentCode: string) => {
            if (currentDepartmentCode === newDepartmentCode) return;

            if (connection.state === signalR.HubConnectionState.Connected) {
                if (currentDepartmentCode) {
                    await connection.invoke("LeaveDepartment", currentDepartmentCode);
                }
                if (newDepartmentCode) {
                    await connection.invoke("JoinDepartment", newDepartmentCode);
                }
            }
            currentDepartmentCode = newDepartmentCode;
        },

        stop: async () => {
            await connection.stop();
        }
    };

    app.setService("signalr", service);
}
```

### 4-3. ログイン画面と管理者用ヘッダーでの利用 (`views/login.ts` / `views/top.ts`)

#### ログイン成功時の初期化 (`views/login.ts`)
ログイン API のレスポンスから部署コードを取得したタイミングでサービスを初期化します。

```typescript
// ログイン処理内のイメージ
webix.ajax().post("/api/login", loginValues).then((res) => {
    const userData = res.json(); // 例: { userId: "U001", departmentCode: "D01", isAdmin: true }

    // 取得した部署コードで SignalR 接続＆グループ参加を開始
    initSignalRService(this.app, userData.departmentCode);

    this.app.show("/top/items");
});
```

#### 管理者の部署切り替え (`views/top.ts`)
ヘッダー等のコンボボックス変更時に `changeDepartment` を呼び出し、受信する部署グループを切り替えます。

```typescript
import { JetView } from "webix-jet";
import { SignalRService } from "../services/signalrService";

export default class TopView extends JetView {
    config() {
        return {
            rows: [
                {
                    view: "toolbar",
                    elements: [
                        { view: "label", label: "業務システム" },
                        {},
                        {
                            view: "combo",
                            localId: "deptSelector",
                            label: "表示部署",
                            width: 250,
                            options: "/api/departments",
                            on: {
                                onChange: async (newDeptCode: string) => {
                                    // 1. SignalR の受信グループを新しい部署へ切り替え
                                    const signalr = this.app.getService("signalr") as SignalRService;
                                    if (signalr) {
                                        await signalr.changeDepartment(newDeptCode);
                                    }

                                    // 2. 各画面へ部署変更を通知して一覧等を再読込させる
                                    this.app.callEvent("department:changed", [newDeptCode]);
                                }
                            }
                        }
                    ]
                },
                { $subview: true }
            ]
        };
    }
}
```

---

## 5. 各画面（JetView）での受信と操作中保護の実装

### 5-1. 一覧画面（Datatable）の制御 (`views/itemsList.ts`)
* `entityType` を判定し、関係ない画面・データの通知は無視する。
* **セルをインライン編集中**または**詳細モーダル表示中**は自動リロードを保留し、「最新に更新」ボタンに `!` バッジを出してユーザーの操作を妨げない。

```typescript
import { JetView } from "webix-jet";
import { DataUpdatedPayload } from "../models/syncPayload";

export default class ItemsListView extends JetView {
    private isModalOpen = false; // 詳細モーダル等を開いているかのフラグ
    private currentDeptCode = "D01";

    config() {
        return {
            rows: [
                {
                    view: "toolbar",
                    elements: [
                        { view: "label", label: "案件一覧" },
                        {},
                        {
                            view: "button",
                            localId: "refreshBtn",
                            value: "最新に更新",
                            width: 130,
                            click: () => this.reloadTable()
                        }
                    ]
                },
                {
                    view: "datatable",
                    localId: "itemsTable",
                    editable: true,
                    columns: [
                        { id: "id", header: "ID", width: 80 },
                        { id: "title", header: "タイトル", editor: "text", fillspace: true },
                        { id: "updatedAt", header: "更新日時", width: 180 }
                    ]
                }
            ]
        };
    }

    init() {
        const table = this.$$("itemsTable") as webix.ui.datatable;
        const refreshBtn = this.$$("refreshBtn") as webix.ui.button;

        this.reloadTable();

        // 管理者が部署を切り替えた際の再読み込み
        this.on(this.app, "department:changed", (newDeptCode: string) => {
            this.currentDeptCode = newDeptCode;
            this.reloadTable();
        });

        // SignalR からの更新通知を受信（View破棄時にリスナーは自動解除される）
        this.on(this.app, "data:updated", (payload: DataUpdatedPayload) => {
            // 1. 自分の画面に関係ないデータ種別は無視
            if (payload.entityType !== "items") return;

            // 2. セル編集中 または モーダル操作中なら自動リロードせずバッジ通知に留める
            if (table.getEditor() || this.isModalOpen) {
                refreshBtn.define("badge", "!");
                refreshBtn.refresh();
                webix.message("データが更新されました。編集完了後に「最新に更新」を押してください。");
                return;
            }

            // 3. 操作中でなければ即時リロード
            this.reloadTable();
            webix.message(`データ(ID: ${payload.targetId})が他ユーザーにより更新されました`);
        });
    }

    private reloadTable(): void {
        const table = this.$$("itemsTable") as webix.ui.datatable;
        const refreshBtn = this.$$("refreshBtn") as webix.ui.button;

        refreshBtn.define("badge", "");
        refreshBtn.refresh();

        table.clearAll();
        table.load(`/api/items?dept=${this.currentDeptCode}`);
    }
}
```

### 5-2. 詳細・編集フォーム画面の制御 (`views/itemEdit.ts`)
* ユーザーが入力を始めたら（`isDirty = true`）、**絶対に自動上書きしない**。
* 自分が今開いているデータと他者の更新が競合した場合のみ、画面上に消えない警告トーストを出してユーザーに判断させる。

```typescript
import { JetView } from "webix-jet";
import { DataUpdatedPayload } from "../models/syncPayload";

export default class ItemEditView extends JetView {
    private isDirty = false; // ユーザーによる編集開始フラグ

    config() {
        return {
            view: "form",
            localId: "editForm",
            elements: [
                { view: "text", name: "id", label: "ID", readonly: true },
                { view: "text", name: "departmentCode", label: "部署コード", readonly: true },
                { view: "text", name: "title", label: "タイトル" },
                {
                    view: "button",
                    value: "保存",
                    css: "webix_primary",
                    click: () => this.saveData()
                }
            ]
        };
    }

    init() {
        const form = this.$$("editForm") as webix.ui.form;

        // フォームの値変更を検知したら操作中フラグを立てる
        form.attachEvent("onChange", () => {
            this.isDirty = true;
        });

        this.on(this.app, "data:updated", (payload: DataUpdatedPayload) => {
            if (payload.entityType !== "items") return;

            const currentId = form.getValues().id;
            // 今開いているレコード以外の更新なら無視
            if (payload.targetId !== currentId) return;

            if (this.isDirty) {
                // 操作中の場合は自動上書きせず警告を出す
                webix.message({
                    type: "error",
                    text: "他のユーザーが同じデータを更新しました。入力内容が競合する可能性があります。",
                    expire: -1 // ユーザーがクリックするまで消さない
                });
            } else {
                // まだ何も編集していなければ安全に最新データへ差し替え
                form.load(`/api/items/${currentId}`);
            }
        });
    }

    private saveData(): void {
        const form = this.$$("editForm") as webix.ui.form;
        const values = form.getValues();

        // onBeforeAjax により X-SignalR-ConnectionId が自動付与されるため、自分には通知が返らない
        webix.ajax().post("/api/items", values).then(() => {
            this.isDirty = false;
            webix.message("保存しました");
        });
    }
}
```

---

## 6. 開発環境構成とローカル動作確認手順

### 6-1. 開発サーバー構成のパターン
* **1ポート統合構成（設定不要・推奨）**: ASP.NET Core の `wwwroot` フォルダへフロントエンドのビルド成果物を出力し、ASP.NET Core 単体で起動する場合はプロキシ設定不要でそのまま動作します。
* **2ポート分離構成**: フロントエンド開発サーバー（Webpack / Vite 等）と ASP.NET Core を別ポートで起動する場合のみ、フロント側開発サーバーのプロキシ設定で `/syncHub` の WebSocket 転送（`ws: true`）を有効にする必要があります。

### 6-2. ローカルでの動作確認チェックリスト
ブラウザで **3つのウィンドウ（通常ウィンドウA・通常ウィンドウB・シークレットウィンドウC）** を開いて確認します。

1. **同じ部署内のリアルタイム同期（A → B）**
   * ウィンドウ A と B を「部署D01」でログインする。
   * A でデータを保存した際、**B の一覧画面だけが自動リロードされる**ことを確認する。
2. **更新本人の通知除外（A 自身）**
   * 上記の保存時、**A 自身には「他ユーザーにより更新されました」の通知や二重リロードが発生しない**ことを確認する。
3. **他部署への非通知（A → C）**
   * ウィンドウ C を「部署D02」でログインした状態で A（部署D01）が保存を行い、**C には一切通知が飛ばない**ことを確認する。
4. **管理者の部署切り替え（C の切替）**
   * ウィンドウ C（管理者）の部署コンボボックスを「部署D01」に切り替えた後、A が保存を行い、**C にも通知が届くようになる**ことを確認する。
5. **操作中・編集中画面の保護（A → B）**
   * ウィンドウ B でセルをダブルクリックして編集中にしたまま A が保存を行い、**B の編集が強制終了されず「最新に更新」ボタンに `!` バッジが付く**ことを確認する。
