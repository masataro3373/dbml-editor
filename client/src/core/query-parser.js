/**
 * 高度SQLクエリパーサーモジュール (client/src/core/query-parser.js)
 * 
 * node-sql-parser をベースに、実務の現場で多用される
 * 「WITH句 (CTE)」「FROM句インラインビュー」「カンマ区切り暗黙JOIN」「Oracle構文 (+)」
 * 「UNION / UNION ALL」「SELECT/WHERE内の相関・非相関サブクエリ」「関数・CASE・OR条件」
 * に対応したAST解析を行い、ビジュアライザー用データモデルへ変換します。
 */
import * as nodeSqlParserModule from 'node-sql-parser';
import { t } from './i18n.js';

// Vite / CommonJS インターロップの安全な初期化
const ParserClass = nodeSqlParserModule.Parser || nodeSqlParserModule.default?.Parser || nodeSqlParserModule.default;
const parser = new ParserClass();

/**
 * column_ref.column や識別子オブジェクトから安全にカラム名文字列を抽出するヘルパー
 * { expr: { type: 'default', value: '...' } } 等のネスト構造にも対応します。
 * @param {*} col
 * @returns {string}
 */
function extractColumnName(col) {
  if (col === null || col === undefined) return '';
  if (typeof col === 'string' || typeof col === 'number') return String(col);
  if (typeof col === 'object') {
    if (col.expr && typeof col.expr === 'object') {
      return extractColumnName(col.expr);
    }
    if (col.value !== undefined) {
      return typeof col.value === 'object' ? extractColumnName(col.value) : String(col.value);
    }
    return exprToString(col);
  }
  return String(col);
}

/**
 * 式(Expression)オブジェクトから可読性のある文字列を抽出・整形する汎用ヘルパー関数
 * 関数引数・CASE式・サブクエリ・修飾付きアスタリスクも展開し、内部のカラム参照を保持します。
 * @param {Object|string|number} expr - AST式ノード
 * @param {number} [depth=0] - サブクエリ再帰展開の深さガード
 * @returns {string} 整形後の文字列表現
 */
export function exprToString(expr, depth = 0) {
  if (expr === null || expr === undefined) return '';
  if (typeof expr === 'string' || typeof expr === 'number' || typeof expr === 'boolean') {
    return String(expr);
  }
  if (typeof expr !== 'object') return String(expr);

  const typeLower = String(expr.type || '').toLowerCase();

  // 1. 列参照 (table.column または column)
  if (typeLower === 'column_ref') {
    const tablePrefix = expr.table ? `${expr.table}.` : '';
    const colName = extractColumnName(expr.column);
    return `${tablePrefix}${colName}`;
  }

  // 2. 文字列リテラル
  if (typeLower === 'single_quote_string' || typeLower === 'string') {
    return `'${expr.value}'`;
  }

  // 3. 数値・真偽値・NULLリテラル
  if (typeLower === 'number' || typeLower === 'numeric' || typeLower === 'int' || typeLower === 'bigint') {
    return String(expr.value);
  }
  if (typeLower === 'bool' || typeLower === 'boolean') {
    return String(expr.value).toUpperCase();
  }
  if (typeLower === 'null') {
    return 'NULL';
  }

  // 4. 二項演算式 (例: a.id = b.id, status = 'ACTIVE')
  if (typeLower === 'binary_expr') {
    const left = exprToString(expr.left, depth);
    const right = exprToString(expr.right, depth);
    const body = `${left} ${expr.operator} ${right}`;
    return expr.parentheses ? `(${body})` : body;
  }

  // 5. 単項演算式 (例: NOT ..., -value)
  if (typeLower === 'unary_expr') {
    return `${expr.operator} ${exprToString(expr.expr, depth)}`;
  }

  // 6. 式リスト (例: IN (1, 2, 3))
  if (typeLower === 'expr_list') {
    const values = Array.isArray(expr.value) ? expr.value.map(v => exprToString(v, depth)).join(', ') : exprToString(expr.value, depth);
    return `(${values})`;
  }

  // 7. アスタリスク (table.* または *)
  if (typeLower === 'star') {
    return expr.table ? `${expr.table}.*` : '*';
  }

  // 8. CASE 式 (WHEN / THEN / ELSE を展開)
  if (typeLower === 'case') {
    const branches = Array.isArray(expr.args) ? expr.args.map(arg => {
      if (arg.type === 'when') {
        return `WHEN ${exprToString(arg.cond, depth)} THEN ${exprToString(arg.result, depth)}`;
      }
      if (arg.type === 'else') {
        return `ELSE ${exprToString(arg.result, depth)}`;
      }
      return exprToString(arg, depth);
    }).join(' ') : '';
    const base = expr.expr ? ` ${exprToString(expr.expr, depth)}` : '';
    return `CASE${base} ${branches} END`.trim();
  }

  // 9. 集約関数 (aggr_func: COUNT(*), SUM(...), MAX(...) 等)
  if (typeLower === 'aggr_func') {
    const funcName = String(expr.name || 'FUNC').toUpperCase();
    const argExpr = expr.args?.expr ? exprToString(expr.args.expr, depth) : (expr.args ? exprToString(expr.args, depth) : '');
    const distinctStr = expr.args?.distinct ? 'DISTINCT ' : '';
    return `${funcName}(${distinctStr}${argExpr})`;
  }

  // 10. 通常関数呼び出し (例: TO_CHAR(...), NVL(...), TRIM(...))
  if (typeLower === 'function' || expr.name) {
    let nameStr = 'FUNC';
    if (typeof expr.name === 'string') nameStr = expr.name;
    else if (typeof expr.name === 'object') {
      if (Array.isArray(expr.name.name)) {
        nameStr = expr.name.name.map(n => n.value || n).join('.');
      } else {
        nameStr = exprToString(expr.name, depth);
      }
    }
    let argsStr = '';
    if (expr.args) {
      if (Array.isArray(expr.args.value)) {
        argsStr = expr.args.value.map(v => exprToString(v, depth)).join(', ');
      } else if (Array.isArray(expr.args)) {
        argsStr = expr.args.map(v => exprToString(v, depth)).join(', ');
      } else if (expr.args.expr) {
        argsStr = exprToString(expr.args.expr, depth);
      } else {
        argsStr = exprToString(expr.args, depth);
      }
    }
    return `${String(nameStr).toUpperCase()}(${argsStr})`;
  }

  // 11. サブクエリ (SELECT AST を (SELECT ...) として安全に展開)
  if (typeLower === 'select' || typeLower === 'subquery' || expr.ast) {
    if (depth >= 5) {
      return '(SELECT ...)';
    }
    const selAst = (expr.ast && expr.ast.type === 'select')
      ? expr.ast
      : (typeLower === 'select' ? expr : (expr.expr && expr.expr.type === 'select' ? expr.expr : null));
    if (!selAst || selAst.type !== 'select') {
      return '(SELECT ...)';
    }
    const parts = [];
    // SELECT 列
    if (selAst.columns === '*') {
      parts.push('SELECT *');
    } else if (Array.isArray(selAst.columns) && selAst.columns.length > 0) {
      const colStrs = selAst.columns.slice(0, 8).map(c => {
        if (!c || !c.expr) return '';
        const eStr = exprToString(c.expr, depth + 1);
        return c.as ? `${eStr} AS ${c.as}` : eStr;
      }).filter(Boolean);
      if (selAst.columns.length > 8) colStrs.push('...');
      parts.push(`SELECT ${colStrs.join(', ') || '*'}`);
    } else {
      parts.push('SELECT ...');
    }
    // FROM 句
    if (Array.isArray(selAst.from) && selAst.from.length > 0) {
      const fromParts = selAst.from.map((f, fIdx) => {
        if (!f) return '';
        const tblPart = f.table
          ? `${f.db ? f.db + '.' : ''}${f.table}${f.as ? ' ' + f.as : ''}`
          : (f.expr ? `${exprToString(f.expr, depth + 1)}${f.as ? ' ' + f.as : ''}` : '');
        if (f.join && fIdx > 0) {
          const onPart = f.on ? ` ON ${exprToString(f.on, depth + 1)}` : '';
          return `${String(f.join).toUpperCase()} ${tblPart}${onPart}`;
        }
        return tblPart;
      }).filter(Boolean);
      if (fromParts.length > 0) {
        parts.push(`FROM ${fromParts.join(' ')}`);
      }
    }
    // WHERE 句
    if (selAst.where) {
      parts.push(`WHERE ${exprToString(selAst.where, depth + 1)}`);
    }
    const fullStr = `(${parts.join(' ')})`;
    // 長大なサブクエリ文字列は可読性とメモリ安全のためトリミング
    return fullStr.length > 220 ? `${fullStr.slice(0, 216)}...)` : fullStr;
  }

  // 12. ラップされた式ノード ({ expr: ... }) や汎用値プロパティ
  if (!typeLower && expr.expr && typeof expr.expr === 'object') {
    return exprToString(expr.expr, depth);
  }
  if (expr.value !== undefined) {
    if (typeof expr.value === 'object') return exprToString(expr.value, depth);
    return String(expr.value);
  }

  // 13. その他のキーワードノード (CAST, INTERVAL等)
  if (typeLower) {
    const keyword = typeLower.replace(/_expr$/, '').replace(/_func$/, '');
    return `${keyword.toUpperCase()}(...)`;
  }

  return 'EXPR(...)';
}

// 日本語コメント: 無修飾カラム解決から除外する擬似列・予約定数セット
const PSEUDO_COLUMNS = new Set([
  'sysdate', 'systimestamp', 'current_date', 'current_timestamp', 'localtimestamp',
  'rownum', 'rowid', 'level', 'user', 'uid', 'dual', 'null', 'true', 'false',
  'nextval', 'currval'
]);

