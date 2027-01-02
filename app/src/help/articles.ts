/**
 * The user guide shipped with the Desktop frontend. This file is its only source: a change to a feature updates the
 * article that names it in the same pull request. An article names only operations the screens actually offer and
 * says when an operation depends on a permission or an enabled module.
 */
export interface HelpArticle {
  readonly slug: string;
  readonly title: string;
  readonly summary: string;
  readonly sections: readonly { readonly heading: string; readonly body: readonly string[] }[];
  readonly related: readonly string[];
}

export const helpArticles: readonly HelpArticle[] = [
  {
    slug: 'first-work',
    title: '最初の作品と執筆再開',
    summary: '作品を作り、書き始め、次に続きから開くまで。',
    sections: [
      {
        heading: '作品を作る',
        body: [
          'マイライブラリ上部の「新しい作品」で作品名を入力し、作成を確定します。作成した作品が開くので、「最初の文書を作成」から書き始めます。',
          '作品の作成は、所有者と、作成を許可された利用者だけが行えます。',
        ],
      },
      {
        heading: '続きから書く',
        body: [
          'このブラウザーで最後に開いた原稿は、マイライブラリの上部に「執筆を再開」として表示します。',
          'カーソルの位置は、本文が前回から変わっていない場合にだけ復元します。',
        ],
      },
    ],
    related: ['outline-and-import', 'save-and-recovery'],
  },
  {
    slug: 'outline-and-import',
    title: '作品・章・場面と取り込み',
    summary: '構成を作り、既存の原稿を取り込む。',
    sections: [
      {
        heading: '構成を作る',
        body: [
          '目次の「作品の直下に追加」で、巻、章、シーン、ノートを作ります。巻・章の行の「⋯」からは配下に、シーン・ノートの行からは同じ階層に追加できます。新しい文書は追加先の末尾に置きます。',
          '名前や移動先の変更、削除も対象行の「⋯」から行います。文書名は「構成を検索」で絞り込めます。作品の切り替えは作品の選択欄かマイライブラリで行います。',
        ],
      },
      {
        heading: '取り込みと持ち出し',
        body: [
          'マイライブラリ上部の「取り込む」で作品JSONまたは離脱用ZIPを選び、表示されたファイルを確認して「取り込みを確定」を押します。既存の作品は上書きせず、結果から新しい作品を開けます。',
          '離脱用ZIPの取り込みは作品名・目次・現在の原稿だけが対象で、完全な復元ではありません。',
          '持ち出す作品のカードの「…」から「持ち出し」を開き、作品JSONか離脱用ZIPを選びます。その作品を公開できる権限が必要です。',
        ],
      },
    ],
    related: ['first-work', 'save-and-recovery'],
  },
  {
    slug: 'writing',
    title: '日本語入力・ルビ・ショートカット',
    summary: 'ルビと傍点の指定、記号の挿入、ショートカットの登録。',
    sections: [
      {
        heading: 'ルビと傍点',
        body: [
          '本文で文字を選択し、書式の操作から「ルビ」または「傍点」を指定します。指定は1行の中で行います。長い選択やキーボード操作は原稿上部の「選択範囲」から行えます。',
          '日本語入力の変換中は、画面の移動や切り替えを保留します。',
        ],
      },
      {
        heading: '表現を残す・見直す',
        body: [
          '本文の選択から語彙登録を開き、好き・避けたい・保存だけと任意メモを指定して保存できます。語彙庫の用例検索は別の操作です。',
          '有効なAI依頼機能があれば「AI推敲」で選択範囲を依頼対象にします。原稿を自動送信したり書き換えたりしません。',
          '原稿上部の「見直す」から利用可能な診断を選べます。作品補完はキャレットの近くに候補を開きます。',
        ],
      },
      {
        heading: '記号と定型文',
        body: [
          '原稿の「記号と定型文」から挿入できます。よく使う項目はお気に入りや自作の項目にできます。',
          'ショートカットは Alt または Alt+Shift と英数字の組み合わせを項目ごとに登録します。ブラウザーが使う組み合わせは登録できません。',
        ],
      },
    ],
    related: ['knowledge', 'save-and-recovery'],
  },
  {
    slug: 'knowledge',
    title: '人物・設定・根拠',
    summary: '知識を登録し、本文の根拠と結び付ける。',
    sections: [
      {
        heading: '知識を登録する',
        body: ['「知識と根拠」で人物や用語などの候補を保存します。本文で選んだ語からも候補を作れます。'],
      },
      {
        heading: '根拠を結び付ける',
        body: [
          '保存済みの本文を選択して「選択範囲を本文の根拠にする」を実行し、知識に結び付けます。',
          '本文が変わった根拠は、現在の位置を再確認するまで確定扱いしません。',
          '作中事実の「項目と値を編集」で短い設定変更を入力し、確定済みの設定は「変更の影響を確認」から既存の見直し候補を確認して保存します。下書きは元に戻せます。作品を編集する権限がない場合は、保存済みの設定の見直し候補の確認だけができます。',
          '伏線の登場・参照では登録済みの場面と、経過を調べて見つけた言及候補を区別します。場面の原稿を開けますが、候補を自動的に確定しません。',
        ],
      },
    ],
    related: ['search-and-analysis', 'proposals'],
  },
  {
    slug: 'search-and-analysis',
    title: '検索・解析',
    summary: '作品内を探し、原稿を解析する。',
    sections: [
      {
        heading: '使える機能',
        body: [
          '文書名の検索は目次で常に使えます。全文検索が使える環境では「原稿検索」から文字・意味・人物設定の目的を選べます。結果の該当箇所を開くときは保存済みの版と引用を照合し、確認できない位置は選択しません。参照を閉じた場合も検索結果へ戻って次の候補を確認できます。',
          '意味検索、文章診断、日本語解析などのパネルは、この環境で有効なモジュールのものだけがパネル一覧に表示されます。表示されないパネルは利用できません。',
        ],
      },
      {
        heading: '結果の扱い',
        body: ['解析結果は指摘や候補であり、原稿を自動では書き換えません。作品を更新した後は、もう一度実行して確認してください。'],
      },
    ],
    related: ['knowledge', 'external-and-local-ai'],
  },
  {
    slug: 'external-and-local-ai',
    title: '外部AI・ローカルAI',
    summary: 'MCPクライアントの登録と、ローカル推論の設定。',
    sections: [
      {
        heading: '外部AI（MCP）',
        body: [
          '接続するクライアントは、所有者は管理コンソールの「外部AI（MCP）」、追加の利用者はアカウントメニューの「外部AI」から登録します。',
          '登録時に許可する作品と権限を選びます。直接反映を許可していない操作は、提案として作者の承認を待ちます。',
        ],
      },
      {
        heading: 'ローカルAI',
        body: [
          '原稿を開いた画面の「AI連携」から、ローカルLLMの接続を設定します。「AI連携」は、AI連携モジュールが有効な環境にだけ表示されます。',
        ],
      },
    ],
    related: ['proposals', 'search-and-analysis'],
  },
  {
    slug: 'proposals',
    title: '提案と承認',
    summary: 'AIや解析の提案を確認して反映する。',
    sections: [
      {
        heading: '確認して反映する',
        body: [
          '「提案レビュー」パネルで未確認・適用待ち・履歴から提案を開き、対象、理由、変更の前後を確認します。提案を閲覧しただけでは原稿は変わりません。',
          '承認・却下・適用は差分の上の操作領域から行います。承認と適用は別の操作で、その作品の権限が必要です。履歴や変更の記録もここから確認できます。反映後はRevision履歴から元の版を確認できます。',
        ],
      },
    ],
    related: ['external-and-local-ai', 'save-and-recovery'],
  },
  {
    slug: 'save-and-recovery',
    title: '保存・復旧・エクスポート',
    summary: '保存状態の見方、下書きの復旧、版の復元。',
    sections: [
      {
        heading: '保存状態',
        body: [
          '原稿の上の保存状態で、作品への保存と、このブラウザーの下書きを区別して確認できます。',
          'ブラウザーのデータを削除すると、作品へ保存していない下書きは失われます。',
        ],
      },
      {
        heading: '復旧と版の復元',
        body: [
          '保存できなかった下書きや競合がある原稿を開くと、比較してどちらを使うか選べます。',
          'Revision履歴から過去の版を復元すると、新しいRevisionになり、過去の内容は残ります。所有者は管理コンソールでバックアップの保全状態を確認できます。',
        ],
      },
      {
        heading: '持ち出し',
        body: ['エクスポートはマイライブラリで行います。このブラウザーだけにある下書きは含まれないので、先に保存を確認してください。'],
      },
    ],
    related: ['first-work', 'outline-and-import'],
  },
  {
    slug: 'drive-sync',
    title: 'Google Driveとの同期',
    summary: '原稿をGoogleドキュメントとして公開し、Google側のツールから参照する。',
    sections: [
      {
        heading: '接続と同期',
        body: [
          'Google Driveとの接続と同期の操作は、所有者だけが行えます。管理コンソールの「Google接続」で、画面内のGoogle OAuth設定案内に従ってGoogleアカウントを接続してから、マイライブラリの作品の同期管理画面で同期を始めます。',
          '同期は一方向です。現在の原稿を、作品フォルダ内のGoogleドキュメントへ公開します。Google側での直接編集はCodexiaへ反映されず、同期により上書きされます。',
          '履歴や設定は含まないため、バックアップの代わりにはなりません。Google側の共有設定はCodexiaの権限とは別です。',
        ],
      },
      {
        heading: 'NotebookLMで参照する',
        body: [
          '公開されたGoogleドキュメントを、NotebookLMのソース追加でGoogleドライブから追加します。複数選択できます。',
          '新しい原稿は自動では追加されないため、手動で追加します。追加済みのソースの更新はNotebookLM側の自動更新に任されます。反映されない場合は、手動で再同期してください。',
        ],
      },
      {
        heading: '原稿との一致',
        body: [
          '作品フォルダに原稿のGoogleドキュメントがなければ作り、内容が原稿と異なれば上書きします。',
          '同期に失敗した原稿は理由を表示して再試行します。Googleドキュメントへそのまま公開できない文字がある場合は、取り除いて保存してください。',
        ],
      },
      {
        heading: '停止と切断',
        body: [
          '停止や切断をしても執筆は続けられます。連携を解除したり原稿を削除したりしても、Drive上のファイルと共有は自動では削除されないので、不要な場合はDrive側で削除してください。',
        ],
      },
    ],
    related: ['save-and-recovery', 'proposals'],
  },
];
