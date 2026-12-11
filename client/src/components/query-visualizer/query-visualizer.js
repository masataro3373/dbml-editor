// 日本語コメント: クエリビジュアライザーメインビュー (src/components/query-visualizer/query-visualizer.js)
// 複雑なSQL（WITH句、FROM句インラインビュー、暗黙カンマ結合、Oracle構文等）をAST解析し、
// テーブル・ビュー間の依存関係とデータフローを視覚的に美しく可視化する全画面コンポーネントです。

import { t } from '../../core/i18n.js';
import { appStore } from '../../core/store.js';
import { escapeHtml } from '../../core/html-utils.js';
import { parseSqlQuery, getAllTablesFromSchemaData } from '../../core/query-parser.js';
import { extractSqlAliases, resolveDotCompletionItems } from '../../core/sql-completion-utils.js';
import { EditorView, basicSetup } from 'codemirror';
import { EditorState } from '@codemirror/state';
import { sql } from '@codemirror/lang-sql';
import { autocompletion, startCompletion } from '@codemirror/autocomplete';
import './query-visualizer.css';

// 日本語コメント: スコープコンテナおよびカード配置用のレイアウト定数
const SCOPE_LAYOUT = {
  HEADER_HEIGHT: 38,
  PAD_X: 24,
  PAD_TOP: 20,
  PAD_BOTTOM: 24,
  LAYER_GAP_X: 120,
  ITEM_GAP_Y: 36,
  ROOT_START_X: 60,
  ROOT_START_Y: 60
};

/**
 * 日本語コメント: 2つの矩形（ノードカードまたはスコープボックス）間の3次ベジェ曲線ジオメトリを算出する純粋関数
 * renderLinks() と generateSvgString() の双方から共通利用します。
 * @param {{x: number, y: number, width: number, height: number}} leftRect
 * @param {{x: number, y: number, width: number, height: number}} rightRect
 * @param {number} y1 - 左側接続点のY座標
 * @param {number} y2 - 右側接続点のY座標
 * @returns {{x1: number, y1: number, x2: number, y2: number, cp1X: number, cp2X: number, pathData: string, midX: number, midY: number}}
 */
function computeLinkGeometry(leftRect, rightRect, y1, y2) {
  const leftRightEdge = leftRect.x + leftRect.width;
  const rightRightEdge = rightRect.x + rightRect.width;
  let x1, x2, cp1X, cp2X;

  if (leftRightEdge <= rightRect.x) {
    // 左要素が完全に右要素の左側にある
    x1 = leftRightEdge + 8;
    x2 = rightRect.x - 8;
    const offset = Math.max(40, Math.min(120, Math.abs(x2 - x1) / 2));
    cp1X = x1 + offset;
    cp2X = x2 - offset;
  } else if (rightRightEdge <= leftRect.x) {
    // 左要素が完全に右要素の右側にある
    x1 = leftRect.x - 8;
    x2 = rightRightEdge + 8;
    const offset = Math.max(40, Math.min(120, Math.abs(x2 - x1) / 2));
    cp1X = x1 - offset;
    cp2X = x2 + offset;
  } else if (leftRect.x <= rightRect.x) {
    // 水平方向に重なっている場合（左辺同士から外へ出す）
    x1 = leftRect.x - 8;
    x2 = rightRect.x - 8;
    const offset = Math.max(50, Math.min(100, Math.abs(y2 - y1) * 0.4 + 40));
    cp1X = x1 - offset;
    cp2X = x2 - offset;
  } else {
    // 水平方向に重なっている場合（右辺同士から外へ出す）
    x1 = leftRightEdge + 8;
    x2 = rightRightEdge + 8;
    const offset = Math.max(50, Math.min(100, Math.abs(y2 - y1) * 0.4 + 40));
    cp1X = x1 + offset;
    cp2X = x2 + offset;
  }

  const pathData = `M ${x1} ${y1} C ${cp1X} ${y1}, ${cp2X} ${y2}, ${x2} ${y2}`;
  const midX = 0.125 * x1 + 0.375 * cp1X + 0.375 * cp2X + 0.125 * x2;
  const midY = (y1 + y2) / 2;

  return { x1, y1, x2, y2, cp1X, cp2X, pathData, midX, midY };
}

export class DbeQueryVisualizer {
  constructor(container) {
    this.container = container;
    this.element = null;
    this.editorView = null;
    this.editorWrapper = null;

    // キャンバス状態
    this.scale = 1.0;
    this.panX = 0;
    this.panY = 0;
    this.isPanning = false;
    this.panStartX = 0;
    this.panStartY = 0;

    // 解析結果およびノード位置データ
    this.parsedResult = null;
    this.nodePositions = new Map(); // 日本語コメント: table.id -> { x, y, width, height }
    this.scopePositions = new Map(); // 日本語コメント: scope.id -> { x, y, width, height, title, type, parentScopeId }
    this.foldedNodes = new Map(); // 日本語コメント: table.id -> boolean (10カラム超の折りたたみ状態)
    this.activeTab = 'select';
    this.selectedDefaultSchema = '';

    // 日本語コメント: v1準拠の双方向ハイライト状態（Step 4 で複数ターゲット・スコープ一括ハイライト対応）
    this.highlightedSelectKey = null;
    this.highlightedTargets = []; // [{ nodeKey, columnName }]
    this.highlightedScopeIds = []; // ['sub_x', ...]
    this.highlightedJoinIndex = null;
    this.highlightedWhereIndex = null;
    this.expandedCaseKeys = new Set(); // 左パネルのCASE分岐ツリー展開状態 ('select-0', 'where-1'等)

    // ドラッグ状態
    this.dragTargetNode = null;
    this.dragTargetScope = null;
    this.dragOffsetX = 0;
    this.dragOffsetY = 0;

    this.render();
    this.initCodeMirror();
    this.bindEvents();
    this.bindStore();
  }

  render() {
    this.element = document.createElement('div');
    this.element.className = 'dbe-query-visualizer-view';

    this.element.innerHTML = `
      <!-- 1. トップバー -->
      <div class="qv-header-bar">
        <div class="qv-header-left">
          <h2><span>📊</span> ${t('queryVis.title')}</h2>
          <div class="qv-header-controls">
            <!-- ダイアレクト選択 -->
            <select class="qv-select" id="selectQvDialect">
              <option value="Oracle">Oracle (<= 11g / 12c+)</option>
              <option value="Generic">${t('queryVis.dialectGeneric')}</option>
              <option value="PostgreSQL">PostgreSQL</option>
              <option value="MySQL">MySQL</option>
            </select>

            <!-- デフォルトスキーマ選択 -->
            <div class="qv-schema-picker">
              <label for="selectQvDefaultSchema" class="qv-schema-label">📂 ${t('queryVis.defaultSchema')}:</label>
              <select class="qv-select" id="selectQvDefaultSchema"></select>
            </div>

            <!-- 解析実行ボタン -->
            <button class="qv-btn qv-btn-primary" id="btnRunParse">
              ${t('queryVis.btnParse')}
            </button>
          </div>
        </div>

        <button class="qv-btn qv-btn-back" id="btnQvBackToEditor">
          ${t('queryVis.backToEditor')}
        </button>
      </div>

      <!-- 2. メイン作業スプリット領域 -->
      <div class="qv-main-workspace">
        <!-- 左ペイン: SQLエディタ ＆ 解析結果パネル -->
        <div class="qv-left-pane">
          <div class="qv-editor-container">
            <div class="qv-editor-header">
              <span>SQL QUERY INPUT</span>
              <span style="font-size: 0.7rem; opacity: 0.8;">${t('queryVis.editorShortcutHint')}</span>
            </div>
            <div class="qv-cm-wrapper" id="qvEditorWrapper"></div>
          </div>

          <div class="qv-panel-container">
            <div class="qv-panel-nav-tabs">
              <button class="qv-panel-nav-tab active" data-tab="select">${t('queryVis.tabSelect')}</button>
              <button class="qv-panel-nav-tab" data-tab="joins">${t('queryVis.tabJoins')}</button>
              <button class="qv-panel-nav-tab" data-tab="where">${t('queryVis.tabWhere')}</button>
            </div>
            <div class="qv-panel-tab-content" id="qvPanelContent">
              <div style="color: var(--text-secondary); font-size: 0.8rem; text-align: center; padding: 20px;">
                ${t('queryVis.emptyPrompt')}
              </div>
            </div>
          </div>
        </div>

        <!-- 右ペイン: ビジュアライザーキャンバス -->
        <div class="qv-canvas-pane" id="qvCanvasPane">
          <div class="qv-canvas-world" id="qvCanvasWorld">
            <svg class="qv-canvas-svg" id="qvCanvasSvg">
              <defs>
                <marker id="arrow-join" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                  <path d="M 0 1 L 10 5 L 0 9 z" fill="#2196f3" />
                </marker>
                <marker id="arrow-pipeline" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                  <path d="M 0 1 L 10 5 L 0 9 z" fill="#ab47bc" />
                </marker>
                <marker id="arrow-outer" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                  <path d="M 0 1 L 10 5 L 0 9 z" fill="#ff7043" />
                </marker>
              </defs>
              <g id="qvLinksGroup"></g>
            </svg>
            <div id="qvNodesContainer"></div>
          </div>

          <!-- 下部フローティングツールバー (ER図ビュー準拠) -->
          <div class="qv-bottom-toolbar">
            <button type="button" id="btnZoomIn" title="${t('queryVis.zoomIn')}">➕</button>
            <button type="button" id="btnZoomOut" title="${t('queryVis.zoomOut')}">➖</button>
            <span class="qv-zoom-text" id="qvZoomLevel">100%</span>
            <button type="button" id="btnZoomReset" title="${t('queryVis.zoom100Tip')}">1:1</button>
            <div class="separator"></div>
            <button type="button" id="btnFitView" title="${t('queryVis.fitViewTip')}">🎯 ${t('queryVis.fitView')}</button>
            <button type="button" id="btnAutoLayout" title="${t('queryVis.autoLayoutTip')}">${t('queryVis.autoLayout')}</button>
            <div class="separator"></div>
            <button type="button" id="btnExportSvg" title="${t('queryVis.exportSvgTip')}">📊 ${t('queryVis.exportSvg')}</button>
            <button type="button" id="btnExportPng" title="${t('queryVis.exportPngTip')}">🖼️ ${t('queryVis.exportPng')}</button>
          </div>
        </div>
      </div>
    `;

    this.editorWrapper = this.element.querySelector('#qvEditorWrapper');
    this.container.appendChild(this.element);
  }