/**
 * 式ASTからすべての column_ref ({ table, column }) を再帰抽出します（サブクエリ境界では停止）。
 * @param {Object} expr
 * @param {Array<{table: string, column: string}>} outRefs
 */
function extractColumnRefsFromExpr(expr, outRefs = []) {
  if (!expr || typeof expr !== 'object') return outRefs;
  if (Array.isArray(expr)) {
    expr.forEach(item => extractColumnRefsFromExpr(item, outRefs));
    return outRefs;
  }

  const typeLower = String(expr.type || '').toLowerCase();
  // サブクエリ内部は別スコープで解析するため、ここでは踏み込まない
  if (typeLower === 'select' || expr.ast) {
    return outRefs;
  }

  if (typeLower === 'column_ref') {
    const colName = extractColumnName(expr.column);
    outRefs.push({
      table: expr.table ? String(expr.table) : '',
      column: colName
    });
    return outRefs;
  }

  for (const key of Object.keys(expr)) {
    if (key === 'loc' || key === 'parentheses') continue;
    const val = expr[key];
    if (val && typeof val === 'object') {
      extractColumnRefsFromExpr(val, outRefs);
    }
  }
  return outRefs;
}

/**
 * 式ASTから内部に埋め込まれたサブクエリ (select AST) を再帰抽出します。
 * CASE式の WHEN(cond) / THEN・ELSE(result) に応じたコンテキスト種別も判定します。
 * @param {Object} expr
 * @param {Array<{ast: Object, subType: string, contextLabel: string, columnAlias: string}>} outSubqueries
 * @param {Object|string} parentContext
 */
function extractSubqueriesFromExpr(expr, outSubqueries = [], parentContext = '') {
  if (!expr || typeof expr !== 'object') return outSubqueries;

  // 日本語コメント: 文字列指定とオブジェクト指定の両方を統一コンテキストへ正規化
  const baseCtx = typeof parentContext === 'string'
    ? { subType: parentContext || 'WHERE', contextLabel: parentContext || '', columnAlias: '' }
    : {
        subType: parentContext?.subType || 'WHERE',
        contextLabel: parentContext?.contextLabel || '',
        columnAlias: parentContext?.columnAlias || ''
      };

  if (Array.isArray(expr)) {
    expr.forEach(item => extractSubqueriesFromExpr(item, outSubqueries, baseCtx));
    return outSubqueries;
  }

  if (expr.ast && expr.ast.type === 'select') {
    outSubqueries.push({
      ast: expr.ast,
      subType: baseCtx.subType,
      contextLabel: baseCtx.contextLabel,
      columnAlias: baseCtx.columnAlias
    });
    return outSubqueries;
  }
  if (expr.type === 'select') {
    outSubqueries.push({
      ast: expr,
      subType: baseCtx.subType,
      contextLabel: baseCtx.contextLabel,
      columnAlias: baseCtx.columnAlias
    });
    return outSubqueries;
  }

  // 日本語コメント: CASE 式は WHEN 条件側 (CASE_WHEN) と THEN/ELSE 結果側 (CASE_THEN) を区別して走査
  const typeLower = String(expr.type || '').toLowerCase();
  if (typeLower === 'case') {
    if (expr.expr && typeof expr.expr === 'object') {
      extractSubqueriesFromExpr(expr.expr, outSubqueries, baseCtx);
    }
    if (Array.isArray(expr.args)) {
      expr.args.forEach(arg => {
        if (!arg || typeof arg !== 'object') return;
        const argType = String(arg.type || '').toLowerCase();
        if (argType === 'when') {
          if (arg.cond && typeof arg.cond === 'object') {
            extractSubqueriesFromExpr(arg.cond, outSubqueries, {
              ...baseCtx,
              subType: 'CASE_WHEN',
              contextLabel: baseCtx.columnAlias || baseCtx.contextLabel || 'WHEN'
            });
          }
          if (arg.result && typeof arg.result === 'object') {
            extractSubqueriesFromExpr(arg.result, outSubqueries, {
              ...baseCtx,
              subType: 'CASE_THEN',
              contextLabel: baseCtx.columnAlias || baseCtx.contextLabel || 'THEN'
            });
          }
        } else if (argType === 'else') {
          if (arg.result && typeof arg.result === 'object') {
            extractSubqueriesFromExpr(arg.result, outSubqueries, {
              ...baseCtx,
              subType: 'CASE_THEN',
              contextLabel: baseCtx.columnAlias || baseCtx.contextLabel || 'ELSE'
            });
          }
        } else {
          extractSubqueriesFromExpr(arg, outSubqueries, baseCtx);
        }
      });
    }
    return outSubqueries;
  }

  let nextCtx = baseCtx;
  if (typeLower === 'binary_expr' && expr.operator) {
    nextCtx = { ...baseCtx, contextLabel: String(expr.operator).toUpperCase() };
  } else if (typeLower === 'unary_expr' && expr.operator) {
    nextCtx = { ...baseCtx, contextLabel: String(expr.operator).toUpperCase() };
  } else if (typeLower === 'function' && expr.name) {
    nextCtx = { ...baseCtx, contextLabel: exprToString(expr.name).toUpperCase() };
  }

  for (const key of Object.keys(expr)) {
    if (key === 'loc') continue;
    const val = expr[key];
    if (val && typeof val === 'object') {
      extractSubqueriesFromExpr(val, outSubqueries, nextCtx);
    }
  }
  return outSubqueries;
}

/**
 * SQL文字列から Oracle 外部結合演算子 (+) の付いたテーブル.カラムペアを事前抽出します。
 * @param {string} sqlString
 * @returns {Set<string>} "tableAlias.colName" (小文字) の集合
 */
function collectOracleOuterMarkers(sqlString) {
  const markers = new Set();
  if (!sqlString) return markers;
  const regex = /([a-zA-Z0-9_$]+)\.([a-zA-Z0-9_$]+)\s*\(\+\)/g;
  let m;
  while ((m = regex.exec(sqlString)) !== null) {
    markers.add(`${m[1].toLowerCase()}.${m[2].toLowerCase()}`);
  }
  return markers;
}

/**
 * WHERE句のASTを再帰的に走査し、
 * ① 2つのテーブル間を等号結合している条件（暗黙JOIN）
 * ② 単一テーブルの絞り込み条件（WHEREフィルター）
 * を分離・抽出します（AND / OR の両方に対応）。
 * 
 * @param {Object} whereAst - WHERE句のASTノード
 * @param {Array} resultWhereConditions - 通常のWHERE条件の格納先
 * @param {Array} resultImplicitJoins - 暗黙JOIN（テーブル間結合）の格納先
 * @param {Map<string, Object>} activeTablesMap - 現在スコープのテーブルエイリアスマップ
 * @param {Map<string, Object>} combinedScopeMap - 現在＋親スコープのテーブルエイリアスマップ
 * @param {Set<string>} oracleOuterMarkers - Oracle (+) マーカー集合
 * @param {boolean} isInsideOr - OR 句の配下かどうか
 * @param {string} scopeId - 所属スコープID
 * @param {*} schemaData - DBMLスキーマデータ
 */
function extractWhereAndImplicitJoins(
  whereAst,
  resultWhereConditions,
  resultImplicitJoins,
  activeTablesMap,
  combinedScopeMap,
  oracleOuterMarkers = new Set(),
  isInsideOr = false,
  scopeId = 'main',
  schemaData = null
) {
  if (!whereAst) return;

  // AND / OR 条件で結ばれている場合は左右を個別に再帰分解
  if (whereAst.type === 'binary_expr' && ['AND', 'OR'].includes(String(whereAst.operator || '').toUpperCase())) {
    const opUpper = String(whereAst.operator).toUpperCase();
    const childInsideOr = isInsideOr || opUpper === 'OR';
    extractWhereAndImplicitJoins(whereAst.left, resultWhereConditions, resultImplicitJoins, activeTablesMap, combinedScopeMap, oracleOuterMarkers, childInsideOr, scopeId, schemaData);
    extractWhereAndImplicitJoins(whereAst.right, resultWhereConditions, resultImplicitJoins, activeTablesMap, combinedScopeMap, oracleOuterMarkers, childInsideOr, scopeId, schemaData);
    return;
  }

  let condStr = exprToString(whereAst);

  // OR 配下でない二項等号演算 (tableA.col = tableB.col) かどうかを判定
  if (!isInsideOr && whereAst.type === 'binary_expr' && whereAst.operator === '=') {
    const left = whereAst.left;
    const right = whereAst.right;

    // 左右両方が column_ref であり、異なるテーブルエイリアスを持つかチェック
    if (left && right && left.type === 'column_ref' && right.type === 'column_ref') {
      const leftTable = left.table || '';
      const rightTable = right.table || '';
      const leftCol = extractColumnName(left.column);
      const rightCol = extractColumnName(right.column);

      if (leftTable && rightTable && leftTable.toLowerCase() !== rightTable.toLowerCase()) {
        const leftNode = combinedScopeMap.get(leftTable.toLowerCase());
        const rightNode = combinedScopeMap.get(rightTable.toLowerCase());

        // 両テーブルがFROM句に存在する有効なエイリアスの場合、暗黙JOINとして登録
        if (leftNode && rightNode) {
          const leftMarkerKey = `${leftTable.toLowerCase()}.${leftCol.toLowerCase()}`;
          const rightMarkerKey = `${rightTable.toLowerCase()}.${rightCol.toLowerCase()}`;
          const hasLeftPlus = oracleOuterMarkers.has(leftMarkerKey) || condStr.includes(`${leftTable}.${leftCol}(+)`);
          const hasRightPlus = oracleOuterMarkers.has(rightMarkerKey) || condStr.includes(`${rightTable}.${rightCol}(+)`);

          let joinType = 'IMPLICIT JOIN';
          let isOracleOuter = false;
          if (hasLeftPlus || hasRightPlus) {
            isOracleOuter = true;
            if (hasRightPlus && !hasLeftPlus) {
              joinType = 'LEFT OUTER JOIN (+)';
            } else if (hasLeftPlus && !hasRightPlus) {
              joinType = 'RIGHT OUTER JOIN (+)';
            } else {
              joinType = 'OUTER JOIN (+)';
            }
            // condStr 側に (+) が抜けていれば復元
            const leftDisp = hasLeftPlus && !condStr.includes(`${leftTable}.${leftCol}(+)`)
              ? `${leftTable}.${leftCol}(+)`
              : `${leftTable}.${leftCol}`;
            const rightDisp = hasRightPlus && !condStr.includes(`${rightTable}.${rightCol}(+)`)
              ? `${rightTable}.${rightCol}(+)`
              : `${rightTable}.${rightCol}`;
            condStr = `${leftDisp} = ${rightDisp}`;
          }

          // 日本語コメント: AST由来のID・構造化参照リストを付与
          resultImplicitJoins.push({
            leftTableId: leftNode.id,
            leftTableAlias: leftTable,
            leftColumn: leftCol,
            rightTableId: rightNode.id,
            rightTableAlias: rightTable,
            rightColumn: rightCol,
            scopeId,
            joinType,
            condition: condStr,
            isImplicit: true,
            isOracleOuter,
            referencedColumns: [
              { tableId: leftNode.id, tableAlias: leftNode.alias, columnName: leftCol },
              { tableId: rightNode.id, tableAlias: rightNode.alias, columnName: rightCol }
            ]
          });
          return;
        }
      }
    }
  }

  // 日本語コメント: 暗黙JOINに該当しない場合は、ASTから解決済みの参照カラム一覧を抽出してWHERE条件として登録
  const referencedColumns = extractResolvedColumnRefs(
    whereAst,
    activeTablesMap,
    combinedScopeMap,
    schemaData
  );
  const resolvedTarget = referencedColumns.find(r => r.tableId);
  const rawRefs = extractColumnRefsFromExpr(whereAst, []);
  const fallbackRef = rawRefs.find(r => r.table);

  const targetTableId = resolvedTarget ? resolvedTarget.tableId : '';
  const targetAlias = resolvedTarget
    ? resolvedTarget.tableAlias
    : (fallbackRef ? fallbackRef.table : 'GLOBAL');

  resultWhereConditions.push({
    targetTableId,
    targetAlias: targetAlias || 'GLOBAL',
    scopeId,
    condition: condStr,
    referencedColumns,
    _ast: whereAst
  });
}

