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
          'マイライブラリの「作品を作成」で作品名を入力します。作成した作品が開くので、「最初の文書を作成」から書き始めます。',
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
          '「作品と構成」の「巻・章・シーンを追加」で、巻、章、シーン、ノートを作ります。作品の直下にも文書を置けます。',
          '文書名は「構成を検索」で絞り込めます。作品の切り替えは作品の選択欄かマイライブラリで行います。',
        ],
      },
      {
        heading: '取り込みと持ち出し',
        body: [
          'マイライブラリの「作品のエクスポート・インポート」で、作品JSONと離脱用ZIPを取り込めます。既存の作品は上書きせず、新しい作品になります。',
          '離脱用ZIPの取り込みは作品名・目次・現在の原稿だけが対象で、完全な復元ではありません。',
          '持ち出し（エクスポート）には、その作品を公開できる権限が必要です。',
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
          '文書名の検索は「作品と構成」で常に使えます。',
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
          '接続するクライアントは、所有者は「認証とセキュリティ」、追加の利用者は画面上部の「外部AI」から登録します。',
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
          '「提案レビュー」パネルで変更の前後を確認します。提案を閲覧しただけでは原稿は変わりません。',
          '承認と反映には、その作品の承認権限が必要です。反映後はRevision履歴から元の版を確認できます。',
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
          'Revision履歴から過去の版を復元すると、新しいRevisionになり、過去の内容は残ります。',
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
    summary: 'DriveのMarkdownで編集し、承認と競合を扱う。',
    sections: [
      {
        heading: '接続と同期',
        body: [
          'Google Driveとの接続と同期の操作は、所有者だけが行えます。Googleアカウントを接続してから、作品の同期管理画面で同期を始めます。',
          '同期するのは現在の原稿です。履歴や設定は含まないため、バックアップの代わりにはなりません。',
          'Google側の共有設定はCodexiaの権限とは別です。共有相手が行った編集も取り込みの対象になります。',
        ],
      },
      {
        heading: '外部の変更を受け入れる',
        body: [
          '「競合のない外部変更を自動で反映する」は初めはオフです。オフの間は、取り込んだ変更を確認して承認または却下します。',
          'Codexiaと外部の両方で変更した場合は、比較して残す内容を選びます。解決するまで、その文書はDriveへ送りません。',
          '実環境の受入確認が済むまで、Driveの既存ファイルは上書きせず、未送信として表示します。確認後も、書き換えの瞬間にDrive側で行った編集は失われる可能性があります。',
          '送信がDriveに反映されたか分からない場合は、送り直さずに止めます。内容の反映を確認できるまで、その原稿は送信しません。新しいファイルへ作り直すか、同期をやめられます。',
        ],
      },
      {
        heading: 'ファイルの名前変更・削除・追加',
        body: [
          'Drive側で名前を変えた場合は、文書のタイトルを合わせるか、今のタイトルを保つかを選びます。',
          'Codexiaでタイトルを変えるとDriveのファイル名も変わります。これは実環境の受入確認が済むまで行いません。',
          'Drive側で削除や移動をした場合や参照できなくなった場合も、原稿は自動では削除されません。ファイルを作り直す、同期対象から外す、原稿を削除する(削除の場合のみ)から選びます。',
          '作品のフォルダに追加されたMarkdownは、章を選んで場面として取り込むか、無視します。アプリから参照できないファイルは一覧に表示されません。',
        ],
      },
      {
        heading: '停止と切断',
        body: [
          '停止や切断をしても執筆は続けられます。Drive上のファイルと共有は自動では削除されないので、不要な場合はDrive側で削除してください。',
        ],
      },
    ],
    related: ['save-and-recovery', 'proposals'],
  },
];