  initCodeMirror() {
    const startState = EditorState.create({
      doc: '',
      extensions: [
        basicSetup,
        sql(),
        EditorView.lineWrapping,
        // 日本語コメント: 「テーブル名.」または「エイリアス名.」入力時のカラム一覧オートコンプリート
        // @codemirror/lang-sql の標準キーワード補完と競合しないよう override で独自プロバイダを優先
        autocompletion({
          override: [(context) => this.provideSqlCompletion(context)],
          activateOnTyping: true
        }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            const pos = update.state.selection.main.head;
            if (pos > 0 && update.state.doc.sliceString(pos - 1, pos) === '.') {
              setTimeout(() => startCompletion(update.view), 0);
            }
          }
        }),
        EditorView.theme({
          '&': { height: '100%', fontSize: '0.85rem' },
          '.cm-scroller': { overflow: 'auto' }
        }),
        // 日本語コメント: エディタフォーカス時にフローティング拡大表示をトグル (v1操作感)
        // あわせて左ツリーからのテーブル名ドラッグ＆ドロップ挿入に対応
        EditorView.domEventHandlers({
          focus: () => {
            this.element.querySelector('.qv-editor-container')?.classList.add('is-focused');
          },
          blur: () => {
            this.element.querySelector('.qv-editor-container')?.classList.remove('is-focused');
          },
          dragover: (event) => {
            event.preventDefault();
            if (event.dataTransfer) {
              event.dataTransfer.dropEffect = 'copy';
            }
            this.element.querySelector('.qv-editor-container')?.classList.add('is-drag-over');
            return true;
          },
          dragleave: (event, view) => {
            if (!event.relatedTarget || !view.dom.contains(event.relatedTarget)) {
              this.element.querySelector('.qv-editor-container')?.classList.remove('is-drag-over');
            }
          },
          drop: (event, view) => {
            event.preventDefault();
            event.stopPropagation();
            this.element.querySelector('.qv-editor-container')?.classList.remove('is-drag-over');

            const raw = event.dataTransfer?.getData('text/plain') || '';
            if (!raw) return true;

            let insertText = raw;
            try {
              const parsed = JSON.parse(raw);
              if (parsed && parsed.type === 'Table' && parsed.tableName) {
                insertText = parsed.tableName;
              }
            } catch (_) {
              // 通常のテキストドロップ時はそのまま挿入
            }

            if (!insertText) return true;

            const coordsPos = view.posAtCoords({ x: event.clientX, y: event.clientY });
            const insertPos = coordsPos !== null ? coordsPos : view.state.selection.main.from;
            view.dispatch({
              changes: { from: insertPos, to: insertPos, insert: insertText },
              selection: { anchor: insertPos + insertText.length }
            });
            view.focus();
            return true;
          }
        })
      ]
    });

    this.editorView = new EditorView({
      state: startState,
      parent: this.editorWrapper
    });
  }

  /**
   * SQL エディタでの「テーブル名.」/「エイリアス名.」入力時カラム補完プロバイダ
   * @param {Object} context - CodeMirror CompletionContext
   */
  provideSqlCompletion(context) {
    const match = context.matchBefore(/["`]?\w+["`]?\.[\w"`]*$/);
    if (!match) return null;

    const dotIndex = match.text.lastIndexOf('.');
    if (dotIndex === -1) return null;

    const prefix = match.text.slice(0, dotIndex);
    const aliases = extractSqlAliases(context.state.doc.toString());
    const options = resolveDotCompletionItems({
      prefix,
      schemasMap: appStore.state.schemas,
      defaultSchema: this.selectedDefaultSchema || appStore.state.activeSchema || '',
      aliases
    });

    if (options.length === 0) return null;

    return {
      from: match.from + dotIndex + 1,
      options,
      validFor: /^[\w"`]*$/
    };
  }

  bindEvents() {
    this.element.querySelector('#btnQvBackToEditor')?.addEventListener('click', () => {
      appStore.emit('view:restore');
    });

    this.element.querySelector('#btnRunParse')?.addEventListener('click', () => {
      this.executeParse();
    });

    this.element.querySelector('#btnAutoLayout')?.addEventListener('click', () => {
      this.panX = 0;
      this.panY = 0;
      this.scale = 1.0;
      this.updateCanvasTransform();
      this.layoutAndRenderCanvas();
    });

    this.element.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        this.executeParse();
      }
    });

    this.element.querySelector('#selectQvDefaultSchema')?.addEventListener('change', (e) => {
      this.selectedDefaultSchema = e.target.value;
      this.executeParse();
    });

    const tabs = this.element.querySelectorAll('.qv-panel-nav-tab');
    tabs.forEach(tab => {
      tab.addEventListener('click', () => {
        tabs.forEach(t => t.classList.remove('active'));
        tab.classList.add('active');
        this.activeTab = tab.getAttribute('data-tab');
        this.renderPanelContent();
      });
    });

    // 日本語コメント: マウスホイールによるスクロール / Ctrl+ホイールによるカーソル中心ズーム (ER図ビュー準拠)
    const canvasPane = this.element.querySelector('#qvCanvasPane');
    canvasPane.addEventListener('wheel', (e) => {
      e.preventDefault();
      if (e.ctrlKey) {
        // カーソル位置を中心としたズーム
        const zoomFactor = 0.05;
        const rect = canvasPane.getBoundingClientRect();
        const mouseX = e.clientX - rect.left;
        const mouseY = e.clientY - rect.top;
        const canvasMouseX = (mouseX - this.panX) / this.scale;
        const canvasMouseY = (mouseY - this.panY) / this.scale;
        if (e.deltaY < 0) {
          this.scale = Math.min(this.scale + zoomFactor, 3.0);
        } else {
          this.scale = Math.max(this.scale - zoomFactor, 0.2);
        }
        this.panX = mouseX - canvasMouseX * this.scale;
        this.panY = mouseY - canvasMouseY * this.scale;
        this.updateCanvasTransform();
      } else {
        // 通常スクロール (Shiftキーで横スクロール)
        if (e.shiftKey) {
          this.panX -= e.deltaY;
        } else {
          this.panY -= e.deltaY;
        }
        this.updateCanvasTransform();
      }
    }, { passive: false });

    canvasPane.addEventListener('mousedown', (e) => {
      if (e.target.closest('.qv-node-card') || e.target.closest('.qv-scope-header') || e.target.closest('.qv-bottom-toolbar')) {
        return;
      }
      this.isPanning = true;
      this.panStartX = e.clientX - this.panX;
      this.panStartY = e.clientY - this.panY;
      canvasPane.style.cursor = 'grabbing';
    });

    window.addEventListener('mousemove', (e) => {
      if (this.isPanning) {
        this.panX = e.clientX - this.panStartX;
        this.panY = e.clientY - this.panStartY;
        this.updateCanvasTransform();
      } else if (this.dragTargetScope) {
        // 日本語コメント: スコープヘッダードラッグ時に配下の全テーブルおよび子孫スコープを同期移動
        const { scopeId, startMouseX, startMouseY, startScopePos, childNodes, childScopes, parentScopeId } = this.dragTargetScope;
        const dx = (e.clientX - startMouseX) / this.scale;
        const dy = (e.clientY - startMouseY) / this.scale;

        const targetScopePos = this.scopePositions.get(scopeId);
        if (targetScopePos && startScopePos) {
          targetScopePos.x = startScopePos.x + dx;
          targetScopePos.y = startScopePos.y + dy;
          const boxEl = this.element.querySelector(`.qv-scope-box[data-scope-id="${CSS.escape(scopeId)}"]`);
          if (boxEl) {
            boxEl.style.left = `${targetScopePos.x}px`;
            boxEl.style.top = `${targetScopePos.y}px`;
          }
        }

        childScopes.forEach(({ id, startX, startY, el }) => {
          const sPos = this.scopePositions.get(id);
          if (sPos) {
            sPos.x = startX + dx;
            sPos.y = startY + dy;
          }
          if (el) {
            el.style.left = `${startX + dx}px`;
            el.style.top = `${startY + dy}px`;
          }
        });

        childNodes.forEach(({ id, startX, startY, el }) => {
          const nPos = this.nodePositions.get(id);
          if (nPos) {
            nPos.x = startX + dx;
            nPos.y = startY + dy;
          }
          if (el) {
            el.style.left = `${startX + dx}px`;
            el.style.top = `${startY + dy}px`;
          }
        });

        if (parentScopeId && this.scopePositions.has(parentScopeId)) {
          this.recalculateScopeBounds(parentScopeId);
        }
        this.renderLinks();
      } else if (this.dragTargetNode) {
        const x = (e.clientX - this.dragOffsetX - this.panX) / this.scale;
        const y = (e.clientY - this.dragOffsetY - this.panY) / this.scale;
        const node = this.dragTargetNode;
        node.style.left = `${x}px`;
        node.style.top = `${y}px`;

        // 日本語コメント: data-node-id（フォールバックで data-alias）でノード座標を更新
        const nodeId = node.getAttribute('data-node-id') || node.getAttribute('data-alias');
        if (nodeId && this.nodePositions.has(nodeId)) {
          const pos = this.nodePositions.get(nodeId);
          pos.x = x;
          pos.y = y;
        }
        const scopeId = node.getAttribute('data-scope-id');
        if (scopeId && this.scopePositions.has(scopeId)) {
          this.recalculateScopeBounds(scopeId);
        }
        this.renderLinks();
      }
    });

    window.addEventListener('mouseup', () => {
      if (this.isPanning) {
        this.isPanning = false;
        canvasPane.style.cursor = 'default';
      }
      this.dragTargetNode = null;
      this.dragTargetScope = null;
    });

    this.element.querySelector('#btnZoomIn')?.addEventListener('click', () => {
      this.scale = Math.min(3.0, this.scale * 1.15);
      this.updateCanvasTransform();
    });
    this.element.querySelector('#btnZoomOut')?.addEventListener('click', () => {
      this.scale = Math.max(0.2, this.scale * 0.85);
      this.updateCanvasTransform();
    });
    this.element.querySelector('#btnZoomReset')?.addEventListener('click', () => {
      this.scale = 1.0;
      this.panX = 0;
      this.panY = 0;
      this.updateCanvasTransform();
    });
    this.element.querySelector('#btnFitView')?.addEventListener('click', () => {
      this.fitView();
    });
    this.element.querySelector('#btnExportSvg')?.addEventListener('click', () => {
      this.exportSVG();
    });
    this.element.querySelector('#btnExportPng')?.addEventListener('click', () => {
      this.exportPNG();
    });
  }

  bindStore() {
    // 必要に応じたストア購読
  }

  setEditorSql(sqlText) {
    if (!this.editorView) return;
    this.editorView.dispatch({
      changes: { from: 0, to: this.editorView.state.doc.length, insert: sqlText }
    });
  }

  getEditorSql() {
    return this.editorView ? this.editorView.state.doc.toString() : '';
  }

  open() {
    this.populateSchemaSelect();
    setTimeout(() => {
      if (this.editorView) {
        this.editorView.requestMeasure();
      }
      this.executeParse();
    }, 50);
  }

  /**
   * 日本語コメント: プロジェクト内のスキーマ一覧を取得してデフォルトスキーマ選択を更新
   */
  populateSchemaSelect() {
    const selectEl = this.element.querySelector('#selectQvDefaultSchema');
    if (!selectEl) return;

    const schemaNames = [];
    if (appStore.state.schemas instanceof Map) {
      for (const [key, s] of appStore.state.schemas.entries()) {
        const sName = (s && s.name) || String(key || '');
        if (sName && !schemaNames.includes(sName)) {
          schemaNames.push(sName);
        }
      }
    }

    if (schemaNames.length === 0) {
      schemaNames.push('public');
    }

    if (!this.selectedDefaultSchema || !schemaNames.includes(this.selectedDefaultSchema)) {
      this.selectedDefaultSchema = schemaNames[0];
    }

    selectEl.innerHTML = schemaNames
      .map(name => `<option value="${name}" ${name === this.selectedDefaultSchema ? 'selected' : ''}>${name}</option>`)
      .join('');
  }

  /**
   * 現在のプロジェクトから全スキーマのテーブル定義を収集（所属スキーマ名付き）
   */
  collectAllSchemaTables() {
    const tables = [];
    if (appStore.state.schemas instanceof Map) {
      for (const [key, s] of appStore.state.schemas.entries()) {
        const schemaName = (s && s.name) || String(key || '');
        if (s.model && Array.isArray(s.model.tables)) {
          s.model.tables.forEach(t => {
            tables.push({ ...t, _schemaName: t._schemaName || t.schemaName || schemaName });
          });
        }
      }
    }
    if (tables.length === 0 && Array.isArray(appStore.state.tables)) {
      tables.push(...appStore.state.tables);
    }
    return tables;
  }

  executeParse() {
    const sqlText = this.getEditorSql();
    const dialect = this.element.querySelector('#selectQvDialect')?.value || 'Oracle';
    const schemaTables = this.collectAllSchemaTables();
    const defaultSchema = this.element.querySelector('#selectQvDefaultSchema')?.value || this.selectedDefaultSchema || null;

    this.parsedResult = parseSqlQuery(sqlText, {
      dialect,
      schemaData: schemaTables,
      defaultSchema
    });
    this.highlightedSelectKey = null;
    this.highlightedTargets = [];
    this.highlightedScopeIds = [];
    this.highlightedJoinIndex = null;
    this.highlightedWhereIndex = null;
    this.expandedCaseKeys.clear();

    this.renderPanelContent();
    this.layoutAndRenderCanvas();
  }

  /**
   * 日本語コメント: DBML定義上のカラム存在チェック (⚠️ NOT FOUND 警告用)
   */
  checkColumnExists(tableIdOrAlias, columnName) {
    if (!tableIdOrAlias || !columnName || columnName === '*' || columnName.endsWith('.*')) return true;
    // 関数式・演算式（括弧やスペースを含む）はスキップ
    if (/[()\s]/.test(columnName)) return true;

    const tables = this.parsedResult?.tables || [];
    const keyLower = String(tableIdOrAlias).toLowerCase();
    const table = tables.find(t => t.id === tableIdOrAlias)
      || tables.find(t => (t.alias || '').toLowerCase() === keyLower);
    if (!table || !table.hasSchemaDef || !Array.isArray(table.columns) || table.columns.length === 0) {
      return true;
    }
    return table.columns.some(c => (c.name || '').toLowerCase() === columnName.toLowerCase());
  }

  /**
   * 日本語コメント: DBML定義上のPK/Index有無チェック (⚠️ NO INDEX 警告用)
   */
  checkColumnIndex(tableIdOrAlias, columnName) {
    if (!tableIdOrAlias || !columnName) return true;
    const tables = this.parsedResult?.tables || [];
    const keyLower = String(tableIdOrAlias).toLowerCase();
    const table = tables.find(t => t.id === tableIdOrAlias)
      || tables.find(t => (t.alias || '').toLowerCase() === keyLower);
    if (!table || !table.hasSchemaDef || !Array.isArray(table.columns) || table.columns.length === 0) {
      return true;
    }
    const col = table.columns.find(c => (c.name || '').toLowerCase() === columnName.toLowerCase());
    if (!col) return true;
    return Boolean(col.isPk || col.isIndexed);
  }

  /**
   * 日本語コメント: 指定ノードIDのカードがキャンバス中央付近に来るよう自動パン
   */
  focusCanvasOnNode(nodeId) {
    if (!nodeId) return;
    const pos = this.nodePositions.get(nodeId) || this.scopePositions.get(nodeId);
    const pane = this.element.querySelector('#qvCanvasPane');
    if (!pos || !pane) return;

    const paneW = pane.clientWidth || 600;
    const paneH = pane.clientHeight || 500;
    const targetCenterX = pos.x + (pos.width || 280) / 2;
    const targetCenterY = pos.y + (pos.height || 200) / 2;

    this.panX = Math.round(paneW / 2 - targetCenterX * this.scale);
    this.panY = Math.round(paneH / 2 - targetCenterY * this.scale);
    this.updateCanvasTransform();
  }

  /**
   * 日本語コメント: 指定エイリアス（またはノードID）のノードがキャンバス中央付近に来るよう自動パン（互換維持）
   */
  focusCanvasOnAlias(aliasOrId) {
    if (!aliasOrId) return;
    if (this.nodePositions.has(aliasOrId)) {
      this.focusCanvasOnNode(aliasOrId);
      return;
    }
    const keyLower = String(aliasOrId).toLowerCase();
    const matched = (this.parsedResult?.tables || []).find(t => (t.alias || '').toLowerCase() === keyLower);
    if (matched) {
      this.focusCanvasOnNode(matched.id);
    }
  }

  /**
   * 日本語コメント: 左パネル選択状態に応じてキャンバス上のカラム・スコープ枠・JOIN線・WHEREバッジを強調表示
   */
  applyCanvasHighlights() {
    const nodesContainer = this.element.querySelector('#qvNodesContainer');
    const linksGroup = this.element.querySelector('#qvLinksGroup');

    if (nodesContainer) {
      nodesContainer.querySelectorAll('.qv-field-row.is-highlighted').forEach(el => el.classList.remove('is-highlighted'));
      nodesContainer.querySelectorAll('.qv-where-badge.is-highlighted').forEach(el => el.classList.remove('is-highlighted'));
      nodesContainer.querySelectorAll('.qv-scope-box.is-highlighted').forEach(el => el.classList.remove('is-highlighted'));

      const cards = Array.from(nodesContainer.querySelectorAll('.qv-node-card'));
      const highlightTarget = (nodeKey, cName) => {
        if (!nodeKey || !cName) return;
        const card = cards.find(el => el.getAttribute('data-node-id') === nodeKey)
          || cards.find(el => el.getAttribute('data-alias') === String(nodeKey).toLowerCase());
        if (!card) return;
        if (cName === '*') {
          card.querySelectorAll('.qv-field-row').forEach(r => r.classList.add('is-highlighted'));
        } else {
          const targetRow = Array.from(card.querySelectorAll('.qv-field-row'))
            .find(r => r.getAttribute('data-field') === String(cName).toLowerCase());
          targetRow?.classList.add('is-highlighted');
        }
      };

      // 複数ターゲット指定がある場合は一括ハイライト、無ければ従来の単一キーを使用
      if (Array.isArray(this.highlightedTargets) && this.highlightedTargets.length > 0) {
        this.highlightedTargets.forEach(t => highlightTarget(t.nodeKey, t.columnName));
      } else if (this.highlightedSelectKey) {
        const [nodeKey, cName] = this.highlightedSelectKey.split('::');
        highlightTarget(nodeKey, cName);
      }

      // CASE 内包サブクエリ等のスコープコンテナを一括ハイライト
      if (Array.isArray(this.highlightedScopeIds) && this.highlightedScopeIds.length > 0) {
        this.highlightedScopeIds.forEach(sId => {
          if (!sId) return;
          const box = nodesContainer.querySelector(`.qv-scope-box[data-scope-id="${CSS.escape(sId)}"]`);
          box?.classList.add('is-highlighted');
        });
      }

      if (this.highlightedWhereIndex !== null) {
        nodesContainer
          .querySelectorAll(`.qv-where-badge[data-where-idx="${this.highlightedWhereIndex}"]`)
          .forEach(el => el.classList.add('is-highlighted'));
      }
    }

    if (linksGroup) {
      linksGroup.querySelectorAll('.qv-join-group').forEach((group, idx) => {
        group.classList.toggle('is-highlighted', this.highlightedJoinIndex === idx);
      });
    }
  }

  /**
   * 日本語コメント: 複数ターゲットまたは内包スコープの先頭要素へキャンバスをフォーカス
   */
  focusOnTargetsOrScopes(targets = [], scopeIds = [], fallbackNodeId = '', fallbackAlias = '') {
    const firstTarget = Array.isArray(targets) ? targets.find(t => t && t.nodeKey) : null;
    if (firstTarget) {
      if (this.nodePositions.has(firstTarget.nodeKey)) {
        this.focusCanvasOnNode(firstTarget.nodeKey);
      } else {
        this.focusCanvasOnAlias(firstTarget.nodeKey);
      }
      return;
    }
    const firstScope = Array.isArray(scopeIds) ? scopeIds.find(Boolean) : null;
    if (firstScope) {
      this.focusCanvasOnNode(firstScope);
      return;
    }
    if (fallbackNodeId) {
      this.focusCanvasOnNode(fallbackNodeId);
    } else if (fallbackAlias && fallbackAlias !== 'global' && fallbackAlias !== 'having') {
      this.focusCanvasOnAlias(fallbackAlias);
    }
  }

  updateCanvasTransform() {
    const world = this.element.querySelector('#qvCanvasWorld');
    if (world) {
      world.style.transform = `translate(${this.panX}px, ${this.panY}px) scale(${this.scale})`;
    }
    const zoomLabel = this.element.querySelector('#qvZoomLevel');
    if (zoomLabel) {
      zoomLabel.textContent = `${Math.round(this.scale * 100)}%`;
    }
  }

  /**
   * 日本語コメント: 全テーブルカードがキャンバス内に収まるようにズームとパンを自動調整 (ER図ビュー準拠)
   */
  fitView() {
    const pane = this.element.querySelector('#qvCanvasPane');
    if (!pane || (this.nodePositions.size === 0 && this.scopePositions.size === 0)) return;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    for (const pos of this.nodePositions.values()) {
      minX = Math.min(minX, pos.x);
      minY = Math.min(minY, pos.y);
      maxX = Math.max(maxX, pos.x + (pos.width || 280));
      maxY = Math.max(maxY, pos.y + (pos.height || 240));
    }
    for (const sPos of this.scopePositions.values()) {
      minX = Math.min(minX, sPos.x);
      minY = Math.min(minY, sPos.y);
      maxX = Math.max(maxX, sPos.x + (sPos.width || 320));
      maxY = Math.max(maxY, sPos.y + (sPos.height || 260));
    }

    if (minX === Infinity) return;

    const contentW = Math.max(100, maxX - minX);
    const contentH = Math.max(100, maxY - minY);
    const paneW = pane.clientWidth || 800;
    const paneH = pane.clientHeight || 600;
    const padding = 60;

    const scaleX = (paneW - padding * 2) / contentW;
    const scaleY = (paneH - padding * 2) / contentH;
    this.scale = Math.max(0.3, Math.min(1.5, Math.min(scaleX, scaleY)));

    const centerX = minX + contentW / 2;
    const centerY = minY + contentH / 2;
    this.panX = Math.round(paneW / 2 - centerX * this.scale);
    this.panY = Math.round(paneH / 2 - centerY * this.scale);
    this.updateCanvasTransform();
  }

  /**
   * 日本語コメント: 各スコープのネスト深さ（depth: ルート直下=0）を算出
   * @param {Array<Object>} scopes
   * @returns {Map<string, number>}
   */
  getScopeDepthMap(scopes = []) {
    const scopeById = new Map();
    scopes.forEach(sc => {
      if (sc && sc.id) scopeById.set(sc.id, sc);
    });

    const depthMap = new Map();
    const calcDepth = (scopeId, visited = new Set()) => {
      if (depthMap.has(scopeId)) return depthMap.get(scopeId);
      if (visited.has(scopeId)) return 0;
      visited.add(scopeId);

      const sc = scopeById.get(scopeId);
      if (!sc || !sc.parentScopeId || sc.parentScopeId === 'main' || !scopeById.has(sc.parentScopeId)) {
        depthMap.set(scopeId, 0);
        return 0;
      }
      const d = calcDepth(sc.parentScopeId, visited) + 1;
      depthMap.set(scopeId, d);
      return d;
    };

    scopes.forEach(sc => {
      if (sc && sc.id) calcDepth(sc.id);
    });
    return depthMap;
  }

  /**
   * 日本語コメント: サブクエリスコープのコンテキスト種別に応じたCSSクラスを返却
   * @param {Object} scope
   * @returns {string}
   */
  getScopeContextClass(scope) {
    if (!scope || scope.type !== 'subquery') return '';
    switch (scope.subType) {
      case 'FROM':
        return 'is-subquery-from';
      case 'SELECT':
        return 'is-subquery-select';
      case 'WHERE':
        return 'is-subquery-where';
      case 'CASE_WHEN':
      case 'CASE_THEN':
        return 'is-subquery-case';
      default:
        return 'is-subquery-from';
    }
  }

  /**
   * 日本語コメント: スコープ種別・コンテキストに応じた見出しテキスト（i18n対応）を生成
   * @param {Object} scope
   * @returns {string}
   */
  formatScopeTitle(scope) {
    if (!scope) return '';
    const name = scope.title || scope.id;
    if (scope.type === 'subquery') {
      switch (scope.subType) {
        case 'FROM':
          return t('queryVis.scopeSubFromTitle', { name });
        case 'SELECT':
          return t('queryVis.scopeSubSelectTitle', { name });
        case 'WHERE':
          return t('queryVis.scopeSubWhereTitle', { name });
        case 'CASE_WHEN':
          return t('queryVis.scopeSubCaseWhenTitle', { name });
        case 'CASE_THEN':
          return t('queryVis.scopeSubCaseThenTitle', { name });
        default:
          return t('queryVis.scopeSubFromTitle', { name });
      }
    }
    return t('queryVis.scopeWithTitle', { name });
  }

  /**
   * 日本語コメント: SVGエクスポート時のスコープ種別・深さに応じた配色を取得
   * @param {Object} scope
   * @param {number} depth
   * @returns {{fill: string, stroke: string, headerFill: string}}
   */
  getScopeSvgStyle(scope, depth = 0) {
    const boost = Math.min(0.06, depth * 0.02);
    if (scope && scope.type === 'subquery') {
      switch (scope.subType) {
        case 'SELECT':
          return {
            fill: `rgba(59, 130, 246, ${(0.06 + boost).toFixed(2)})`,
            stroke: 'rgba(59, 130, 246, 0.7)',
            headerFill: 'rgba(59, 130, 246, 0.22)'
          };
        case 'WHERE':
          return {
            fill: `rgba(245, 158, 11, ${(0.06 + boost).toFixed(2)})`,
            stroke: 'rgba(245, 158, 11, 0.7)',
            headerFill: 'rgba(245, 158, 11, 0.22)'
          };
        case 'CASE_WHEN':
        case 'CASE_THEN':
          return {
            fill: `rgba(236, 72, 153, ${(0.06 + boost).toFixed(2)})`,
            stroke: 'rgba(236, 72, 153, 0.7)',
            headerFill: 'rgba(236, 72, 153, 0.22)'
          };
        case 'FROM':
        default:
          return {
            fill: `rgba(20, 184, 166, ${(0.06 + boost).toFixed(2)})`,
            stroke: 'rgba(20, 184, 166, 0.7)',
            headerFill: 'rgba(20, 184, 166, 0.22)'
          };
      }
    }
    return {
      fill: `rgba(168, 85, 247, ${(0.06 + boost).toFixed(2)})`,
      stroke: 'rgba(168, 85, 247, 0.65)',
      headerFill: 'rgba(168, 85, 247, 0.2)'
    };
  }

  /**
   * 日本語コメント: XML/SVG属性・テキスト用の安全なエスケープヘルパー
   */
  escapeXml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  /**
   * 日本語コメント: 現在のキャンバス状態（カード・論理名・カラム・WHERE・結合線・L/Rバッジ・ラベル）を純粋なSVG文字列として生成
   */
  generateSvgString() {
    const tables = (this.parsedResult && this.parsedResult.tables) || [];
    if (tables.length === 0) return null;

    // 日本語コメント: テーマ名ハードコードを廃止し、現在適用中のCSS変数から動的に配色を取得する
    const styleTarget = (typeof document !== 'undefined') ? (this.container || document.documentElement) : null;
    const computedStyle = (typeof getComputedStyle === 'function' && styleTarget) ? getComputedStyle(styleTarget) : null;
    const readVar = (names, fallback) => {
      if (!computedStyle) return fallback;
      for (const name of names) {
        const val = computedStyle.getPropertyValue(name)?.trim();
        if (val) return val;
      }
      return fallback;
    };

    const colors = {
      bg: readVar(['--erd-canvas-bg', '--bg-secondary', '--bg-primary'], '#0d1117'),
      cardBg: readVar(['--bg-card', '--bg-secondary'], '#1e242c'),
      cardBorder: readVar(['--border-color'], '#3c4452'),
      headerBg: readVar(['--bg-tertiary', '--bg-header'], '#252d38'),
      tableName: readVar(['--text-primary'], '#f0f6fc'),
      logicalText: readVar(['--text-muted', '--text-secondary'], '#94a3b8'),
      colBg: readVar(['--bg-primary', '--bg-subtle'], '#161b22'),
      colBorder: readVar(['--border-color'], '#2a323d'),
      colText: readVar(['--text-primary'], '#e6edf3'),
      joinLine: readVar(['--primary'], '#2196f3'),
      implicitLine: readVar(['--warning'], '#ff7043'),
      pipelineLine: '#ab47bc',
      badgeBg: readVar(['--bg-card', '--bg-secondary'], '#1e242c'),
      badgeText: readVar(['--text-primary'], '#e6edf3'),
      whereBorder: readVar(['--warning'], '#d97706'),
      whereBg: readVar(['--bg-tertiary', '--bg-subtle'], 'rgba(255, 193, 7, 0.14)'),
      whereText: readVar(['--warning'], '#ffd54f')
    };

    const maxFoldCol = (appStore.state.config && appStore.state.config.maxFoldColumnCount !== undefined)
      ? appStore.state.config.maxFoldColumnCount
      : 10;
    const allWheres = this.parsedResult.whereConditions || [];

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    let clipDefsSvg = '';
    let scopeBoxesSvg = '';
    let cardsSvg = '';
    const colYMap = new Map();
    // 日本語コメント: SVGテキストのカード幅はみ出し防止用トリミングヘルパー
    const truncateSvgText = (text, maxChars) => {
      const str = String(text ?? '');
      if (str.length <= maxChars) return str;
      return `${str.slice(0, Math.max(1, maxChars - 3))}...`;
    };
    // 日本語コメント: alias -> table.id のフォールバック逆引きマップ
    const aliasToId = new Map();
    tables.forEach(t => {
      const aKey = (t.alias || '').toLowerCase();
      if (!aliasToId.has(aKey)) aliasToId.set(aKey, t.id);
    });

    // 日本語コメント: スコープコンテナボックス（WITH句 CTE・ネストサブクエリ）を depth 昇順（親→子）でSVG描画
    const scopes = this.parsedResult.scopes || [];
    const scopeDepthMap = this.getScopeDepthMap(scopes);
    const sortedScopes = scopes.slice().sort((a, b) => (scopeDepthMap.get(a.id) || 0) - (scopeDepthMap.get(b.id) || 0));
    sortedScopes.forEach(scope => {
      const sPos = this.scopePositions.get(scope.id);
      if (!sPos) return;
      minX = Math.min(minX, sPos.x);
      minY = Math.min(minY, sPos.y);
      maxX = Math.max(maxX, sPos.x + sPos.width);
      maxY = Math.max(maxY, sPos.y + sPos.height);

      const headerH = SCOPE_LAYOUT.HEADER_HEIGHT;
      const depth = scopeDepthMap.get(scope.id) || 0;
      const scopeStyle = this.getScopeSvgStyle(scope, depth);
      const scopeTitle = this.escapeXml(this.formatScopeTitle(scope));
      scopeBoxesSvg += `<g>`;
      scopeBoxesSvg += `<rect x="${sPos.x}" y="${sPos.y}" width="${sPos.width}" height="${sPos.height}" rx="10" fill="${scopeStyle.fill}" stroke="${scopeStyle.stroke}" stroke-width="1.5" stroke-dasharray="6 4"/>`;
      scopeBoxesSvg += `<path d="M ${sPos.x} ${sPos.y + 10} Q ${sPos.x} ${sPos.y} ${sPos.x + 10} ${sPos.y} L ${sPos.x + sPos.width - 10} ${sPos.y} Q ${sPos.x + sPos.width} ${sPos.y} ${sPos.x + sPos.width} ${sPos.y + 10} L ${sPos.x + sPos.width} ${sPos.y + headerH} L ${sPos.x} ${sPos.y + headerH} Z" fill="${scopeStyle.headerFill}"/>`;
      scopeBoxesSvg += `<text x="${sPos.x + 14}" y="${sPos.y + 24}" fill="${colors.tableName}" font-size="12" font-weight="bold" font-family="system-ui, sans-serif">${scopeTitle}</text>`;
      scopeBoxesSvg += `</g>`;
    });

    tables.forEach((table, tIdx) => {
      const nodeId = table.id;
      const aliasKey = (table.alias || '').toLowerCase();
      const pos = this.nodePositions.get(nodeId) || { x: 60, y: 60, width: 280, height: 240 };
      const cardW = pos.width || 280;
      const columns = table.columns || [];
      const isFolded = Boolean(this.foldedNodes.get(nodeId));
      const visibleCols = (isFolded && columns.length > maxFoldCol) ? columns.slice(0, maxFoldCol) : columns;
      const hasMore = isFolded && columns.length > maxFoldCol;
      const tableWheres = allWheres.filter(w =>
        w.targetTableId ? w.targetTableId === nodeId : (w.targetAlias || '').toLowerCase() === aliasKey
      );

      const headerH = table.logicalName ? 46 : 34;
      const rowH = 24;
      const moreH = hasMore ? 24 : 0;
      const whereH = tableWheres.length > 0 ? 12 + tableWheres.length * 24 : 8;
      const cardH = Math.max(pos.height || 0, headerH + 8 + Math.max(1, visibleCols.length) * rowH + moreH + whereH);

      minX = Math.min(minX, pos.x);
      minY = Math.min(minY, pos.y);
      maxX = Math.max(maxX, pos.x + cardW);
      maxY = Math.max(maxY, pos.y + cardH);

      // 日本語コメント: カード幅(280px)からはみ出さないよう clipPath と文字数トリミングを併用
      const clipHeaderId = `qv-clip-hdr-${tIdx}`;
      const clipColId = `qv-clip-col-${tIdx}`;
      const clipWhereId = `qv-clip-wh-${tIdx}`;
      clipDefsSvg += `<clipPath id="${clipHeaderId}"><rect x="8" y="0" width="${cardW - 16}" height="${headerH}"/></clipPath>`;
      clipDefsSvg += `<clipPath id="${clipColId}"><rect x="8" y="0" width="${cardW - 64}" height="${cardH}"/></clipPath>`;
      clipDefsSvg += `<clipPath id="${clipWhereId}"><rect x="8" y="0" width="${cardW - 16}" height="${cardH}"/></clipPath>`;

      const titleStr = this.escapeXml(truncateSvgText(`${table.alias} (${table.name})`, 34));
      const logicalStr = table.logicalName ? this.escapeXml(truncateSvgText(table.logicalName, 36)) : '';

      cardsSvg += `<g transform="translate(${pos.x}, ${pos.y})">`;
      cardsSvg += `<rect width="${cardW}" height="${cardH}" rx="6" fill="${colors.cardBg}" stroke="${colors.cardBorder}" stroke-width="1.5"/>`;
      cardsSvg += `<path d="M 0 6 Q 0 0 6 0 L ${cardW - 6} 0 Q ${cardW} 0 ${cardW} 6 L ${cardW} ${headerH} L 0 ${headerH} Z" fill="${colors.headerBg}"/>`;
      cardsSvg += `<g clip-path="url(#${clipHeaderId})">`;
      cardsSvg += `<text x="12" y="21" fill="${colors.tableName}" font-size="12" font-weight="bold" font-family="system-ui, sans-serif">${titleStr}</text>`;
      if (logicalStr) {
        cardsSvg += `<text x="12" y="37" fill="${colors.logicalText}" font-size="10" font-family="system-ui, sans-serif">${logicalStr}</text>`;
      }
      cardsSvg += `</g>`;

      const aliasColY = new Map();
      visibleCols.forEach((col, cIdx) => {
        const cy = headerH + 6 + cIdx * rowH;
        aliasColY.set((col.name || '').toLowerCase(), pos.y + cy + 10);
        const iconText = `${col.isSelect ? '✅' : ''}${col.isJoin ? '🔗' : ''}${col.isWhere ? '🔍' : ''}${col.isCaseRef ? '🔀' : ''}`;
        const colLabelStr = truncateSvgText((col.isPk ? '🔑 ' : '• ') + col.name, 28);
        cardsSvg += `<rect x="6" y="${cy}" width="${cardW - 12}" height="20" rx="3" fill="${colors.colBg}" stroke="${colors.colBorder}" stroke-width="0.8"/>`;
        cardsSvg += `<g clip-path="url(#${clipColId})"><text x="12" y="${cy + 14}" fill="${colors.colText}" font-size="11" font-family="monospace">${this.escapeXml(colLabelStr)}</text></g>`;
        if (iconText) {
          cardsSvg += `<text x="${cardW - 10}" y="${cy + 14}" text-anchor="end" font-size="10">${iconText}</text>`;
        }
      });
      if (hasMore) {
        const my = headerH + 6 + visibleCols.length * rowH;
        aliasColY.set('__more__', pos.y + my + 10);
        cardsSvg += `<text x="${cardW / 2}" y="${my + 15}" text-anchor="middle" fill="${colors.logicalText}" font-size="10" font-style="italic" font-family="system-ui, sans-serif">... (+${columns.length - maxFoldCol})</text>`;
      }
      colYMap.set(nodeId, { pos, cardW, cardH, aliasColY });

      if (tableWheres.length > 0) {
        const wyStart = headerH + 10 + visibleCols.length * rowH + moreH;
        tableWheres.forEach((w, wIdx) => {
          const wy = wyStart + wIdx * 24;
          const whereStr = truncateSvgText('🔍 ' + w.condition, 36);
          cardsSvg += `<rect x="6" y="${wy}" width="${cardW - 12}" height="20" rx="4" fill="${colors.whereBg}" stroke="${colors.whereBorder}" stroke-width="0.9"/>`;
          cardsSvg += `<g clip-path="url(#${clipWhereId})"><text x="12" y="${wy + 14}" fill="${colors.whereText}" font-size="10" font-family="monospace">${this.escapeXml(whereStr)}</text></g>`;
        });
      }
      cardsSvg += `</g>`;
    });

    let linksSvg = '';
    const joins = this.parsedResult.joins || [];
    joins.forEach(join => {
      let leftInfo = null;
      if (join.sourceScopeId && this.scopePositions.has(join.sourceScopeId)) {
        const sPos = this.scopePositions.get(join.sourceScopeId);
        leftInfo = { pos: sPos, cardW: sPos.width, cardH: sPos.height, aliasColY: new Map() };
      } else {
        const leftKey = join.leftTableId || aliasToId.get((join.leftTableAlias || '').toLowerCase());
        leftInfo = leftKey ? colYMap.get(leftKey) : null;
      }
      const rightKey = join.rightTableId || aliasToId.get((join.rightTableAlias || '').toLowerCase());
      const rightInfo = rightKey ? colYMap.get(rightKey) : null;
      if (!leftInfo || !rightInfo) return;

      const y1 = (!join.sourceScopeId && join.leftColumn && leftInfo.aliasColY.get(join.leftColumn.toLowerCase()))
        || leftInfo.aliasColY.get('__more__')
        || (leftInfo.pos.y + leftInfo.cardH / 2);
      const y2 = (join.rightColumn && rightInfo.aliasColY.get(join.rightColumn.toLowerCase()))
        || rightInfo.aliasColY.get('__more__')
        || (rightInfo.pos.y + rightInfo.cardH / 2);

      // 日本語コメント: 共通純粋関数 computeLinkGeometry を用いてベジェ曲線・制御点・中点を算出
      const geom = computeLinkGeometry(
        { x: leftInfo.pos.x, y: leftInfo.pos.y, width: leftInfo.cardW, height: leftInfo.cardH },
        { x: rightInfo.pos.x, y: rightInfo.pos.y, width: rightInfo.cardW, height: rightInfo.cardH },
        y1,
        y2
      );
      const { x1, x2, pathData, midX, midY } = geom;

      const strokeColor = join.isPipeline ? colors.pipelineLine : (join.isSubqueryRef || join.isOracleOuter || join.isImplicit) ? colors.implicitLine : colors.joinLine;
      const dashAttr = (!join.isPipeline && (join.isSubqueryRef || join.isOracleOuter || join.isImplicit)) ? ' stroke-dasharray="5 3"' : '';
      const labelText = this.formatJoinLabel(join);
      let textPx = 0;
      for (const ch of labelText) textPx += /[^\x00-\xff]/.test(ch) ? 12 : 7.2;
      const badgeW = Math.max(82, Math.round(textPx + 20));

      minX = Math.min(minX, x1 - 20, x2 - 20, midX - badgeW / 2);
      maxX = Math.max(maxX, x1 + 20, x2 + 20, midX + badgeW / 2);
      minY = Math.min(minY, y1 - 20, y2 - 20, midY - 20);
      maxY = Math.max(maxY, y1 + 20, y2 + 20, midY + 20);

      linksSvg += `<g>`;
      linksSvg += `<path d="${pathData}" fill="none" stroke="${strokeColor}" stroke-width="2"${dashAttr}/>`;
      linksSvg += `<circle cx="${x1}" cy="${y1}" r="8" fill="#2196f3"/><text x="${x1}" y="${y1 + 3.5}" fill="#ffffff" font-size="9" font-weight="bold" text-anchor="middle" font-family="system-ui, sans-serif">L</text>`;
      linksSvg += `<circle cx="${x2}" cy="${y2}" r="8" fill="#d97706"/><text x="${x2}" y="${y2 + 3.5}" fill="#ffffff" font-size="9" font-weight="bold" text-anchor="middle" font-family="system-ui, sans-serif">R</text>`;
      linksSvg += `<rect x="${midX - badgeW / 2}" y="${midY - 11}" width="${badgeW}" height="22" rx="5" fill="${colors.badgeBg}" stroke="${strokeColor}" stroke-width="1.2"/>`;
      linksSvg += `<text x="${midX}" y="${midY + 3.5}" fill="${colors.badgeText}" font-size="11" font-weight="bold" text-anchor="middle" font-family="system-ui, sans-serif">${this.escapeXml(labelText)}</text>`;
      linksSvg += `</g>`;
    });

    const pad = 40;
    const vx = Math.floor(minX - pad);
    const vy = Math.floor(minY - pad);
    const vw = Math.ceil((maxX - minX) + pad * 2);
    const vh = Math.ceil((maxY - minY) + pad * 2);

    return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vx} ${vy} ${vw} ${vh}" width="${vw}" height="${vh}">
  <defs>${clipDefsSvg}</defs>
  <rect x="${vx}" y="${vy}" width="${vw}" height="${vh}" fill="${colors.bg}"/>
  <g id="scopesLayer">${scopeBoxesSvg}</g>
  <g id="cardsLayer">${cardsSvg}</g>
  <g id="linksLayer">${linksSvg}</g>