/**
 * 様々なデータ構造 (Map, Array, Object) から全テーブル定義をフラットに抽出するヘルパー関数
 * @param {*} schemaData 
 * @returns {Array<Object>}
 */
export function getAllTablesFromSchemaData(schemaData) {
  const tables = [];
  if (!schemaData) return tables;

  if (schemaData instanceof Map) {
    for (const [key, val] of schemaData.entries()) {
      const schemaName = (val && val.name) || String(key || '');
      if (val && val.model && Array.isArray(val.model.tables)) {
        val.model.tables.forEach(t => tables.push({ ...t, _schemaName: t._schemaName || t.schemaName || schemaName }));
      } else if (val && Array.isArray(val.tables)) {
        val.tables.forEach(t => tables.push({ ...t, _schemaName: t._schemaName || t.schemaName || schemaName }));
      }
    }
  } else if (Array.isArray(schemaData)) {
    for (const item of schemaData) {
      if (item && item.model && Array.isArray(item.model.tables)) {
        const sName = item.name || '';
        item.model.tables.forEach(t => tables.push({ ...t, _schemaName: t._schemaName || t.schemaName || sName }));
      } else if (item && Array.isArray(item.tables)) {
        const sName = item.name || '';
        item.tables.forEach(t => tables.push({ ...t, _schemaName: t._schemaName || t.schemaName || sName }));
      } else if (item && item.name && (item.fields || item.columns)) {
        tables.push(item);
      }
    }
  } else if (typeof schemaData === 'object') {
    if (Array.isArray(schemaData.tables)) {
      const sName = schemaData.name || '';
      schemaData.tables.forEach(t => tables.push({ ...t, _schemaName: t._schemaName || t.schemaName || sName }));
    }
  }
  return tables;
}

/**
 * 明示的スキーマ名またはデフォルトスキーマを優先してDBMLテーブル定義を解決します。
 * @param {string} tableName - テーブル名
 * @param {string|null} explicitSchema - SQL上で指定されたスキーマ名
 * @param {*} schemaData - DBMLスキーマデータ
 * @param {string|null} defaultSchema - デフォルトスキーマ名
 * @returns {Object|null} マッチしたテーブル定義
 */
function resolveSchemaTable(tableName, explicitSchema, schemaData, defaultSchema) {
  if (!tableName || !schemaData) return null;
  const allTables = getAllTablesFromSchemaData(schemaData);
  const targetLower = tableName.toLowerCase();
  const candidates = allTables.filter(t => (t.name || '').toLowerCase() === targetLower);
  if (candidates.length === 0) return null;

  const preferredSchema = (explicitSchema || defaultSchema || '').trim().toLowerCase();
  if (preferredSchema) {
    const exact = candidates.find(t => {
      const sName = String(t._schemaName || t.schemaName || (t.schema && t.schema.name) || '').trim().toLowerCase();
      return sName === preferredSchema;
    });
    if (exact) return exact;
  }
  return candidates[0];
}

/**
 * DBMLスキーマ定義を参照し、テーブル無修飾のカラム名から所属テーブルノードを逆引きします。
 * @param {string} columnName - カラム名
 * @param {Array<Object>} queryTables - クエリ内で使用されているテーブルノード一覧
 * @param {Array|Map|Object} dbmlSchemas - DBMLプロジェクトの全スキーマデータ
 * @returns {Object|null} 発見されたテーブルノード（見つからない場合は null）
 */
function resolveTableNodeForColumn(columnName, queryTables, dbmlSchemas) {
  if (!columnName || !queryTables || queryTables.length === 0) return null;

  const targetColLower = columnName.toLowerCase();
  const allTables = dbmlSchemas ? getAllTablesFromSchemaData(dbmlSchemas) : [];

  for (const qTable of queryTables) {
    if (qTable.columns && Array.isArray(qTable.columns)) {
      const foundInVirtual = qTable.columns.find(c =>
        (c.alias || c.name || '').toLowerCase() === targetColLower
      );
      if (foundInVirtual) return qTable;
    }

    if (allTables.length > 0 && qTable.name) {
      const tableDef = allTables.find(t => (t.name || '').toLowerCase() === qTable.name.toLowerCase());
      const fields = tableDef ? (tableDef.fields || tableDef.columns || []) : [];
      const foundField = fields.find(f => (f.name || '').toLowerCase() === targetColLower);
      if (foundField) return qTable;
    }
  }

  return null;
}

/**
 * DBMLスキーマ定義を参照し、テーブル無修飾のカラム名から所属テーブルを逆引きします。
 * @param {string} columnName - カラム名
 * @param {Array<Object>} queryTables - クエリ内で使用されているテーブルノード一覧
 * @param {Array|Map|Object} dbmlSchemas - DBMLプロジェクトの全スキーマデータ
 * @returns {string|null} 発見されたテーブルエイリアス（見つからない場合は null）
 */
function resolveTableForColumn(columnName, queryTables, dbmlSchemas) {
  const node = resolveTableNodeForColumn(columnName, queryTables, dbmlSchemas);
  return node ? node.alias : null;
}

/**
 * 日本語コメント: 無修飾カラムの帰属テーブルノードを解決します。
 * 擬似列・ORDER BYの出力エイリアスを除外し、DBML逆引きまたは単一テーブルスコープの場合のみ帰属させます。
 * @param {string} columnName
 * @param {Map<string, Object>} activeTablesMap
 * @param {Map<string, Object>} combinedScopeMap
 * @param {*} schemaData
 * @param {Set<string>|null} selectOutputAliases
 * @param {boolean} isOrderBy
 * @returns {Object|null}
 */
function resolveUnqualifiedColumnRef(
  columnName,
  activeTablesMap,
  combinedScopeMap,
  schemaData,
  selectOutputAliases = null,
  isOrderBy = false
) {
  if (!columnName || columnName === '*') return null;
  const colLower = columnName.toLowerCase();
  if (PSEUDO_COLUMNS.has(colLower)) return null;
  if (isOrderBy && selectOutputAliases && selectOutputAliases.has(colLower)) return null;

  const activeList = activeTablesMap ? Array.from(activeTablesMap.values()) : [];
  let matched = resolveTableNodeForColumn(columnName, activeList, schemaData);
  if (!matched && combinedScopeMap && combinedScopeMap.size > activeList.length) {
    matched = resolveTableNodeForColumn(columnName, Array.from(combinedScopeMap.values()), schemaData);
  }
  if (matched) return matched;

  // スコープ内のテーブルが1つだけの場合のみそのテーブルに帰属させる
  if (activeTablesMap && activeTablesMap.size === 1) {
    return activeList[0];
  }
  return null;
}

/**
 * 日本語コメント: 式ASTから抽出した全カラム参照をテーブルID付き構造化リストに解決します。
 * @param {Object} expr
 * @param {Map<string, Object>} activeTablesMap
 * @param {Map<string, Object>} combinedScopeMap
 * @param {*} schemaData
 * @param {Object} [options]
 * @returns {Array<{tableId: string, tableAlias: string, columnName: string}>}
 */
