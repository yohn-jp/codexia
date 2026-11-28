
    (() => {
      'use strict';

      const reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');

      /* ========================================================================
         1. Domain Data — 『灰の書庫』 (4 Chapters, Linked Knowledge, 3-State Gate)
         ======================================================================== */
      const KNOWLEDGE_ITEMS = [
        {
          id: 'saeki',
          term: '佐伯 律',
          category: '登場人物',
          origin: '第一章より',
          chapters: ['ch01', 'ch02', 'ch03', 'ch04']
        },
        {
          id: 'ash-archive',
          term: '灰の書庫',
          category: '舞台',
          origin: '第一章より',
          chapters: ['ch01', 'ch02', 'ch03', 'ch04']
        },
        {
          id: 'ash-record',
          term: '降灰記録',
          category: '資料',
          origin: '第一章より',
          chapters: ['ch01', 'ch03', 'ch04']
        },
        {
          id: 'fourth-key',
          term: '第四書架の鍵',
          category: '物品',
          origin: '第二章より',
          chapters: ['ch02', 'ch03', 'ch04']
        }
      ];

      const TERMS_BY_LENGTH = [...KNOWLEDGE_ITEMS].sort((a, b) => b.term.length - a.term.length);
      const CHAPTER_IDS = ['ch01', 'ch02', 'ch03', 'ch04'];

      const state = {
        activeChapterId: 'ch03',
        mode: 'knowledge', // 'knowledge' | 'diff' | 'proposal'
        selectedKnowledgeId: 'saeki',
        hoveredKnowledgeId: null,
        focusMode: false,
        lastProseSignature: '',
        justApprovedChapterId: null,
        statusMessage: '表示中：03「硝子窓の降灰」（第2稿）— 本文の朱線語句と設定資料が連動しています',

        chapters: {
          ch01: {
            id: 'ch01',
            code: '01',
            kicker: '第一章',
            shortJump: '01 序章',
            title: '序章',
            activeRevSlot: 'rev-2',
            revisions: {
              'rev-1': {
                slot: 'rev-1',
                code: 'r01',
                label: '第1稿',
                note: '初稿：朝の運河と出勤時の点検',
                paragraphs: [
                  '運河を渡る朝の風が止むと、灰の書庫の屋根にはいつも白い粉が残っていた。',
                  '十二年前の降灰記録を覚えている住人はもう少ない。それでも佐伯 律は出勤するたび、木製の二重窓が閉まっているかを確かめてから帳簿を開いた。',
                  '左手の薬指に残る浅い火傷の痕を撫で、律はインク壺の蓋を回した。今日も閲覧室を訪れる者の予定はなかった。'
                ]
              },
              'rev-2': {
                slot: 'rev-2',
                code: 'r02',
                label: '第2稿',
                note: '朝の光景と手元の仕草を整えた推敲稿',
                paragraphs: [
                  '運河を渡る夜明けの風が凪ぐころ、灰の書庫のスレート屋根には決まって薄い霜のような色が残った。',
                  '十二年前の降灰記録を記憶している住人はもう少ない。それでも佐伯 律は鍵を開けて館内へ入るたび、木製の二重窓が隙間なく閉まっているかを確かめてから受付の帳簿を開いた。',
                  '左手の薬指に残る浅い火傷の痕に親指でそっと触れ、律は万年筆のキャップを抜いた。今日も閲覧室に予約の名前は一行も書かれていない。'
                ]
              }
            },
            proposal: null
          },

          ch02: {
            id: 'ch02',
            code: '02',
            kicker: '第二章',
            shortJump: '02 旧書庫',
            title: '旧書庫',
            activeRevSlot: 'rev-2',
            revisions: {
              'rev-1': {
                slot: 'rev-1',
                code: 'r01',
                label: '第1稿',
                note: '初稿：目録室の整理と真鍮の鍵の発見',
                paragraphs: [
                  '灰の書庫で律に与えられた机は、二階の目録室の隅にあった。先月退いた主任司書の引き出しには、乾いた封蝋と古い索引カードが束のまま残されている。',
                  '古い貸出簿の背を揃えていた佐伯 律は、裏表紙の継ぎ目に硬い感触を見つけた。引き抜くと、刻印の擦り切れた第四書架の鍵が糸で留められていた。',
                  '冷たい真鍮を摘まみ上げたとき、右手の薬指に残る浅い火傷がかすかに疼いた気がした。地下へ降りる階段の灯りは、もう半年ほど点けられていない。'
                ]
              },
              'rev-2': {
                slot: 'rev-2',
                code: 'r02',
                label: '第2稿',
                note: '見返しの描写と季節の推移を加筆',
                paragraphs: [
                  '灰の書庫で律があてがわれた机は、二階の目録室の奥にあった。先月退いた主任司書の引き出しには、ひび割れた封蝋と未整理の索引カードが束のまま残されている。',
                  '年度末の貸出簿を揃えていた佐伯 律は、裏表紙の見返しに硬い厚みがあることに気づいた。指先で引き抜くと、番号刻印が半分削れた第四書架の鍵が現れた。',
                  '冷たい真鍮を掌に乗せたとき、右手の薬指に残る浅い火傷がかすかに疼いた気がした。地下の書架へ続く階段の照明は、秋口から切れたままになっている。'
                ]
              }
            },
            proposal: {
              status: 'pending', // 'pending' | 'approved' | 'rejected'
              title: '登場人物の控えとの整合（火傷の位置）',
              knowledgeId: 'saeki',
              citeLabel: '根拠：登場人物「佐伯 律」（第一章より）を確認',
              rationale: '第一章および「佐伯 律」の設定資料では「左手の薬指に残る浅い火傷」と記されています。第三段落の記述を左手に揃える修正案です。',
              paragraphIndex: 2,
              beforeText: '右手の薬指に残る浅い火傷',
              afterText: '左手の薬指に残る浅い火傷',
              approvedRev: {
                slot: 'rev-3',
                code: 'r03',
                label: '第3稿（提案反映）',
                note: 'MCP提案を承認：佐伯 律の火傷の位置を左手へ統一',
                paragraphs: [
                  '灰の書庫で律があてがわれた机は、二階の目録室の奥にあった。先月退いた主任司書の引き出しには、ひび割れた封蝋と未整理の索引カードが束のまま残されている。',
                  '年度末の貸出簿を揃えていた佐伯 律は、裏表紙の見返しに硬い厚みがあることに気づいた。指先で引き抜くと、番号刻印が半分削れた第四書架の鍵が現れた。',
                  '冷たい真鍮を掌に乗せたとき、左手の薬指に残る浅い火傷がかすかに疼いた気がした。地下の書架へ続く階段の照明は、秋口から切れたままになっている。'
                ]
              }
            }
          },

          ch03: {
            id: 'ch03',
            code: '03',
            kicker: '第三章',
            shortJump: '03 硝子窓の降灰',
            title: '硝子窓の降灰',
            activeRevSlot: 'rev-2',
            revisions: {
              'rev-1': {
                slot: 'rev-1',
                code: 'r01',
                label: '第1稿',
                note: '初稿：夕刻の降灰と三階廊下の巡回',
                paragraphs: [
                  '夕刻から降り始めた白い灰は、夜半には運河の水面まで白く濁らせていた。灰の書庫の周囲から、車の走る音がひとつずつ消えていく。',
                  '佐伯 律は三階の通路で足を止め、曇った北窓に額を寄せて外を見下ろした。桟には十二年前の降灰記録にある通りの細かい粉が溜まっていた。',
                  'ポケットの奥には昼間に見つけた第四書架の鍵の重みがある。誰もいない館内で、止まった時計の静けさだけが階段室を満たしていた。'
                ]
              },
              'rev-2': {
                slot: 'rev-2',
                code: 'r02',
                label: '第2稿',
                note: '鐘の音と硝子桟の描写へ推敲',
                paragraphs: [
                  '塔の鐘が最後に鳴ったのは、港の霧が白い灰に変わった夕暮れだった。灰の書庫を取り巻く石畳から、足音と車輪の響きがひとつずつ遠のいていく。',
                  '巡回の灯りを提げた佐伯 律は三階の廊下で立ち止まり、冷え切った北窓に額を寄せて運河の向こうを窺った。硝子の桟には、十二年前の降灰記録に記されたものと同じ細い灰が積もり始めていた。',
                  '上着のポケットには、昼間に目録室で見つけた第四書架の鍵が沈んでいる。館内の柱時計が九時を打つと、律は地下へ降りる階段の前へ引き返した。'
                ]
              }
            },
            proposal: {
              status: 'pending', // 'pending' | 'approved' | 'rejected'
              title: '舞台設定との照合（二重窓の構造）',
              knowledgeId: 'ash-archive',
              citeLabel: '根拠：舞台「灰の書庫」（第一章より）を確認',
              rationale: '第一章および「灰の書庫」の設定資料では、すべての窓が「木製の二重窓」に改修されています。第二段落の窓辺の動作を構造に沿わせる推敲案です。',
              paragraphIndex: 1,
              beforeText: '冷え切った北窓に額を寄せて',
              afterText: '木製の二重窓の内枠に指先を添えて',
              approvedRev: {
                slot: 'rev-3',
                code: 'r03',
                label: '第3稿（提案反映）',
                note: 'MCP提案を承認：二重窓の舞台設定に沿う表現へ改稿',
                paragraphs: [
                  '塔の鐘が最後に鳴ったのは、港の霧が白い灰に変わった夕暮れだった。灰の書庫を取り巻く石畳から、足音と車輪の響きがひとつずつ遠のいていく。',
                  '巡回の灯りを提げた佐伯 律は三階の廊下で立ち止まり、木製の二重窓の内枠に指先を添えて運河の向こうを窺った。硝子の桟には、十二年前の降灰記録に記されたものと同じ細い灰が積もり始めていた。',
                  '上着のポケットには、昼間に目録室で見つけた第四書架の鍵が沈んでいる。館内の柱時計が九時を打つと、律は地下へ降りる階段の前へ引き返した。'
                ]
              }
            }
          },

          ch04: {
            id: 'ch04',
            code: '04',
            kicker: '第四章',
            shortJump: '04 閉ざされた書架',
            title: '閉ざされた書架',
            activeRevSlot: 'rev-2',
            revisions: {
              'rev-1': {
                slot: 'rev-1',
                code: 'r01',
                label: '第1稿',
                note: '初稿：地下閉鎖区画の開錠',
                paragraphs: [
                  '灰の書庫の地下室は乾いた紙と古い煉瓦の匂いがした。佐伯 律は懐中電灯の光を絞り、番号札の並んだ鉄格子の前まで歩を進めた。',
                  '錠前に第四書架の鍵を差し込むと、少しの抵抗のあとに乾いた金属音が響いた。棚の奥には、未公開の降灰記録が麻紐で括られたまま並んでいる。'
                ]
              },
              'rev-2': {
                slot: 'rev-2',
                code: 'r02',
                label: '第2稿',
                note: '地下室の空気感と木箱の描写を具体化',
                paragraphs: [
                  '灰の書庫の地下室には、湿気を避けるための珪藻土と古い紙の匂いが澱んでいた。佐伯 律は手元の灯りを低く保ち、閉鎖された通路の突き当たりで足を止めた。',
                  '真鍮の錠前に第四書架の鍵を差し込むと、わずかな引っかかりのあとに重い閂が外れた。最下段の木箱には、公表されなかった年の降灰記録が麻紐で括られたまま眠っていた。'
                ]
              }
            },
            proposal: null
          }
        }
      };

      /* ========================================================================
         2. Cached Persistent DOM References
         ======================================================================== */
      const dom = {
        frame: document.getElementById('workspace-frame'),
        stage: document.getElementById('workspace-stage'),
        grid: document.getElementById('workspace-grid'),
        topbarMeta: document.getElementById('topbar-chapter-meta'),

        tablist: document.querySelector('.segment-tablist'),
        segmentThumb: document.getElementById('segment-thumb'),
        tabs: Array.from(document.querySelectorAll('.segment-tab')),
        pendingCount: document.getElementById('segment-pending-count'),
        focusBtn: document.getElementById('focus-toggle-btn'),

        paneOutline: document.getElementById('pane-outline'),
        chapterListWrap: document.getElementById('chapter-list-wrap'),
        bookmarkBar: document.getElementById('chapter-bookmark-bar'),
        chapterBtns: Array.from(document.querySelectorAll('.chapter-btn')),

        kicker: document.getElementById('manuscript-kicker'),
        title: document.getElementById('manuscript-title'),
        revBtns: Array.from(document.querySelectorAll('[data-rev-slot]')),
        contextNote: document.getElementById('manuscript-context-note'),
        prose: document.getElementById('manuscript-prose'),
        charCount: document.getElementById('manuscript-char-count'),
        revId: document.getElementById('manuscript-rev-id'),

        paneInspector: document.getElementById('pane-inspector'),
        inspectorPanel: document.getElementById('inspector-panel'),
        subpanelKnowledge: document.getElementById('subpanel-knowledge'),
        subpanelDiff: document.getElementById('subpanel-diff'),
        subpanelProposal: document.getElementById('subpanel-proposal'),

        knowledgeCards: Array.from(document.querySelectorAll('[data-kcard-id]')),
        knowledgeBtns: Array.from(document.querySelectorAll('[data-select-knowledge]')),
        jumpContainers: Array.from(document.querySelectorAll('[data-jump-container]')),

        diffPaneTitle: document.getElementById('diff-pane-title'),
        diffPaneCount: document.getElementById('diff-pane-count'),
        revHistoryBtns: Array.from(document.querySelectorAll('[data-rev-card]')),
        diffHelperNote: document.getElementById('diff-helper-note'),

        proposalPaneCount: document.getElementById('proposal-pane-count'),
        proposalEmptyBox: document.getElementById('proposal-empty-box'),
        proposalEmptyText: document.getElementById('proposal-empty-text'),
        proposalPendingJumps: document.getElementById('proposal-pending-jumps'),
        proposalCard: document.getElementById('proposal-gate-card'),
        proposalStateText: document.getElementById('proposal-state-text'),
        proposalHeading: document.getElementById('proposal-heading'),
        proposalRationale: document.getElementById('proposal-rationale'),
        btnPropCite: document.getElementById('btn-prop-cite'),
        proposalBefore: document.getElementById('proposal-before-text'),
        proposalAfter: document.getElementById('proposal-after-text'),
        proposalPendingActions: document.getElementById('proposal-pending-actions'),
        btnPropApprove: document.getElementById('btn-prop-approve'),
        btnPropReject: document.getElementById('btn-prop-reject'),
        btnPropDiff: document.getElementById('btn-prop-diff'),
        btnPropReset: document.getElementById('btn-prop-reset'),

        svg: document.getElementById('workspace-tether-svg'),
        tetherPath: document.getElementById('tether-path'),
        tetherDotStart: document.getElementById('tether-dot-start'),
        tetherDotEnd: document.getElementById('tether-dot-end'),

        statusMsg: document.getElementById('workspace-status-msg')
      };

      /* ========================================================================
         3. Initialize Persistent Chapter Jump Chips inside Knowledge Cards
         ======================================================================== */
      function initKnowledgeJumpChips() {
        dom.jumpContainers.forEach((container) => {
          const kId = container.dataset.jumpContainer;
          const entry = KNOWLEDGE_ITEMS.find((item) => item.id === kId);
          if (!entry) return;

          entry.chapters.forEach((chId) => {
            const ch = state.chapters[chId];
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'jump-chip';
            btn.dataset.jumpChapter = chId;
            btn.textContent = ch.shortJump;
            container.appendChild(btn);
          });
        });
      }

      /* ========================================================================
         4. Literary Clause-Level Diff & Safe HTML Helpers
         ======================================================================== */
      function escapeHtml(text) {
        return text
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');
      }

      function computeClauseDiffHtml(oldText, newText) {
        if (oldText === newText) return escapeHtml(newText);

        const tokenize = (s) => s.match(/[^、。]+[、。]?/g) || [s];
        const a = tokenize(oldText);
        const b = tokenize(newText);
        const m = a.length;
        const n = b.length;
        const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));

        for (let i = m - 1; i >= 0; i--) {
          for (let j = n - 1; j >= 0; j--) {
            dp[i][j] = a[i] === b[j] ? 1 + dp[i + 1][j + 1] : Math.max(dp[i + 1][j], dp[i][j + 1]);
          }
        }

        const rawOps = [];
        let i = 0;
        let j = 0;
        while (i < m && j < n) {
          if (a[i] === b[j]) {
            rawOps.push({ type: 'eq', text: a[i++] });
            j++;
          } else if (dp[i + 1][j] >= dp[i][j + 1]) {
            rawOps.push({ type: 'del', text: a[i++] });
          } else {
            rawOps.push({ type: 'ins', text: b[j++] });
          }
        }
        while (i < m) rawOps.push({ type: 'del', text: a[i++] });
        while (j < n) rawOps.push({ type: 'ins', text: b[j++] });

        const refined = [];
        let k = 0;
        while (k < rawOps.length) {
          if (rawOps[k].type === 'eq') {
            refined.push(rawOps[k++]);
            continue;
          }
          let delStr = '';
          let insStr = '';
          while (k < rawOps.length && rawOps[k].type !== 'eq') {
            if (rawOps[k].type === 'del') delStr += rawOps[k].text;
            if (rawOps[k].type === 'ins') insStr += rawOps[k].text;
            k++;
          }

          if (delStr && insStr) {
            let pre = 0;
            const minL = Math.min(delStr.length, insStr.length);
            while (pre < minL && delStr[pre] === insStr[pre]) pre++;

            let suf = 0;
            while (
              suf < minL - pre &&
              delStr[delStr.length - 1 - suf] === insStr[insStr.length - 1 - suf]
            ) {
              suf++;
            }

            const prefix = delStr.slice(0, pre);
            const suffix = suf > 0 ? delStr.slice(delStr.length - suf) : '';
            const delMid = delStr.slice(pre, delStr.length - suf);
            const insMid = insStr.slice(pre, insStr.length - suf);

            if (prefix) refined.push({ type: 'eq', text: prefix });
            if (delMid) refined.push({ type: 'del', text: delMid });
            if (insMid) refined.push({ type: 'ins', text: insMid });
            if (suffix) refined.push({ type: 'eq', text: suffix });
          } else {
            if (delStr) refined.push({ type: 'del', text: delStr });
            if (insStr) refined.push({ type: 'ins', text: insStr });
          }
        }

        return refined
          .map((op) => {
            if (op.type === 'del') return `<del class="diff-del">${escapeHtml(op.text)}</del>`;
            if (op.type === 'ins') return `<ins class="diff-ins">${escapeHtml(op.text)}</ins>`;
            return escapeHtml(op.text);
          })
          .join('');
      }

      function buildLinkedParagraphHtml(text, proposalPhrase) {
        const patterns = [];
        if (proposalPhrase) {
          patterns.push(proposalPhrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        }
        TERMS_BY_LENGTH.forEach((entry) => {
          patterns.push(entry.term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        });

        const regex = new RegExp(`(${patterns.join('|')})`, 'g');
        return text
          .split(regex)
          .map((part) => {
            if (!part) return '';
            if (proposalPhrase && part === proposalPhrase) {
              return `<span class="proposal-inline-target">${escapeHtml(part)}</span>`;
            }
            const entry = TERMS_BY_LENGTH.find((item) => item.term === part);
            if (entry) {
              const isPressed =
                state.mode === 'knowledge' && state.selectedKnowledgeId === entry.id;
              return `<button type="button" class="knowledge-term-btn" data-inline-knowledge="${entry.id}" aria-pressed="${isPressed ? 'true' : 'false'}">${escapeHtml(part)}</button>`;
            }
            return escapeHtml(part);
          })
          .join('');
      }

      /* ========================================================================
         5. State Helpers
         ======================================================================== */
      function getChapterData(chId = state.activeChapterId) {
        const ch = state.chapters[chId];
        const hasRev3 = Boolean(ch.proposal && ch.proposal.status === 'approved');
        const orderedSlots = hasRev3 ? ['rev-1', 'rev-2', 'rev-3'] : ['rev-1', 'rev-2'];

        if (!orderedSlots.includes(ch.activeRevSlot)) {
          ch.activeRevSlot = orderedSlots[orderedSlots.length - 1];
        }

        const getRev = (slot) => (slot === 'rev-3' && hasRev3 ? ch.proposal.approvedRev : ch.revisions[slot]);
        const activeRev = getRev(ch.activeRevSlot);
        const slotIdx = orderedSlots.indexOf(ch.activeRevSlot);
        const prevRev = slotIdx > 0 ? getRev(orderedSlots[slotIdx - 1]) : null;

        return { ch, hasRev3, orderedSlots, activeRev, prevRev, getRev };
      }

      function countTotalPendingProposals() {
        return CHAPTER_IDS.reduce((sum, id) => {
          const p = state.chapters[id].proposal;
          return sum + (p && p.status === 'pending' ? 1 : 0);
        }, 0);
      }

      /* ========================================================================
         6. Real-Time Geometry Engine (Zero setTimeout — rAF + Observers + Transitions)
         Tracks:
           1) Segmented control sliding thumb
           2) Left-pane chapter sliding vermilion bookmark
           3) Dynamic SVG cubic-bezier tether from manuscript term to Knowledge card
         ======================================================================== */
      let rafQueued = false;
      let activeTransitions = 0;
      let continuousRafId = 0;

      function updateSegmentThumbGeometry() {
        const activeTab = dom.tabs.find((t) => t.dataset.mode === state.mode);
        if (!activeTab) return;
        const x = activeTab.offsetLeft;
        const w = activeTab.offsetWidth;
        dom.segmentThumb.style.width = `${w}px`;
        dom.segmentThumb.style.transform = `translate3d(${x}px, 0, 0)`;
      }

      function updateBookmarkGeometry() {
        const activeBtn = dom.chapterBtns.find((b) => b.dataset.chapterId === state.activeChapterId);
        if (!activeBtn) return;
        const y = activeBtn.offsetTop;
        const h = activeBtn.offsetHeight;
        dom.bookmarkBar.style.height = `${h}px`;
        dom.bookmarkBar.style.transform = `translate3d(0, ${y}px, 0)`;
      }

      function updateTetherGeometry() {
        const targetKnowledgeId = state.hoveredKnowledgeId || state.selectedKnowledgeId;

        if (state.focusMode || state.mode !== 'knowledge' || !targetKnowledgeId) {
          dom.svg.classList.remove('is-visible');
          return;
        }

        // Locate inline term button in current manuscript & target card in right inspector
        const termEl = (state.hoveredTerm?.isConnected && state.hoveredTerm.dataset.inlineKnowledge === targetKnowledgeId ? state.hoveredTerm : null) || dom.prose.querySelector(`[data-inline-knowledge="${targetKnowledgeId}"]`);
        const cardEl = dom.knowledgeCards.find((c) => c.dataset.kcardId === targetKnowledgeId);

        if (!termEl || !cardEl) {
          dom.svg.classList.remove('is-visible');
          return;
        }

        const stageRect = dom.stage.getBoundingClientRect();
        const inspectorRect = dom.paneInspector.getBoundingClientRect();
        const termRect = termEl.getBoundingClientRect();
        const cardRect = cardEl.getBoundingClientRect();

        // Only draw horizontal bezier tether when side-by-side desktop layout is active
        if (
          stageRect.width < 600 ||
          inspectorRect.width < 80 ||
          termRect.right >= inspectorRect.left - 4
        ) {
          dom.svg.classList.remove('is-visible');
          return;
        }

        const startX = termRect.right - stageRect.left + 3;
        const startY = termRect.top - stageRect.top + termRect.height * 0.52;
        const endX = cardRect.left - stageRect.left - 1;
        const endY = cardRect.top - stageRect.top + 22;

        const spanX = Math.max(40, endX - startX);
        const cp1X = startX + spanX * 0.46;
        const cp2X = endX - spanX * 0.38;

        const d = `M ${startX.toFixed(1)} ${startY.toFixed(1)} C ${cp1X.toFixed(1)} ${startY.toFixed(1)}, ${cp2X.toFixed(1)} ${endY.toFixed(1)}, ${endX.toFixed(1)} ${endY.toFixed(1)}`;

        dom.tetherPath.setAttribute('d', d);
        dom.tetherDotStart.setAttribute('cx', startX.toFixed(1));
        dom.tetherDotStart.setAttribute('cy', startY.toFixed(1));
        dom.tetherDotEnd.setAttribute('cx', endX.toFixed(1));
        dom.tetherDotEnd.setAttribute('cy', endY.toFixed(1));
        dom.svg.classList.add('is-visible');
      }

      function syncAllGeometryNow() {
        rafQueued = false;
        updateSegmentThumbGeometry();
        updateBookmarkGeometry();
        updateTetherGeometry();
      }

      function scheduleGeometrySync() {
        if (rafQueued) return;
        rafQueued = true;
        requestAnimationFrame(syncAllGeometryNow);
      }

      function tickContinuousGeometry() {
        syncAllGeometryNow();
        if (activeTransitions > 0 && !reducedMotionQuery.matches) {
          continuousRafId = requestAnimationFrame(tickContinuousGeometry);
        } else {
          continuousRafId = 0;
        }
      }

      function notifyTransitionStart() {
        if (reducedMotionQuery.matches) {
          scheduleGeometrySync();
          return;
        }
        activeTransitions++;
        if (!continuousRafId) {
          continuousRafId = requestAnimationFrame(tickContinuousGeometry);
        }
      }

      function notifyTransitionStop() {
        activeTransitions = Math.max(0, activeTransitions - 1);
        scheduleGeometrySync();
      }

      /* ========================================================================
         7. Non-Destructive In-Place Render Pipeline (Preserves Keyboard Focus)
         ======================================================================== */
      function renderTopbarAndFocusIsolation(ch, activeRev) {
        dom.frame.classList.toggle('is-focus-mode', state.focusMode);
        dom.focusBtn.setAttribute('aria-pressed', String(state.focusMode));
        dom.focusBtn.textContent = state.focusMode ? '3ペインに戻す' : '集中表示';

        // Strict Focus Isolation on retreated side panes (Requirement 3.2)
        dom.paneOutline.inert = state.focusMode;
        dom.paneOutline.setAttribute('aria-hidden', String(state.focusMode));
        dom.paneInspector.inert = state.focusMode;
        dom.paneInspector.setAttribute('aria-hidden', String(state.focusMode));

        dom.topbarMeta.textContent = `${ch.code} ${ch.title} — ${activeRev.label}`;

        const pendingTotal = countTotalPendingProposals();
        dom.pendingCount.textContent = `(${pendingTotal})`;
        dom.pendingCount.classList.toggle('is-empty', pendingTotal === 0);

        // Roving tabindex & aria-selected on WAI-ARIA tabs
        dom.tabs.forEach((tab) => {
          const isSelected = tab.dataset.mode === state.mode;
          tab.setAttribute('aria-selected', String(isSelected));
          tab.tabIndex = isSelected ? 0 : -1;
          if (isSelected) {
            dom.inspectorPanel.setAttribute('aria-labelledby', tab.id);
          }
        });
      }

      function renderOutlineInPlace() {
        dom.chapterBtns.forEach((btn) => {
          const chId = btn.dataset.chapterId;
          const ch = state.chapters[chId];
          const isActive = chId === state.activeChapterId;
          const hasPending = Boolean(ch.proposal && ch.proposal.status === 'pending');

          btn.classList.toggle('is-active', isActive);
          btn.setAttribute('aria-current', isActive ? 'true' : 'false');

          const dot = btn.querySelector('.chapter-pending-marker');
          if (dot) {
            dot.hidden = !hasPending;
          }
        });
      }

      function renderManuscriptInPlace(ch, hasRev3, activeRev, prevRev) {
        dom.kicker.textContent = ch.kicker;
        dom.title.textContent = ch.title;

        // Update persistent revision buttons in-place
        dom.revBtns.forEach((btn) => {
          const slot = btn.dataset.revSlot;
          if (slot === 'rev-3') {
            btn.hidden = !hasRev3;
          }
          const isPressed = slot === ch.activeRevSlot;
          btn.setAttribute('aria-pressed', String(isPressed));
        });

        // Context banner text & style
        const showPendingTarget =
          state.mode === 'proposal' &&
          ch.proposal &&
          ch.proposal.status === 'pending' &&
          ch.activeRevSlot === 'rev-2';

        dom.contextNote.classList.toggle('is-vermilion', showPendingTarget);

        if (state.mode === 'diff') {
          dom.contextNote.textContent = prevRev
            ? `${prevRev.label}から${activeRev.label}への改稿箇所を表示中（取消線：削除 ／ 朱線：加筆・修正）。`
            : `${activeRev.label}は初稿のため比較対象がありません。第2稿以降を選ぶと差分を表示します。`;
        } else if (showPendingTarget) {
          dom.contextNote.textContent =
            'MCP提案の対象語句を破線で示しています。右ペインで「承認して反映」を押すまで本文は書き換わりません。';
        } else {
          dom.contextNote.textContent =
            '本文の朱線語句を選択またはホバーすると、右側の設定資料と朱線で結ばれます。';
        }

        // Only rebuild paragraph HTML when structural content changes, never when merely selecting a Knowledge term!
        const proseModeKey =
          state.mode === 'diff'
            ? `diff:${prevRev ? prevRev.code : 'none'}`
            : showPendingTarget
            ? 'proposal-pending'
            : 'linked';

        const nextSignature = `${ch.id}|${activeRev.code}|${proseModeKey}`;

        if (state.lastProseSignature !== nextSignature) {
          state.lastProseSignature = nextSignature;

          if (state.mode === 'diff') {
            dom.prose.innerHTML = activeRev.paragraphs
              .map((para, idx) => {
                if (!prevRev) return `<p>${escapeHtml(para)}</p>`;
                const prevPara = prevRev.paragraphs[idx] || '';
                return `<p>${computeClauseDiffHtml(prevPara, para)}</p>`;
              })
              .join('');
          } else {
            dom.prose.innerHTML = activeRev.paragraphs
              .map((para, idx) => {
                const targetPhrase =
                  showPendingTarget && idx === ch.proposal.paragraphIndex
                    ? ch.proposal.beforeText
                    : null;
                const flashClass =
                  state.justApprovedChapterId === ch.id &&
                  ch.proposal &&
                  idx === ch.proposal.paragraphIndex
                    ? ' class="approved-flash"'
                    : '';
                return `<p${flashClass}>${buildLinkedParagraphHtml(para, targetPhrase)}</p>`;
              })
              .join('');
          }

          state.justApprovedChapterId = null;
        } else if (proseModeKey === 'linked') {
          // Update aria-pressed in-place on existing inline Knowledge buttons so focus stays intact!
          const inlineBtns = dom.prose.querySelectorAll('[data-inline-knowledge]');
          inlineBtns.forEach((btn) => {
            const isSelected =
              state.mode === 'knowledge' &&
              btn.dataset.inlineKnowledge === state.selectedKnowledgeId;
            btn.setAttribute('aria-pressed', String(isSelected));
          });
        }

        const totalChars = activeRev.paragraphs.join('').length;
        dom.charCount.textContent = `表示文字数：${totalChars}字（抜粋）`;
        dom.revId.textContent = `世代：${ch.id} / ${activeRev.code}`;
      }

      function renderInspectorInPlace(ch, hasRev3, orderedSlots, activeRev, prevRev, getRev) {
        dom.subpanelKnowledge.hidden = state.mode !== 'knowledge';
        dom.subpanelDiff.hidden = state.mode !== 'diff';
        dom.subpanelProposal.hidden = state.mode !== 'proposal';

        // 1. Update Knowledge Subpanel In-Place
        dom.knowledgeCards.forEach((card) => {
          const isSelected = card.dataset.kcardId === state.selectedKnowledgeId;
          card.classList.toggle('is-selected', isSelected);
        });

        dom.knowledgeBtns.forEach((btn) => {
          const isSelected = btn.dataset.selectKnowledge === state.selectedKnowledgeId;
          btn.setAttribute('aria-pressed', String(isSelected));
        });

        dom.subpanelKnowledge.querySelectorAll('[data-jump-chapter]').forEach((chip) => {
          chip.classList.toggle('is-here', chip.dataset.jumpChapter === state.activeChapterId);
        });

        // 2. Update Diff Subpanel In-Place
        dom.diffPaneTitle.textContent = `改稿履歴（${ch.kicker}）`;
        dom.diffPaneCount.textContent = `${orderedSlots.length}世代`;

        dom.revHistoryBtns.forEach((btn) => {
          const slot = btn.dataset.revCard;
          if (slot === 'rev-3') {
            btn.hidden = !hasRev3;
            if (!hasRev3) return;
          }
          const revObj = getRev(slot);
          if (!revObj) return;
          btn.setAttribute('aria-pressed', String(slot === ch.activeRevSlot));
          const labelSpan = btn.querySelector('[data-rev-label]');
          const noteP = btn.querySelector('[data-rev-note]');
          if (labelSpan) labelSpan.textContent = revObj.label;
          if (noteP) noteP.textContent = revObj.note;
        });

        dom.diffHelperNote.textContent = prevRev
          ? `「${activeRev.label}」を表示しています。直前の「${prevRev.label}」からの変更箇所を本文上に示しています。`
          : '「第1稿」を表示しています。「第2稿」を選ぶと推敲前後の差分を確認できます。';

        // 3. Update Proposal Gate Subpanel In-Place (3 States: pending / approved / rejected)
        const prop = ch.proposal;
        if (!prop) {
          dom.proposalPaneCount.textContent = '0件';
          dom.proposalCard.hidden = true;
          dom.proposalEmptyBox.hidden = false;
          dom.proposalEmptyText.textContent = `${ch.kicker}「${ch.title}」に届いている提案はありません。提案がある章へ移動して承認・却下を試せます。`;

          // Sync jump buttons to chapters that have proposals
          const propChapters = CHAPTER_IDS.filter((id) => Boolean(state.chapters[id].proposal));
          if (dom.proposalPendingJumps.childElementCount !== propChapters.length) {
            dom.proposalPendingJumps.innerHTML = '';
            propChapters.forEach((id) => {
              const targetCh = state.chapters[id];
              const chip = document.createElement('button');
              chip.type = 'button';
              chip.className = 'jump-chip';
              chip.dataset.jumpChapter = id;
              dom.proposalPendingJumps.appendChild(chip);
            });
          }
          Array.from(dom.proposalPendingJumps.children).forEach((chip) => {
            const targetCh = state.chapters[chip.dataset.jumpChapter];
            const st = targetCh.proposal.status;
            const suffix = st === 'pending' ? '（未判断）' : st === 'approved' ? '（承認済）' : '（却下済）';
            chip.textContent = `${targetCh.shortJump}${suffix}`;
          });
        } else {
          dom.proposalPaneCount.textContent = '1件';
          dom.proposalEmptyBox.hidden = true;
          dom.proposalCard.hidden = false;

          dom.proposalCard.classList.toggle('is-pending', prop.status === 'pending');
          dom.proposalCard.classList.toggle('is-approved', prop.status === 'approved');

          dom.proposalStateText.classList.toggle('is-pending', prop.status === 'pending');
          dom.proposalStateText.classList.toggle('is-approved', prop.status === 'approved');

          if (prop.status === 'pending') {
            dom.proposalStateText.textContent = '未判断の提案';
          } else if (prop.status === 'approved') {
            dom.proposalStateText.textContent = '承認済み（第3稿として反映）';
          } else {
            dom.proposalStateText.textContent = '却下済み（第2稿を維持）';
          }

          dom.proposalHeading.textContent = prop.title;
          dom.proposalRationale.textContent = prop.rationale;
          dom.btnPropCite.textContent = prop.citeLabel;
          dom.btnPropCite.dataset.citeKnowledge = prop.knowledgeId;
          dom.proposalBefore.textContent = prop.beforeText;
          dom.proposalAfter.textContent = prop.afterText;

          dom.proposalPendingActions.hidden = prop.status !== 'pending';
          dom.btnPropDiff.hidden = prop.status !== 'approved';
          dom.btnPropReset.hidden = prop.status === 'pending';
        }
      }

      function renderAll() {
        const { ch, hasRev3, orderedSlots, activeRev, prevRev, getRev } = getChapterData();
        renderTopbarAndFocusIsolation(ch, activeRev);
        renderOutlineInPlace();
        renderManuscriptInPlace(ch, hasRev3, activeRev, prevRev);
        renderInspectorInPlace(ch, hasRev3, orderedSlots, activeRev, prevRev, getRev);
        dom.statusMsg.textContent = state.statusMessage;
        scheduleGeometrySync();
      }

      /* ========================================================================
         8. Event Handlers & Accessible Focus Continuity
         ======================================================================== */

      // Mode switching helper
      function activateMode(nextMode, focusTab = false) {
        if (!['knowledge', 'diff', 'proposal'].includes(nextMode)) return;
        state.mode = nextMode;
        if (state.focusMode) {
          state.focusMode = false;
        }
        const { ch, activeRev } = getChapterData();
        const labels = {
          knowledge: '執筆と根拠',
          diff: '改稿履歴',
          proposal: 'MCP提案ゲート'
        };
        state.statusMessage = `モード切替：${ch.code}「${ch.title}」（${activeRev.label}）— ${labels[nextMode]}`;
        renderAll();

        if (focusTab) {
          const targetTab = dom.tabs.find((t) => t.dataset.mode === nextMode);
          if (targetTab) targetTab.focus();
        }
      }

      // Click on Segmented Control Tabs
      dom.tablist.addEventListener('click', (e) => {
        const tab = e.target.closest('.segment-tab');
        if (!tab) return;
        activateMode(tab.dataset.mode, false);
      });

      // WAI-ARIA Tablist Keyboard Navigation (ArrowRight / ArrowLeft / Home / End)
      dom.tablist.addEventListener('keydown', (e) => {
        const currentIdx = dom.tabs.findIndex((t) => t.dataset.mode === state.mode);
        if (currentIdx === -1) return;

        let nextIdx = -1;
        if (e.key === 'ArrowRight') {
          nextIdx = (currentIdx + 1) % dom.tabs.length;
        } else if (e.key === 'ArrowLeft') {
          nextIdx = (currentIdx - 1 + dom.tabs.length) % dom.tabs.length;
        } else if (e.key === 'Home') {
          nextIdx = 0;
        } else if (e.key === 'End') {
          nextIdx = dom.tabs.length - 1;
        }

        if (nextIdx !== -1) {
          e.preventDefault();
          activateMode(dom.tabs[nextIdx].dataset.mode, true);
        }
      });

      // Focus Mode Toggle + Escape Shortcut
      function setFocusMode(nextValue) {
        if (state.focusMode === nextValue) return;

        // If entering focus mode while keyboard focus is inside a retreating side pane, move focus safely to toggle button
        if (
          nextValue &&
          (dom.paneOutline.contains(document.activeElement) ||
            dom.paneInspector.contains(document.activeElement))
        ) {
          dom.focusBtn.focus({ preventScroll: true });
        }

        state.focusMode = nextValue;
        const { ch, activeRev } = getChapterData();
        state.statusMessage = state.focusMode
          ? `集中表示：左右ペインを退避し、${ch.code}「${ch.title}」（${activeRev.label}）の紙面を表示しています`
          : `3ペイン表示：章一覧・原稿用紙・右ペインを表示しています`;
        renderAll();
      }

      dom.focusBtn.addEventListener('click', () => {
        setFocusMode(!state.focusMode);
      });

      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && state.focusMode) {
          setFocusMode(false);
        }
      });

      // Chapter Selection (Left Outline) — Node persists, focus stays on clicked chapter button
      dom.chapterListWrap.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-chapter-id]');
        if (!btn) return;
        state.activeChapterId = btn.dataset.chapterId;
        const { ch, activeRev } = getChapterData();
        state.statusMessage = `章切替：${ch.code}「${ch.title}」（${activeRev.label}）を開きました`;
        renderAll();
      });

      // Revision Strip inside Manuscript Header
      document.getElementById('revision-strip').addEventListener('click', (e) => {
        const btn = e.target.closest('[data-rev-slot]');
        if (!btn || btn.hidden) return;
        const ch = state.chapters[state.activeChapterId];
        ch.activeRevSlot = btn.dataset.revSlot;
        const { activeRev } = getChapterData();
        state.statusMessage = `世代切替：${ch.code}「${ch.title}」の「${activeRev.label}」を表示しています`;
        renderAll();
      });

      // Inline Knowledge Term Click & Hover Tether inside Manuscript
      dom.prose.addEventListener('click', (e) => {
        const termBtn = e.target.closest('[data-inline-knowledge]');
        if (!termBtn) return;
        const kId = termBtn.dataset.inlineKnowledge;
        state.selectedKnowledgeId = kId;
        if (state.mode !== 'knowledge') {
          state.mode = 'knowledge';
        }
        if (state.focusMode) {
          state.focusMode = false;
        }
        const entry = KNOWLEDGE_ITEMS.find((item) => item.id === kId);
        if (entry) {
          state.statusMessage = `根拠参照：本文の「${entry.term}」と設定資料（${entry.origin}）を朱線で結びました`;
        }
        renderAll();
        if (!termBtn.isConnected) dom.prose.querySelector(`[data-inline-knowledge="${kId}"]`)?.focus({preventScroll:true});
        if (matchMedia('(max-width: 980px)').matches) dom.knowledgeBtns.find(b => b.dataset.selectKnowledge === kId)?.focus();
      });

      dom.prose.addEventListener('pointerover', (e) => {
        const termBtn = e.target.closest('[data-inline-knowledge]');
        if (!termBtn) return;
        const kId = termBtn.dataset.inlineKnowledge;
        if (state.hoveredTerm !== termBtn) {
          state.hoveredTerm = termBtn;
          state.hoveredKnowledgeId = kId;
          scheduleGeometrySync();
        }
      });

      dom.prose.addEventListener('pointerout', (e) => {
        const termBtn = e.target.closest('[data-inline-knowledge]');
        if (!termBtn) return;
        if (state.hoveredKnowledgeId !== null) {
          state.hoveredKnowledgeId = null;
          state.hoveredTerm = null;
          scheduleGeometrySync();
        }
      });

      // Right Inspector Interactions (Persistent buttons preserve focus)
      dom.inspectorPanel.addEventListener('click', (e) => {
        // 1. Select Knowledge Card
        const kBtn = e.target.closest('[data-select-knowledge]');
        if (kBtn) {
          const kId = kBtn.dataset.selectKnowledge;
          state.selectedKnowledgeId = kId;
          const entry = KNOWLEDGE_ITEMS.find((item) => item.id === kId);
          const hasInCurrentProse = Boolean(
            dom.prose.querySelector(`[data-inline-knowledge="${kId}"]`)
          );
          if (entry) {
            state.statusMessage = hasInCurrentProse
              ? `設定資料：「${entry.term}」を選択し、本文中の該当語句と結びました`
              : `設定資料：「${entry.term}」を選択しました（この章の抜粋には未登場・下の章ボタンから移動できます）`;
          }
          renderAll();
          return;
        }

        // 2. Chapter Jump Chip
        const jumpChip = e.target.closest('[data-jump-chapter]');
        if (jumpChip) {
          state.activeChapterId = jumpChip.dataset.jumpChapter;
          const sourceCard = jumpChip.closest('[data-kcard-id]');
          if (sourceCard) state.selectedKnowledgeId = sourceCard.dataset.kcardId;
          const { ch, activeRev } = getChapterData();
          state.statusMessage = `章移動：${ch.code}「${ch.title}」（${activeRev.label}）へ移動しました`;
          renderAll();
          return;
        }

        // 3. Revision History Card Selection
        const revCard = e.target.closest('[data-rev-card]');
        if (revCard && !revCard.hidden) {
          const ch = state.chapters[state.activeChapterId];
          ch.activeRevSlot = revCard.dataset.revCard;
          const { activeRev } = getChapterData();
          state.statusMessage = `改稿履歴：${ch.code}「${ch.title}」の「${activeRev.label}」を比較表示しています`;
          renderAll();
          return;
        }
      });

      // Proposal Citation Jump to Knowledge
      dom.btnPropCite.addEventListener('click', () => {
        const kId = dom.btnPropCite.dataset.citeKnowledge;
        if (!kId) return;
        state.selectedKnowledgeId = kId;
        state.mode = 'knowledge';
        renderAll();
        const targetCardBtn = dom.knowledgeBtns.find((b) => b.dataset.selectKnowledge === kId);
        if (targetCardBtn) targetCardBtn.focus({ preventScroll: true });
      });

      // Proposal Gate Actions: Approve / Reject / Reset / View Diff (Full 3-state + Focus Transfer)
      dom.btnPropApprove.addEventListener('click', () => {
        const ch = state.chapters[state.activeChapterId];
        if (!ch.proposal) return;
        ch.proposal.status = 'approved';
        ch.activeRevSlot = 'rev-3';
        state.justApprovedChapterId = ch.id;
        state.statusMessage = `プレビュー更新：提案を承認し、「${ch.proposal.approvedRev.label}」を反映しました（章を移動しても保持されます）`;
        renderAll();
        dom.btnPropReset.focus({ preventScroll: true });
      });

      dom.btnPropReject.addEventListener('click', () => {
        const ch = state.chapters[state.activeChapterId];
        if (!ch.proposal) return;
        ch.proposal.status = 'rejected';
        ch.activeRevSlot = 'rev-2';
        state.statusMessage = `プレビュー更新：提案を却下し、${ch.code}「${ch.title}」の第2稿を維持しました`;
        renderAll();
        dom.btnPropReset.focus({ preventScroll: true });
      });

      dom.btnPropReset.addEventListener('click', () => {
        const ch = state.chapters[state.activeChapterId];
        if (!ch.proposal) return;
        // If rev-3 button was active, revert cleanly to rev-2
        if (ch.activeRevSlot === 'rev-3') {
          ch.activeRevSlot = 'rev-2';
        }
        ch.proposal.status = 'pending';
        state.statusMessage = `プレビュー更新：${ch.code}「${ch.title}」の提案を未判断の状態に戻しました`;
        renderAll();
        dom.btnPropApprove.focus({ preventScroll: true });
      });

      dom.btnPropDiff.addEventListener('click', () => {
        activateMode('diff', true);
      });

      /* ========================================================================
         9. Observers & Transition Listeners (Zero Arbitrary Timeout Delays)
         ======================================================================== */
      if (typeof ResizeObserver !== 'undefined') {
        const ro = new ResizeObserver(() => {
          scheduleGeometrySync();
        });
        ro.observe(dom.frame);
        ro.observe(dom.stage);
        ro.observe(dom.prose);
        ro.observe(dom.chapterListWrap);
        ro.observe(dom.tablist);
      }

      window.addEventListener('scroll', scheduleGeometrySync, { passive: true });
      window.addEventListener('resize', scheduleGeometrySync, { passive: true });

      dom.frame.addEventListener('transitionrun', notifyTransitionStart);
      dom.frame.addEventListener('transitionend', notifyTransitionStop);
      dom.frame.addEventListener('transitioncancel', notifyTransitionStop);

      // Boot
      initKnowledgeJumpChips();
      renderAll();
      dom.frame.inert = false;
    })();
  