</svg>`;
  }

  /**
   * 日本語コメント: 現在のビジュアライザをSVGファイルとしてダウンロード保存
   */
  exportSVG() {
    const svgString = this.generateSvgString();
    if (!svgString) {
      alert(t('queryVis.noExportData'));
      return;
    }
    const blob = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `query-visualization-${Date.now()}.svg`;
    a.click();
    URL.revokeObjectURL(url);
  }

  /**
   * 日本語コメント: 現在のビジュアライザを高解像度PNG画像としてダウンロード保存
   * 大規模な場合はフリーズやメモリクラッシュを防ぐため、事前警告および安全スケールでの出力を実施 (ER図ビュー準拠)
   */
  exportPNG() {
    const svgString = this.generateSvgString();
    if (!svgString) {
      alert(t('queryVis.noExportData'));
      return;
    }

    // SVG文字列からキャンバスの寸法を取得
    const widthMatch = svgString.match(/width="([^"]+)"/);
    const heightMatch = svgString.match(/height="([^"]+)"/);
    const width = widthMatch ? parseFloat(widthMatch[1]) : 800;
    const height = heightMatch ? parseFloat(heightMatch[1]) : 600;

    // 大規模判定 (高負荷・クラッシュリスクの事前検知)
    const tableCount = (this.parsedResult && Array.isArray(this.parsedResult.tables)) ? this.parsedResult.tables.length : 0;
    const isLarge = width >= 3500 || height >= 3500 || (width * height) >= 12000000 || tableCount >= 15;

    // 事前警告ダイアログ (SVG出力を推奨しつつ、1x安全モードでの続行を確認)
    if (isLarge) {
      const msg = t('queryVis.exportPngWarning', { width: Math.round(width), height: Math.round(height) });
      if (!confirm(msg)) {
        return;
      }
    }

    // スケール決定 (大規模時は安全重視で1.0倍、通常時は2.0倍。ただし上限サイズでクランプ)
    let scaleFactor = isLarge ? 1.0 : 2.0;
    const maxDimension = 8192;
    const maxPixels = 25000000;
    if ((width * scaleFactor > maxDimension) || (height * scaleFactor > maxDimension)) {
      scaleFactor = Math.min(scaleFactor, maxDimension / Math.max(width, height));
    }
    if ((width * scaleFactor) * (height * scaleFactor) > maxPixels) {
      scaleFactor = Math.min(scaleFactor, Math.sqrt(maxPixels / (width * height)));
    }

    const blob = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      const renderWidth = img.width || width;
      const renderHeight = img.height || height;
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(renderWidth * scaleFactor);
      canvas.height = Math.round(renderHeight * scaleFactor);
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.scale(scaleFactor, scaleFactor);
        ctx.drawImage(img, 0, 0);
        URL.revokeObjectURL(url);
        canvas.toBlob((pngBlob) => {
          if (!pngBlob) return;
          const pngUrl = URL.createObjectURL(pngBlob);
          const a = document.createElement('a');
          a.href = pngUrl;
          a.download = `query-visualization-${Date.now()}.png`;
          a.click();
          URL.revokeObjectURL(pngUrl);
        }, 'image/png');
      } else {
        URL.revokeObjectURL(url);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
    };
    img.src = url;
  }

  /**
   * 日本語コメント: caseInfo から左パネル用の階層型CASE分岐構造ツリーHTMLを再帰生成
   * @param {Object} caseInfo
   * @param {number} [depth=0]
   * @returns {string}
   */
  renderCaseTreeHtml(caseInfo, depth = 0) {
    if (!caseInfo || !Array.isArray(caseInfo.branches)) return '';
    const subjectHtml = caseInfo.subjectText
      ? `<div class="qv-case-subject">CASE ${escapeHtml(caseInfo.subjectText)}</div>`
      : '';

    const branchesHtml = caseInfo.branches.map(b => {
      const subBadgesHtml = (Array.isArray(b.subqueryScopeIds) && b.subqueryScopeIds.length > 0)
        ? b.subqueryScopeIds.map(sId => `<span class="qv-case-sub-badge">${escapeHtml(t('queryVis.caseSubqueryBadge', { id: sId }))}</span>`).join('')
        : '';
      const nestedHtml = b.nestedCase
        ? `<div class="qv-case-nested"><div class="qv-case-nest-label">↳ ${escapeHtml(t('queryVis.caseNestLabel'))}</div>${this.renderCaseTreeHtml(b.nestedCase, depth + 1)}</div>`
        : '';

      if (b.type === 'WHEN') {
        return `
          <div class="qv-case-branch">
            <div class="qv-case-branch-line">
              <span class="qv-case-kw is-when">WHEN</span>
              <code>${escapeHtml(b.condText || '')}</code>
              <span class="qv-case-kw is-then">THEN</span>
              <code>${escapeHtml(b.resultText || '')}</code>
              ${subBadgesHtml}
            </div>
            ${nestedHtml}
          </div>
        `;
      }
      return `
        <div class="qv-case-branch">
          <div class="qv-case-branch-line">
            <span class="qv-case-kw is-else">ELSE</span>
            <code>${escapeHtml(b.resultText || '')}</code>
            ${subBadgesHtml}
          </div>
          ${nestedHtml}
        </div>
      `;
    }).join('');

    return `${subjectHtml}${branchesHtml}`;
  }

  renderPanelContent() {
    const container = this.element.querySelector('#qvPanelContent');
    if (!container || !this.parsedResult) return;

    if (this.parsedResult.error) {
      container.innerHTML = `
        <div style="padding: 10px; background: rgba(244, 67, 54, 0.15); border: 1px solid #f44336; border-radius: 4px; color: #ff8a80; font-size: 0.78rem;">
          ⚠️ <strong>${escapeHtml(this.parsedResult.error)}</strong><br>
          <span style="font-size: 0.72rem; opacity: 0.8;">${t('queryVis.regexFallbackNote')}</span>
        </div>
      `;
      return;
    }

    if (this.activeTab === 'select') {
      const cols = this.parsedResult.selectColumns || [];
      if (cols.length === 0) {
        container.innerHTML = `<div style="color:var(--text-secondary); font-size:0.8rem; text-align:center;">${t('queryVis.noSelectCols')}</div>`;
        return;
      }
      container.innerHTML = `
        <table class="qv-table">
          <thead>
            <tr>
              <th>${t('queryVis.colTable')}</th>
              <th>${t('queryVis.colColumn')}</th>
              <th>${t('queryVis.colAlias')}</th>
            </tr>
          </thead>
          <tbody>
            ${cols.map((c, idx) => {
              const nodeKey = c.tableId || (c.tableAlias || '').toLowerCase();
              const key = `${nodeKey}::${(c.columnName || '').toLowerCase()}::${idx}`;
              const isHl = this.highlightedSelectKey === key;
              const exists = this.checkColumnExists(c.tableId || c.tableAlias, c.columnName);
              const caseKey = `select-${idx}`;
              const isCaseExpanded = Boolean(c.caseInfo && this.expandedCaseKeys.has(caseKey));
              const caseBadgeHtml = c.caseInfo
                ? `<span class="qv-case-badge" data-case-toggle="${caseKey}" title="${escapeHtml(t('queryVis.caseBadgeTip'))}">${escapeHtml(t('queryVis.caseBadge', { count: c.caseInfo.branchCount }))}</span>`
                : '';
              const mainRowHtml = `
                <tr class="qv-clickable-row ${isHl ? 'is-highlighted' : ''}" data-sel-idx="${idx}" data-sel-key="${escapeHtml(key)}" data-node-id="${escapeHtml(c.tableId || '')}" data-alias="${escapeHtml((c.tableAlias || '').toLowerCase())}">
                  <td><span class="qv-badge qv-badge-pk">${escapeHtml(c.tableAlias || '-')}</span></td>
                  <td>
                    <code>${escapeHtml(c.columnName)}</code>
                    ${caseBadgeHtml}
                    ${!exists ? `<span class="qv-warn-badge">⚠️ ${t('queryVis.warnNotFound')}</span>` : ''}
                  </td>
                  <td>${c.alias && c.alias !== c.columnName ? `<span style="color:#4ec9b0;">${escapeHtml(c.alias)}</span>` : '-'}</td>
                </tr>
              `;
              const treeRowHtml = isCaseExpanded
                ? `<tr class="qv-case-tree-row" data-case-sel-idx="${idx}"><td colspan="3"><div class="qv-case-tree">${this.renderCaseTreeHtml(c.caseInfo)}</div></td></tr>`
                : '';
              return mainRowHtml + treeRowHtml;
            }).join('')}
          </tbody>
        </table>
      `;

      // 日本語コメント: CASE バッジクリックで分岐構造ツリーをアコーディオン開閉
      container.querySelectorAll('[data-case-toggle]').forEach(badge => {
        badge.addEventListener('click', (e) => {
          e.stopPropagation();
          const cKey = badge.getAttribute('data-case-toggle');
          if (!cKey) return;
          if (this.expandedCaseKeys.has(cKey)) {
            this.expandedCaseKeys.delete(cKey);
          } else {
            this.expandedCaseKeys.add(cKey);
          }
          this.renderPanelContent();
        });
      });

      const activateSelectItem = (idx, key, nodeId, alias) => {
        const colItem = cols[idx];
        const nextKey = (this.highlightedSelectKey === key) ? null : key;
        this.highlightedSelectKey = nextKey;
        this.highlightedJoinIndex = null;
        this.highlightedWhereIndex = null;

        if (!nextKey) {
          this.highlightedTargets = [];
          this.highlightedScopeIds = [];
        } else if (colItem && colItem.caseInfo) {
          // CASE式を含む場合は全参照テーブル・カラムと内包サブクエリを一括ハイライト
          this.highlightedTargets = (colItem.caseInfo.referencedColumns || []).map(r => ({
            nodeKey: r.tableId || (r.tableAlias || '').toLowerCase(),
            columnName: r.columnName
          }));
          this.highlightedScopeIds = [...(colItem.caseInfo.subqueryScopeIds || [])];
        } else if (colItem && Array.isArray(colItem.referencedColumns) && colItem.referencedColumns.length > 0) {
          this.highlightedTargets = colItem.referencedColumns.map(r => ({
            nodeKey: r.tableId || (r.tableAlias || '').toLowerCase(),
            columnName: r.columnName
          }));
          this.highlightedScopeIds = [];
        } else {
          this.highlightedTargets = [];
          this.highlightedScopeIds = [];
        }

        this.renderPanelContent();
        this.applyCanvasHighlights();
        if (nextKey) {
          this.focusOnTargetsOrScopes(this.highlightedTargets, this.highlightedScopeIds, nodeId, alias);
        }
      };

      container.querySelectorAll('tr[data-sel-key]').forEach(row => {
        row.addEventListener('click', () => {
          const idx = parseInt(row.getAttribute('data-sel-idx'), 10);
          const key = row.getAttribute('data-sel-key');
          const nodeId = row.getAttribute('data-node-id');
          const alias = row.getAttribute('data-alias');
          activateSelectItem(idx, key, nodeId, alias);
        });
      });

      container.querySelectorAll('tr[data-case-sel-idx]').forEach(treeRow => {
        treeRow.addEventListener('click', () => {
          const idx = parseInt(treeRow.getAttribute('data-case-sel-idx'), 10);
          const colItem = cols[idx];
          if (!colItem) return;
          const nodeKey = colItem.tableId || (colItem.tableAlias || '').toLowerCase();
          const key = `${nodeKey}::${(colItem.columnName || '').toLowerCase()}::${idx}`;
          activateSelectItem(idx, key, colItem.tableId || '', (colItem.tableAlias || '').toLowerCase());
        });
      });
    } else if (this.activeTab === 'joins') {
      const joins = this.parsedResult.joins || [];
      if (joins.length === 0) {
        container.innerHTML = `<div style="color:var(--text-secondary); font-size:0.8rem; text-align:center;">${t('queryVis.noRelations')}</div>`;
        return;
      }
      container.innerHTML = `
        <table class="qv-table">
          <thead>
            <tr>
              <th>${t('queryVis.colRelation')}</th>
              <th>${t('queryVis.colJoinType')}</th>
              <th>${t('queryVis.colCondition')}</th>
            </tr>
          </thead>
          <tbody>
            ${joins.map((j, idx) => {
              const isHl = this.highlightedJoinIndex === idx;
              const hasIdx = j.isPipeline || j.isSubqueryRef ? true : this.checkColumnIndex(j.rightTableId || j.rightTableAlias, j.rightColumn);
              return `
                <tr class="qv-clickable-row ${isHl ? 'is-highlighted' : ''}" data-join-idx="${idx}">
                  <td><strong>${escapeHtml(j.leftTableAlias || '?')}</strong> ➔ <strong>${escapeHtml(j.rightTableAlias || '?')}</strong></td>
                  <td>
                    <span class="qv-badge ${j.isPipeline ? 'qv-badge-cte' : j.isSubqueryRef ? 'qv-badge-sub' : j.isImplicit ? 'qv-badge-implicit' : 'qv-badge-join'}">
                      ${escapeHtml(this.formatJoinLabel(j))}
                    </span>
                  </td>
                  <td style="font-family: var(--font-mono); font-size:0.72rem;">
                    ${escapeHtml(j.condition || '-')}
                    ${!hasIdx ? `<span class="qv-warn-badge">⚠️ ${t('queryVis.warnNoIndex')}</span>` : ''}
                  </td>
                </tr>
              `;
            }).join('')}
          </tbody>
        </table>
      `;

      container.querySelectorAll('tr[data-join-idx]').forEach(row => {
        row.addEventListener('click', () => {
          const idx = parseInt(row.getAttribute('data-join-idx'), 10);
          this.highlightedJoinIndex = (this.highlightedJoinIndex === idx) ? null : idx;
          this.highlightedSelectKey = null;
          this.highlightedTargets = [];
          this.highlightedScopeIds = [];
          this.highlightedWhereIndex = null;
          this.renderPanelContent();
          this.applyCanvasHighlights();
          if (this.highlightedJoinIndex !== null) {
            const j = joins[idx];
            if (j) {
              if (j.leftTableId || j.rightTableId) {
                this.focusCanvasOnNode(j.leftTableId || j.rightTableId);
              } else {
                this.focusCanvasOnAlias(j.leftTableAlias || j.rightTableAlias);
              }
            }
          }
        });
      });
    } else if (this.activeTab === 'where') {
      const wheres = this.parsedResult.whereConditions || [];
      if (wheres.length === 0) {
        container.innerHTML = `<div style="color:var(--text-secondary); font-size:0.8rem; text-align:center;">${t('queryVis.noWhereConds')}</div>`;
        return;
      }
      container.innerHTML = `
        <table class="qv-table">
          <thead>
            <tr>
              <th>${t('queryVis.colTarget')}</th>
              <th>${t('queryVis.colWhereCond')}</th>
            </tr>
          </thead>
          <tbody>
            ${wheres.map((w, idx) => {
              const isHl = this.highlightedWhereIndex === idx;
              let hasIdx = true;
              if (w.targetAlias && !['GLOBAL', 'HAVING'].includes(w.targetAlias.toUpperCase())) {
                const targetRef = Array.isArray(w.referencedColumns)
                  ? w.referencedColumns.find(r => r.columnName && (!w.targetTableId || r.tableId === w.targetTableId))
                  : null;
                if (targetRef) {
                  hasIdx = this.checkColumnIndex(w.targetTableId || w.targetAlias, targetRef.columnName);
                } else if (w.condition) {
                  const colMatch = w.condition.match(/(?:[a-zA-Z0-9_$]+\.)?([a-zA-Z0-9_$]+)\s*(?:=|<>|!=|>|<|>=|<=|\bIN\b|\bLIKE\b)/i);
                  if (colMatch && colMatch[1]) {
                    hasIdx = this.checkColumnIndex(w.targetTableId || w.targetAlias, colMatch[1]);
                  }
                }
              }
              const caseKey = `where-${idx}`;
              const isCaseExpanded = Boolean(w.caseInfo && this.expandedCaseKeys.has(caseKey));
              const caseBadgeHtml = w.caseInfo
                ? `<span class="qv-case-badge" data-case-toggle="${caseKey}" title="${escapeHtml(t('queryVis.caseBadgeTip'))}">${escapeHtml(t('queryVis.caseBadge', { count: w.caseInfo.branchCount }))}</span>`
                : '';
              const mainRowHtml = `
                <tr class="qv-clickable-row ${isHl ? 'is-highlighted' : ''}" data-where-idx="${idx}" data-node-id="${escapeHtml(w.targetTableId || '')}" data-alias="${escapeHtml((w.targetAlias || '').toLowerCase())}">
                  <td><span class="qv-badge qv-badge-pk">${escapeHtml(w.targetAlias)}</span></td>
                  <td style="font-family: var(--font-mono); font-size:0.72rem;">
                    ${escapeHtml(w.condition)}
                    ${caseBadgeHtml}
                    ${!hasIdx ? `<span class="qv-warn-badge">⚠️ ${t('queryVis.warnNoIndex')}</span>` : ''}
                  </td>
                </tr>
              `;
              const treeRowHtml = isCaseExpanded
                ? `<tr class="qv-case-tree-row" data-case-where-idx="${idx}"><td colspan="2"><div class="qv-case-tree">${this.renderCaseTreeHtml(w.caseInfo)}</div></td></tr>`
                : '';
              return mainRowHtml + treeRowHtml;
            }).join('')}
          </tbody>
        </table>
      `;

      // 日本語コメント: CASE バッジクリックで分岐構造ツリーをアコーディオン開閉
      container.querySelectorAll('[data-case-toggle]').forEach(badge => {
        badge.addEventListener('click', (e) => {
          e.stopPropagation();
          const cKey = badge.getAttribute('data-case-toggle');
          if (!cKey) return;
          if (this.expandedCaseKeys.has(cKey)) {
            this.expandedCaseKeys.delete(cKey);
          } else {
            this.expandedCaseKeys.add(cKey);
          }
          this.renderPanelContent();
        });
      });

      const activateWhereItem = (idx, nodeId, alias) => {
        const wItem = wheres[idx];
        const nextIdx = (this.highlightedWhereIndex === idx) ? null : idx;
        this.highlightedWhereIndex = nextIdx;
        this.highlightedSelectKey = null;
        this.highlightedJoinIndex = null;

        if (nextIdx === null) {
          this.highlightedTargets = [];
          this.highlightedScopeIds = [];
        } else if (wItem && wItem.caseInfo) {
          // CASE式を含むWHERE条件の場合は関連テーブル・カラムと内包サブクエリを一括ハイライト
          this.highlightedTargets = (wItem.caseInfo.referencedColumns || []).map(r => ({
            nodeKey: r.tableId || (r.tableAlias || '').toLowerCase(),
            columnName: r.columnName
          }));
          this.highlightedScopeIds = [...(wItem.caseInfo.subqueryScopeIds || [])];
        } else if (wItem && Array.isArray(wItem.referencedColumns) && wItem.referencedColumns.length > 0) {
          this.highlightedTargets = wItem.referencedColumns.map(r => ({
            nodeKey: r.tableId || (r.tableAlias || '').toLowerCase(),
            columnName: r.columnName
          }));
          this.highlightedScopeIds = [];
        } else {
          this.highlightedTargets = [];
          this.highlightedScopeIds = [];
        }

        this.renderPanelContent();
        this.applyCanvasHighlights();
        if (nextIdx !== null) {
          this.focusOnTargetsOrScopes(this.highlightedTargets, this.highlightedScopeIds, nodeId, alias);
        }
      };

      container.querySelectorAll('tr[data-where-idx]').forEach(row => {
        row.addEventListener('click', () => {
          const idx = parseInt(row.getAttribute('data-where-idx'), 10);
          const nodeId = row.getAttribute('data-node-id');
          const alias = row.getAttribute('data-alias');
          activateWhereItem(idx, nodeId, alias);
        });
      });

      container.querySelectorAll('tr[data-case-where-idx]').forEach(treeRow => {
        treeRow.addEventListener('click', () => {
          const idx = parseInt(treeRow.getAttribute('data-case-where-idx'), 10);
          const wItem = wheres[idx];
          if (!wItem) return;
          activateWhereItem(idx, wItem.targetTableId || '', (wItem.targetAlias || '').toLowerCase());
        });
      });
    }
  }

  /**
   * 日本語コメント: エンティティカード内のカラム一覧HTMLを生成（折りたたみ対応・ER図準拠）
   * @param {Object} table - テーブルノード情報
   * @param {boolean} isFolded - 折りたたみ状態かどうか
   * @param {number} maxFoldCol - 折りたたみ閾値（デフォルト10）
   * @returns {string} カラム行HTML文字列
   */
  renderNodeFieldsHtml(table, isFolded, maxFoldCol) {
    const columns = table.columns || [];
    const fieldCount = columns.length;
    if (fieldCount === 0) {
      return `
        <div style="padding: 12px; color: var(--text-secondary); font-size: 0.74rem; text-align: center;">
          ${t('queryVis.noColumnInfo')}
        </div>
      `;
    }

    const visibleCols = (isFolded && fieldCount > maxFoldCol)
      ? columns.slice(0, maxFoldCol)
      : columns;

    const rowsHtml = visibleCols.map(col => {
      const hasUsage = col.isSelect || col.isJoin || col.isWhere || col.isCaseRef || col.isOtherUsed;
      const colLabel = col.logicalName || col.note || '';
      const typeHtml = col.type ? `<span class="qv-field-type">${escapeHtml(col.type)}</span>` : '';
      return `
        <div class="qv-field-row ${hasUsage ? 'is-active-col' : ''}" data-field="${(col.name || '').toLowerCase()}">
          <div class="qv-field-left">
            <span class="qv-field-marker">${col.isPk ? '🔑' : '•'}</span>
            <span class="qv-field-name" title="${escapeHtml(col.name)}">${escapeHtml(col.name)}</span>
            ${colLabel ? `<span class="qv-field-note" title="${escapeHtml(colLabel)}">(${escapeHtml(colLabel)})</span>` : ''}
          </div>
          <div class="qv-field-right">
            ${typeHtml}
            <div class="qv-field-icons">
              ${col.isSelect ? `<span class="qv-col-icon sel" title="${t('queryVis.iconSelectTip')}">✅</span>` : ''}
              ${col.isJoin ? `<span class="qv-col-icon jn" title="${t('queryVis.iconJoinTip')}">🔗</span>` : ''}
              ${col.isWhere ? `<span class="qv-col-icon wh" title="${t('queryVis.iconWhereTip')}">🔍</span>` : ''}
              ${col.isCaseRef ? `<span class="qv-col-icon cs" title="${t('queryVis.iconCaseTip')}">🔀</span>` : ''}
            </div>
          </div>
        </div>
      `;
    }).join('');

    const moreHtml = (isFolded && fieldCount > maxFoldCol)
      ? `<div class="qv-field-more-row">${t('erd.more_columns', { count: fieldCount - maxFoldCol })}</div>`
      : '';

    return rowsHtml + moreHtml;
  }

  /**
   * 日本語コメント: テーブルカードの表示高さ・幅をカラム数・折りたたみ・WHERE数から動的に推定
   * @param {Object} table
   * @param {Array} allWheres
   * @param {number} maxFoldCol
   * @returns {{width: number, height: number}}
   */
  estimateCardDimensions(table, allWheres = [], maxFoldCol = 10) {
    const width = 280;
    const columns = table.columns || [];
    const isFolded = Boolean(this.foldedNodes.get(table.id));
    const visibleCols = (isFolded && columns.length > maxFoldCol) ? columns.slice(0, maxFoldCol) : columns;
    const hasMore = isFolded && columns.length > maxFoldCol;
    const aliasKey = (table.alias || '').toLowerCase();
    const tableWheres = allWheres.filter(w =>
      w.targetTableId ? w.targetTableId === table.id : (w.targetAlias || '').toLowerCase() === aliasKey
    );

    const headerH = table.logicalName ? 50 : 38;
    const rowH = 27;
    const moreH = hasMore ? 28 : 0;
    const whereH = tableWheres.length > 0 ? 16 + tableWheres.length * 28 : 8;
    const bodyH = columns.length === 0 ? 42 : Math.max(1, visibleCols.length) * rowH;
    const height = Math.max(120, headerH + 8 + bodyH + moreH + whereH);

    return { width, height };
  }

  /**
   * 日本語コメント: 指定スコープ配下の全テーブルIDと子孫スコープIDを再帰収集
   * @param {string} rootScopeId
   * @returns {{nodeIds: string[], descendantScopeIds: string[]}}
   */
  collectScopeDescendants(rootScopeId) {
    const nodeIds = [];
    const descendantScopeIds = [];
    const tables = this.parsedResult?.tables || [];
    const scopes = this.parsedResult?.scopes || [];

    const walk = (sId) => {
      tables.forEach(t => {
        if ((t.scopeId || 'main') === sId) {
          nodeIds.push(t.id);
        }
      });
      scopes.forEach(sc => {
        if ((sc.parentScopeId || 'main') === sId) {
          descendantScopeIds.push(sc.id);
          walk(sc.id);
        }
      });
    };
    walk(rootScopeId);

    return { nodeIds, descendantScopeIds };
  }

  /**
   * 日本語コメント: 内部テーブルのドラッグや折りたたみ開閉後に、スコープコンテナ枠のサイズ・位置を再計算して追従させる
   * 親スコープが存在する場合はボトムアップで親コンテナ枠も再帰更新します。
   * @param {string} scopeId
   */
  recalculateScopeBounds(scopeId) {
    if (!scopeId || !this.scopePositions.has(scopeId)) return;

    const tables = this.parsedResult?.tables || [];
    const scopes = this.parsedResult?.scopes || [];
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    // 直接所属するテーブルカードのバウンディングボックスを合算
    tables.forEach(t => {
      if ((t.scopeId || 'main') !== scopeId) return;
      const pos = this.nodePositions.get(t.id);
      if (!pos) return;
      minX = Math.min(minX, pos.x);
      minY = Math.min(minY, pos.y);
      maxX = Math.max(maxX, pos.x + (pos.width || 280));
      maxY = Math.max(maxY, pos.y + (pos.height || 240));
    });

    // 直接所属する子スコープボックスのバウンディングボックスを合算
    scopes.forEach(sc => {
      if ((sc.parentScopeId || 'main') !== scopeId) return;
      const sPos = this.scopePositions.get(sc.id);
      if (!sPos) return;
      minX = Math.min(minX, sPos.x);
      minY = Math.min(minY, sPos.y);
      maxX = Math.max(maxX, sPos.x + (sPos.width || 320));
      maxY = Math.max(maxY, sPos.y + (sPos.height || 260));
    });

    if (minX === Infinity) return;

    const newX = minX - SCOPE_LAYOUT.PAD_X;
    const newY = minY - SCOPE_LAYOUT.HEADER_HEIGHT - SCOPE_LAYOUT.PAD_TOP;
    const newW = (maxX - minX) + SCOPE_LAYOUT.PAD_X * 2;
    const newH = (maxY - minY) + SCOPE_LAYOUT.HEADER_HEIGHT + SCOPE_LAYOUT.PAD_TOP + SCOPE_LAYOUT.PAD_BOTTOM;

    const curScopePos = this.scopePositions.get(scopeId);
    curScopePos.x = newX;
    curScopePos.y = newY;
    curScopePos.width = newW;
    curScopePos.height = newH;

    const boxEl = this.element.querySelector(`.qv-scope-box[data-scope-id="${CSS.escape(scopeId)}"]`);
    if (boxEl) {
      boxEl.style.left = `${newX}px`;
      boxEl.style.top = `${newY}px`;
      boxEl.style.width = `${newW}px`;
      boxEl.style.height = `${newH}px`;
    }

    // 親スコープがコンテナとして存在する場合は連鎖的に追従更新
    if (curScopePos.parentScopeId && this.scopePositions.has(curScopePos.parentScopeId)) {
      this.recalculateScopeBounds(curScopePos.parentScopeId);
    }
  }

  /**
   * 日本語コメント: 階層型スコープ（WITH句 CTE・ネストサブクエリ対応）のボトムアップ・トポロジカル自動配置を計算
   * @param {Array} tables
   * @param {Array} joins
   * @param {Array} [scopes=[]]
   * @param {Array} [allWheres=[]]
   * @param {number} [maxFoldCol=10]
   * @returns {{nodePositions: Map, scopePositions: Map}}
   */
  computeTopologicalPositions(tables, joins, scopes = [], allWheres = [], maxFoldCol = 10) {
    const nodePosMap = new Map();
    const scopePosMap = new Map();

    // 1. テーブルごとの推定サイズとエイリアス解決マップを構築
    const tableDimMap = new Map();
    const aliasToId = new Map();
    const tableById = new Map();
    tables.forEach(t => {
      tableDimMap.set(t.id, this.estimateCardDimensions(t, allWheres, maxFoldCol));
      tableById.set(t.id, t);
      const aKey = (t.alias || '').toLowerCase();
      if (!aliasToId.has(aKey)) aliasToId.set(aKey, t.id);
    });

    // 2. スコープ階層マップを構築 ('main' を暗黙ルートとする)
    const scopeById = new Map();
    scopes.forEach(sc => scopeById.set(sc.id, sc));
    const rootScopeId = 'main';

    const childScopesByParent = new Map();
    const directTablesByScope = new Map();
    const ensureBucket = (sId) => {
      if (!childScopesByParent.has(sId)) childScopesByParent.set(sId, []);
      if (!directTablesByScope.has(sId)) directTablesByScope.set(sId, []);
    };
    ensureBucket(rootScopeId);
    scopes.forEach(sc => ensureBucket(sc.id));

    scopes.forEach(sc => {
      const pId = (sc.parentScopeId && scopeById.has(sc.parentScopeId)) ? sc.parentScopeId : rootScopeId;
      ensureBucket(pId);
      childScopesByParent.get(pId).push(sc);
    });

    tables.forEach(t => {
      const sId = (t.scopeId && (t.scopeId === rootScopeId || scopeById.has(t.scopeId))) ? t.scopeId : rootScopeId;
      ensureBucket(sId);
      directTablesByScope.get(sId).push(t);
    });

    // 指定ノードまたはスコープを、対象親スコープ直下のアイテムID（ノードIDまたは子スコープID）へ射影するヘルパー
    const projectToScopeItem = (targetId, isScopeId, targetScopeId, itemSet) => {
      if (isScopeId) {
        let cur = targetId;
        const guard = new Set();
        while (cur && !guard.has(cur)) {
          guard.add(cur);
          if (itemSet.has(cur)) return cur;
          const sc = scopeById.get(cur);
          if (!sc) break;
          cur = sc.parentScopeId || rootScopeId;
        }
        return null;
      }
      if (itemSet.has(targetId)) return targetId;
      const tbl = tableById.get(targetId);
      if (!tbl) return null;
      let curScope = tbl.scopeId || rootScopeId;
      const guard = new Set();
      while (curScope && curScope !== targetScopeId && !guard.has(curScope)) {
        guard.add(curScope);
        if (itemSet.has(curScope)) return curScope;
        const sc = scopeById.get(curScope);
        if (!sc) break;
        curScope = sc.parentScopeId || rootScopeId;
      }
      return null;
    };

    // 各スコープのローカルレイアウト結果 { width, height, relItems: Map<itemId, {relX, relY, width, height, kind}> }
    const localLayouts = new Map();

    // 3. ボトムアップ（葉から親へ）で各スコープ内のトポロジカル階層とローカル座標を計算
    const layoutScopeBottomUp = (scopeId) => {
      const childScopes = childScopesByParent.get(scopeId) || [];
      childScopes.forEach(cs => layoutScopeBottomUp(cs.id));

      const directTables = directTablesByScope.get(scopeId) || [];
      const items = [];
      const itemSet = new Set();

      childScopes.forEach(cs => {
        const csLayout = localLayouts.get(cs.id) || { width: 320, height: 240 };
        items.push({ id: cs.id, kind: 'scope', width: csLayout.width, height: csLayout.height });
        itemSet.add(cs.id);
      });

      directTables.forEach(t => {
        const dim = tableDimMap.get(t.id) || { width: 280, height: 220 };
        items.push({ id: t.id, kind: 'node', width: dim.width, height: dim.height });
        itemSet.add(t.id);
      });

      if (items.length === 0) {
        const minW = scopeId === rootScopeId ? 0 : 320;
        const minH = scopeId === rootScopeId ? 0 : 140;
        localLayouts.set(scopeId, { width: minW, height: minH, relItems: new Map() });
        return;
      }

      // スコープ内の有効エッジ（重複除去済み）を抽出
      const adj = new Map();
      const inDegree = new Map();
      const layers = new Map();
      items.forEach(it => {
        adj.set(it.id, []);
        inDegree.set(it.id, 0);
        layers.set(it.id, 0);
      });

      const edgeSet = new Set();
      joins.forEach(j => {
        const leftRawId = j.sourceScopeId
          ? j.sourceScopeId
          : (j.leftTableId || aliasToId.get((j.leftTableAlias || '').toLowerCase()) || '');
        const rightRawId = j.rightTableId || aliasToId.get((j.rightTableAlias || '').toLowerCase()) || '';
        if (!leftRawId || !rightRawId) return;

        const u = projectToScopeItem(leftRawId, Boolean(j.sourceScopeId), scopeId, itemSet);
        const v = projectToScopeItem(rightRawId, false, scopeId, itemSet);
        if (!u || !v || u === v) return;

        const eKey = `${u}::${v}`;
        if (edgeSet.has(eKey)) return;
        edgeSet.add(eKey);
        adj.get(u).push(v);
        inDegree.set(v, inDegree.get(v) + 1);
      });

      // 正しい Kahn 法（入次数デクリメント）によるトポロジカル階層決定
      const queue = [];
      items.forEach(it => {
        if (inDegree.get(it.id) === 0) {
          queue.push(it.id);
        }
      });

      const processed = new Set();
      while (queue.length > 0) {
        const u = queue.shift();
        processed.add(u);
        const uLayer = layers.get(u) || 0;
        for (const v of adj.get(u) || []) {
          layers.set(v, Math.max(layers.get(v) || 0, uLayer + 1));
          const nextDeg = inDegree.get(v) - 1;
          inDegree.set(v, nextDeg);
          if (nextDeg === 0) {
            queue.push(v);
          }
        }
      }

      // 循環エッジが残った場合のフォールバック（無限ループ防止）
      if (processed.size < items.length) {
        items.forEach(it => {
          if (processed.has(it.id)) return;
          processed.add(it.id);
          const uLayer = layers.get(it.id) || 0;
          for (const v of adj.get(it.id) || []) {
            if (!processed.has(v)) {
              layers.set(v, Math.max(layers.get(v) || 0, uLayer + 1));
            }
          }
        });
      }

      // レイヤーごとにグループ化し、動的高さを使って重なりなく縦積み配置
      const layerGroups = new Map();
      items.forEach(it => {
        const l = layers.get(it.id) || 0;
        if (!layerGroups.has(l)) layerGroups.set(l, []);
        layerGroups.get(l).push(it);
      });

      const sortedLayers = Array.from(layerGroups.keys()).sort((a, b) => a - b);
      const isRoot = scopeId === rootScopeId;
      const padX = isRoot ? 0 : SCOPE_LAYOUT.PAD_X;
      const padTop = isRoot ? 0 : (SCOPE_LAYOUT.HEADER_HEIGHT + SCOPE_LAYOUT.PAD_TOP);
      const padBottom = isRoot ? 0 : SCOPE_LAYOUT.PAD_BOTTOM;

      const relItems = new Map();
      let currX = padX;
      let maxContentBottom = padTop;

      sortedLayers.forEach((l, lIdx) => {
        const group = layerGroups.get(l);
        let currY = padTop;
        let maxLayerW = 0;

        group.forEach((it, rIdx) => {
          relItems.set(it.id, {
            relX: currX,
            relY: currY,
            width: it.width,
            height: it.height,
            kind: it.kind
          });
          maxLayerW = Math.max(maxLayerW, it.width);
          currY += it.height + (rIdx < group.length - 1 ? SCOPE_LAYOUT.ITEM_GAP_Y : 0);
        });

        maxContentBottom = Math.max(maxContentBottom, currY);
        currX += maxLayerW + (lIdx < sortedLayers.length - 1 ? SCOPE_LAYOUT.LAYER_GAP_X : 0);
      });

      const totalW = currX + padX;
      const totalH = maxContentBottom + padBottom;
      localLayouts.set(scopeId, { width: totalW, height: totalH, relItems });
    };

    layoutScopeBottomUp(rootScopeId);

    // 4. トップダウンでルート座標から絶対座標へ展開
    const expandAbsolutePositions = (scopeId, originX, originY) => {
      const layout = localLayouts.get(scopeId);
      if (!layout) return;

      for (const [itemId, item] of layout.relItems.entries()) {
        const absX = originX + item.relX;
        const absY = originY + item.relY;

        if (item.kind === 'scope') {
          const sc = scopeById.get(itemId);
          scopePosMap.set(itemId, {
            x: absX,
            y: absY,
            width: item.width,
            height: item.height,
            title: sc?.title || itemId,
            type: sc?.type || 'cte',
            subType: sc?.subType || '',
            contextLabel: sc?.contextLabel || '',
            parentScopeId: sc?.parentScopeId || rootScopeId
          });
          expandAbsolutePositions(itemId, absX, absY);
        } else {
          nodePosMap.set(itemId, {
            x: absX,
            y: absY,
            width: item.width,
            height: item.height
          });
        }
      }
    };

    expandAbsolutePositions(rootScopeId, SCOPE_LAYOUT.ROOT_START_X, SCOPE_LAYOUT.ROOT_START_Y);

    return { nodePositions: nodePosMap, scopePositions: scopePosMap };
  }

  /**
   * キャンバス上にスコープコンテナとテーブルノードをトポロジカル階層配置し、リレーション線を描画
   */
  layoutAndRenderCanvas() {
    const nodesContainer = this.element.querySelector('#qvNodesContainer');
    if (!nodesContainer || !this.parsedResult) return;

    nodesContainer.innerHTML = '';
    this.nodePositions.clear();
    this.scopePositions.clear();

    const tables = this.parsedResult.tables || [];
    const scopes = this.parsedResult.scopes || [];
    if (tables.length === 0 && scopes.length === 0) return;

    // 日本語コメント: ER図と共通の折りたたみ閾値設定を取得（未設定時は10カラム）
    const maxFoldCol = (appStore.state.config && appStore.state.config.maxFoldColumnCount !== undefined)
      ? appStore.state.config.maxFoldColumnCount
      : 10;

    // レイアウト計算前に折りたたみ初期状態を確定させて動的カード高さの精度を高める
    tables.forEach(table => {
      const fieldCount = (table.columns || []).length;
      if (fieldCount <= maxFoldCol) {
        this.foldedNodes.set(table.id, false);
      } else if (!this.foldedNodes.has(table.id)) {
        this.foldedNodes.set(table.id, true);
      }
    });

    const joins = this.parsedResult.joins || [];
    const allWheres = this.parsedResult.whereConditions || [];
    const { nodePositions, scopePositions } = this.computeTopologicalPositions(tables, joins, scopes, allWheres, maxFoldCol);

    // 1. スコープコンテナボックス (.qv-scope-box) を depth 昇順（親→子）でフラット描画 (z-index: 1〜9)
    const scopeDepthMap = this.getScopeDepthMap(scopes);
    const sortedScopes = scopes.slice().sort((a, b) => (scopeDepthMap.get(a.id) || 0) - (scopeDepthMap.get(b.id) || 0));

    sortedScopes.forEach(scope => {
      const sPos = scopePositions.get(scope.id);
      if (!sPos) return;
      this.scopePositions.set(scope.id, { ...sPos });

      const depth = scopeDepthMap.get(scope.id) || 0;
      const ctxClass = this.getScopeContextClass(scope);
      const boxEl = document.createElement('div');
      boxEl.className = `qv-scope-box type-${scope.type || 'cte'}${ctxClass ? ` ${ctxClass}` : ''}`;
      boxEl.setAttribute('data-scope-id', scope.id);
      boxEl.setAttribute('data-depth', String(depth));
      boxEl.style.zIndex = String(Math.min(9, 1 + depth));
      boxEl.style.left = `${sPos.x}px`;
      boxEl.style.top = `${sPos.y}px`;
      boxEl.style.width = `${sPos.width}px`;
      boxEl.style.height = `${sPos.height}px`;

      const headerEl = document.createElement('div');
      headerEl.className = 'qv-scope-header';
      headerEl.innerHTML = `<span class="qv-scope-title">${escapeHtml(this.formatScopeTitle(scope))}</span>`;

      // 日本語コメント: スコープヘッダードラッグで配下の全ノード・子孫スコープをまとめて移動
      headerEl.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        e.stopPropagation();

        const startScopePos = this.scopePositions.get(scope.id)
          ? { ...this.scopePositions.get(scope.id) }
          : null;
        const { nodeIds, descendantScopeIds } = this.collectScopeDescendants(scope.id);

        const childNodes = nodeIds.map(nid => {
          const nPos = this.nodePositions.get(nid);
          const el = nodesContainer.querySelector(`.qv-node-card[data-node-id="${CSS.escape(nid)}"]`);
          return { id: nid, startX: nPos ? nPos.x : 0, startY: nPos ? nPos.y : 0, el };
        });
        const childScopes = descendantScopeIds.map(sid => {
          const csPos = this.scopePositions.get(sid);
          const el = nodesContainer.querySelector(`.qv-scope-box[data-scope-id="${CSS.escape(sid)}"]`);
          return { id: sid, startX: csPos ? csPos.x : 0, startY: csPos ? csPos.y : 0, el };
        });

        this.dragTargetScope = {
          scopeId: scope.id,
          parentScopeId: scope.parentScopeId || 'main',
          startMouseX: e.clientX,
          startMouseY: e.clientY,
          startScopePos,
          childNodes,
          childScopes
        };
      });

      boxEl.appendChild(headerEl);
      nodesContainer.appendChild(boxEl);
    });

    // 2. テーブルカード (.qv-node-card) を同じく #qvNodesContainer 直下にフラット描画 (z-index: 10)
    const renderedCards = [];

    tables.forEach((table) => {
      const nodeId = table.id;
      const aliasKey = (table.alias || '').toLowerCase();
      const coord = nodePositions.get(nodeId) || { x: 60, y: 60, width: 280, height: 240 };
      const x = coord.x;
      const y = coord.y;

      this.nodePositions.set(nodeId, { x, y, width: coord.width || 280, height: coord.height || 240 });

      const fieldCount = (table.columns || []).length;
      const canFold = fieldCount > maxFoldCol;
      const isFolded = Boolean(this.foldedNodes.get(nodeId));

      const isCteKind = table.type === 'cte' || table.type === 'cte_ref';
      const isUndefinedObj = table.type === 'table' && !table.hasSchemaDef;
      const card = document.createElement('div');
      card.className = `qv-node-card type-${isCteKind ? 'cte' : table.type}${isUndefinedObj ? ' is-undefined-obj' : ''}`;
      card.setAttribute('data-node-id', nodeId);
      card.setAttribute('data-alias', aliasKey);
      card.setAttribute('data-scope-id', table.scopeId || 'main');
      card.style.left = `${x}px`;
      card.style.top = `${y}px`;

      const badgeHtml = table.type === 'cte' ? '<span class="qv-badge qv-badge-cte">WITH (CTE)</span>' :
                        table.type === 'cte_ref' ? '<span class="qv-badge qv-badge-cte">CTE REF</span>' :
                        table.type === 'subquery' ? '<span class="qv-badge qv-badge-sub">SubQuery</span>' :
                        isUndefinedObj ? `<span class="qv-badge qv-badge-viewsyn" title="${escapeHtml(t('queryVis.badgeViewSynTip'))}">${escapeHtml(t('queryVis.badgeViewSyn'))}</span>` :
                        '<span class="qv-badge qv-badge-pk">TABLE</span>';

      const tableWheres = [];
      allWheres.forEach((w, wIdx) => {
        const matchesNode = w.targetTableId
          ? w.targetTableId === nodeId
          : (w.targetAlias || '').toLowerCase() === aliasKey;
        if (matchesNode) {
          tableWheres.push({ idx: wIdx, condition: w.condition });
        }
      });

      const wheresHtml = tableWheres.length > 0 ? `
        <div class="qv-node-wheres">
          ${tableWheres.map(w => `
            <div class="qv-where-badge" data-where-idx="${w.idx}" title="${w.condition}">
              <span>🔍</span>
              <span class="qv-where-badge-text">${escapeHtml(w.condition)}</span>
            </div>
          `).join('')}
        </div>
      ` : '';

      card.innerHTML = `
        <div class="qv-node-header">
          <div class="qv-node-title-wrap">
            <div class="qv-node-title" title="${escapeHtml(table.name)}">
              <span>${isCteKind ? '🗂️' : table.type === 'subquery' ? '📦' : '🗄️'}</span>
              <span>${escapeHtml(table.alias)}</span>
              <span style="font-size:0.7rem; opacity:0.7; font-weight:normal;">(${escapeHtml(table.name)})</span>
            </div>
            ${table.logicalName ? `<div class="qv-node-logical" title="${escapeHtml(table.logicalName)}">${escapeHtml(table.logicalName)}</div>` : ''}
          </div>
          <div class="qv-node-actions">
            ${badgeHtml}
            ${canFold ? `
              <button type="button" class="qv-node-fold-btn" title="${isFolded ? t('erd.btn_unfold') : t('erd.btn_fold')}">
                ${isFolded ? '🔽' : '🔼'}
              </button>
            ` : ''}
          </div>
        </div>
        <div class="qv-node-fields">
          ${this.renderNodeFieldsHtml(table, isFolded, maxFoldCol)}
        </div>
        ${wheresHtml}
      `;

      // 日本語コメント: 折りたたみボタンのクリックイベント（ER図と同じ操作感で位置を保持したまま開閉）
      const btnFold = card.querySelector('.qv-node-fold-btn');
      if (btnFold) {
        btnFold.addEventListener('mousedown', (e) => {
          e.stopPropagation();
        });
        btnFold.addEventListener('click', (e) => {
          e.stopPropagation();
          const nextFolded = !Boolean(this.foldedNodes.get(nodeId));
          this.foldedNodes.set(nodeId, nextFolded);

          btnFold.textContent = nextFolded ? '🔽' : '🔼';
          btnFold.setAttribute('title', nextFolded ? t('erd.btn_unfold') : t('erd.btn_fold'));

          const fieldsEl = card.querySelector('.qv-node-fields');
          if (fieldsEl) {
            fieldsEl.innerHTML = this.renderNodeFieldsHtml(table, nextFolded, maxFoldCol);
          }

          requestAnimationFrame(() => {
            const pos = this.nodePositions.get(nodeId);
            if (pos) {
              pos.width = card.offsetWidth || 280;
              pos.height = card.offsetHeight || 240;
            }
            if (table.scopeId && this.scopePositions.has(table.scopeId)) {
              this.recalculateScopeBounds(table.scopeId);
            }
            this.renderLinks();
          });
        });
      }

      card.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        if (e.target.closest('.qv-node-fold-btn')) return;
        e.stopPropagation();
        this.dragTargetNode = card;
        this.dragOffsetX = e.clientX - (card.offsetLeft * this.scale + this.panX);
        this.dragOffsetY = e.clientY - (card.offsetTop * this.scale + this.panY);
      });

      nodesContainer.appendChild(card);
      renderedCards.push({ nodeId, card });
    });

    requestAnimationFrame(() => {
      renderedCards.forEach(({ nodeId, card }) => {
        const pos = this.nodePositions.get(nodeId);
        if (pos) {
          pos.width = card.offsetWidth || 280;
          pos.height = card.offsetHeight || 240;
        }
      });
      // 実寸計測後に各スコープコンテナのバウンディングボックスを微調整（depth 降順＝葉から親へ）
      sortedScopes.slice().reverse().forEach(sc => {
        this.recalculateScopeBounds(sc.id);
      });
      this.renderLinks();
    });
  }

  /**
   * 日本語コメント: 結合種別コードを直感的な表示ラベル（i18n対応）へ整形
   * @param {Object} join - JOIN情報オブジェクト
   * @returns {string} 表示用ラベル
   */
  formatJoinLabel(join) {
    const raw = String((join && join.joinType) || 'JOIN').trim();
    const upper = raw.toUpperCase();

    if (upper === 'IMPLICIT JOIN' || upper === 'IMPLICIT') {
      return t('queryVis.joinTypeImplicit');
    }
    if (upper === 'CORRELATED') {
      return t('queryVis.joinTypeCorrelated');
    }
    if (upper === 'CTE_SOURCE') {
      return t('queryVis.joinTypeCteSource');
    }
    if (upper === 'CTE_FLOW') {
      return t('queryVis.joinTypeCteFlow');
    }
    if (upper === 'OUTER JOIN (+)') {
      return t('queryVis.joinTypeOuterPlus');
    }
    if (upper === 'LEFT OUTER JOIN (+)') {
      return 'LEFT JOIN (+)';
    }
    if (upper === 'RIGHT OUTER JOIN (+)') {
      return 'RIGHT JOIN (+)';
    }
    const subMatch = raw.match(/^SUBQUERY\s*\((.+)\)$/i);
    if (subMatch) {
      return t('queryVis.joinTypeSubquery', { ctx: subMatch[1] });
    }
    return raw;
  }

  /**
   * ノード間・カラム行間のリレーション線 (SVGグループ: 線 + [L]/[R]端点バッジ + 中央ラベル) を描画 (v1準拠)
   */
  renderLinks() {
    const svgGroup = this.element.querySelector('#qvLinksGroup');
    const nodesContainer = this.element.querySelector('#qvNodesContainer');
    if (!svgGroup || !this.parsedResult || !nodesContainer) return;

    svgGroup.innerHTML = '';
    const joins = this.parsedResult.joins || [];
    const tables = this.parsedResult.tables || [];
    const svgNs = 'http://www.w3.org/2000/svg';

    // 日本語コメント: ノードIDからDOMカード要素・座標を引くためのルックアップ構築（aliasフォールバック付き）
    const cardByNodeId = new Map();
    nodesContainer.querySelectorAll('.qv-node-card').forEach(el => {
      const nid = el.getAttribute('data-node-id');
      if (nid) cardByNodeId.set(nid, el);
    });
    const aliasToId = new Map();
    tables.forEach(t => {
      const aKey = (t.alias || '').toLowerCase();
      if (!aliasToId.has(aKey)) aliasToId.set(aKey, t.id);
    });

    joins.forEach((join, idx) => {
      const isScopeFlow = Boolean(join.sourceScopeId && this.scopePositions.has(join.sourceScopeId));
      const leftNodeId = isScopeFlow
        ? join.sourceScopeId
        : (join.leftTableId || aliasToId.get((join.leftTableAlias || '').toLowerCase()) || '');
      const rightNodeId = join.rightTableId || aliasToId.get((join.rightTableAlias || '').toLowerCase()) || '';

      const leftPos = isScopeFlow
        ? this.scopePositions.get(join.sourceScopeId)
        : this.nodePositions.get(leftNodeId);
      const rightPos = this.nodePositions.get(rightNodeId);

      if (!leftPos || !rightPos) return;

      const leftCard = isScopeFlow ? null : cardByNodeId.get(leftNodeId);
      const rightCard = cardByNodeId.get(rightNodeId);

      // 左側・右側の結合カラムポートY座標の算出
      let leftYOffset = leftPos.height / 2;
      let rightYOffset = rightPos.height / 2;

      if (leftCard && join.leftColumn) {
        const leftColEl = leftCard.querySelector(`[data-field="${join.leftColumn.toLowerCase()}"]`);
        if (leftColEl) {
          leftYOffset = leftColEl.offsetTop + leftColEl.offsetHeight / 2;
        } else {
          const moreEl = leftCard.querySelector('.qv-field-more-row');
          if (moreEl) leftYOffset = moreEl.offsetTop + moreEl.offsetHeight / 2;
        }
      }

      if (rightCard && join.rightColumn) {
        const rightColEl = rightCard.querySelector(`[data-field="${join.rightColumn.toLowerCase()}"]`);
        if (rightColEl) {
          rightYOffset = rightColEl.offsetTop + rightColEl.offsetHeight / 2;
        } else {
          const moreEl = rightCard.querySelector('.qv-field-more-row');
          if (moreEl) rightYOffset = moreEl.offsetTop + moreEl.offsetHeight / 2;
        }
      }

      const y1 = leftPos.y + leftYOffset;
      const y2 = rightPos.y + rightYOffset;

      // 日本語コメント: 共通純粋関数 computeLinkGeometry でカード/コンテナ間のベジェ曲線と中点を算出
      const { x1, x2, pathData, midX, midY } = computeLinkGeometry(leftPos, rightPos, y1, y2);

      let linkTypeClass = 'link-join';
      if (join.isPipeline) {
        linkTypeClass = 'link-pipeline';
      } else if (join.isSubqueryRef || join.isOracleOuter || join.isImplicit) {
        linkTypeClass = 'link-implicit';
      }

      const group = document.createElementNS(svgNs, 'g');
      group.setAttribute('class', `qv-join-group ${linkTypeClass}`);
      group.setAttribute('data-join-idx', String(idx));

      const labelText = this.formatJoinLabel(join);

      const title = document.createElementNS(svgNs, 'title');
      title.textContent = `[${labelText}] ${join.leftTableAlias || '?'} ➔ ${join.rightTableAlias || '?'} : ${join.condition || ''}`;
      group.appendChild(title);

      // クリック判定用の透明太線パス
      const hitPath = document.createElementNS(svgNs, 'path');
      hitPath.setAttribute('d', pathData);
      hitPath.setAttribute('class', 'qv-link-hit');
      group.appendChild(hitPath);

      // 表示用のリレーション線パス
      const path = document.createElementNS(svgNs, 'path');
      path.setAttribute('d', pathData);
      path.setAttribute('class', `qv-link-path ${linkTypeClass}`);
      group.appendChild(path);

      // 左(駆動側)端点 [L] バッジ
      const dotL = document.createElementNS(svgNs, 'circle');
      dotL.setAttribute('class', 'qv-join-dot-l');
      dotL.setAttribute('cx', String(x1));
      dotL.setAttribute('cy', String(y1));
      dotL.setAttribute('r', '8');
      group.appendChild(dotL);

      const textL = document.createElementNS(svgNs, 'text');
      textL.setAttribute('class', 'qv-join-dot-text');
      textL.setAttribute('x', String(x1));
      textL.setAttribute('y', String(y1 + 3.5));
      textL.textContent = 'L';
      group.appendChild(textL);

      // 右(被結合側)端点 [R] バッジ
      const dotR = document.createElementNS(svgNs, 'circle');
      dotR.setAttribute('class', 'qv-join-dot-r');
      dotR.setAttribute('cx', String(x2));
      dotR.setAttribute('cy', String(y2));
      dotR.setAttribute('r', '8');
      group.appendChild(dotR);

      const textR = document.createElementNS(svgNs, 'text');
      textR.setAttribute('class', 'qv-join-dot-text');
      textR.setAttribute('x', String(x2));
      textR.setAttribute('y', String(y2 + 3.5));
      textR.textContent = 'R';
      group.appendChild(textR);

      // 中央結合タイプラベルバッジ（全角文字を考慮した幅計算）
      let textPx = 0;
      for (const ch of labelText) {
        textPx += /[^\x00-\xff]/.test(ch) ? 12 : 7.2;
      }
      const badgeW = Math.max(82, Math.round(textPx + 20));
      const badgeRect = document.createElementNS(svgNs, 'rect');
      badgeRect.setAttribute('class', 'qv-join-badge-rect');
      badgeRect.setAttribute('x', String(midX - badgeW / 2));
      badgeRect.setAttribute('y', String(midY - 11));
      badgeRect.setAttribute('width', String(badgeW));
      badgeRect.setAttribute('height', '22');
      badgeRect.setAttribute('rx', '5');
      group.appendChild(badgeRect);

      const badgeText = document.createElementNS(svgNs, 'text');
      badgeText.setAttribute('class', 'qv-line-label');
      badgeText.setAttribute('x', String(midX));
      badgeText.setAttribute('y', String(midY + 3.5));
      badgeText.textContent = labelText;
      group.appendChild(badgeText);

      // 日本語コメント: キャンバス上の結合線・ラベルクリックで左パネルと相互ハイライト
      group.addEventListener('mousedown', (e) => {
        e.stopPropagation();
      });
      group.addEventListener('click', (e) => {
        e.stopPropagation();
        this.highlightedJoinIndex = (this.highlightedJoinIndex === idx) ? null : idx;
        this.highlightedSelectKey = null;
        this.highlightedTargets = [];
        this.highlightedScopeIds = [];
        this.highlightedWhereIndex = null;
        if (this.highlightedJoinIndex !== null && this.activeTab !== 'joins') {
          this.activeTab = 'joins';
          this.element.querySelectorAll('.qv-panel-nav-tab').forEach(t => {
            t.classList.toggle('active', t.getAttribute('data-tab') === 'joins');
          });
        }
        this.renderPanelContent();
        this.applyCanvasHighlights();
      });

      svgGroup.appendChild(group);
    });

    // 日本語コメント: 再描画後も左パネルのハイライト状態を維持
    this.applyCanvasHighlights();
  }
}