function extractResolvedColumnRefs(expr, activeTablesMap, combinedScopeMap, schemaData, options = {}) {
  const { selectOutputAliases = null, isOrderBy = false } = options;
  const rawRefs = extractColumnRefsFromExpr(expr, []);
  const resolved = [];

  for (const ref of rawRefs) {
    const colName = ref.column;
    if (!colName || colName === '*') continue;

    if (ref.table) {
      const tKey = ref.table.toLowerCase();
      const tNode = (activeTablesMap && activeTablesMap.get(tKey)) || (combinedScopeMap && combinedScopeMap.get(tKey)) || null;
      resolved.push({
        tableId: tNode ? tNode.id : '',
        tableAlias: tNode ? tNode.alias : ref.table,
        columnName: colName
      });
    } else {
      const tNode = resolveUnqualifiedColumnRef(
        colName,
        activeTablesMap,
        combinedScopeMap,
        schemaData,
        selectOutputAliases,
        isOrderBy
      );
      if (tNode) {
        resolved.push({
          tableId: tNode.id,
          tableAlias: tNode.alias,
          columnName: colName
        });
      }
    }
  }

  return resolved;
}

/**
 * 日本語コメント: 参照カラム配列 ({ tableId, tableAlias, columnName }) を重複排除します。
 * @param {Array<{tableId: string, tableAlias: string, columnName: string}>} refs
 * @returns {Array<{tableId: string, tableAlias: string, columnName: string}>}
 */
