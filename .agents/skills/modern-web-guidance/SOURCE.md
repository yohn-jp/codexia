# Modern Web Guidanceの参照資料

同梱資料はWeb標準の参考情報であり、エージェントの実行規律ではない。[AGENTS.md](../../../AGENTS.md) と製品対象契約を優先する。上流の `SKILL.md` は原文を `UPSTREAM.md` として保管し、自動検出されるスキル入口には配置しない。実装時は [guides](guides) の関連資料だけを読む。

## 取得・更新

審査済みの資料更新時に、リポジトリ外の一時ディレクトリで次の固定版CLIを実行する。Node.js 22.20以上が必要。

```bash
npx skills@1.10.1 add GoogleChrome/modern-web-guidance --skill modern-web-guidance -a codex
```

取得した `guides/` と上流 `SKILL.md` の原文（本ディレクトリの `UPSTREAM.md`）だけを審査して置き換え、以下の取得元情報を一緒に更新する。取得元のライセンスと由来の表示義務を維持する。実リポジトリでスキルをインストールせず、ルートの `skills-lock.json` に資料を登録しない。対象外のChrome拡張機能用スキル、`SKILL.md`、Claude用のスキルリンクを追加しない。CLIの版変更も審査する。

- 取得元: [GoogleChrome/modern-web-guidance](https://github.com/GoogleChrome/modern-web-guidance)
- 上流コミット: `64a6d708f5a43f2cd3fde5d4d7db3905ba1bdf65`
- 上流パス: `skills/modern-web-guidance/SKILL.md`
- 取得時のskills CLI lock v2 computedHash: `d9f3ceba8b5c77b12ae6f852932a349843ce086d03ce76ab5e2257e7e5acd16d`

ハッシュは上流スキル全体の取得時の値であり、この参照資料ディレクトリの現在のハッシュではない。固定CLIの仕様は [skills 1.10.1](https://www.npmjs.com/package/skills/v/1.10.1) を参照する。
