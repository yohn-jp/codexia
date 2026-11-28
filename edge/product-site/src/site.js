
    (() => {
      'use strict';

      /**
       * Knowledge Entries linked across 『灰の書庫』
       */
      const KNOWLEDGE_ENTRIES = [
        {
          id: 'saeki',
          term: '佐伯 律',
          category: '登場人物',
          origin: '第一章より',
          note: '二十九歳。旧湾岸の書庫に勤める司書補。幼少期の火傷により左手の薬指に浅い痕が残っている。考えごとをするとき、その指先を親指で触れる癖がある。',
          chapters: ['ch01', 'ch02', 'ch03', 'ch04']
        },
        {
          id: 'white-ash',
          term: '白灰',
          category: '事象',
          origin: '第一章より',
          note: '十二年前の冬、湾岸の旧製紙工場跡から風に乗って街へ降り積もった白い灰。湿気を含むと硝子や石畳に薄く固着し、書庫の窓を改修する契機となった。',
          chapters: ['ch01', 'ch03', 'ch04']
        },
        {
          id: 'archive-bldg',
          term: '旧湾岸の書庫',
          category: '舞台',
          origin: '第一章より',
          note: '運河沿いに残る煉瓦造りの三階建て保存書庫。降灰から蔵書を守るため、すべての窓が木製の二重窓に改修されている。地下に閉鎖書架を備える。',
          chapters: ['ch01', 'ch02', 'ch03', 'ch04']
        },
        {
          id: 'shelf-key',
          term: '第四書架の鍵',
          category: '物品',
          origin: '第二章より',
          note: '地下の閉鎖区画にある第四書架を開く真鍮の鍵。前任の主任司書が退職前に貸出簿の見返しへ挟み残していた。番号札の刻印が半分削れている。',
          chapters: ['ch02', 'ch03', 'ch04']
        }
      ];

      // Sort terms longest-first to guarantee clean non-overlapping tokenization
      const LINKED_TERMS_SORTED = [...KNOWLEDGE_ENTRIES].sort(
        (a, b) => b.term.length - a.term.length
      );

      /**
       * Centralized Application State Store
       * Switching chapters, revisions, tabs, or focus mode preserves all state transitions.
       */
      const store = {
        activeChapterId: 'ch03',
        inspectorTab: 'knowledge', // 'knowledge' | 'diff' | 'proposal'
        selectedKnowledgeId: 'saeki',
        isFocusMode: false,
        statusMessage: '表示中：第三章「硝子窓の降灰」（第2稿）— 本文の朱線語句から設定の控えを参照できます',

        chapters: {
          ch01: {
            id: 'ch01',
            num: '01',
            chapterLabel: '第一章',
            shortLabel: '第一章へ移動',
            title: '序章',
            activeRevisionId: 'rev-2',
            revisions: [
              {
                id: 'rev-1',
                code: 'r01',
                label: '第1稿',
                note: '初稿・運河と朝の書庫の書き起こし',
                paragraphs: [
                  '運河を渡る朝の風が止むと、旧湾岸の書庫の屋根にはいつも白い粉が残っていた。',
                  '十二年前の白灰を知る住人はもう少ない。それでも佐伯 律は出勤するたび、木製の二重窓が隙間なく閉まっているかを確かめてから帳簿を開いた。',
                  '左手の薬指に残る浅い火傷の痕をそっと撫で、律はインク壺の蓋を回した。今日も閲覧室を訪れる者の予定はなかった。'
                ]
              },
              {
                id: 'rev-2',
                code: 'r02',
                label: '第2稿',
                note: '朝の情景と手元の動作を整えた改稿',
                paragraphs: [
                  '運河を渡る夜明けの風が凪ぐころ、旧湾岸の書庫のスレート屋根には決まって薄い霜のような色が残った。',
                  '十二年前の白灰を覚えている住人はもう少ない。それでも佐伯 律は鍵を開けて館内へ入るたび、木製の二重窓が隙間なく閉まっているかを確かめてから受付の帳簿を開いた。',
                  '左手の薬指に残る浅い火傷の痕を親指でそっと触れ、律は万年筆のキャップを抜いた。今日も閲覧室に予約の名前は一行も書かれていない。'
                ]
              }
            ],
            proposal: null
          },

          ch02: {
            id: 'ch02',
            num: '02',
            chapterLabel: '第二章',
            shortLabel: '第二章へ移動',
            title: '司書補',
            activeRevisionId: 'rev-2',
            revisions: [
              {
                id: 'rev-1',
                code: 'r01',
                label: '第1稿',
                note: '初稿・目録室の机と貸出簿の発見',
                paragraphs: [
                  '旧湾岸の書庫で律に与えられた机は、二階の目録室の隅にあった。先月退いた主任司書の引き出しには、乾いた封蝋と古い索引カードが束のまま残されている。',
                  '古い貸出簿の背を揃えていた佐伯 律は、裏表紙の継ぎ目に硬い金属の感触を見つけた。引き抜くと、刻印の擦り切れた第四書架の鍵が糸で留められていた。',
                  '冷たい真鍮を摘まみ上げたとき、右手の薬指に残る浅い火傷がかすかに疼いた気がした。地下へ降りる階段の灯りは、もう半年ほど点けられていない。'
                ]
              },
              {
                id: 'rev-2',
                code: 'r02',
                label: '第2稿',
                note: '鍵の描写と階段室の季節感を追記',
                paragraphs: [
                  '旧湾岸の書庫で律があてがわれた机は、二階の目録室の奥にあった。先月退いた主任司書の引き出しには、ひび割れた封蝋と未整理の索引カードが束のまま残されている。',
                  '年度末の貸出簿を揃えていた佐伯 律は、裏表紙の見返しに硬い厚みがあることに気づいた。指先で引き抜くと、番号札の刻印が半分削れた第四書架の鍵が現れた。',
                  '冷たい真鍮を掌に乗せたとき、右手の薬指に残る浅い火傷がかすかに疼いた気がした。地下の書架へ続く階段の照明は、秋口から切れたままになっている。'
                ]
              }
            ],
            proposal: {
              id: 'prop-ch02',
              status: 'pending', // 'pending' | 'approved' | 'rejected'
              title: '設定控えとの整合確認（火傷の位置）',
              knowledgeRefId: 'saeki',
              knowledgeRefLabel: '登場人物「佐伯 律」（第一章より）を参照',
              reason: '設定の控えおよび第一章の記述では「左手の薬指に残る浅い火傷」と記されています。第三段落の記述を左手に揃える修正案です。',
              targetParagraphIndex: 2,
              beforePhrase: '右手の薬指に残る浅い火傷',
              afterPhrase: '左手の薬指に残る浅い火傷',
              approvedRevision: {
                id: 'rev-3',
                code: 'r03',
                label: '第3稿（提案反映）',
                note: '提案を承認：佐伯 律の火傷の位置を左手へ修正',
                paragraphs: [
                  '旧湾岸の書庫で律があてがわれた机は、二階の目録室の奥にあった。先月退いた主任司書の引き出しには、ひび割れた封蝋と未整理の索引カードが束のまま残されている。',
                  '年度末の貸出簿を揃えていた佐伯 律は、裏表紙の見返しに硬い厚みがあることに気づいた。指先で引き抜くと、番号札の刻印が半分削れた第四書架の鍵が現れた。',
                  '冷たい真鍮を掌に乗せたとき、左手の薬指に残る浅い火傷がかすかに疼いた気がした。地下の書架へ続く階段の照明は、秋口から切れたままになっている。'
                ]
              }
            }
          },

          ch03: {
            id: 'ch03',
            num: '03',
            chapterLabel: '第三章',
            shortLabel: '第三章へ移動',
            title: '硝子窓の降灰',
            activeRevisionId: 'rev-2',
            revisions: [
              {
                id: 'rev-1',
                code: 'r01',
                label: '第1稿',
                note: '初稿・夕刻の降灰と三階廊下の巡回',
                paragraphs: [
                  '夕刻から降り始めた細かい白灰は、夜半には運河の水面まで白く濁らせていた。旧湾岸の書庫の周囲から、車の走る音がひとつずつ消えていく。',
                  '佐伯 律は三階の通路で足を止め、曇った北窓に額を寄せて外を見下ろした。街灯の輪のなかを、音のない粉が斜めに流れていた。',
                  'ポケットの奥には昼間に見つけた第四書架の鍵の重みがある。誰もいない館内で、空調の止まった静けさだけが階段室を満たしていた。'
                ]
              },
              {
                id: 'rev-2',
                code: 'r02',
                label: '第2稿',
                note: '鐘の音と桟に積もる灰の描写へ推敲',
                paragraphs: [
                  '塔の鐘が最後に鳴ったのは、港の霧が白灰に変わった夕暮れだった。旧湾岸の書庫を取り巻く石畳から、足音と車輪の響きがひとつずつ遠のいていく。',
                  '巡回の灯りを提げた佐伯 律は三階の廊下で立ち止まり、冷え切った北窓に額を寄せて運河の向こうを窺った。硝子の桟には、指で触れれば崩れるほど薄い灰が積もり始めていた。',
                  '上着のポケットには、昼間に見つけた第四書架の鍵が沈んでいる。館内の時計が九時を打つと、律は地下へ降りる扉の前へ引き返した。'
                ]
              }
            ],
            proposal: {
              id: 'prop-ch03',
              status: 'pending', // 'pending' | 'approved' | 'rejected'
              title: '舞台設定との照合（二重窓の描写）',
              knowledgeRefId: 'archive-bldg',
              knowledgeRefLabel: '舞台「旧湾岸の書庫」（第一章より）を参照',
              reason: '第一章および舞台の控えでは、書庫の窓はすべて「木製の二重窓」に改修されています。第二段落の窓辺の仕草を構造に沿わせる推敲案です。',
              targetParagraphIndex: 1,
              beforePhrase: '冷え切った北窓に額を寄せて',
              afterPhrase: '二重窓の内枠に指先を添えて',
              approvedRevision: {
                id: 'rev-3',
                code: 'r03',
                label: '第3稿（提案反映）',
                note: '提案を承認：旧湾岸の書庫の二重窓設定に沿う表現へ改稿',
                paragraphs: [
                  '塔の鐘が最後に鳴ったのは、港の霧が白灰に変わった夕暮れだった。旧湾岸の書庫を取り巻く石畳から、足音と車輪の響きがひとつずつ遠のいていく。',
                  '巡回の灯りを提げた佐伯 律は三階の廊下で立ち止まり、二重窓の内枠に指先を添えて運河の向こうを窺った。硝子の桟には、指で触れれば崩れるほど薄い灰が積もり始めていた。',
                  '上着のポケットには、昼間に見つけた第四書架の鍵が沈んでいる。館内の時計が九時を打つと、律は地下へ降りる扉の前へ引き返した。'
                ]
              }
            }
          },

          ch04: {
            id: 'ch04',
            num: '04',
            chapterLabel: '第四章',
            shortLabel: '第四章へ移動',
            title: '閉ざされた書架',
            activeRevisionId: 'rev-2',
            revisions: [
              {
                id: 'rev-1',
                code: 'r01',
                label: '第1稿',
                note: '初稿・地下閉鎖区画の開錠',
                paragraphs: [
                  '地下室の空気は乾いた紙と古い煉瓦の匂いがした。佐伯 律は懐中電灯の光を絞り、番号札の並んだ鉄格子の前まで歩を進めた。',
                  '鍵穴に第四書架の鍵を差し込むと、少しの抵抗のあとに乾いた金属音が響いた。棚の奥には、背表紙に題名のない帳簿が十数冊並んでいる。'
                ]
              },
              {
                id: 'rev-2',
                code: 'r02',
                label: '第2稿',
                note: '地下書庫の匂いと記録簿の描写を具体化',
                paragraphs: [
                  '旧湾岸の書庫の地下室には、湿気を避けるための珪藻土と古い紙の匂いが澱んでいた。佐伯 律は手元の灯りを低く保ち、閉鎖された通路の突き当たりで足を止めた。',
                  '真鍮の錠前に第四書架の鍵を差し込むと、わずかな引っかかりのあとに重い閂が外れた。最下段の木箱には、白灰が降った年の記録簿が麻紐で括られたまま眠っていた。'
                ]
              }
            ],
            proposal: null
          }
        }
      };

      const CHAPTER_ORDER = ['ch01', 'ch02', 'ch03', 'ch04'];

      // DOM References
      const els = {
        window: document.getElementById('workspace-window'),
        toolbarStatus: document.getElementById('toolbar-doc-status'),
        focusBtn: document.getElementById('focus-toggle-btn'),
        tabs: document.querySelectorAll('.inspector-tab'),
        pendingBadge: document.getElementById('pending-count-badge'),
        chapterList: document.getElementById('chapter-list'),
        chapterKicker: document.getElementById('manuscript-chapter-kicker'),
        revisionPillBar: document.getElementById('revision-pill-bar'),
        chapterHeading: document.getElementById('manuscript-chapter-heading'),
        modeGuide: document.getElementById('manuscript-mode-guide'),
        prose: document.getElementById('manuscript-prose'),
        charCount: document.getElementById('manuscript-char-count'),
        revMeta: document.getElementById('manuscript-rev-meta'),
        inspectorInner: document.getElementById('inspector-inner'),
        statusbarMessage: document.getElementById('statusbar-message')
      };

      /**
       * Escape HTML entities safely
       */
      function escapeHtml(str) {
        return str
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');
      }

      /**
       * Clause-aware literary diff between two Japanese paragraphs.
       * Preserves natural phrase boundaries so single hiragana characters do not fragment.
       */
      function computeClauseDiffHtml(oldText, newText) {
        if (oldText === newText) {
          return escapeHtml(newText);
        }

        const splitClauses = (text) => text.match(/[^、。]+[、。]?/g) || [text];
        const oldClauses = splitClauses(oldText);
        const newClauses = splitClauses(newText);

        // LCS table on clauses
        const m = oldClauses.length;
        const n = newClauses.length;
        const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));

        for (let i = m - 1; i >= 0; i--) {
          for (let j = n - 1; j >= 0; j--) {
            if (oldClauses[i] === newClauses[j]) {
              dp[i][j] = 1 + dp[i + 1][j + 1];
            } else {
              dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
            }
          }
        }

        // Backtrack into raw operations
        const ops = [];
        let i = 0;
        let j = 0;
        while (i < m && j < n) {
          if (oldClauses[i] === newClauses[j]) {
            ops.push({ type: 'equal', text: oldClauses[i] });
            i++;
            j++;
          } else if (dp[i + 1][j] >= dp[i][j + 1]) {
            ops.push({ type: 'del', text: oldClauses[i] });
            i++;
          } else {
            ops.push({ type: 'ins', text: newClauses[j] });
            j++;
          }
        }
        while (i < m) {
          ops.push({ type: 'del', text: oldClauses[i++] });
        }
        while (j < n) {
          ops.push({ type: 'ins', text: newClauses[j++] });
        }

        // Merge consecutive del/ins runs and trim shared prefix/suffix within each changed pair
        const merged = [];
        let idx = 0;
        while (idx < ops.length) {
          if (ops[idx].type === 'equal') {
            merged.push(ops[idx]);
            idx++;
            continue;
          }

          let delBuf = '';
          let insBuf = '';
          while (idx < ops.length && ops[idx].type !== 'equal') {
            if (ops[idx].type === 'del') delBuf += ops[idx].text;
            if (ops[idx].type === 'ins') insBuf += ops[idx].text;
            idx++;
          }

          if (delBuf && insBuf) {
            let prefixLen = 0;
            const minLen = Math.min(delBuf.length, insBuf.length);
            while (prefixLen < minLen && delBuf[prefixLen] === insBuf[prefixLen]) {
              prefixLen++;
            }

            let suffixLen = 0;
            while (
              suffixLen < minLen - prefixLen &&
              delBuf[delBuf.length - 1 - suffixLen] === insBuf[insBuf.length - 1 - suffixLen]
            ) {
              suffixLen++;
            }

            const prefix = delBuf.slice(0, prefixLen);
            const suffix = suffixLen > 0 ? delBuf.slice(delBuf.length - suffixLen) : '';
            const delMid = delBuf.slice(prefixLen, delBuf.length - suffixLen);
            const insMid = insBuf.slice(prefixLen, insBuf.length - suffixLen);

            if (prefix) merged.push({ type: 'equal', text: prefix });
            if (delMid) merged.push({ type: 'del', text: delMid });
            if (insMid) merged.push({ type: 'ins', text: insMid });
            if (suffix) merged.push({ type: 'equal', text: suffix });
          } else {
            if (delBuf) merged.push({ type: 'del', text: delBuf });
            if (insBuf) merged.push({ type: 'ins', text: insBuf });
          }
        }

        return merged
          .map((part) => {
            if (part.type === 'del') {
              return `<del class="diff-del">${escapeHtml(part.text)}</del>`;
            }
            if (part.type === 'ins') {
              return `<ins class="diff-ins">${escapeHtml(part.text)}</ins>`;
            }
            return escapeHtml(part.text);
          })
          .join('');
      }

      /**
       * Render paragraph HTML with inline Knowledge term buttons (and optional pending proposal highlight)
       */
      function renderLinkedParagraphHtml(text, highlightPhrase) {
        const patternParts = [];
        if (highlightPhrase) {
          patternParts.push(highlightPhrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        }
        LINKED_TERMS_SORTED.forEach((entry) => {
          patternParts.push(entry.term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        });

        const regex = new RegExp(`(${patternParts.join('|')})`, 'g');
        const tokens = text.split(regex);

        return tokens
          .map((token) => {
            if (!token) return '';
            if (highlightPhrase && token === highlightPhrase) {
              return `<span class="proposal-target-span">${escapeHtml(token)}</span>`;
            }
            const matchedEntry = LINKED_TERMS_SORTED.find((e) => e.term === token);
            if (matchedEntry) {
              const selectedClass =
                store.inspectorTab === 'knowledge' && store.selectedKnowledgeId === matchedEntry.id
                  ? ' is-selected'
                  : '';
              return `<button type="button" class="knowledge-inline-link${selectedClass}" data-knowledge-id="${matchedEntry.id}">${escapeHtml(token)}</button>`;
            }
            return escapeHtml(token);
          })
          .join('');
      }

      /**
       * Count total pending MCP proposals across all chapters
       */
      function getPendingProposalCount() {
        return CHAPTER_ORDER.reduce((count, chId) => {
          const prop = store.chapters[chId].proposal;
          return count + (prop && prop.status === 'pending' ? 1 : 0);
        }, 0);
      }

      /**
       * Get active chapter & active revision objects
       */
      function getActiveContext() {
        const chapter = store.chapters[store.activeChapterId];
        const revIndex = chapter.revisions.findIndex((r) => r.id === chapter.activeRevisionId);
        const safeIndex = revIndex >= 0 ? revIndex : chapter.revisions.length - 1;
        const revision = chapter.revisions[safeIndex];
        const prevRevision = safeIndex > 0 ? chapter.revisions[safeIndex - 1] : null;
        return { chapter, revision, prevRevision, revIndex: safeIndex };
      }

      /**
       * Render Top Toolbar & Focus State
       */
      function renderToolbar(chapter, revision) {
        els.window.classList.toggle('is-focus-mode', store.isFocusMode);
        for (const pane of els.window.querySelectorAll('.pane-outline, .pane-inspector')) pane.inert = store.isFocusMode;
        els.focusBtn.setAttribute('aria-pressed', String(store.isFocusMode));
        els.focusBtn.textContent = store.isFocusMode ? '3ペイン表示' : '集中表示';

        els.toolbarStatus.textContent = `${chapter.chapterLabel}：${chapter.title} — ${revision.label}`;

        const pendingTotal = getPendingProposalCount();
        els.pendingBadge.textContent = String(pendingTotal);
        els.pendingBadge.classList.toggle('is-zero', pendingTotal === 0);

        els.tabs.forEach((tabBtn) => {
          const isSelected = tabBtn.dataset.tab === store.inspectorTab;
          tabBtn.setAttribute('aria-selected', String(isSelected));
        });
      }

      /**
       * Render Left Pane: Chapter Outline
       */
      function renderOutline() {
        els.chapterList.innerHTML = CHAPTER_ORDER.map((chId) => {
          const ch = store.chapters[chId];
          const isActive = ch.id === store.activeChapterId;
          const hasPending = ch.proposal && ch.proposal.status === 'pending';

          return `
            <li>
              <button
                type="button"
                class="chapter-btn${isActive ? ' is-active' : ''}"
                data-chapter-id="${ch.id}"
                aria-current="${isActive ? 'true' : 'false'}"
              >
                <span class="chapter-btn-label">
                  <span class="chapter-num">${escapeHtml(ch.num)}</span>
                  <span class="chapter-title-text">${escapeHtml(ch.title)}</span>
                </span>
                ${hasPending ? '<span class="chapter-pending-dot" title="未判断の提案あり" aria-label="未判断の提案あり"></span>' : ''}
              </button>
            </li>
          `;
        }).join('');
      }

      /**
       * Render Center Pane: Manuscript Surface
       */
      function renderManuscript(chapter, revision, prevRevision) {
        els.chapterKicker.textContent = chapter.chapterLabel;
        els.chapterHeading.textContent = chapter.title;

        // Revision pills
        els.revisionPillBar.innerHTML = chapter.revisions
          .map((rev) => {
            const isCurrent = rev.id === revision.id;
            return `<button type="button" class="revision-pill${isCurrent ? ' is-active' : ''}" data-rev-id="${rev.id}" aria-pressed="${isCurrent ? 'true' : 'false'}">${escapeHtml(rev.label)}</button>`;
          })
          .join('');

        // Mode contextual banner & paragraphs
        els.modeGuide.classList.remove('is-vermilion-guide');

        if (store.inspectorTab === 'diff') {
          if (prevRevision) {
            els.modeGuide.textContent = `${prevRevision.label}と${revision.label}を比較中：削除箇所を取消線、加筆・修正箇所を朱字の背景で表示しています。`;
            els.prose.innerHTML = revision.paragraphs
              .map((para, idx) => {
                const oldPara = prevRevision.paragraphs[idx] || '';
                return `<p>${computeClauseDiffHtml(oldPara, para)}</p>`;
              })
              .join('');
          } else {
            els.modeGuide.textContent = `${revision.label}は最初の原稿のため、比較対象となる前の稿はありません。第2稿以降を選ぶと差分を表示します。`;
            els.prose.innerHTML = revision.paragraphs
              .map((para) => `<p>${escapeHtml(para)}</p>`)
              .join('');
          }
        } else if (
          store.inspectorTab === 'proposal' &&
          chapter.proposal &&
          chapter.proposal.status === 'pending' &&
          revision.id === 'rev-2'
        ) {
          els.modeGuide.classList.add('is-vermilion-guide');
          els.modeGuide.textContent = '提案の対象箇所を点線で示しています。右ペインで承認するまで本文は更新されません。';
          els.prose.innerHTML = revision.paragraphs
            .map((para, idx) => {
              const targetPhrase =
                idx === chapter.proposal.targetParagraphIndex
                  ? chapter.proposal.beforePhrase
                  : null;
              return `<p>${renderLinkedParagraphHtml(para, targetPhrase)}</p>`;
            })
            .join('');
        } else {
          els.modeGuide.textContent = '本文中の朱線語句を選択すると、右側の控えから設定と初出の章を確認できます。';
          els.prose.innerHTML = revision.paragraphs
            .map((para) => `<p>${renderLinkedParagraphHtml(para, null)}</p>`)
            .join('');
        }

        const totalChars = revision.paragraphs.join('').length;
        els.charCount.textContent = `表示文字数：${totalChars}字（サンプル抜粋）`;
        els.revMeta.textContent = `世代識別：${chapter.id}/${revision.code}`;
      }

      /**
       * Render Right Pane: Context Inspector (3 Tabs)
       */
      function renderInspector(chapter, revision, prevRevision) {
        if (store.inspectorTab === 'knowledge') {
          const cardsHtml = KNOWLEDGE_ENTRIES.map((entry) => {
            const isSelected = entry.id === store.selectedKnowledgeId;
            const jumpChips = entry.chapters
              .map((chId) => {
                const targetCh = store.chapters[chId];
                const isHere = chId === store.activeChapterId;
                return `<button type="button" class="chapter-jump-chip${isHere ? ' is-current-chapter' : ''}" data-jump-chapter="${chId}">${escapeHtml(targetCh.shortLabel)}</button>`;
              })
              .join('');

            return `
              <div class="knowledge-item${isSelected ? ' is-selected' : ''}">
                <button
                  type="button"
                  class="knowledge-item-trigger"
                  data-select-knowledge="${entry.id}"
                  aria-expanded="${isSelected ? 'true' : 'false'}"
                >
                  <span class="knowledge-item-name">${escapeHtml(entry.term)}</span>
                  <span class="knowledge-item-cat">${escapeHtml(entry.category)}</span>
                </button>
                ${
                  isSelected
                    ? `<div class="knowledge-item-detail">
                        <span class="knowledge-origin">初出：${escapeHtml(entry.origin)}</span>
                        <p class="knowledge-note-text">${escapeHtml(entry.note)}</p>
                        <div class="knowledge-jump-row">${jumpChips}</div>
                      </div>`
                    : ''
                }
              </div>
            `;
          }).join('');

          els.inspectorInner.innerHTML = `
            <div class="pane-heading">
              <span>設定・根拠の控え</span>
              <span>${KNOWLEDGE_ENTRIES.length}件</span>
            </div>
            <div class="knowledge-list">${cardsHtml}</div>
          `;
          return;
        }

        if (store.inspectorTab === 'diff') {
          const revCards = chapter.revisions
            .slice()
            .reverse()
            .map((rev) => {
              const isSelected = rev.id === revision.id;
              return `
                <button
                  type="button"
                  class="revision-card${isSelected ? ' is-selected' : ''}"
                  data-rev-id="${rev.id}"
                >
                  <div class="revision-card-top">
                    <span class="revision-card-title">${escapeHtml(rev.label)}</span>
                    <span class="revision-card-id">${escapeHtml(rev.code)}</span>
                  </div>
                  <p class="revision-card-summary">${escapeHtml(rev.note)}</p>
                </button>
              `;
            })
            .join('');

          const helperNote = prevRevision
            ? `現在は「${revision.label}」を選択中です。直前の「${prevRevision.label}」から変更された語句を本文上に朱字で表示しています。`
            : '「第1稿」を選択中です。上の「第2稿」を選ぶと、初稿からの推敲箇所を本文上で見比べられます。';

          els.inspectorInner.innerHTML = `
            <div class="pane-heading">
              <span>改稿履歴（${escapeHtml(chapter.chapterLabel)}）</span>
              <span>全${chapter.revisions.length}世代</span>
            </div>
            <div class="revision-history-list">${revCards}</div>
            <div class="inspector-info-box">${escapeHtml(helperNote)}</div>
          `;
          return;
        }

        // Tab 3: Proposal Confirmation (MCP Approval Gate)
        const prop = chapter.proposal;
        if (!prop) {
          const pendingChapters = CHAPTER_ORDER.filter(
            (id) => store.chapters[id].proposal && store.chapters[id].proposal.status === 'pending'
          );

          const jumpLinks = pendingChapters.length
            ? `<div class="knowledge-jump-row pending-jumps">
                ${pendingChapters
                  .map((id) => {
                    const c = store.chapters[id];
                    return `<button type="button" class="chapter-jump-chip" data-jump-chapter="${id}">${escapeHtml(c.chapterLabel)}「${escapeHtml(c.title)}」を確認</button>`;
                  })
                  .join('')}
              </div>`
            : '';

          els.inspectorInner.innerHTML = `
            <div class="pane-heading">
              <span>提案の確認（MCP接続）</span>
              <span>0件</span>
            </div>
            <div class="inspector-info-box">
              この章（${escapeHtml(chapter.chapterLabel)}「${escapeHtml(chapter.title)}」）に届いている提案はありません。
              ${pendingChapters.length ? '<br />未判断の提案がある章へ移動して承認・却下を試せます。' : ''}
              ${jumpLinks}
            </div>
          `;
          return;
        }

        let statusBadgeHtml = '';
        let actionsHtml = '';

        if (prop.status === 'pending') {
          statusBadgeHtml = '<span class="status-pill-pending">未承認</span>';
          actionsHtml = `
            <div class="proposal-btn-stack">
              <button type="button" class="btn-approve" data-proposal-action="approve">承認して第3稿を作成</button>
              <button type="button" class="btn-reject" data-proposal-action="reject">却下して原稿を維持</button>
            </div>
          `;
        } else if (prop.status === 'approved') {
          statusBadgeHtml = '<span class="status-pill-approved">承認済み（第3稿を作成）</span>';
          actionsHtml = `
            <div class="proposal-btn-stack">
              <button type="button" class="btn-reject" data-switch-tab="diff">改稿比較で第2稿との差分を見る</button>
              <button type="button" class="btn-reset-proposal" data-proposal-action="reset">未判断の状態に戻す</button>
            </div>
          `;
        } else {
          statusBadgeHtml = '<span class="status-pill-rejected">却下済み（第2稿を維持）</span>';
          actionsHtml = `
            <div class="proposal-btn-stack">
              <button type="button" class="btn-reset-proposal" data-proposal-action="reset">未判断の状態に戻す</button>
            </div>
          `;
        }

        els.inspectorInner.innerHTML = `
          <div class="pane-heading">
            <span>提案の確認（MCP接続）</span>
            <span>1件</span>
          </div>
          <div class="proposal-card${prop.status === 'pending' ? ' is-pending' : ''}">
            <div class="proposal-status-row">
              ${statusBadgeHtml}
              <span class="revision-card-id">MCP提案</span>
            </div>
            <h3 class="proposal-title">${escapeHtml(prop.title)}</h3>
            <p class="proposal-reason">${escapeHtml(prop.reason)}</p>
            <button type="button" class="proposal-cite-btn" data-inspect-knowledge="${prop.knowledgeRefId}">
              ${escapeHtml(prop.knowledgeRefLabel)}
            </button>
            <div class="proposal-diff-preview">
              <div class="proposal-diff-row">
                <span class="proposal-diff-label">変更前（第2稿）</span>
                <del class="diff-del">${escapeHtml(prop.beforePhrase)}</del>
              </div>
              <div class="proposal-diff-row">
                <span class="proposal-diff-label">提案表現</span>
                <ins class="diff-ins">${escapeHtml(prop.afterPhrase)}</ins>
              </div>
            </div>
            ${actionsHtml}
          </div>
        `;
      }

      /**
       * Master Render Function
       */
      function render() {
        const { chapter, revision, prevRevision } = getActiveContext();
        renderToolbar(chapter, revision);
        renderOutline();
        renderManuscript(chapter, revision, prevRevision);
        renderInspector(chapter, revision, prevRevision);
        els.statusbarMessage.textContent = store.statusMessage;
      }

      /**
       * Event Listeners & State Transitions
       */

      // Toggle distraction-free focus mode
      els.focusBtn.addEventListener('click', () => {
        store.isFocusMode = !store.isFocusMode;
        const { chapter, revision } = getActiveContext();
        store.statusMessage = store.isFocusMode
          ? `集中表示：左右のペインを閉じ、${chapter.chapterLabel}「${chapter.title}」（${revision.label}）の本文のみを表示しています`
          : `3ペイン表示：構成・原稿・右ペインを並べて表示しています`;
        render();
      });

      // Switch Inspector Tabs
      els.tabs.forEach((tabBtn) => {
        tabBtn.addEventListener('click', () => {
          const nextTab = tabBtn.dataset.tab;
          store.inspectorTab = nextTab;
          if (store.isFocusMode) {
            store.isFocusMode = false;
          }
          const { chapter, revision } = getActiveContext();
          const tabNames = {
            knowledge: '設定・根拠',
            diff: '改稿比較',
            proposal: '提案の確認'
          };
          store.statusMessage = `表示切替：${chapter.chapterLabel}「${chapter.title}」（${revision.label}）— 「${tabNames[nextTab]}」を開いています`;
          render();
        });
      });

      // Outline Chapter Selection
      els.chapterList.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-chapter-id]');
        if (!btn) return;
        const nextChapterId = btn.dataset.chapterId;
        store.activeChapterId = nextChapterId;
        const { chapter, revision } = getActiveContext();
        store.statusMessage = `表示中：${chapter.chapterLabel}「${chapter.title}」（${revision.label}）`;
        render();
      });

      // Revision Pill Selection in Center Header
      els.revisionPillBar.addEventListener('click', (e) => {
        const pill = e.target.closest('[data-rev-id]');
        if (!pill) return;
        const chapter = store.chapters[store.activeChapterId];
        chapter.activeRevisionId = pill.dataset.revId;
        const { revision } = getActiveContext();
        store.statusMessage = `世代切替：${chapter.chapterLabel}「${chapter.title}」の「${revision.label}」を表示しています`;
        render();
      });

      // Inline Knowledge Link Click inside Manuscript
      els.prose.addEventListener('click', (e) => {
        const termBtn = e.target.closest('[data-knowledge-id]');
        if (!termBtn) return;
        const kId = termBtn.dataset.knowledgeId;
        store.selectedKnowledgeId = kId;
        store.inspectorTab = 'knowledge';
        if (store.isFocusMode) {
          store.isFocusMode = false;
        }
        const entry = KNOWLEDGE_ENTRIES.find((item) => item.id === kId);
        if (entry) {
          store.statusMessage = `設定参照：「${entry.term}」（${entry.category}・${entry.origin}）の控えを右ペインに表示しました`;
        }
        render();
      });

      // Delegated Clicks inside Right Inspector Pane
      els.inspectorInner.addEventListener('click', (e) => {
        // 1. Select Knowledge card
        const selectKnowledgeBtn = e.target.closest('[data-select-knowledge]');
        if (selectKnowledgeBtn) {
          const kId = selectKnowledgeBtn.dataset.selectKnowledge;
          store.selectedKnowledgeId = kId;
          const entry = KNOWLEDGE_ENTRIES.find((item) => item.id === kId);
          if (entry) {
            store.statusMessage = `設定参照：「${entry.term}」（${entry.category}）を選択しました`;
          }
          render();
          return;
        }

        // 2. Jump to referenced chapter
        const jumpBtn = e.target.closest('[data-jump-chapter]');
        if (jumpBtn) {
          const targetChapterId = jumpBtn.dataset.jumpChapter;
          store.activeChapterId = targetChapterId;
          const { chapter, revision } = getActiveContext();
          store.statusMessage = `章移動：${chapter.chapterLabel}「${chapter.title}」（${revision.label}）へ移動しました`;
          render();
          return;
        }

        // 3. Select Revision card in Diff tab
        const revCard = e.target.closest('[data-rev-id]');
        if (revCard) {
          const chapter = store.chapters[store.activeChapterId];
          chapter.activeRevisionId = revCard.dataset.revId;
          const { revision } = getActiveContext();
          store.statusMessage = `改稿比較：${chapter.chapterLabel}「${chapter.title}」の「${revision.label}」を表示しています`;
          render();
          return;
        }

        // 4. Jump from Proposal citation to Knowledge entry
        const citeBtn = e.target.closest('[data-inspect-knowledge]');
        if (citeBtn) {
          const kId = citeBtn.dataset.inspectKnowledge;
          store.selectedKnowledgeId = kId;
          store.inspectorTab = 'knowledge';
          const entry = KNOWLEDGE_ENTRIES.find((item) => item.id === kId);
          if (entry) {
            store.statusMessage = `根拠の確認：提案が参照した「${entry.term}」の設定控えを開きました`;
          }
          render();
          return;
        }

        // 5. Switch to Diff tab after approval
        const switchTabBtn = e.target.closest('[data-switch-tab]');
        if (switchTabBtn) {
          store.inspectorTab = switchTabBtn.dataset.switchTab;
          const { chapter, revision } = getActiveContext();
          store.statusMessage = `改稿比較：${chapter.chapterLabel}「${chapter.title}」の「${revision.label}」と前の稿を比較しています`;
          render();
          return;
        }

        // 6. Approve / Reject / Reset MCP Proposal
        const actionBtn = e.target.closest('[data-proposal-action]');
        if (actionBtn) {
          const action = actionBtn.dataset.proposalAction;
          const chapter = store.chapters[store.activeChapterId];
          const prop = chapter.proposal;
          if (!prop) return;

          if (action === 'approve') {
            prop.status = 'approved';
            const hasRev3 = chapter.revisions.some((r) => r.id === prop.approvedRevision.id);
            if (!hasRev3) {
              chapter.revisions.push({
                id: prop.approvedRevision.id,
                code: prop.approvedRevision.code,
                label: prop.approvedRevision.label,
                note: prop.approvedRevision.note,
                paragraphs: [...prop.approvedRevision.paragraphs]
              });
            }
            chapter.activeRevisionId = prop.approvedRevision.id;
            store.statusMessage = `プレビュー更新：提案を反映した「${prop.approvedRevision.label}」を作成しました（章を切り替えても状態は保持されます）`;
          } else if (action === 'reject') {
            prop.status = 'rejected';
            chapter.revisions = chapter.revisions.filter((r) => r.id !== prop.approvedRevision.id);
            chapter.activeRevisionId = 'rev-2';
            store.statusMessage = `プレビュー更新：提案を却下し、${chapter.chapterLabel}の原稿（第2稿）を維持しました`;
          } else if (action === 'reset') {
            prop.status = 'pending';
            chapter.revisions = chapter.revisions.filter((r) => r.id !== prop.approvedRevision.id);
            if (chapter.activeRevisionId === prop.approvedRevision.id) {
              chapter.activeRevisionId = 'rev-2';
            }
            store.statusMessage = `プレビュー更新：${chapter.chapterLabel}の提案を未判断の状態に戻しました`;
          }

          render();
        }
      });

      // Initial Render
      render();
    })();
  