function deduplicateColumnRefs(refs = []) {
  const seen = new Set();
  const out = [];
  for (const r of refs) {
    if (!r || !r.columnName) continue;
    const tKey = r.tableId || String(r.tableAlias || '').toLowerCase();
    const key = `${tKey}::${String(r.columnName).toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

/**
 * 日本語コメント: 式ASTから最初に見つかる CASE 式ノードを探索します（サブクエリ境界では停止）。
 * @param {Object} expr
 * @returns {Object|null}
 */
function findCaseAst(expr) {
  if (!expr || typeof expr !== 'object') return null;
  if (Array.isArray(expr)) {
    for (const item of expr) {
      const found = findCaseAst(item);
      if (found) return found;
    }
    return null;
  }
  const typeLower = String(expr.type || '').toLowerCase();
  if (typeLower === 'select' || expr.ast) return null;
  if (typeLower === 'case') return expr;

  for (const key of Object.keys(expr)) {
    if (key === 'loc' || key === 'parentheses') continue;
    const val = expr[key];
    if (val && typeof val === 'object') {
      const found = findCaseAst(val);
      if (found) return found;
    }
  }
  return null;
}

/**
 * 日本語コメント: CASE式ASTから分岐構造（検索CASE・単純CASE・ネストCASE・内包サブクエリ・参照カラム）を再帰抽出します。
 * @param {Object} caseAst - type === 'case' のASTノード
 * @param {Map<string, Object>} activeTablesMap - 現在スコープのテーブルマップ
 * @param {Map<string, Object>} combinedScopeMap - 現在＋親スコープのテーブルマップ
 * @param {*} schemaData - DBMLスキーマデータ
 * @param {Map<Object, string>|null} [subqueryScopeIdMap=null] - サブクエリAST -> scopeId (sub_x) 対応表
 * @returns {Object|null} caseInfo
 */
export function extractCaseStructure(caseAst, activeTablesMap, combinedScopeMap, schemaData, subqueryScopeIdMap = null) {
  if (!caseAst || String(caseAst.type || '').toLowerCase() !== 'case') {
    return null;
  }

  // 単純 CASE (CASE col WHEN ...) の判定対象式を抽出
  const subjectText = caseAst.expr ? exprToString(caseAst.expr) : null;
  const subjectRefs = caseAst.expr
    ? extractResolvedColumnRefs(caseAst.expr, activeTablesMap, combinedScopeMap, schemaData)
    : [];

  const collectScopeIdsInExpr = (node) => {
    if (!node || typeof node !== 'object' || !subqueryScopeIdMap) return [];
    const foundSubs = extractSubqueriesFromExpr(node, [], {});
    const ids = [];
    const seen = new Set();
    foundSubs.forEach(sq => {
      const sId = subqueryScopeIdMap.get(sq.ast);
      if (sId && !seen.has(sId)) {
        seen.add(sId);
        ids.push(sId);
      }
    });
    return ids;
  };

  let branchCount = 0;
  let maxDepth = 1;
  const branches = [];
  const allRefs = [...subjectRefs];
  const allScopeIds = new Set(collectScopeIdsInExpr(caseAst.expr));

  if (Array.isArray(caseAst.args)) {
    caseAst.args.forEach(arg => {
      if (!arg || typeof arg !== 'object') return;
      const argType = String(arg.type || '').toLowerCase();

      if (argType === 'when') {
        branchCount++;
        const condText = exprToString(arg.cond);
        const resultText = exprToString(arg.result);
        const condRefs = deduplicateColumnRefs(
          extractResolvedColumnRefs(arg.cond, activeTablesMap, combinedScopeMap, schemaData)
        );
        const nestedCaseAst = findCaseAst(arg.result);
        const nestedCase = nestedCaseAst
          ? extractCaseStructure(nestedCaseAst, activeTablesMap, combinedScopeMap, schemaData, subqueryScopeIdMap)
          : null;
        if (nestedCase) {
          maxDepth = Math.max(maxDepth, 1 + nestedCase.maxDepth);
        }
        const directResultRefs = extractResolvedColumnRefs(arg.result, activeTablesMap, combinedScopeMap, schemaData);
        const resultRefs = deduplicateColumnRefs([
          ...directResultRefs,
          ...(nestedCase ? nestedCase.referencedColumns : [])
        ]);

        const branchScopeSet = new Set([
          ...collectScopeIdsInExpr(arg.cond),
          ...collectScopeIdsInExpr(arg.result),
          ...(nestedCase ? nestedCase.subqueryScopeIds : [])
        ]);
        const branchScopeIds = Array.from(branchScopeSet);

        condRefs.forEach(r => allRefs.push(r));
        resultRefs.forEach(r => allRefs.push(r));
        branchScopeIds.forEach(id => allScopeIds.add(id));

        branches.push({
          type: 'WHEN',
          condText,
          resultText,
          nestedCase,
          condRefs,
          resultRefs,
          subqueryScopeIds: branchScopeIds
        });
      } else if (argType === 'else') {
        const resultText = exprToString(arg.result);
        const nestedCaseAst = findCaseAst(arg.result);
        const nestedCase = nestedCaseAst
          ? extractCaseStructure(nestedCaseAst, activeTablesMap, combinedScopeMap, schemaData, subqueryScopeIdMap)
          : null;
        if (nestedCase) {
          maxDepth = Math.max(maxDepth, 1 + nestedCase.maxDepth);
        }
        const directResultRefs = extractResolvedColumnRefs(arg.result, activeTablesMap, combinedScopeMap, schemaData);
        const resultRefs = deduplicateColumnRefs([
          ...directResultRefs,
          ...(nestedCase ? nestedCase.referencedColumns : [])
        ]);

        const branchScopeSet = new Set([
          ...collectScopeIdsInExpr(arg.result),
          ...(nestedCase ? nestedCase.subqueryScopeIds : [])
        ]);
        const branchScopeIds = Array.from(branchScopeSet);

        resultRefs.forEach(r => allRefs.push(r));
        branchScopeIds.forEach(id => allScopeIds.add(id));

        branches.push({
          type: 'ELSE',
          condText: null,
          resultText,
          nestedCase,
          condRefs: [],
          resultRefs,
          subqueryScopeIds: branchScopeIds
        });
      }
    });
  }

  return {
    branchCount,
    maxDepth,
    subjectText,
    branches,
    referencedColumns: deduplicateColumnRefs(allRefs),
    subqueryScopeIds: Array.from(allScopeIds)
  };
}

/**
 * 集合演算 (_next: UNION / UNION ALL / INTERSECT / MINUS 等) を含む SELECT チェーンを再帰解析します。
 * @param {Object} rootSelectAst
 * @param {Object} context
 * @param {string} scopePrefix
 * @param {Map<string, Object>} [outerTablesMap] - 親スコープのテーブルマップ（相関サブクエリ検知用）
 * @returns {Object} { tables, joins, selectColumns, whereConditions }
 */
function parseSelectChain(rootSelectAst, context, scopePrefix = 'main', outerTablesMap = null, containerScopeId = scopePrefix) {
  const combined = {
    tables: [],
    joins: [],
    selectColumns: [],
    whereConditions: [],
    selectRefs: [],
    otherUsedRefs: []
  };

  let curr = rootSelectAst;
  let branchIdx = 0;

  while (curr && curr.type === 'select') {
    const branchScope = branchIdx === 0 ? scopePrefix : `${scopePrefix}_u${branchIdx}`;
    // 日本語コメント: UNION ブランチでもノードIDの一意性を保ちつつ、所属コンテナスコープID (containerScopeId) を引き継ぐ
    const branchResult = parseSelectAst(curr, context, branchScope, outerTablesMap, containerScopeId);

    branchResult.tables.forEach(t => {
      if (!combined.tables.some(existing => existing.id === t.id)) {
        combined.tables.push(t);
      }
    });
    branchResult.joins.forEach(j => combined.joins.push(j));
    branchResult.whereConditions.forEach(w => combined.whereConditions.push(w));

    // SELECT 列は先頭ブランチを主軸としつつ、全ブランチのカラム使用フラグ用にマージ
    branchResult.selectColumns.forEach(c => combined.selectColumns.push(c));
    branchResult.selectRefs.forEach(r => combined.selectRefs.push(r));
    branchResult.otherUsedRefs.forEach(r => combined.otherUsedRefs.push(r));

    curr = curr._next || null;
    branchIdx++;
  }

  return combined;
}

/**
 * 単一の SELECT 文 AST（メインクエリ、CTE内部クエリ、サブクエリ共通）を再帰解析します。
 * @param {Object} selectAst - 解析対象の SELECT AST
 * @param {Object} context - 共有コンテキスト
 * @param {string} scopePrefix - スコープ識別子
 * @param {Map<string, Object>} [outerTablesMap] - 親スコープのテーブルマップ（相関サブクエリ用）
 * @returns {Object} { tables, joins, selectColumns, whereConditions, selectRefs, otherUsedRefs }
 */
function parseSelectAst(selectAst, context, scopePrefix = 'main', outerTablesMap = null, containerScopeId = scopePrefix) {
  const result = {
    tables: [],
    joins: [],
    selectColumns: [],
    whereConditions: [],
    selectRefs: [],
    otherUsedRefs: []
  };

  if (!selectAst || selectAst.type !== 'select') {
    return result;
  }

  const activeTablesMap = new Map();

  // 1. FROM 句および JOIN 句の走査
  if (selectAst.from && Array.isArray(selectAst.from)) {
    selectAst.from.forEach((fromItem, idx) => {
      // A. インラインビュー / 派生テーブル (FROM (SELECT ...) sub)
      if (fromItem.expr && (fromItem.expr.ast || fromItem.expr.type === 'select')) {
        const innerSelect = fromItem.expr.ast || fromItem.expr;
        const subAlias = fromItem.as || `sub_${idx + 1}`;
        const subId = `${scopePrefix}_sub_${subAlias}`;
        // 日本語コメント: インラインビュー用の一意なサブクエリスコープIDを発行し階層登録
        context.subquerySeq = (context.subquerySeq || 0) + 1;
        const subScopeId = `sub_${context.subquerySeq}`;
        if (Array.isArray(context.scopes)) {
          context.scopes.push({
            id: subScopeId,
            type: 'subquery',
            subType: 'FROM',
            title: subAlias,
            contextLabel: subAlias,
            parentScopeId: containerScopeId
          });
        }

        // インラインビュー内側のクエリ（UNION含む）を新サブクエリスコープ内で再帰解析
        const innerResult = parseSelectChain(innerSelect, context, subId, outerTablesMap, subScopeId);

        // インラインビューの仮想ノード（出力ポートカード）を生成し、同スコープ内の右端に所属させる
        const virtualColumns = innerResult.selectColumns.map(col => ({
          name: col.alias || col.columnName,
          alias: col.alias || col.columnName,
          expr: col.fullExpr,
          isKey: false,
          isOutput: true
        }));

        const subNode = {
          id: subId,
          scopeId: subScopeId,
          subqueryScopeId: subScopeId,
          type: 'subquery',
          schema: null,
          name: `(SubQuery: ${subAlias})`,
          alias: subAlias,
          label: subAlias,
          columns: virtualColumns,
          innerAst: innerSelect,
          sourceTableIds: innerResult.tables.map(t => t.id)
        };

        result.tables.push(subNode);
        activeTablesMap.set(subAlias.toLowerCase(), subNode);

        // 内側で生成されたテーブル・結合・WHERE条件・参照リストもマージ
        innerResult.tables.forEach(t => result.tables.push(t));
        innerResult.joins.forEach(j => result.joins.push(j));
        innerResult.whereConditions.forEach(w => result.whereConditions.push(w));
        innerResult.selectRefs.forEach(r => result.selectRefs.push(r));
        innerResult.otherUsedRefs.forEach(r => result.otherUsedRefs.push(r));

        // インラインビュー内の各テーブルから出力ポートカード(subNode)へのデータ供給パイプライン線を生成
        innerResult.tables.forEach(srcTable => {
          result.joins.push({
            id: `flow_${srcTable.id}_to_${subId}`,
            scopeId: subScopeId,
            subqueryScopeId: subScopeId,
            leftTableId: srcTable.id,
            leftTableAlias: srcTable.alias,
            leftColumn: '',
            rightTableId: subId,
            rightTableAlias: subAlias,
            rightColumn: '',
            joinType: 'SUBQUERY_SOURCE',
            condition: t('queryVis.condDataExtract'),
            isPipeline: true,
            referencedColumns: []
          });
        });
      }
      // B. 通常の実テーブル参照 (または既存CTEの参照)
      else if (fromItem.table) {
        const schema = fromItem.db || null;
        const tableName = fromItem.table;
        const alias = fromItem.as || tableName;
        const tableId = `${scopePrefix}_${alias}`;

        // 既存のCTE定義を参照しているか確認
        const isCteRef = context.cteMap.has(tableName.toLowerCase());
        const cteDef = isCteRef ? context.cteMap.get(tableName.toLowerCase()) : null;

        let tableLabel = alias;
        let logicalName = '';
        let hasSchemaDef = false;
        let tableFields = [];

        if (cteDef) {
          tableLabel = `${alias} [CTE]`;
          tableFields = (cteDef.columns || []).map(c => ({ ...c }));
        } else if (context.schemaData) {
          const matched = resolveSchemaTable(tableName, schema, context.schemaData, context.defaultSchema);
          if (matched) {
            hasSchemaDef = true;
            logicalName = (matched.logicalName || matched.note || matched.headerComment || '').trim();
            const note = logicalName ? ` (${logicalName})` : '';
            tableLabel = `${alias}${note}`;

            // 日本語コメント: DBML テーブルの indexes / pk からインデックス対象カラム集合を構築
            const indexedColSet = new Set();
            const rawIndexes = matched.indexes || matched.indices || [];
            rawIndexes.forEach(idx => {
              const cols = idx.columns || idx.fields || [];
              cols.forEach(c => {
                const cName = typeof c === 'object' && c !== null ? (c.value || c.name || '') : String(c);
                if (cName) indexedColSet.add(cName.toLowerCase());
              });
            });

            const fields = matched.fields || matched.columns || [];
            tableFields = fields.map(f => {
              const fName = f.name || f;
              const isPk = Boolean(f.pk || f.isPk || f.isPrimaryKey);
              const isIndexed = isPk || Boolean(f.unique || f.indexed || f.isIndex) || indexedColSet.has(String(fName).toLowerCase());
              return {
                name: fName,
                alias: fName,
                type: typeof f.type === 'object' ? (f.type.type_name || '') : (f.type || ''),
                note: f.note || '',
                logicalName: (f.logicalName || f.note || '').trim(),
                isPk,
                isIndexed
              };
            });
          }
        }

        const tableNode = {
          id: tableId,
          scopeId: containerScopeId,
          type: isCteRef ? 'cte_ref' : 'table',
          schema: schema,
          name: tableName,
          alias: alias,
          label: tableLabel,
          logicalName,
          hasSchemaDef,
          columns: tableFields,
          innerAst: null,
          sourceTableIds: []
        };

        result.tables.push(tableNode);
        activeTablesMap.set(alias.toLowerCase(), tableNode);

        // 日本語コメント: CTE参照の場合は、元のCTEスコープコンテナからのフロー線 (CTE_FLOW) を引く
        // 再帰CTEによる自己参照（同一CTEスコープ内の参照）は循環防止のため CTE_FLOW を生成しない
        if (isCteRef && cteDef) {
          const isSelfRecursive = containerScopeId === cteDef.id
            || scopePrefix === cteDef.id
            || scopePrefix.startsWith(`${cteDef.id}_`);
          if (!isSelfRecursive) {
            if (cteDef.scopeObj && Array.isArray(cteDef.scopeObj.targetRefIds)) {
              cteDef.scopeObj.targetRefIds.push(tableId);
            }
            result.joins.push({
              id: `flow_${cteDef.id}_to_${tableId}`,
              scopeId: containerScopeId,
              sourceScopeId: cteDef.id,
              leftTableId: cteDef.id,
              leftTableAlias: cteDef.name,
              leftColumn: '',
              rightTableId: tableId,
              rightTableAlias: alias,
              rightColumn: '',
              joinType: 'CTE_FLOW',
              condition: t('queryVis.condCteRef'),
              isPipeline: true,
              referencedColumns: []
            });
          }
        }
      }

      // 明示的 JOIN (INNER JOIN, LEFT JOIN 等) の解析
      if (fromItem.join && idx > 0) {
        const joinType = (fromItem.join || 'INNER JOIN').toUpperCase();
        const onCond = fromItem.on ? exprToString(fromItem.on) : '';
        const currentAlias = fromItem.as || fromItem.table || (fromItem.expr && fromItem.expr.as);

        let leftAlias = '';
        let leftCol = '';
        let rightAlias = currentAlias || '';
        let rightCol = '';

        // 1. AST 内の column_ref から関数ラップを含めて左右の結合カラムを抽出
        if (fromItem.on) {
          const onRefs = extractColumnRefsFromExpr(fromItem.on, []);
          const rightRef = onRefs.find(r => r.table && r.table.toLowerCase() === (currentAlias || '').toLowerCase());
          const leftRef = onRefs.find(r => r.table && r.table.toLowerCase() !== (currentAlias || '').toLowerCase());
          if (rightRef) {
            rightAlias = rightRef.table;
            rightCol = rightRef.column;
          }
          if (leftRef) {
            leftAlias = leftRef.table;
            leftCol = leftRef.column;
          }
        }

        // 2. フォールバック正規表現
        if ((!leftAlias || !rightCol) && onCond) {
          const match = onCond.match(/([a-zA-Z0-9_$]+)\.([a-zA-Z0-9_$]+)\s*=\s*([a-zA-Z0-9_$]+)\.([a-zA-Z0-9_$]+)/i);
          if (match) {
            const t1 = match[1];
            const c1 = match[2];
            const t2 = match[3];
            const c2 = match[4];

            if (t1.toLowerCase() === (currentAlias || '').toLowerCase()) {
              rightAlias = t1;
              rightCol = c1;
              leftAlias = t2;
              leftCol = c2;
            } else {
              leftAlias = t1;
              leftCol = c1;
              rightAlias = t2;
              rightCol = c2;
            }
          }
        }

        if (!leftAlias && idx > 0) {
          const prevTable = result.tables[idx - 1];
          leftAlias = prevTable ? prevTable.alias : '';
        }

        // 日本語コメント: 明示的JOINの左右テーブルIDおよびON句内の全カラム参照をASTベースで解決
        const leftNode = leftAlias ? activeTablesMap.get(leftAlias.toLowerCase()) : null;
        const rightNode = rightAlias ? activeTablesMap.get(rightAlias.toLowerCase()) : null;
        const joinScopeMap = new Map(outerTablesMap || []);
        for (const [k, v] of activeTablesMap.entries()) {
          joinScopeMap.set(k, v);
        }
        const onReferencedColumns = fromItem.on
          ? extractResolvedColumnRefs(fromItem.on, activeTablesMap, joinScopeMap, context.schemaData)
          : [];

        result.joins.push({
          id: `join_${leftAlias}_${rightAlias}_${idx}`,
          scopeId: containerScopeId,
          leftTableId: leftNode ? leftNode.id : '',
          leftTableAlias: leftAlias,
          leftColumn: leftCol,
          rightTableId: rightNode ? rightNode.id : '',
          rightTableAlias: rightAlias,
          rightColumn: rightCol,
          joinType: joinType,
          condition: onCond,
          isImplicit: false,
          referencedColumns: onReferencedColumns
        });
      }
    });
  }

  // 2. 結合されたスコープマップ（現在スコープ + 親スコープ）を作成し、相関参照・WHEREを解析
  const combinedScopeMap = new Map(outerTablesMap || []);
  for (const [k, v] of activeTablesMap.entries()) {
    combinedScopeMap.set(k, v);
  }

  // WHERE 句の解析 ＆ 暗黙JOIN（カンマ結合）の自動抽出
  if (selectAst.where) {
    const implicitJoins = [];
    extractWhereAndImplicitJoins(
      selectAst.where,
      result.whereConditions,
      implicitJoins,
      activeTablesMap,
      combinedScopeMap,
      context.oracleOuterMarkers,
      false,
      containerScopeId,
      context.schemaData
    );
    implicitJoins.forEach((impJoin, idx) => {
      impJoin.id = `implicit_join_${scopePrefix}_${impJoin.leftTableAlias}_${impJoin.rightTableAlias}_${idx}`;
      // 親スコープテーブルとの結合は相関サブクエリ参照リンクとしてマーク
      const leftInOuter = outerTablesMap && outerTablesMap.has(impJoin.leftTableAlias.toLowerCase()) && !activeTablesMap.has(impJoin.leftTableAlias.toLowerCase());
      const rightInOuter = outerTablesMap && outerTablesMap.has(impJoin.rightTableAlias.toLowerCase()) && !activeTablesMap.has(impJoin.rightTableAlias.toLowerCase());
      if (leftInOuter || rightInOuter) {
        impJoin.joinType = 'CORRELATED';
        impJoin.isSubqueryRef = true;
      }
      result.joins.push(impJoin);
    });
  }

  // HAVING 句の解析（条件表示用リストと otherUsedRefs への構造化参照抽出）
  if (selectAst.having) {
    const havingStr = exprToString(selectAst.having);
    const havingRefs = extractResolvedColumnRefs(
      selectAst.having,
      activeTablesMap,
      combinedScopeMap,
      context.schemaData
    );
    havingRefs.forEach(r => result.otherUsedRefs.push(r));
    if (havingStr) {
      result.whereConditions.push({
        targetTableId: '',
        targetAlias: 'HAVING',
        scopeId: containerScopeId,
        condition: `HAVING ${havingStr}`,
        referencedColumns: havingRefs
      });
    }
  }

  // 3. WHERE 句・SELECT 句・CASE 式に含まれる相関・非相関サブクエリを展開
  const subqueriesToExpand = [];
  if (selectAst.where) {
    extractSubqueriesFromExpr(selectAst.where, subqueriesToExpand, {
      subType: 'WHERE',
      contextLabel: 'WHERE',
      columnAlias: ''
    });
  }
  if (Array.isArray(selectAst.columns)) {
    selectAst.columns.forEach((col, cIdx) => {
      if (col && col.expr) {
        const colAlias = col.as ? String(col.as) : '';
        extractSubqueriesFromExpr(col.expr, subqueriesToExpand, {
          subType: 'SELECT',
          contextLabel: colAlias || `#${cIdx + 1}`,
          columnAlias: colAlias
        });
      }
    });
  }

  // 日本語コメント: Step 3 で発行した sub_x スコープIDとサブクエリASTの対応表（Step 4 CASE解析と連携）
  const subqueryScopeIdMap = new Map();

  subqueriesToExpand.forEach((sq, sqIdx) => {
    const subScope = `${scopePrefix}_exprsub_${sqIdx + 1}`;
    // 日本語コメント: サブクエリ用の一意なスコープIDを発行し、コンテキスト種別・親スコープを登録
    context.subquerySeq = (context.subquerySeq || 0) + 1;
    const subScopeId = `sub_${context.subquerySeq}`;
    if (sq.ast) {
      subqueryScopeIdMap.set(sq.ast, subScopeId);
    }
    const subType = sq.subType || 'WHERE';
    const ctxLabel = sq.contextLabel || subType;
    const scopeTitle = (subType === 'SELECT' || subType === 'CASE_WHEN' || subType === 'CASE_THEN')
      ? (sq.columnAlias || ctxLabel || `#${sqIdx + 1}`)
      : (ctxLabel || `#${sqIdx + 1}`);

    if (Array.isArray(context.scopes)) {
      context.scopes.push({
        id: subScopeId,
        type: 'subquery',
        subType,
        title: scopeTitle,
        contextLabel: ctxLabel,
        parentScopeId: containerScopeId
      });
    }

    const sqResult = parseSelectChain(sq.ast, context, subScope, combinedScopeMap, subScopeId);

    sqResult.tables.forEach(t => result.tables.push(t));
    sqResult.joins.forEach(j => {
      // 日本語コメント: Step 4 連携用に相関リンクへサブクエリスコープIDを紐付け
      if (j.isSubqueryRef && !j.subqueryScopeId) {
        j.subqueryScopeId = subScopeId;
      }
      result.joins.push(j);
    });
    sqResult.whereConditions.forEach(w => result.whereConditions.push(w));
    sqResult.selectRefs.forEach(r => result.selectRefs.push(r));
    sqResult.otherUsedRefs.forEach(r => result.otherUsedRefs.push(r));

    // 相関リンクがまだ1本もない非相関サブクエリの場合は、親の主テーブルと参考リンクを結ぶ
    const hasCorrelated = sqResult.joins.some(j => j.isSubqueryRef);
    if (!hasCorrelated && sqResult.tables.length > 0 && result.tables.length > 0) {
      const parentAnchor = Array.from(activeTablesMap.values())[0] || result.tables[0];
      const childAnchor = sqResult.tables[0];
      if (parentAnchor && childAnchor && parentAnchor.id !== childAnchor.id) {
        result.joins.push({
          id: `subref_${subScope}`,
          scopeId: containerScopeId,
          subqueryScopeId: subScopeId,
          leftTableId: parentAnchor.id,
          leftTableAlias: parentAnchor.alias,
          leftColumn: '',
          rightTableId: childAnchor.id,
          rightTableAlias: childAnchor.alias,
          rightColumn: '',
          joinType: `SUBQUERY (${ctxLabel || 'REF'})`,
          condition: t('queryVis.condSubqueryRef', { ctx: ctxLabel || 'SUBQUERY' }),
          isSubqueryRef: true,
          referencedColumns: []
        });
      }
    }
  });

  // 日本語コメント: サブクエリスコープID確定後に、WHERE条件内のCASE式構造(caseInfo)を解析・付与
  result.whereConditions.forEach(w => {
    if (!w || !w._ast) return;
    const caseAst = findCaseAst(w._ast);
    if (caseAst) {
      w.caseInfo = extractCaseStructure(caseAst, activeTablesMap, combinedScopeMap, context.schemaData, subqueryScopeIdMap);
    }
    delete w._ast;
  });

  // 4. SELECT カラムの抽出 ＆ 無修飾カラムの自動逆引き解決
  const selectOutputAliases = new Set();
  if (selectAst.columns) {
    if (selectAst.columns === '*') {
      // 日本語コメント: スコープ内の全テーブルに対して * 選択を登録
      for (const tNode of activeTablesMap.values()) {
        result.selectRefs.push({ tableId: tNode.id, tableAlias: tNode.alias, columnName: '*' });
      }
      result.selectColumns.push({
        tableId: '',
        tableAlias: '',
        columnName: '*',
        alias: '*',
        scopeId: containerScopeId,
        fullExpr: '*',
        referencedColumns: []
      });
    } else if (Array.isArray(selectAst.columns)) {
      selectAst.columns.forEach(col => {
        if (!col.expr) return;
        if (col.as) {
          selectOutputAliases.add(String(col.as).toLowerCase());
        }

        const expr = col.expr;
        let tableId = '';
        let tableAlias = '';
        let columnName = '';
        let referencedColumns = [];

        if (expr.type === 'column_ref') {
          tableAlias = expr.table || '';
          columnName = extractColumnName(expr.column);

          if (tableAlias) {
            const tNode = combinedScopeMap.get(tableAlias.toLowerCase());
            if (tNode) {
              tableId = tNode.id;
              tableAlias = tNode.alias;
            }
            if (columnName && !PSEUDO_COLUMNS.has(columnName.toLowerCase())) {
              referencedColumns.push({ tableId, tableAlias, columnName });
            }
          } else {
            const resolvedNode = resolveUnqualifiedColumnRef(
              columnName,
              activeTablesMap,
              combinedScopeMap,
              context.schemaData
            );
            if (resolvedNode) {
              tableId = resolvedNode.id;
              tableAlias = resolvedNode.alias;
              referencedColumns.push({ tableId, tableAlias, columnName });
            }
          }
        } else if (expr.type === 'star') {
          tableAlias = expr.table || '';
          columnName = '*';
          if (tableAlias) {
            const tNode = combinedScopeMap.get(tableAlias.toLowerCase());
            if (tNode) {
              tableId = tNode.id;
              tableAlias = tNode.alias;
            }
            referencedColumns.push({ tableId, tableAlias, columnName: '*' });
          } else {
            for (const tNode of activeTablesMap.values()) {
              referencedColumns.push({ tableId: tNode.id, tableAlias: tNode.alias, columnName: '*' });
            }
          }
        } else {
          // 日本語コメント: CASE式や関数呼び出し等に含まれる全カラム参照を構造化リストに収集
          columnName = exprToString(expr);
          referencedColumns = extractResolvedColumnRefs(
            expr,
            activeTablesMap,
            combinedScopeMap,
            context.schemaData
          );
          const firstResolved = referencedColumns.find(r => r.tableId) || referencedColumns[0];
          if (firstResolved) {
            tableId = firstResolved.tableId;
            tableAlias = firstResolved.tableAlias;
          }
        }

        referencedColumns.forEach(r => result.selectRefs.push(r));

        // 日本語コメント: SELECT式にCASE文が含まれる場合は分岐構造(caseInfo)を解析・付与
        const caseAst = findCaseAst(expr);
        const caseInfo = caseAst
          ? extractCaseStructure(caseAst, activeTablesMap, combinedScopeMap, context.schemaData, subqueryScopeIdMap)
          : null;

        const colAlias = col.as || columnName;
        result.selectColumns.push({
          tableId,
          tableAlias,
          columnName,
          alias: colAlias,
          scopeId: containerScopeId,
          fullExpr: col.as ? `${tableAlias ? tableAlias + '.' : ''}${columnName} AS ${col.as}` : `${tableAlias ? tableAlias + '.' : ''}${columnName}`,
          referencedColumns,
          caseInfo
        });
      });
    }
  }

  // 5. GROUP BY / ORDER BY 句のカラム参照を AST から抽出（otherUsedRefs へ収集）
  const groupByItems = Array.isArray(selectAst.groupby)
    ? selectAst.groupby
    : (selectAst.groupby && Array.isArray(selectAst.groupby.columns) ? selectAst.groupby.columns : []);
  groupByItems.forEach(gItem => {
    const gRefs = extractResolvedColumnRefs(
      gItem,
      activeTablesMap,
      combinedScopeMap,
      context.schemaData
    );
    gRefs.forEach(r => result.otherUsedRefs.push(r));
  });

  if (Array.isArray(selectAst.orderby)) {
    selectAst.orderby.forEach(oItem => {
      const oExpr = (oItem && oItem.expr) ? oItem.expr : oItem;
      const oRefs = extractResolvedColumnRefs(
        oExpr,
        activeTablesMap,
        combinedScopeMap,
        context.schemaData,
        { selectOutputAliases, isOrderBy: true }
      );
      oRefs.forEach(r => result.otherUsedRefs.push(r));
    });
  }

  return result;
}

/**
 * SQL文字列をパースし、ビジュアライザー用データモデル（テーブル、CTE、サブクエリ、リレーション）を生成します。
 * 
 * @param {string} sqlString - 入力SQLクエリ
 * @param {Object} options - 解析オプション
 * @param {string} [options.dialect='Generic'] - SQLダイアレクト ('Generic' | 'MySQL' | 'PostgreSQL' | 'Oracle')
 * @param {Array<Object>} [options.schemaData=[]] - プロジェクトの全DBMLスキーマデータ
 * @returns {Object} 解析結果 { tables, joins, selectColumns, whereConditions, error }
 */
export function parseSqlQuery(sqlString, options = {}) {
  const { dialect = 'Generic', schemaData = [], defaultSchema = null } = options;

  const result = {
    tables: [],
    joins: [],
    scopes: [],
    selectColumns: [],
    whereConditions: [],
    allSelectRefs: [],
    otherUsedRefs: [],
    error: null
  };

  if (!sqlString || !sqlString.trim()) {
    return result;
  }

  // Oracle の外部結合演算子 (+) の位置を事前記録
  const hasOracleOuterJoin = /\(\+\)/.test(sqlString);
  const oracleOuterMarkers = collectOracleOuterMarkers(sqlString);
  const cleanSql = sqlString.trim().replace(/;+$/, '');

  // 指定ダイアレクト → Generic → MySQL の順で AST パースを試行するヘルパー
  const tryAstify = (sqlText) => {
    try {
      return parser.astify(sqlText, { database: dialect.toLowerCase() });
    } catch (_) {
      try {
        return parser.astify(sqlText);
      } catch (__) {
        return parser.astify(sqlText, { database: 'mysql' });
      }
    }
  };

  try {
    let ast;
    try {
      ast = tryAstify(cleanSql);
    } catch (firstErr) {
      // (+) 演算子が原因でパース失敗した場合は (+) を除去して再パース（記録済みマーカーで復元）
      if (hasOracleOuterJoin) {
        const sanitizedSql = cleanSql.replace(/\(\+\)/g, '');
        ast = tryAstify(sanitizedSql);
      } else {
        throw firstErr;
      }
    }

    const queryAst = Array.isArray(ast) ? ast[0] : ast;

    if (!queryAst || queryAst.type !== 'select') {
      result.error = t('queryVis.errNotSelect');
      return result;
    }

    // 共有コンテキストの初期化
    const context = {
      schemaData,
      defaultSchema,
      cteMap: new Map(),
      oracleOuterMarkers,
      scopes: result.scopes,
      subquerySeq: 0
    };

    // 1. WITH 句 (CTE: 共通テーブル式) の先行再帰解析（スコープコンテナ化）
    if (queryAst.with && Array.isArray(queryAst.with)) {
      queryAst.with.forEach((cteItem, idx) => {
        const cteName = (cteItem.name && (cteItem.name.value || cteItem.name)) || `cte_${idx + 1}`;
        const cteSelectAst = cteItem.stmt && (cteItem.stmt.ast || cteItem.stmt);
        const cteId = `cte_${cteName}`;

        if (cteSelectAst) {
          // 日本語コメント: CTE を仮想ノードではなく独立したスコープコンテナとして登録
          const scopeObj = {
            id: cteId,
            type: 'cte',
            title: cteName,
            parentScopeId: 'main',
            targetRefIds: []
          };
          result.scopes.push(scopeObj);

          // 再帰CTEの自己参照を検知できるよう解析前に仮登録
          const cteInfo = {
            id: cteId,
            name: cteName,
            alias: cteName,
            columns: [],
            innerAst: cteSelectAst,
            sourceTableIds: [],
            scopeObj
          };
          context.cteMap.set(cteName.toLowerCase(), cteInfo);

          const cteResult = parseSelectChain(cteSelectAst, context, cteId, null, cteId);

          const virtualColumns = cteResult.selectColumns.map(col => ({
            name: col.alias || col.columnName,
            alias: col.alias || col.columnName,
            expr: col.fullExpr,
            isKey: false,
            isOutput: true
          }));

          cteInfo.columns = virtualColumns;
          cteInfo.sourceTableIds = cteResult.tables.map(t => t.id);

          // 再帰CTE内で自身を参照した cte_ref カードのカラム定義を補完
          cteResult.tables.forEach(tbl => {
            if (tbl.type === 'cte_ref' && tbl.name.toLowerCase() === cteName.toLowerCase() && (!tbl.columns || tbl.columns.length === 0)) {
              tbl.columns = virtualColumns.map(c => ({ ...c }));
            }
          });

          // CTE内側で参照されているテーブル・結合・WHERE条件・使用参照リストをマージ
          cteResult.tables.forEach(t => result.tables.push(t));
          cteResult.joins.forEach(j => result.joins.push(j));
          cteResult.whereConditions.forEach(w => result.whereConditions.push(w));
          cteResult.selectRefs.forEach(r => result.allSelectRefs.push(r));
          cteResult.otherUsedRefs.forEach(r => result.otherUsedRefs.push(r));
        }
      });
    }

    // 2. メインクエリ（UNIONチェーン含む）の解析
    const mainResult = parseSelectChain(queryAst, context, 'main');

    mainResult.tables.forEach(t => {
      if (!result.tables.some(existing => existing.id === t.id)) {
        result.tables.push(t);
      }
    });

    mainResult.joins.forEach(j => result.joins.push(j));
    result.selectColumns = mainResult.selectColumns;
    mainResult.whereConditions.forEach(w => result.whereConditions.push(w));
    mainResult.selectRefs.forEach(r => result.allSelectRefs.push(r));
    mainResult.otherUsedRefs.forEach(r => result.otherUsedRefs.push(r));

    // Oracle (+) 演算子が含まれる場合、該当する結合を OUTER_JOIN として注記
    if (hasOracleOuterJoin) {
      result.joins.forEach(j => {
        if (j.condition && j.condition.includes('(+)')) {
          j.isOracleOuter = true;
          if (!j.joinType || j.joinType === 'IMPLICIT JOIN') {
            j.joinType = 'OUTER JOIN (+)';
          }
        }
      });
    }

  } catch (err) {
    result.error = t('queryVis.errParse', { message: err.message });
    // エラー停止を防ぐため正規表現フォールバックで基本テーブルとJOINを救出
    fallbackRegexParse(sqlString, result, schemaData);
  }

  // 各テーブルのカラムに使用状態（SELECT, JOIN, WHERE）フラグを付与
  decorateColumnsWithUsageFlags(result);

  return result;
}

/**
 * クエリ解析結果の全カラムに対して、SELECT / JOIN / WHERE / その他句での使用状態フラグを付与します。
 * AST走査時に収集した構造化参照リストに基づき table.id ごとに判定し、
 * DBML未定義オブジェクト（VIEW / SYNONYM等）のカラムも漏れなく抽出・構築します。
 * @param {Object} result 
 */
function decorateColumnsWithUsageFlags(result) {
  if (!result || !Array.isArray(result.tables)) return;

  // 日本語コメント: フォールバック等で tableId が空の参照向けに alias -> table.id 群の逆引きマップを用意
  const aliasToIds = new Map();
  result.tables.forEach(t => {
    if (!t || !t.id) return;
    const aKey = (t.alias || '').toLowerCase();
    if (!aliasToIds.has(aKey)) aliasToIds.set(aKey, []);
    aliasToIds.get(aKey).push(t.id);
  });

  /** @type {Map<string, Map<string, string>>} */
  const selectColsByTableId = new Map();
  /** @type {Map<string, Map<string, string>>} */
  const joinColsByTableId = new Map();
  /** @type {Map<string, Map<string, string>>} */
  const whereColsByTableId = new Map();
  /** @type {Map<string, Map<string, string>>} */
  const caseColsByTableId = new Map();
  /** @type {Map<string, Map<string, string>>} */
  const otherColsByTableId = new Map();

  const registerRef = (targetMap, tableId, tableAlias, colName) => {
    if (!colName) return;
    const cLower = String(colName).toLowerCase();
    if (tableId) {
      if (!targetMap.has(tableId)) targetMap.set(tableId, new Map());
      if (!targetMap.get(tableId).has(cLower)) {
        targetMap.get(tableId).set(cLower, String(colName));
      }
      return;
    }
    if (tableAlias) {
      const ids = aliasToIds.get(String(tableAlias).toLowerCase()) || [];
      ids.forEach(id => {
        if (!targetMap.has(id)) targetMap.set(id, new Map());
        if (!targetMap.get(id).has(cLower)) {
          targetMap.get(id).set(cLower, String(colName));
        }
      });
    }
  };

  // 1. SELECT 句の構造化参照を収集
  const selectSource = (Array.isArray(result.allSelectRefs) && result.allSelectRefs.length > 0)
    ? result.allSelectRefs
    : (result.selectColumns || []);
  selectSource.forEach(item => {
    if (!item) return;
    if (Array.isArray(item.referencedColumns) && item.referencedColumns.length > 0) {
      item.referencedColumns.forEach(ref => registerRef(selectColsByTableId, ref.tableId, ref.tableAlias, ref.columnName));
    } else if (item.columnName) {
      registerRef(selectColsByTableId, item.tableId, item.tableAlias, item.columnName);
    }
  });

  // 2. JOIN ON 句 / 暗黙JOIN の構造化参照を収集
  (result.joins || []).forEach(j => {
    if (!j) return;
    if (j.leftColumn && (j.leftTableId || j.leftTableAlias)) {
      registerRef(joinColsByTableId, j.leftTableId, j.leftTableAlias, j.leftColumn);
    }
    if (j.rightColumn && (j.rightTableId || j.rightTableAlias)) {
      registerRef(joinColsByTableId, j.rightTableId, j.rightTableAlias, j.rightColumn);
    }
    if (Array.isArray(j.referencedColumns)) {
      j.referencedColumns.forEach(ref => registerRef(joinColsByTableId, ref.tableId, ref.tableAlias, ref.columnName));
    }
  });

  // 3. WHERE 句の構造化参照を収集（HAVING は otherUsed 側で処理）
  (result.whereConditions || []).forEach(w => {
    if (!w || String(w.targetAlias || '').toUpperCase() === 'HAVING') return;
    if (Array.isArray(w.referencedColumns)) {
      w.referencedColumns.forEach(ref => registerRef(whereColsByTableId, ref.tableId, ref.tableAlias, ref.columnName));
    }
  });

  // 4. GROUP BY / HAVING / ORDER BY の構造化参照を収集
  (result.otherUsedRefs || []).forEach(ref => {
    if (!ref) return;
    registerRef(otherColsByTableId, ref.tableId, ref.tableAlias, ref.columnName);
  });

  // 5. CASE 式内で参照されたカラムを収集 (isCaseRef フラグ用)
  (result.selectColumns || []).forEach(sel => {
    if (sel && sel.caseInfo && Array.isArray(sel.caseInfo.referencedColumns)) {
      sel.caseInfo.referencedColumns.forEach(ref => registerRef(caseColsByTableId, ref.tableId, ref.tableAlias, ref.columnName));
    }
  });
  (result.whereConditions || []).forEach(w => {
    if (w && w.caseInfo && Array.isArray(w.caseInfo.referencedColumns)) {
      w.caseInfo.referencedColumns.forEach(ref => registerRef(caseColsByTableId, ref.tableId, ref.tableAlias, ref.columnName));
    }
  });

  result.tables.forEach(table => {
    if (!table) return;
    const tId = table.id || '';
    const selMap = selectColsByTableId.get(tId) || new Map();
    const isStarSelect = selMap.has('*');
    const joinMap = joinColsByTableId.get(tId) || new Map();
    const whereMap = whereColsByTableId.get(tId) || new Map();
    const caseMap = caseColsByTableId.get(tId) || new Map();
    const otherMap = otherColsByTableId.get(tId) || new Map();

    // 日本語コメント: DBML未定義オブジェクト（VIEW / SYN 等）の場合、全句から抽出された使用カラムを漏れなく構築（型名は空文字）
    if (!table.columns || table.columns.length === 0) {
      const mergedCols = new Map();
      [selMap, joinMap, whereMap, caseMap, otherMap].forEach(m => {
        for (const [cLower, origName] of m.entries()) {
          if (cLower === '*' || PSEUDO_COLUMNS.has(cLower)) continue;
          if (!mergedCols.has(cLower)) {
            mergedCols.set(cLower, origName);
          }
        }
      });

      table.columns = Array.from(mergedCols.values()).map(colName => ({
        name: colName,
        alias: colName,
        type: '',
        note: '',
        isPk: false
      }));
    }

    // 各カラムにフラグを設定
    table.columns.forEach(col => {
      const cLower = (col.name || '').toLowerCase();
      col.isSelect = Boolean(isStarSelect || selMap.has(cLower));
      col.isJoin = Boolean(joinMap.has(cLower));
      col.isWhere = Boolean(whereMap.has(cLower));
      col.isCaseRef = Boolean(caseMap.has(cLower));
      col.isOtherUsed = Boolean(otherMap.has(cLower));
    });
  });
}

/**
 * 構文解析エラー時のセーフティネット（正規表現ベースのフォールバック抽出）
 * @param {string} sql 
 * @param {Object} result 
 * @param {Array<Object>} schemaData 
 */
function fallbackRegexParse(sql, result, schemaData) {
  if (!result) return;
  result.tables = result.tables || [];
  result.joins = result.joins || [];
  result.scopes = result.scopes || [];
  result.selectColumns = result.selectColumns || [];
  result.whereConditions = result.whereConditions || [];
  result.allSelectRefs = result.allSelectRefs || [];
  result.otherUsedRefs = result.otherUsedRefs || [];

  // カンマ区切りおよびJOINを含む全テーブル名を簡易抽出
  const fromRegex = /FROM\s+([a-zA-Z0-9_$.]+)(?:\s+(?:AS\s+)?([a-zA-Z0-9_$]+))?/i;
  const fromMatch = (sql || '').match(fromRegex);
  if (fromMatch) {
    const rawTable = fromMatch[1];
    const alias = fromMatch[2] || rawTable.split('.').pop();
    const parts = rawTable.split('.');
    const name = parts.length > 1 ? parts[1] : parts[0];

    result.tables.push({
      id: `main_${alias}`,
      scopeId: 'main',
      type: 'table',
      schema: parts.length > 1 ? parts[0] : null,
      name: name,
      alias: alias,
      label: alias,
      hasSchemaDef: false,
      columns: [],
      innerAst: null,
      sourceTableIds: []
    });
  }

  // JOIN 句の救出
  const joinRegex = /(INNER|LEFT|RIGHT|FULL)?\s*JOIN\s+([a-zA-Z0-9_$.]+)(?:\s+(?:AS\s+)?([a-zA-Z0-9_$]+))?\s+ON\s+([^WHERE|GROUP|ORDER|HAVING|LIMIT]+)/gi;
  let match;
  while ((match = joinRegex.exec(sql || '')) !== null) {
    const rawTable = match[2];
    const alias = match[3] || rawTable.split('.').pop();
    const parts = rawTable.split('.');
    const name = parts.length > 1 ? parts[1] : parts[0];
    const condition = match[4].trim();
    const rightTableId = `main_${alias}`;

    result.tables.push({
      id: rightTableId,
      scopeId: 'main',
      type: 'table',
      schema: parts.length > 1 ? parts[0] : null,
      name: name,
      alias: alias,
      label: alias,
      hasSchemaDef: false,
      columns: [],
      innerAst: null,
      sourceTableIds: []
    });

    result.joins.push({
      id: `fallback_join_${alias}`,
      scopeId: 'main',
      leftTableId: result.tables[0] ? result.tables[0].id : '',
      leftTableAlias: result.tables[0] ? result.tables[0].alias : '',
      leftColumn: '',
      rightTableId,
      rightTableAlias: alias,
      rightColumn: '',
      joinType: (match[1] || 'INNER') + ' JOIN',
      condition: condition,
      isImplicit: false,
      referencedColumns: []
    });
  }
}
